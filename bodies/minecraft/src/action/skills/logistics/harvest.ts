/**
 * Tier-1 Logistics Skill (`action/skills/logistics/harvest.ts`) — Unified generalized resource
 * acquisition engine covering:
 * - Underground ore-vein mining (3D A* subterranean 1:1 staircases, auto-torch lighting,
 *   6-face lava protection, solid bridging, drop recovery, automatic expendable tool replacement),
 * - Full-tree forestry (1x1 & 2x2 giant trees with temporary step-up recovery, strict player-cabin
 *   protection),
 * - Special blocks (obsidian-over-lava water douse, gravity sand/gravel top-down mining, underwater
 *   oxygen-monitored mining),
 * - Combat & renewable mob-drop acquisition (`hunt` — 100% delegates combat to Substrate A while
 *   protecting named pets, tamed/leashed/baby animals, villagers, golems, and fenced farm pens).
 *
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

const { goals } = pathfinderPkg;

import { passageMaterial, withTerrainRole } from "../../terrain.js";
import { pillarUp, reclaimTemporaryTraversalBlocks } from "../primitives/traversal_primitives.js";
import { isAirBlock, isLogBlock } from "../../../knowledge/blocks.js";
import { isGravityBlock } from "../../../knowledge/placement.js";
import { resolveResourceRoutes } from "../../../knowledge/resources.js";
import { countInventoryItem, readInventory, readCarriedItems } from "../../../observation/read/inventory.js";
import { scanOreVeins, scanOreVeinsCached, scanWildTrees } from "../../../observation/read/resources.js";
import { findNearbyDrops } from "../../../observation/read/sensors.js";
import { readSight } from "../../../observation/read/sight.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { formatBlockKey } from "../../../shared/coords.js";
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
import { ensureExpendableTool } from "./crafting.js";
import {
  excavateAndCollectDrops,
  excavateToTarget,
  hasImmediateTunnelCombatThreat,
  maybePlaceMineTorch,
  type SubterraneanLightingState,
} from "./subterranean_miner.js";

/** Natural cave/terrain blocks safe to clear for 1x2 headroom above mined vein cells to collect trapped drops. */
const NATURAL_POCKET_CEILING_BLOCKS = new Set([
  "stone",
  "deepslate",
  "cobblestone",
  "cobbled_deepslate",
  "andesite",
  "diorite",
  "granite",
  "tuff",
  "dirt",
  "coarse_dirt",
  "grass_block",
  "netherrack",
  "blackstone",
  "basalt",
  "calcite",
  "dripstone_block",
]);

/**
 * When a mined ore vein leaves drops trapped inside a 1-block-tall floor recess beneath natural
 * stone/deepslate, clears up to 4 safe overhead rock cells right above the mined vein so the bot
 * can walk in and collect 100% of the ore drops.
 */
async function clearHeadroomForTrappedVeinDrops(
  bot: Bot,
  veinPositions: readonly Vec3[],
  options: {
    store?: ObservationStore;
    serverRegistries?: ReturnType<ObservationStore["getServerItemRegistries"]>;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<boolean> {
  if (!bot.entity || options.isCancelled()) return false;
  const remaining = findNearbyDrops(bot, options.store, 11).filter((d) =>
    veinPositions.some((vp) => d.pos.distanceTo(vp.offset(0.5, 0.5, 0.5)) <= 1.8),
  );
  if (remaining.length === 0) return false;

  // Identify mined vein cells (now air) whose ceiling (+1 Y) is solid natural cave rock.
  const headroomCells: Vec3[] = [];
  const seenKeys = new Set<string>();
  const addIfSafeCeiling = (cell: Vec3) => {
    const headPos = cell.offset(0, 1, 0);
    const key = formatBlockKey(headPos);
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    const feetBlk = bot.blockAt(cell);
    const headBlk = bot.blockAt(headPos);
    if (!feetBlk || !isAirBlock(feetBlk.name)) return;
    if (!headBlk || !NATURAL_POCKET_CEILING_BLOCKS.has(headBlk.name)) return;
    if (!analyzeDigSafety(bot, headPos).safe) return;
    headroomCells.push(headPos);
  };

  for (const vp of veinPositions) {
    // Only clear ceilings along the path to remaining trapped drops (within 2.2m of any drop).
    if (remaining.some((d) => d.pos.distanceTo(vp.offset(0.5, 0.5, 0.5)) <= 2.4)) {
      addIfSafeCeiling(vp);
    }
  }
  if (headroomCells.length === 0) return false;

  // Sort closest-to-bot first so outer alcove ceiling opens before inner ceiling!
  headroomCells.sort(
    (a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position),
  );
  let clearedAny = false;
  for (const headPos of headroomCells.slice(0, 4)) {
    if (options.isCancelled() || !bot.entity) break;
    const live = bot.blockAt(headPos);
    if (!live || !NATURAL_POCKET_CEILING_BLOCKS.has(live.name)) continue;
    if (!analyzeDigSafety(bot, headPos).safe) continue;
    const reached = await approachBlockWithinReach(bot, headPos, {
      walkThreshold: 3.5,
      standDistance: 2.2,
      timeoutMs: 4_000,
      isCancelled: options.isCancelled,
    });
    if (!reached || options.isCancelled()) continue;
    const fresh = bot.blockAt(headPos);
    if (!fresh || !NATURAL_POCKET_CEILING_BLOCKS.has(fresh.name)) continue;
    await equipBestToolForBlock(bot, fresh, options.isCancelled, {
      serverRegistries: options.serverRegistries,
    });
    const dug = await digBlockWithTimeout(bot, fresh, options.isCancelled, options.serverRegistries);
    if (dug) {
      clearedAny = true;
      options.markProgress?.();
    }
  }
  return clearedAny;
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
export async function mineSpecialOrSmartBlock(
  bot: Bot,
  options: {
    target?: string;
    pos?: { x: number; y: number; z: number };
    replant?: boolean;
    store?: ObservationStore;
    unreachable: UnreachableBlocks;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  const serverRegistries = options.store?.getServerItemRegistries();
  if (!bot.entity) return { ok: false, summary: "Not connected." };

  let targetPos = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : null;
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

  // 1. Gravity column resolution: walk up to the top block of the contiguous gravity column.
  if (isGravityBlock(block.name)) {
    let topPos = targetPos.clone();
    for (let dy = 1; dy <= 16; dy++) {
      const above = bot.blockAt(targetPos.offset(0, dy, 0));
      if (above && isGravityBlock(above.name)) {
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

function inferRequiredPickaxeTier(blockName: string): string | null {
  if (blockName === "obsidian" || blockName === "crying_obsidian" || blockName === "ancient_debris") {
    return "diamond";
  }
  if (
    blockName.includes("diamond_ore") ||
    blockName.includes("gold_ore") ||
    blockName.includes("emerald_ore") ||
    blockName.includes("redstone_ore")
  ) {
    return "iron";
  }
  if (
    blockName.includes("iron_ore") ||
    blockName.includes("copper_ore") ||
    blockName.includes("lapis_ore")
  ) {
    return "stone";
  }
  if (blockName.endsWith("_ore")) return "wood";
  return resolveResourceRoutes(blockName)[0]?.special?.requiredPickaxeTier ?? null;
}

/**
 * Mines an entire connected ore vein (up to `maxBlocks`, default 12) with Baritone-grade 3D A*
 * subterranean staircases, proactive lighting, 6-face lava guards, backup pickaxe crafting, and loot sweep.
 */
export async function mineOreVein(
  bot: Bot,
  options: {
    target?: string;
    pos?: { x: number; y: number; z: number };
    maxBlocks?: number;
    inventoryTargets?: Record<string, number>;
    store?: ObservationStore;
    unreachable: UnreachableBlocks;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const serverRegistries = options.store?.getServerItemRegistries();
  const maxBlocks = Math.min(24, Math.max(1, options.maxBlocks ?? 12));

  let targetBlocks: string[] = [];
  if (options.pos) {
    const blk = bot.blockAt(
      new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z)),
    );
    if (blk && !isAirBlock(blk.name)) targetBlocks = [blk.name];
  }
  if (targetBlocks.length === 0 && options.target) {
    const routes = resolveResourceRoutes(options.target);
    targetBlocks = [
      ...new Set([
        ...(options.target.endsWith("_ore") ? [options.target] : []),
        ...routes.filter((r) => r.kind === "mine_vein" || r.kind === "mine_special").map((r) => r.sourceName),
      ]),
    ];
    if (targetBlocks.length === 0) targetBlocks = [options.target];
  }
  if (targetBlocks.length === 0) {
    return { ok: false, summary: "mine(mode='vein') requires 'target' (ore/item name) or 'pos'." };
  }

  const veins = scanOreVeinsCached(bot, options.store, targetBlocks, {
    maxDistance: 48,
    maxVeins: 6,
  });
  let selectedVein = veins[0] ?? null;
  if (options.pos && veins.length > 0) {
    const exactKey = formatBlockKey(
      new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z)),
    );
    selectedVein = veins.find((v) => v.positions.some((p) => formatBlockKey(p) === exactKey)) ?? null;
  }
  if (!selectedVein) {
    return {
      ok: false,
      summary: `No vein matching [${targetBlocks.join(", ")}] found within 48m of loaded chunks.`,
    };
  }

  const targets = Object.entries(options.inventoryTargets ?? {}).filter(
    ([name]) =>
      targetBlocks.includes(name) ||
      resolveResourceRoutes(name).some((route) => targetBlocks.includes(route.sourceName)),
  );
  const startHealth = bot.health;
  const startedAt = Date.now();
  const pauseReason = () => {
    if (hasImmediateTunnelCombatThreat(bot, startHealth, options.store)) return "combat_or_damage";
    if (targets.length && targets.every(([name, goal]) => countInventoryItem(bot, name) >= goal))
      return "inventory_goal_met";
    const stacks = readCarriedItems(bot);
    if (
      stacks.length >= 36 &&
      !stacks.some((it) => targets.some(([name]) => name === it.name) && it.count < it.stackSize)
    )
      return "inventory_full";
  };
  const paused = pauseReason();
  if (paused) return { ok: false, summary: "Mining paused: " + paused, data: { aborted_reason: paused } };
  let minedCount = 0;
  let skippedHazardous = 0;
  let torchesPlaced = 0;
  let tunnelSteps = 0;
  let tunnelBlocksDug = 0;
  let bridgesPlaced = 0;
  let replans = 0;
  let sinceLastSweep = 0;
  let lastCenter = selectedVein.positions[0]!;
  let tunnelAbortReason: string | undefined;
  let missingToolSample: string | undefined;
  const lightingState: SubterraneanLightingState = { blocksSinceLastTorch: 0 };
  const targetBlockSet = new Set(targetBlocks);
  const veinCentroid = selectedVein.positions
    .reduce((acc, p) => acc.plus(p), new Vec3(0, 0, 0))
    .scaled(1 / Math.max(1, selectedVein.positions.length));

  // Light up a dark starting chamber immediately before mining/tunneling.
  if (await maybePlaceMineTorch(bot, lightingState, options.isCancelled, options.markProgress)) {
    torchesPlaced++;
  }

  let consecutiveTunnelFailures = 0;
  let earlyReturn: BlockActionOutcome | null = null;
  const isOreVein = targetBlocks.some(
    (name) => name.endsWith("_ore") || name === "ancient_debris" || name.startsWith("raw_"),
  );
  const effectiveMaxBlocks =
    !isOreVein && options.pos && options.maxBlocks === undefined
      ? Math.min(6, maxBlocks)
      : maxBlocks;
  const anchorForSort = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : null;
  const orderedPositions = anchorForSort
    ? [...selectedVein.positions].sort(
        (a, b) => a.distanceTo(anchorForSort) - b.distanceTo(anchorForSort),
      )
    : selectedVein.positions;

  try {
    for (const pos of orderedPositions.slice(0, effectiveMaxBlocks)) {
      if (options.isCancelled() || !bot.entity) break;
      const pause = pauseReason();
      if (pause) {
        tunnelAbortReason = pause;
        break;
      }
      const live = bot.blockAt(pos);
      if (!live || !targetBlocks.includes(live.name)) continue;

      const safety = analyzeDigSafety(bot, pos);
      if (!safety.safe) {
        skippedHazardous++;
        continue;
      }

      // For exposed same-level ore, quick-approach directly; for buried or multi-strata ore,
      // invoke the 3D subterranean A* planner immediately so it carves a direct 1:1 ramp instead
      // of walking overhead on the surface first.
      const targetCenter = pos.offset(0.5, 0.5, 0.5);
      const hasDirectReachAndLos = () =>
        Boolean(
          bot.entity &&
            bot.entity.position.offset(0, 1.62, 0).distanceTo(targetCenter) <= 4.3 &&
            readSight(bot, targetCenter, true).collision_blocked !== true,
        );
      const dyToTarget = Math.abs(pos.y - bot.entity.position.y);
      if (!hasDirectReachAndLos() && selectedVein.exposed && dyToTarget <= 3.0) {
        await approachBlockWithinReach(bot, pos, {
          walkThreshold: 3.4,
          standDistance: 2.0,
          maxReach: 4.3,
          timeoutMs: 3_500,
          isCancelled: options.isCancelled,
        });
      }
      if (!hasDirectReachAndLos()) {
        const tun = await excavateToTarget(
          bot,
          { kind: "reach_block", targetPos: pos, maxReach: 3.8 },
          {
            store: options.store,
            bonusOreBlocks: targetBlockSet,
            maxSteps: 64,
            lightingState,
            isCancelled: options.isCancelled,
            markProgress: options.markProgress,
            onSubmitted: options.onSubmitted,
          },
        );
        tunnelSteps += tun.stepsExecuted;
        tunnelBlocksDug += tun.blocksDug;
        torchesPlaced += tun.torchesPlaced;
        bridgesPlaced += tun.bridgesPlaced;
        replans += tun.replans;
        if (!tun.reached) {
          tunnelAbortReason = tun.abortedReason;
          missingToolSample = tun.missingToolSampleBlock;
          if (
            tun.abortedReason === "combat_or_damage" ||
            tun.abortedReason === "missing_tool_tier" ||
            tun.abortedReason === "blocked_by_protected_block"
          ) {
            break;
          }
          if (tun.abortedReason === "blocked_by_lava") skippedHazardous++;
          consecutiveTunnelFailures++;
          // Prevent 12x repeated 3D A* event-loop stalls on an unreachable/sealed vein.
          if (consecutiveTunnelFailures >= 2) break;
          continue;
        }
        consecutiveTunnelFailures = 0;
      }

      // Light a dark chamber only BEFORE swinging at the first ore block of a vein (never swap
      // the pickaxe out for a torch mid-vein while server-side Veinminer chain-breaks are active!).
      if (
        minedCount === 0 &&
        (await maybePlaceMineTorch(bot, lightingState, options.isCancelled, options.markProgress))
      ) {
        torchesPlaced++;
      }

      const fresh = bot.blockAt(pos);
      if (!fresh || !targetBlocks.includes(fresh.name)) continue;
      const liveSafety = analyzeDigSafety(bot, pos);
      if (!liveSafety.safe) {
        skippedHazardous++;
        continue;
      }

      let toolPick = await equipBestToolForBlock(bot, fresh, options.isCancelled, { serverRegistries });
      const lowExpendableOrePick =
        toolPick.ok &&
        toolPick.durability &&
        toolPick.durability.remaining <= 10 &&
        (toolPick.itemName === "stone_pickaxe" || toolPick.itemName === "wooden_pickaxe");
      if (!toolPick.ok || lowExpendableOrePick) {
        // Proactively craft a backup stone pickaxe before swinging so a fragile pick never shatters mid-vein.
        const crafted = await ensureExpendableTool(bot, "pickaxe", {
          isCancelled: options.isCancelled,
          markProgress: options.markProgress,
        });
        if (crafted) {
          toolPick = await equipBestToolForBlock(bot, fresh, options.isCancelled, { serverRegistries });
        }
        if (!toolPick.ok) {
          const requiredTier = inferRequiredPickaxeTier(fresh.name);
          earlyReturn = {
            ok: minedCount > 0,
            summary:
              minedCount > 0
                ? `Mined ${minedCount} ${selectedVein.block} before stopping: ${toolPick.reason}`
                : `${toolPick.reason}${requiredTier ? ` (requires ${requiredTier}_pickaxe or better)` : ""}`,
            data: {
              block: selectedVein.block,
              mined: minedCount,
              skipped_hazardous: skippedHazardous,
              torches_placed: torchesPlaced,
              ...(requiredTier ? { missing_tool_tier: requiredTier } : {}),
              ...(toolPick.blockedValuableTool
                ? { blocked_valuable_tool: toolPick.blockedValuableTool }
                : {}),
            },
          };
          break;
        }
      }

      const beforeDig = pauseReason();
      if (beforeDig) {
        tunnelAbortReason = beforeDig;
        break;
      }
      const dug = await digBlockWithTimeout(
        bot,
        fresh,
        options.isCancelled,
        serverRegistries,
        false,
        options.onSubmitted,
      );
      if (dug) {
        minedCount++;
        sinceLastSweep++;
        lastCenter = pos;
        options.markProgress?.();
        // Keep the pickaxe briefly equipped for server-side Veinminer ore chains; avoid wasted waits on plain strata.
        await delay(isOreVein ? 100 : 30);
        // Incremental loot sweep every 6 mined blocks so drops stay collected without frequent pauses.
        if (
          targets.some(([name, goal]) => goal - countInventoryItem(bot, name) <= sinceLastSweep) ||
          sinceLastSweep >= 6 ||
          findNearbyDrops(bot, options.store, 7).length >= 5
        ) {
          await collectNearbyDrops(bot, pos, {
            store: options.store,
            maxRadius: 7,
            timeoutMs: 2_400,
            isCancelled: options.isCancelled,
            markProgress: options.markProgress,
          });
          sinceLastSweep = 0;
        }
      }
    }
  } finally {
    const clearedSoFar = selectedVein.positions.filter((p) => {
      const block = bot.blockAt(p);
      return block && !targetBlocks.includes(block.name);
    }).length;
    if (
      (minedCount > 0 || clearedSoFar > 0) &&
      !options.isCancelled() &&
      bot.entity &&
      !hasImmediateTunnelCombatThreat(bot, startHealth, options.store) &&
      tunnelAbortReason !== "inventory_full"
    ) {
      await collectNearbyDrops(bot, lastCenter, {
        store: options.store,
        maxRadius: 11,
        timeoutMs: 5_500,
        isCancelled: options.isCancelled,
        markProgress: options.markProgress,
      });
      const anchorVec = new Vec3(
        selectedVein.anchor.x,
        selectedVein.anchor.y,
        selectedVein.anchor.z,
      );
      if (
        (veinCentroid.distanceTo(lastCenter) > 2.2 || anchorVec.distanceTo(lastCenter) > 2.5) &&
        !options.isCancelled()
      ) {
        await collectNearbyDrops(bot, veinCentroid, {
          store: options.store,
          maxRadius: 10,
          timeoutMs: 3_000,
          isCancelled: options.isCancelled,
          markProgress: options.markProgress,
        });
      }
      // If drops still remain trapped in a 1-block-tall pocket or behind rock, clear headroom
      // and tunnel directly to any remaining trapped ore drop so loot recovery stays thorough.
      if (!options.isCancelled()) {
        const opened = await clearHeadroomForTrappedVeinDrops(bot, selectedVein.positions, {
          store: options.store,
          serverRegistries,
          isCancelled: options.isCancelled,
          markProgress: options.markProgress,
        });
        if (opened && !options.isCancelled()) {
          await collectNearbyDrops(bot, lastCenter, {
            store: options.store,
            maxRadius: 11,
            timeoutMs: 3_500,
            isCancelled: options.isCancelled,
            markProgress: options.markProgress,
          });
        }
        for (let recoverPass = 0; recoverPass < 2 && !options.isCancelled(); recoverPass++) {
          const stillTrapped = findNearbyDrops(bot, options.store, 11).find((d) =>
            selectedVein.positions.some((vp) => d.pos.distanceTo(vp.offset(0.5, 0.5, 0.5)) <= 3.0),
          );
          if (!stillTrapped) break;
          const rec = await excavateAndCollectDrops(bot, stillTrapped.pos, {
            store: options.store,
            isCancelled: options.isCancelled,
            markProgress: options.markProgress,
            onSubmitted: options.onSubmitted,
          });
          if (!rec.ok && ((rec.data as { items_gained?: number } | undefined)?.items_gained ?? 0) === 0) {
            break;
          }
        }
      }
      if (!options.isCancelled()) await syncInventoryWithServer(bot, 180);
    }
  }

  const received: Record<string, number> = {};
  for (const fact of options.store?.recentCollects ?? []) {
    if (fact.at_ms < startedAt || fact.collector_id !== bot.entity?.id || fact.outgoing || !fact.item_name)
      continue;
    received[fact.item_name] = (received[fact.item_name] ?? 0) + fact.count;
  }
  const remaining = Object.fromEntries(
    targets.map(([name, goal]) => [name, Math.max(0, goal - countInventoryItem(bot, name))]),
  );
  if (earlyReturn) return { ...earlyReturn, data: { ...earlyReturn.data, received, remaining } };

  const clearedOre = selectedVein.positions.filter((p) => {
    const block = bot.blockAt(p);
    return block && !targetBlocks.includes(block.name);
  }).length;
  const effectiveMined = minedCount;

  // Mark buried / completely unreachable veins in UnreachableBlocks (unless yielded to combat!).
  if (
    effectiveMined === 0 &&
    !options.isCancelled() &&
    !["combat_or_damage", "inventory_goal_met", "inventory_full", "missing_tool_tier"].includes(
      tunnelAbortReason ?? "",
    )
  ) {
    options.unreachable.mark(
      new Vec3(selectedVein.anchor.x, selectedVein.anchor.y, selectedVein.anchor.z),
    );
    if (options.pos) {
      options.unreachable.mark(
        new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z)),
      );
    }
  }

  return {
    ok: effectiveMined > 0,
    summary:
      effectiveMined > 0
        ? `Mined ${effectiveMined}/${selectedVein.count} ${selectedVein.block} from vein @(${selectedVein.anchor.x},${selectedVein.anchor.y},${selectedVein.anchor.z})${tunnelSteps > 0 ? ` via ${tunnelSteps}-step 3D tunnel (${tunnelBlocksDug} rock dug${bridgesPlaced > 0 ? `, ${bridgesPlaced} bridge(s)` : ""})` : ""}${skippedHazardous > 0 ? ` (${skippedHazardous} lava/hazard face(s) safely skipped)` : ""}${torchesPlaced > 0 ? `, placed ${torchesPlaced} torch(es)` : ""}.`
        : tunnelAbortReason === "combat_or_damage"
          ? `Paused tunneling toward ${selectedVein.block} vein to handle nearby combat threat.`
          : tunnelAbortReason === "missing_tool_tier"
            ? `Cannot tunnel/harvest ${missingToolSample ?? selectedVein.block} with current pickaxe tier; upgrade pickaxe first.`
            : `Could not safely tunnel to ${selectedVein.block} vein (${tunnelAbortReason ?? `${skippedHazardous} hazard-blocked`}).`,
    data: {
      block: selectedVein.block,
      mined: effectiveMined,
      no_longer_present: clearedOre,
      received,
      remaining,
      vein_size: selectedVein.count,
      tunnel_steps: tunnelSteps,
      tunnel_blocks_dug: tunnelBlocksDug,
      bridges_placed: bridgesPlaced,
      replans,
      skipped_hazardous: skippedHazardous,
      torches_placed: torchesPlaced,
      ...(tunnelAbortReason ? { aborted_reason: tunnelAbortReason } : {}),
      ...(missingToolSample ? { missing_tool_sample: missingToolSample } : {}),
    },
  };
}

/**
 * Fells a full wild tree (both 1x1 and 2x2 giant trees like spruce/dark oak/jungle), strictly
 * refusing to touch any log adjacent to a player cabin, clearing upper logs cleanly via reach or
 * temporary step-up blocks that are reclaimed afterwards.
 */
export async function chopWildTree(
  bot: Bot,
  options: {
    target?: string;
    pos?: { x: number; y: number; z: number };
    store?: ObservationStore;
    unreachable: UnreachableBlocks;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const serverRegistries = options.store?.getServerItemRegistries();
  const logFilter = options.target && isLogBlock(options.target) ? [options.target] : undefined;
  const trees = scanWildTrees(bot, logFilter, { maxDistance: 40, maxTrees: 6 });

  let tree = trees[0] ?? null;
  if (options.pos && trees.length > 0) {
    const exactKey = formatBlockKey(
      new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z)),
    );
    tree = trees.find((t) => t.positions.some((p) => formatBlockKey(p) === exactKey)) ?? tree;
  }
  if (!tree) {
    return {
      ok: false,
      summary: `No wild standalone tree${logFilter ? ` (${logFilter[0]})` : ""} found within 40m (player structures are protected).`,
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
  const clearedLogs = tree.positions.filter((p) => bot.blockAt(p)?.name !== tree.block).length;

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
    ok: mined > 0 || clearedLogs > 0,
    summary:
      mined > 0 || clearedLogs > 0
        ? `Felled ${clearedLogs}/${tree.log_count} ${tree.block} (${mined} swing(s), ${tree.footprint_width}x${tree.footprint_width} wild tree @(${tree.base.x},${tree.base.y},${tree.base.z})).`
        : `Could not reach logs of ${tree.block} tree @(${tree.base.x},${tree.base.y},${tree.base.z}).`,
    data: {
      block: tree.block,
      mined,
      cleared_logs: clearedLogs,
      total_logs: tree.log_count,
      footprint_width: tree.footprint_width,
      base: tree.base,
    },
  };
}
