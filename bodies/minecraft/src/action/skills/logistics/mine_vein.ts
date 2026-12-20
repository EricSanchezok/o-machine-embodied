/** Mine only the chosen resource. All access cuts use the shared excavation planner. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isAirBlock } from "../../../knowledge/blocks.js";
import {
  matchesResourceSource,
  pickaxeNameForTier,
  requiredPickaxeTierForBlock,
  resolveResourceRoutes,
} from "../../../knowledge/resources.js";
import { countInventoryItem, readCarriedItems } from "../../../observation/read/inventory.js";
import {
  scanOreVeinsCached,
  selectCluster,
  type OreVeinCluster,
} from "../../../observation/read/resources.js";
import { findNearbyDrops } from "../../../observation/read/sensors.js";
import { readSight } from "../../../observation/read/sight.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { floorPos } from "../../space_types.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import type { UnreachableBlocks } from "../../reachability.js";
import { analyzeDigSafety, digBlockWithTimeout, type BlockActionOutcome } from "../primitives/blocks.js";
import { equipBestToolForBlock } from "../primitives/loadout.js";
import { approachBlockWithinReach, collectNearbyDrops } from "../primitives/navigation.js";
import { ensureExpendableTool } from "./crafting.js";
import { excavateAndCollectDrops } from "./drop_recovery.js";
import {
  excavateToTarget,
  hasImmediateTunnelCombatThreat,
  maybePlaceMineTorch,
  type SubterraneanLightingState,
} from "./subterranean_miner.js";

interface VeinOptions {
  target?: string;
  pos?: { x: number; y: number; z: number };
  maxBlocks?: number;
  inventoryTargets?: Record<string, number>;
  store?: ObservationStore;
  unreachable: UnreachableBlocks;
  isCancelled: () => boolean;
  onSubmitted?: () => void;
  markProgress?: () => void;
}

/** Walking the exposed vein is free. Recovery beyond it uses exactly the same
 * excavation scope and pickup evidence as a direct recovery request. */
async function recoverVeinDrops(
  bot: Bot,
  vein: OreVeinCluster,
  last: Vec3,
  options: VeinOptions,
  startHealth: number,
) {
  const stop = () =>
    options.isCancelled() ||
    !bot.entity ||
    hasImmediateTunnelCombatThreat(bot, startHealth, options.store);
  if (stop()) return;
  const sweep = (center: Vec3, timeoutMs: number) =>
    collectNearbyDrops(bot, center, {
      store: options.store,
      maxRadius: 11,
      timeoutMs,
      isCancelled: stop,
      markProgress: options.markProgress,
    });
  await sweep(last, 5500);
  const center = vein.positions
    .reduce((acc, p) => acc.plus(p), new Vec3(0, 0, 0))
    .scaled(1 / vein.positions.length);
  if (
    !stop() &&
    (center.distanceTo(last) > 2.2 || vein.positions.some((pos) => pos.distanceTo(last) > 2.5))
  ) {
    await sweep(center, 3000);
  }
  const attempted = new Set<number>();
  for (let pass = 0; pass < 2 && !stop(); pass++) {
    const drop = findNearbyDrops(bot, options.store, 11).find(
      (d) =>
        !attempted.has(d.id) &&
        d.item_name &&
        matchesResourceSource(d.item_name, vein.block) &&
        vein.positions.some((pos) => d.pos.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= 3),
    );
    if (!drop) break;
    attempted.add(drop.id);
    const result = await excavateAndCollectDrops(bot, drop.pos, {
      store: options.store,
      isCancelled: stop,
      markProgress: options.markProgress,
      onSubmitted: options.onSubmitted,
    });
    if (!result.ok && !result.data?.items_gained) break;
  }
  if (!stop()) await syncInventoryWithServer(bot, 180);
}

export async function mineOreVein(bot: Bot, options: VeinOptions): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const serverRegistries = options.store?.getServerItemRegistries();
  const maxBlocks = Math.min(24, Math.max(1, options.maxBlocks ?? 12));

  let targetBlocks: string[] = [];
  if (options.pos) {
    const blk = bot.blockAt(floorPos(options.pos));
    if (
      !blk ||
      isAirBlock(blk.name) ||
      (options.target && !matchesResourceSource(options.target, blk.name))
    ) {
      return {
        ok: false,
        summary: "The requested resource is not present at that position. Check current sources.",
        disposition: "benign",
      };
    }
    targetBlocks = [blk.name];
  }
  if (targetBlocks.length === 0 && options.target) {
    const routes = resolveResourceRoutes(options.target);
    targetBlocks = [
      ...new Set([
        ...(options.target.endsWith("_ore") ? [options.target] : []),
        ...routes
          .filter((r) => r.kind === "mine_vein" || r.kind === "mine_special")
          .map((r) => r.sourceName),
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
  const selectedVein = selectCluster(veins, options.pos ? floorPos(options.pos) : undefined);
  if (!selectedVein) {
    return {
      ok: false,
      summary: `No vein matching [${targetBlocks.join(", ")}] found within 48m of loaded chunks.`,
    };
  }

  const cleared = () =>
    selectedVein.positions.filter((pos) => {
      const current = bot.blockAt(pos);
      return current && !targetBlocks.includes(current.name);
    }).length;
  const targets = Object.entries(options.inventoryTargets ?? {}).filter(([name]) =>
    targetBlocks.some((block) => matchesResourceSource(name, block)),
  );
  const startHealth = bot.health;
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
  if (paused)
    return { ok: false, summary: "Mining paused: " + paused, data: { aborted_reason: paused } };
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

  let consecutiveTunnelFailures = 0;
  let toolFailure: Awaited<ReturnType<typeof equipBestToolForBlock>> | undefined;
  const isOreVein = targetBlocks.some(
    (name) => name.endsWith("_ore") || name === "ancient_debris" || name.startsWith("raw_"),
  );
  const effectiveMaxBlocks =
    !isOreVein && options.pos && options.maxBlocks === undefined ? Math.min(6, maxBlocks) : maxBlocks;
  const anchorForSort = options.pos ? floorPos(options.pos) : null;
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
            targetPresent: () => bot.blockAt(pos)?.name === live.name,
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
            tun.abortedReason === "dig_failed" ||
            tun.abortedReason === "low_oxygen" ||
            tun.abortedReason === "cancelled" ||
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
          toolFailure = toolPick;
          tunnelAbortReason = "missing_tool_tier";
          missingToolSample = fresh.name;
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
      if (!dug) {
        tunnelAbortReason = options.isCancelled() ? "cancelled" : "dig_failed";
        break;
      }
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
  } finally {
    if (
      tunnelAbortReason !== "inventory_full" &&
      tunnelAbortReason !== "dig_failed" &&
      (minedCount || cleared())
    ) {
      await recoverVeinDrops(bot, selectedVein, lastCenter, options, startHealth);
    }
  }

  const remaining = Object.fromEntries(
    targets.map(([name, goal]) => [name, Math.max(0, goal - countInventoryItem(bot, name))]),
  );
  if (
    minedCount === 0 &&
    !options.isCancelled() &&
    ![
      "combat_or_damage",
      "inventory_goal_met",
      "inventory_full",
      "missing_tool_tier",
      "dig_failed",
      "low_oxygen",
      "target_gone",
    ].includes(tunnelAbortReason ?? "")
  ) {
    options.unreachable.mark(floorPos(selectedVein.anchor));
    if (options.pos) options.unreachable.mark(floorPos(options.pos));
  }

  const absent = cleared();
  const required = missingToolSample ? requiredPickaxeTierForBlock(missingToolSample) : "none";
  const finished =
    absent >= Math.min(selectedVein.count, effectiveMaxBlocks) ||
    tunnelAbortReason === "inventory_goal_met";
  const summary = [
    "Mined " + minedCount + " " + selectedVein.block + ".",
    absent + " of " + selectedVein.count + " original blocks are now absent.",
  ];
  if (tunnelSteps)
    summary.push("Access took " + tunnelSteps + " steps and " + tunnelBlocksDug + " cuts.");
  if (skippedHazardous) summary.push("Skipped " + skippedHazardous + " unsafe blocks.");
  if (tunnelAbortReason) summary.push(toolFailure?.reason ?? "Stopped (" + tunnelAbortReason + ").");
  if (required !== "none") summary.push("Requires " + pickaxeNameForTier(required) + " or better.");
  return {
    ok: minedCount > 0,
    summary: summary.join(" "),
    data: {
      block: selectedVein.block,
      mined: minedCount,
      ...(tunnelAbortReason === "dig_failed" && { unconfirmed: true }),
      no_longer_present: absent,
      ...(minedCount > 0 && !finished && { partial: true }),
      ...(required !== "none" && { missing_tool_tier: required }),
      ...(toolFailure?.blockedValuableTool && {
        blocked_valuable_tool: toolFailure.blockedValuableTool,
      }),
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
