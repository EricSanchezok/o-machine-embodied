/** Harvest individual blocks and trees. Vein work has its own connected-block scope. */
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

const { goals } = pathfinderPkg;

import { passageMaterial, withTerrainRole } from "../../terrain.js";
import { pillarUp, reclaimTemporaryTraversalBlocks } from "../primitives/traversal_primitives.js";
import { isAirBlock, isLogBlock } from "../../../knowledge/blocks.js";
import { isGravityBlock } from "../../../knowledge/placement.js";
import { matchesResourceSource, resolveResourceRoutes } from "../../../knowledge/resources.js";
import {
  countInventoryItem,
  readInventory,
  trackInventory,
} from "../../../observation/read/inventory.js";
import { scanOreVeins, scanTrunks, selectCluster } from "../../../observation/read/resources.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { countPickupsDuring } from "../../../observation/ingest/pickups.js";
import type { AtomicActionParams } from "../../../shared/actions.js";
import { floorPos, type AtomicActionContext } from "../../space_types.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import type { UnreachableBlocks } from "../../reachability.js";
import {
  analyzeDigSafety,
  digBlockWithTimeout,
  mineTargetBlock,
  type BlockActionOutcome,
} from "../primitives/blocks.js";
import { equipBestToolForBlock } from "../primitives/loadout.js";
import { pourFluidAtPosition, scoopFluidSource } from "../primitives/fluids_and_signs.js";
import {
  approachBlockWithinReach,
  collectNearbyDrops,
  navigateToGoal,
} from "../primitives/navigation.js";
import { hasImmediateTunnelCombatThreat } from "./subterranean_miner.js";
import { mineOreVein } from "./mine_vein.js";
import { farmRegeneratingCell } from "./farm_cell.js";

interface HarvestOptions {
  target?: string;
  pos?: { x: number; y: number; z: number };
  replant?: boolean;
  store?: ObservationStore;
  unreachable: UnreachableBlocks;
  isCancelled: () => boolean;
  onSubmitted?: () => void;
  markProgress?: () => void;
}

/** All harvesting modes report removals, observed pickups and inventory changes independently. */
export async function harvestResource(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<BlockActionOutcome> {
  const { target, pos, replant, mode, count } = params;
  const { store, unreachable, isCancelled, onSubmitted, markProgress, inventoryTargets } = context;
  const options: HarvestOptions = {
    target,
    pos,
    replant,
    store,
    unreachable,
    isCancelled,
    onSubmitted,
    markProgress,
  };
  function harvest() {
    switch (mode) {
      case "tree":
        return fellTrunk(bot, options);
      case "vein":
        return mineOreVein(bot, { ...options, maxBlocks: count, inventoryTargets });
      case "farm_cell":
        return farmRegeneratingCell(bot, { ...options, count });
      case "clear":
        return mineTargetBlock(bot, {
          ...options,
          mode,
          serverRegistries: store?.getServerItemRegistries(),
        });
      default:
        return harvestBlock(bot, options);
    }
  }
  const changes = trackInventory(bot, store?.inventory);
  const { result, received, unmeasured } = await countPickupsDuring(bot, harvest);
  const block = result.data?.block;
  if (typeof block !== "string") return result;
  const compatible = Object.keys(received).filter((name) => matchesResourceSource(name, block));
  const pickups = compatible
    .slice(0, 3)
    .map((name) => received[name] + " " + name)
    .join(", ");
  return {
    ...result,
    summary: result.summary + (pickups ? " Picked up during work (" + pickups + ")." : ""),
    data: {
      ...result.data,
      received,
      inventory_delta: changes(),
      ...(mode === "farm_cell" && { collected: received[block] ?? 0 }),
      pickup_evidence: {
        scope: "Collected during this action. Source unverified.",
        compatible_with_target: compatible,
        ...(unmeasured.length && { unknown_quantity: unmeasured }),
      },
    },
  };
}

/** Surfaces to breathe when diving for underwater blocks like clay/sand/kelp. */
async function ensureUnderwaterOxygen(
  bot: Bot,
  isCancelled: () => boolean,
): Promise<{ surfaced: boolean; ok: boolean }> {
  if (!bot.entity) return { surfaced: false, ok: false };
  const oxygen = typeof bot.oxygenLevel === "number" ? bot.oxygenLevel : 20;
  const headBlk = bot.blockAt(bot.entity.position.offset(0, 1.6, 0).floored());
  const inWater = headBlk?.name === "water";
  if (!inWater || oxygen > 8) return { surfaced: false, ok: true };

  // Swim straight up until head reaches air and oxygen restores.
  const deadline = Date.now() + 7_000;
  bot.setControlState("jump", true);
  try {
    while (!isCancelled() && bot.entity && Date.now() < deadline) {
      const curHead = bot.blockAt(bot.entity.position.offset(0, 1.6, 0).floored());
      const curOxy = typeof bot.oxygenLevel === "number" ? bot.oxygenLevel : 20;
      if (curHead && curHead.name !== "water" && curOxy >= 18) {
        return { surfaced: true, ok: true };
      }
      await delay(100);
    }
  } finally {
    bot.setControlState("jump", false);
  }
  return { surfaced: true, ok: (bot.oxygenLevel ?? 20) >= 12 };
}

/**
 * Mines a single special block cleanly:
 * - Gravity columns (sand/gravel/concrete_powder): climbs up to top of same-block column so it mines
 *   top-down with zero falling-block deadlock;
 * - Obsidian over lava: douses adjacent floor with `water_bucket` before mining so the dropped
 *   obsidian never falls into lava, then scoops the water back cleanly;
 * - Underwater blocks (clay/kelp/etc.): surfaces via `ensureUnderwaterOxygen` before diving/mining.
 */
async function harvestBlock(bot: Bot, options: HarvestOptions): Promise<BlockActionOutcome> {
  const serverRegistries = options.store?.getServerItemRegistries();
  if (!bot.entity) return { ok: false, summary: "Not connected." };

  let targetPos = options.pos ? floorPos(options.pos) : null;
  if (!targetPos && options.target) {
    const routes = resolveResourceRoutes(options.target);
    const blockNames = [
      ...new Set([
        options.target,
        ...routes
          .filter((r) => r.kind.startsWith("mine_"))
          .map((r) => r.sourceName),
      ]),
    ];
    const veins = scanOreVeins(bot, blockNames, { maxDistance: 32, maxVeins: 3 });
    if (veins.length > 0) {
      targetPos = veins[0]!.positions[0]!;
    }
  }
  if (!targetPos) {
    return mineTargetBlock(bot, {
      target: options.target,
      pos: options.pos,
      replant: options.replant,
      serverRegistries,
      unreachable: options.unreachable,
      isCancelled: options.isCancelled,
      onSubmitted: options.onSubmitted,
      markProgress: options.markProgress,
    });
  }

  let block = bot.blockAt(targetPos);
  if (!block || isAirBlock(block.name)) {
    return { ok: false, summary: `No block at (${targetPos.x},${targetPos.y},${targetPos.z}).` };
  }

  if (options.target && !matchesResourceSource(options.target, block.name)) {
    return {
      ok: false,
      summary: "The requested resource is not present at that position. Check current sources.",
      disposition: "benign",
    };
  }

  // 1. Gravity column resolution: walk up to the top block of the contiguous gravity column.
  if (isGravityBlock(block.name)) {
    let topPos = targetPos.clone();
    for (let dy = 1; dy <= 16; dy++) {
      const above = bot.blockAt(targetPos.offset(0, dy, 0));
      if (above && isGravityBlock(above.name)) {
        if (options.pos || above.name !== block.name)
          return {
            ok: false,
            summary:
              "Another falling block is above this target. Inspect the column and select the top first.",
          };
        topPos = targetPos.offset(0, dy, 0);
      } else {
        break;
      }
    }
    targetPos = topPos;
    block = bot.blockAt(targetPos)!;
  }

  // 2. Underwater safety: monitor oxygen and settle onto tank floor (`onGround = true`) before mining.
  const aboveBlk = bot.blockAt(targetPos.offset(0, 1, 0));
  const isUnderwaterTarget = aboveBlk?.name === "water";
  if (isUnderwaterTarget) {
    const oxy = await ensureUnderwaterOxygen(bot, options.isCancelled);
    if (!oxy.ok) {
      return { ok: false, summary: "Surfaced to recover oxygen before underwater mining." };
    }
    // Sink down closer to submerged target so feet touch floor (avoiding 5x floating penalty!).
    const sinkDeadline = Date.now() + 2_200;
    bot.setControlState("jump", false);
    while (!options.isCancelled() && bot.entity && !bot.entity.onGround && Date.now() < sinkDeadline) {
      await delay(100);
    }
  }

  // 3. Obsidian-over-lava protection: pour water next to/above obsidian so lava below freezes on break!
  const safety = analyzeDigSafety(bot, targetPos, { allowUnderwater: isUnderwaterTarget });
  let pouredWaterAt: Vec3 | null = null;
  if (!safety.safe && safety.mitigation === "water_douse_below" && block.name === "obsidian") {
    if (countInventoryItem(bot, "water_bucket") < 1) {
      return {
        ok: false,
        summary: `Obsidian at (${targetPos.x},${targetPos.y},${targetPos.z}) sits directly above lava. Carry a water_bucket to safely douse underneath before mining.`,
        data: { hazard: "lava_below", mitigation: "water_douse_below" },
      };
    }
    const douseSpot = [
      targetPos.offset(0, 1, 0),
      targetPos.offset(1, 0, 0),
      targetPos.offset(-1, 0, 0),
      targetPos.offset(0, 0, 1),
      targetPos.offset(0, 0, -1),
    ].find((p) => {
      const b = bot.blockAt(p);
      return Boolean(b && isAirBlock(b.name));
    });
    if (douseSpot) {
      const pourRes = await pourFluidAtPosition(bot, douseSpot, "water_bucket", {
        isCancelled: options.isCancelled,
        markProgress: options.markProgress,
      });
      if (pourRes.ok) {
        pouredWaterAt = douseSpot;
      }
    }
  }

  let result: BlockActionOutcome;
  try {
    result = await mineTargetBlock(bot, {
      target: block.name,
      pos: { x: targetPos.x, y: targetPos.y, z: targetPos.z },
      replant: options.replant,
      serverRegistries,
      allowUnderwater: isUnderwaterTarget || pouredWaterAt !== null,
      allowGravityAbove: isGravityBlock(block.name),
      // If we poured water above/beside obsidian to douse lava below, permit digging the guarded block!
      allowContainedAdjacentLava: pouredWaterAt !== null,
      allowDousedLavaBelow: pouredWaterAt !== null,
      unreachable: options.unreachable,
      isCancelled: options.isCancelled,
      onSubmitted: options.onSubmitted,
      markProgress: options.markProgress,
    });
    // Wait briefly for water to freeze underneath lava into obsidian BEFORE reclaiming the water bucket!
    if (pouredWaterAt) {
      await delay(350);
    }
  } finally {
    if (pouredWaterAt && !options.isCancelled()) {
      await scoopFluidSource(bot, {
        fluid: "water",
        pos: { x: pouredWaterAt.x, y: pouredWaterAt.y, z: pouredWaterAt.z },
        isCancelled: options.isCancelled,
      }).catch(() => {});
    }
  }

  // Sweep drops AFTER reclaiming poured water so water currents never push the bot/drop away!
  if (result.ok) {
    if (isUnderwaterTarget) {
      await ensureUnderwaterOxygen(bot, options.isCancelled);
    }
    await collectNearbyDrops(bot, targetPos, {
      store: options.store,
      maxRadius: 7,
      timeoutMs: 6_000,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    if (!options.isCancelled()) await syncInventoryWithServer(bot, 200);
  }
  return result;
}

/**
 * Fells a selected trunk. Any step-up blocks require a temporary passage grant.
 */
async function fellTrunk(bot: Bot, options: HarvestOptions): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const serverRegistries = options.store?.getServerItemRegistries();
  const log = options.target
    ?.trim()
    .toLowerCase()
    .replace(/^minecraft:/, "");
  if (log && !isLogBlock(log)) return { ok: false, summary: "Select a log type or the trunk position." };
  const logFilter = log ? [log] : undefined;
  const trees = scanTrunks(bot, logFilter, { maxDistance: 40, maxTrees: 6 });

  const tree = selectCluster(trees, options.pos ? floorPos(options.pos) : undefined);
  if (!tree) {
    return {
      ok: false,
      summary: options.pos
        ? "The selected tree is no longer visible at that position. Check current sources."
        : "No matching tree within 40 blocks.",
    };
  }

  let mined = 0;
  const basePos = new Vec3(tree.base.x, tree.base.y, tree.base.z);
  const tempPillars: Vec3[] = [];
  const pillarMaterial = passageMaterial(bot, readInventory(bot).totals);

  // Approach trunk base first.
  await approachBlockWithinReach(bot, basePos, {
    walkThreshold: 3.5,
    standDistance: 2.0,
    timeoutMs: 9_000,
    isCancelled: options.isCancelled,
  });

  // Sort bottom-up so reachable ground logs clear first; step up onto temporary blocks if trunk exceeds reach.
  const ordered = [...tree.positions].sort((a, b) => a.y - b.y || a.distanceTo(basePos) - b.distanceTo(basePos));

  try {
    for (const logPos of ordered) {
      if (options.isCancelled() || !bot.entity) break;
      const live = bot.blockAt(logPos);
      if (!live || live.name !== tree.block) continue;

      let dist = bot.entity.position.offset(0, 1.62, 0).distanceTo(logPos.offset(0.5, 0.5, 0.5));
      if (dist > 4.4) {
        const approached = await approachBlockWithinReach(bot, logPos, {
          walkThreshold: 3.6,
          standDistance: 2.2,
          maxReach: 4.4,
          timeoutMs: 5_000,
          isCancelled: options.isCancelled,
        });
        dist = bot.entity.position.offset(0, 1.62, 0).distanceTo(logPos.offset(0.5, 0.5, 0.5));
        if (!approached && dist > 4.4 && pillarMaterial && countInventoryItem(bot, pillarMaterial) > 0) {
          const steps = await withTerrainRole("passage", () =>
            pillarUp(bot, {
              targetStandY: Math.floor(bot.entity.position.y) + 1,
              maxSteps: 1,
              material: pillarMaterial,
              isCancelled: options.isCancelled,
              markProgress: options.markProgress,
            }),
          );
          tempPillars.push(...steps.placedCells);
          dist = bot.entity.position.offset(0, 1.62, 0).distanceTo(logPos.offset(0.5, 0.5, 0.5));
        }
      }
      if (dist > 4.6) continue;

      const fresh = bot.blockAt(logPos);
      if (!fresh || fresh.name !== tree.block) continue;
      await equipBestToolForBlock(bot, fresh, options.isCancelled, { serverRegistries });
      if (options.isCancelled() || hasImmediateTunnelCombatThreat(bot, bot.health, options.store)) break;
      const dug = await digBlockWithTimeout(
        bot,
        fresh,
        options.isCancelled,
        serverRegistries,
        false,
        options.onSubmitted,
      );
      if (dug) {
        mined++;
        options.markProgress?.();
        // Once the bottom trunk clears, step directly into basePos so upper 1x1 logs sit straight overhead!
        if (logPos.equals(basePos) && bot.entity.position.distanceTo(basePos.offset(0.5, 0, 0.5)) > 1.1) {
          await navigateToGoal(bot, new goals.GoalBlock(basePos.x, basePos.y, basePos.z), {
            timeoutMs: 3_000,
            isCancelled: options.isCancelled,
          });
        }
      }
    }
  } finally {
    if (pillarMaterial)
      await reclaimTemporaryTraversalBlocks(bot, tempPillars, {
        material: pillarMaterial,
        isCancelled: options.isCancelled,
        markProgress: options.markProgress,
      });
  }

  // Account for server Timber/TreeCapitator plugins that fell the whole trunk on the first swing.
  const clearedLogs = tree.positions.filter((p) => {
    const current = bot.blockAt(p);
    return current && current.name !== tree.block;
  }).length;

  if ((mined > 0 || clearedLogs > 0) && !options.isCancelled()) {
    await collectNearbyDrops(bot, basePos, {
      store: options.store,
      maxRadius: 9,
      timeoutMs: 12_000,
      settleFallingMs: 900,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    if (!options.isCancelled()) await syncInventoryWithServer(bot, 220);
  } else if (mined === 0 && clearedLogs === 0 && !options.isCancelled()) {
    options.unreachable.mark(basePos);
  }

  return {
    ok: mined > 0,
    summary:
      mined > 0 || clearedLogs > 0
        ? `Cut ${mined} ${tree.block}. ${clearedLogs} of ${tree.log_count} original logs are now absent.`
        : `Could not reach logs of ${tree.block} tree @(${tree.base.x},${tree.base.y},${tree.base.z}).`,
    data: {
      block: tree.block,
      mined,
      cleared_logs: clearedLogs,
      ...(mined > 0 && clearedLogs < tree.log_count && { partial: true }),
      total_logs: tree.log_count,
      footprint_width: tree.footprint_width,
      base: tree.base,
    },
  };
}
