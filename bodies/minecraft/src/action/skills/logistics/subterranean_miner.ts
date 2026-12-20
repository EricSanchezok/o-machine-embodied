/**
 * Tier-1 Logistics Skill (`action/skills/logistics/subterranean_miner.ts`) — Interruptible
 * Baritone-grade 3D subterranean excavation & mining motor.
 *
 * Responsibility: Execute 3D A* subterranean plans (`planSubterraneanPath`) combining 1:1
 * three-block-headroom staircases, horizontal drifts, climbable shaft reuse, solid-block bridging
 * over ravines/lava pools, gravity-column collapse clearing, proactive underground lighting,
 * mid-tunnel emergency yield + lava-plug replanning, automatic expendable pickaxe crafting,
 * sealed-cavity trapped-drop recovery (`excavateAndCollectDrops`), and upward staircase return
 * to surface (`excavateToSurface`).
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or build S1 menus.
 */
import { protectedCellsFor, reportImpact } from "../../removal.js";

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { hasMiningSupply, mayExcavate, passageMaterial, withTerrainRole } from "../../terrain.js";
import { isAirBlock } from "../../../knowledge/blocks.js";
import { FALLING_GRAVITY_BLOCKS, SOLID_BRIDGE_MATERIALS } from "../../../knowledge/mobility.js";
import { countInventoryItem, readInventory } from "../../../observation/read/inventory.js";
import { readBreathing } from "../../../observation/read/self.js";
import { findNearbyDrops } from "../../../observation/read/sensors.js";
import { readSight } from "../../../observation/read/sight.js";
import {
  planSubterraneanPath,
  type SubterraneanGoal,
  type SubterraneanPlan,
} from "../../../observation/read/subterranean_planner.js";
import { findNearestHostiles } from "../../../observation/read/threats.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import { aimImmediate } from "../../kinematics.js";
import {
  analyzeDigSafety,
  digBlockWithTimeout,
  placeBlockAtPosition,
  type BlockActionOutcome,
} from "../primitives/blocks.js";
import { equipBestToolForBlock } from "../primitives/loadout.js";
import {
  approachBlockWithinReach,
  collectNearbyDrops,
  navigateToGoal,
} from "../primitives/navigation.js";
import { ensureExpendableTool } from "./crafting.js";

const { goals } = pathfinderPkg;

export interface SubterraneanLightingState {
  blocksSinceLastTorch: number;
  lastTorchPos?: Vec3;
}

export interface SubterraneanExcavationResult {
  reached: boolean;
  stepsExecuted: number;
  blocksDug: number;
  torchesPlaced: number;
  bridgesPlaced: number;
  replans: number;
  abortedReason?:
    | "cancelled"
    | "combat_or_damage"
    | "low_oxygen"
    | "blocked_by_lava"
    | "blocked_by_protected_block"
    | "missing_tool_tier"
    | "no_path"
    | "dig_failed";
  missingToolSampleBlock?: string;
}

export interface SubterraneanExcavationOptions {
  store?: ObservationStore;
  protectedCells?: ReadonlySet<string>;
  bonusOreBlocks?: ReadonlySet<string>;
  maxSteps?: number;
  maxReplans?: number;
  lightingState?: SubterraneanLightingState;
  isCancelled: () => boolean;
  markProgress?: () => void;
  onSubmitted?: () => void;
}

function countSolidBridgeBlocks(bot: Bot): number {
  const { totals } = readInventory(bot);
  const material = passageMaterial(bot, totals);
  return material && SOLID_BRIDGE_MATERIALS.includes(material) ? (totals[material] ?? 0) : 0;
}

/**
 * Proactive subterranean lighting: places a torch on dry solid floor under feet whenever
 * underground (`skyLight < 6`) and either `blockLight <= 3` or `blocksSinceLastTorch >= 6`.
 */
export async function maybePlaceMineTorch(
  bot: Bot,
  lightingState: SubterraneanLightingState,
  isCancelled: () => boolean,
  markProgress?: () => void,
): Promise<boolean> {
  if (!bot.entity || isCancelled()) return false;
  if (!hasMiningSupply(bot, "torch")) return false;
  const feet = bot.entity.position.floored();
  const feetBlk = bot.blockAt(feet);
  const floor = bot.blockAt(feet.offset(0, -1, 0));
  if (!feetBlk || !floor || !isAirBlock(feetBlk.name) || floor.boundingBox !== "block") {
    return false;
  }
  const skyLight = typeof feetBlk.skyLight === "number" ? feetBlk.skyLight : 0;
  const blockLight = typeof feetBlk.light === "number" ? feetBlk.light : 15;
  if (skyLight >= 6) return false;
  // Never spam mining torches on the open surface at night when no solid ceiling sits overhead.
  let hasOverheadCeiling = false;
  for (let dy = 2; dy <= 16; dy++) {
    const above = bot.blockAt(feet.offset(0, dy, 0));
    if (above && above.boundingBox === "block") {
      hasOverheadCeiling = true;
      break;
    }
  }
  if (!hasOverheadCeiling) return false;
  // Prevent clustering torches 1 block apart when Paper 1.21.4 light updates lag by a tick.
  if (lightingState.lastTorchPos && feet.distanceTo(lightingState.lastTorchPos) < 5.0) {
    return false;
  }
  if (blockLight > 3 && lightingState.blocksSinceLastTorch < 6) return false;

  const placed = await withTerrainRole("lighting", () =>
    placeBlockAtPosition(bot, feet, "torch", isCancelled, undefined, {}, markProgress, "torch"),
  );
  if (placed) {
    lightingState.blocksSinceLastTorch = 0;
    lightingState.lastTorchPos = feet.clone();
  }
  return placed;
}

/**
 * Safely collapses and clears an overhead sand/gravel column at `cell` while standing clear so
 * falling gravity blocks can never suffocate or deadlock the miner.
 */
async function clearGravityColumnAtCell(
  bot: Bot,
  cell: Vec3,
  options: {
    serverRegistries?: ReturnType<ObservationStore["getServerItemRegistries"]>;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<number> {
  let cleared = 0;
  for (let i = 0; i < 12; i++) {
    if (options.isCancelled() || !bot.entity) break;
    await delay(230);
    if (options.isCancelled() || !bot.entity) break;
    const fallen = bot.blockAt(cell);
    if (!fallen || isAirBlock(fallen.name) || fallen.boundingBox !== "block") break;
    if (!FALLING_GRAVITY_BLOCKS.has(fallen.name)) break;
    const toolPick = await equipBestToolForBlock(bot, fallen, options.isCancelled, {
      serverRegistries: options.serverRegistries,
    });
    if (!toolPick.ok) break;
    const dug = await digBlockWithTimeout(
      bot,
      fallen,
      options.isCancelled,
      options.serverRegistries,
      true,
    );
    if (!dug) break;
    cleared++;
    options.markProgress?.();
  }
  return cleared;
}

/** Attempts to seal an unexpected newly-exposed lava block beside `cell` with a solid block. */
async function tryPlugAdjacentLavaLeak(
  bot: Bot,
  cell: Vec3,
  isCancelled: () => boolean,
  markProgress?: () => void,
): Promise<boolean> {
  if (!bot.entity || isCancelled()) return false;
  const mat = SOLID_BRIDGE_MATERIALS.find((name) => hasMiningSupply(bot, name));
  if (!mat) return false;
  for (const [dx, dy, dz] of [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
    [0, 1, 0],
  ] as const) {
    const nb = cell.offset(dx, dy, dz);
    const blk = bot.blockAt(nb);
    if (blk?.name === "lava" && bot.entity.position.distanceTo(nb.offset(0.5, 0.5, 0.5)) <= 4.5) {
      const placed = await withTerrainRole("seal", () =>
        placeBlockAtPosition(bot, nb, mat, isCancelled, undefined, {}, markProgress),
      );
      if (placed) return true;
    }
  }
  return false;
}

/**
 * Checks whether an urgent combat threat or incoming damage should preempt tunneling immediately
 * so System-1 combat/evasion handles it cleanly instead of digging blindly under fire.
 */
export function hasImmediateTunnelCombatThreat(
  bot: Bot,
  startHealth: number,
  store?: ObservationStore,
): boolean {
  if (!bot.entity) return false;
  if ((bot.health ?? 20) < startHealth - 1.5) return true;
  const nearby = findNearestHostiles(bot, 8, store);
  return nearby.some(
    (h) =>
      !h.is_neutral ||
      h.is_provoked
        ? h.distance <= 6.5 && (h.has_los || h.distance <= 3.5 || h.is_swelling)
        : false,
  );
}

/**
 * Moves smoothly onto an adjacent excavated step `standPos`, combining `navigateToGoal` with a
 * fast kinematic step fallback so newly-dug cells never stall on stale pathfinder chunk cache.
 */
async function stepOntoCell(
  bot: Bot,
  standPos: Vec3,
  moveKind: SubterraneanPlan["steps"][number]["moveKind"],
  isCancelled: () => boolean,
): Promise<boolean> {
  if (!bot.entity || isCancelled()) return false;
  const targetCenter = standPos.offset(0.5, 0.0, 0.5);
  const atTarget = (requireGrounded = false) =>
    Boolean(
      bot.entity &&
        Math.hypot(bot.entity.position.x - targetCenter.x, bot.entity.position.z - targetCenter.z) <=
          (requireGrounded ? 0.48 : 0.62) &&
        Math.abs(bot.entity.position.y - standPos.y) <= (requireGrounded ? 0.35 : 0.65) &&
        (!requireGrounded || bot.entity.onGround),
    );
  if (atTarget(moveKind !== "climb")) return true;

  if (moveKind === "climb") {
    const goingUp = standPos.y > bot.entity.position.y;
    const deadline = Date.now() + 1_600;
    try {
      while (!isCancelled() && bot.entity && Date.now() < deadline && !atTarget()) {
        await aimImmediate(bot, standPos.offset(0.5, 0.8, 0.5));
        bot.setControlState("forward", true);
        bot.setControlState("jump", goingUp);
        bot.setControlState("sneak", !goingUp);
        await delay(70);
      }
    } finally {
      try {
        bot.setControlState("forward", false);
        bot.setControlState("jump", false);
        bot.setControlState("sneak", false);
      } catch {
        // Ignore disconnect errors.
      }
    }
    return atTarget();
  }

  // Fast direct kinematic walk for adjacent 1-block freshly dug steps (zero pathfinder lag!).
  const here = bot.entity.position.floored();
  const manhattanXZ = Math.abs(standPos.x - here.x) + Math.abs(standPos.z - here.z);
  const dy = standPos.y - here.y;
  if (manhattanXZ === 1 && dy >= -2 && dy <= 1) {
    const needJump = dy === 1;
    const deadline = Date.now() + 1_100;
    try {
      while (!isCancelled() && bot.entity && Date.now() < deadline && !atTarget(true)) {
        await aimImmediate(bot, standPos.offset(0.5, needJump ? 0.85 : 0.6, 0.5));
        const horizDist = Math.hypot(
          bot.entity.position.x - targetCenter.x,
          bot.entity.position.z - targetCenter.z,
        );
        const reachedHoriz = horizDist <= 0.4;
        bot.setControlState("forward", !reachedHoriz || (needJump && bot.entity.position.y < standPos.y - 0.1));
        bot.setControlState("jump", needJump && bot.entity.position.y < standPos.y - 0.05);
        await delay(45);
      }
    } finally {
      try {
        bot.setControlState("forward", false);
        bot.setControlState("jump", false);
      } catch {
        // Ignore disconnect errors.
      }
    }
    // Brief settle wait so the bot never begins digging while airborne on a stair edge.
    const settleUntil = Date.now() + 160;
    while (!isCancelled() && bot.entity && !bot.entity.onGround && Date.now() < settleUntil) {
      await delay(35);
    }
    if (atTarget(true) || atTarget(false)) return true;
  }

  // Fallback to door-aware pathfinder if direct step was nudged off-center.
  const moved = await navigateToGoal(
    bot,
    new goals.GoalBlock(standPos.x, standPos.y, standPos.z),
    { timeoutMs: 2_800, isCancelled },
  );
  return moved || atTarget();
}

/**
 * Executes a full 3D Baritone-grade subterranean excavation to satisfy `goal` (`reach_block`,
 * `reach_cell`, `reach_surface`, or `reach_y`), with live safety checks, lava-plug replanning,
 * overhead gravel collapse, solid-block bridging, proactive torching, and auto pickaxe crafting.
 */
export async function excavateToTarget(
  bot: Bot,
  goal: SubterraneanGoal,
  options: SubterraneanExcavationOptions,
): Promise<SubterraneanExcavationResult> {
  return withTerrainRole("access", () => excavateRoute(bot, goal, options));
}

async function excavateRoute(
  bot: Bot,
  goal: SubterraneanGoal,
  options: SubterraneanExcavationOptions,
): Promise<SubterraneanExcavationResult> {
  if (!bot.entity) {
    return {
      reached: false,
      stepsExecuted: 0,
      blocksDug: 0,
      torchesPlaced: 0,
      bridgesPlaced: 0,
      replans: 0,
      abortedReason: "cancelled",
    };
  }

  const serverRegistries = options.store?.getServerItemRegistries();
  const lightingState = options.lightingState ?? { blocksSinceLastTorch: 0 };
  const maxReplans = Math.max(0, options.maxReplans ?? 3);
  const startHealth = bot.health ?? 20;
  let stepsExecuted = 0;
  let blocksDug = 0;
  let torchesPlaced = 0;
  let bridgesPlaced = 0;
  let replans = 0;
  const dynamicProtected = new Set<string>(options.protectedCells ?? []);
  for (const cell of protectedCellsFor(bot) ?? []) dynamicProtected.add(cell);

  // Light dark starting spot immediately.
  if (await maybePlaceMineTorch(bot, lightingState, options.isCancelled, options.markProgress)) {
    torchesPlaced++;
  }

  for (let attempt = 0; attempt <= maxReplans; attempt++) {
    if (options.isCancelled() || !bot.entity) {
      return {
        reached: false,
        stepsExecuted,
        blocksDug,
        torchesPlaced,
        bridgesPlaced,
        replans,
        abortedReason: "cancelled",
      };
    }
    if (hasImmediateTunnelCombatThreat(bot, startHealth, options.store)) {
      return {
        reached: false,
        stepsExecuted,
        blocksDug,
        torchesPlaced,
        bridgesPlaced,
        replans,
        abortedReason: "combat_or_damage",
      };
    }

    const plan = planSubterraneanPath(bot, bot.entity.position, goal, {
      bridgeBlocksAvailable: countSolidBridgeBlocks(bot),
      mayExcavate: (pos, name) => mayExcavate(bot, pos, name),
      maxBridges: 6,
      protectedCells: dynamicProtected,
      bonusOreBlocks: options.bonusOreBlocks,
      maxSteps: options.maxSteps ?? 64,
    });

    if (!plan.reachable) {
      if (plan.impact) reportImpact(bot, plan.impact);
      return {
        reached: false,
        stepsExecuted,
        blocksDug,
        torchesPlaced,
        bridgesPlaced,
        replans,
        abortedReason:
          plan.blockedReason === "blocked_by_lava"
            ? "blocked_by_lava"
            : plan.blockedReason === "blocked_by_protected_block"
              ? "blocked_by_protected_block"
              : plan.blockedReason === "missing_tool_tier"
                ? "missing_tool_tier"
                : "no_path",
        missingToolSampleBlock: plan.missingToolSampleBlock,
      };
    }

    if (plan.steps.length === 0) {
      return {
        reached: true,
        stepsExecuted,
        blocksDug,
        torchesPlaced,
        bridgesPlaced,
        replans,
      };
    }

    let needReplan = false;
    for (const step of plan.steps) {
      if (options.isCancelled() || !bot.entity) {
        return {
          reached: false,
          stepsExecuted,
          blocksDug,
          torchesPlaced,
          bridgesPlaced,
          replans,
          abortedReason: "cancelled",
        };
      }
      if (hasImmediateTunnelCombatThreat(bot, startHealth, options.store)) {
        return {
          reached: false,
          stepsExecuted,
          blocksDug,
          torchesPlaced,
          bridgesPlaced,
          replans,
          abortedReason: "combat_or_damage",
        };
      }
      const breathing = options.store ? readBreathing(bot, options.store) : null;
      const isSubmerged = breathing
        ? breathing.isSubmerged === true
        : bot.blockAt(bot.entity.position.offset(0, 1.62, 0))?.name === "water";
      const oxygenNow = breathing ? breathing.oxygen : bot.oxygenLevel;
      if (isSubmerged && typeof oxygenNow === "number" && oxygenNow <= 8) {
        return {
          reached: false,
          stepsExecuted,
          blocksDug,
          torchesPlaced,
          bridgesPlaced,
          replans,
          abortedReason: "low_oxygen",
        };
      }

      // 1. Dig every solid cell in this step (top-down order as planned by A*).
      for (const cell of step.digCells) {
        if (options.isCancelled() || !bot.entity) break;
        const live = bot.blockAt(cell);
        if (!live || isAirBlock(live.name) || live.boundingBox !== "block") continue;

        const safety = analyzeDigSafety(bot, cell, {
          allowUnderwater: step.hasAdjacentWater,
          allowGravityAbove: true,
        });
        if (!safety.safe) {
          if (
            safety.hazard === "lava_above" ||
            safety.hazard === "lava_side" ||
            safety.hazard === "lava_below" ||
            safety.hazard === "underfoot_hazard"
          ) {
            await tryPlugAdjacentLavaLeak(bot, cell, options.isCancelled, options.markProgress);
            dynamicProtected.add(`${cell.x},${cell.y},${cell.z}`);
            needReplan = true;
            break;
          }
          dynamicProtected.add(`${cell.x},${cell.y},${cell.z}`);
          needReplan = true;
          break;
        }

        // Ensure within mining reach before breaking (prevents stale range rejections).
        const cellCenter = cell.offset(0.5, 0.5, 0.5);
        if (bot.entity.position.offset(0, 1.62, 0).distanceTo(cellCenter) > 4.4) {
          const approached = await approachBlockWithinReach(bot, cell, {
            walkThreshold: 3.4,
            standDistance: 2.0,
            maxReach: 4.4,
            timeoutMs: 3_000,
            isCancelled: options.isCancelled,
          });
          if (!approached) {
            needReplan = true;
            break;
          }
        }

        // Equip best tool, auto-crafting a backup pickaxe if wood+cobble are carried (or before
        // an expendable stone/wooden pickaxe shatters on low durability!).
        let toolPick = await equipBestToolForBlock(bot, live, options.isCancelled, { serverRegistries });
        const lowExpendablePick =
          toolPick.ok &&
          toolPick.durability &&
          toolPick.durability.remaining <= 8 &&
          (toolPick.itemName === "stone_pickaxe" || toolPick.itemName === "wooden_pickaxe");
        if (!toolPick.ok || lowExpendablePick) {
          const crafted = await ensureExpendableTool(bot, "pickaxe", {
            isCancelled: options.isCancelled,
            markProgress: options.markProgress,
          });
          if (crafted) {
            toolPick = await equipBestToolForBlock(bot, live, options.isCancelled, { serverRegistries });
          }
          if (!toolPick.ok) {
            return {
              reached: false,
              stepsExecuted,
              blocksDug,
              torchesPlaced,
              bridgesPlaced,
              replans,
              abortedReason: "missing_tool_tier",
              missingToolSampleBlock: live.name,
            };
          }
        }

        const aboveBeforeDig = bot.blockAt(cell.offset(0, 1, 0));
        const hasGravityOverhead = Boolean(
          aboveBeforeDig && FALLING_GRAVITY_BLOCKS.has(aboveBeforeDig.name),
        );
        let dug = await digBlockWithTimeout(
          bot,
          live,
          options.isCancelled,
          serverRegistries,
          true,
          options.onSubmitted,
        );
        if (!dug && !options.isCancelled() && bot.entity) {
          // A late server change is evidence. An unchanged cell is not a retry permit.
          await delay(180);
          dug = isAirBlock(bot.blockAt(cell)?.name);
        }
        if (!dug) {
          needReplan = true;
          break;
        }
        blocksDug++;
        lightingState.blocksSinceLastTorch++;
        options.markProgress?.();

        // Check if breaking `cell` revealed an unexpected lava leak right behind it!
        for (const [dx, dy, dz] of [
          [1, 0, 0],
          [-1, 0, 0],
          [0, 0, 1],
          [0, 0, -1],
          [0, 1, 0],
        ] as const) {
          if (bot.blockAt(cell.offset(dx, dy, dz))?.name === "lava") {
            await tryPlugAdjacentLavaLeak(bot, cell, options.isCancelled, options.markProgress);
            dynamicProtected.add(`${cell.x},${cell.y},${cell.z}`);
            needReplan = true;
            break;
          }
        }
        if (needReplan) break;

        // Safely collapse & clear overhead gravel/sand column before stepping underneath!
        if (hasGravityOverhead) {
          const extra = await clearGravityColumnAtCell(bot, cell, {
            serverRegistries,
            isCancelled: options.isCancelled,
            markProgress: options.markProgress,
          });
          blocksDug += extra;
          lightingState.blocksSinceLastTorch += extra;
        }
      }
      if (needReplan) break;

      // 2. Place solid non-flammable bridge block across ravine or lava pool when planned.
      if (step.placeBridgeAt) {
        const floorBlk = bot.blockAt(step.placeBridgeAt);
        if (!floorBlk || floorBlk.boundingBox !== "block") {
          const bridgeMat = passageMaterial(bot, readInventory(bot).totals);
          if (!bridgeMat) {
            needReplan = true;
            break;
          }
          const floor = step.placeBridgeAt;
          const bridged = await withTerrainRole("passage", () =>
            placeBlockAtPosition(
              bot,
              floor,
              bridgeMat,
              options.isCancelled,
              undefined,
              {},
              options.markProgress,
            ),
          );
          if (!bridged || bot.blockAt(step.placeBridgeAt)?.boundingBox !== "block") {
            dynamicProtected.add(
              `${step.placeBridgeAt.x},${step.placeBridgeAt.y},${step.placeBridgeAt.z}`,
            );
            needReplan = true;
            break;
          }
          bridgesPlaced++;
        }
      }

      // 3. Step smoothly onto `step.standPos` and proactively place tunnel torches.
      const stepped = await stepOntoCell(bot, step.standPos, step.moveKind, options.isCancelled);
      if (!stepped) {
        needReplan = true;
        break;
      }
      stepsExecuted++;
      options.markProgress?.();

      if (await maybePlaceMineTorch(bot, lightingState, options.isCancelled, options.markProgress)) {
        torchesPlaced++;
      }
    }

    if (!needReplan) {
      return {
        reached: true,
        stepsExecuted,
        blocksDug,
        torchesPlaced,
        bridgesPlaced,
        replans,
      };
    }
    replans++;
  }

  return {
    reached: false,
    stepsExecuted,
    blocksDug,
    torchesPlaced,
    bridgesPlaced,
    replans,
    abortedReason: "dig_failed",
  };
}

/**
 * Tunnels cleanly into a sealed stone pocket or underground recess to recover trapped item drops
 * (e.g., ore drops sealed beneath solid terrain), then sweeps 100% of nearby drops.
 */
export async function excavateAndCollectDrops(
  bot: Bot,
  targetPos: Vec3,
  options: {
    store?: ObservationStore;
    protectedCells?: ReadonlySet<string>;
    isCancelled: () => boolean;
    markProgress?: () => void;
    onSubmitted?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const floored = targetPos.floored();
  const invBefore = Object.values(readInventory(bot).totals).reduce((a, b) => a + b, 0);

  // Attempt a fast non-destructive walk first so open-air terraced/surface drops never get dug through.
  let tun: SubterraneanExcavationResult;
  const walkedCleanly = await navigateToGoal(
    bot,
    new goals.GoalNear(floored.x + 0.5, floored.y, floored.z + 0.5, 1.2),
    { timeoutMs: 3_500, isCancelled: options.isCancelled },
  );
  if (
    walkedCleanly &&
    !options.isCancelled() &&
    bot.entity &&
    bot.entity.position.distanceTo(floored.offset(0.5, 0.5, 0.5)) <= 2.2
  ) {
    tun = {
      reached: true,
      stepsExecuted: 0,
      blocksDug: 0,
      torchesPlaced: 0,
      bridgesPlaced: 0,
      replans: 0,
    };
  } else {
    tun = await excavateToTarget(
      bot,
      { kind: "reach_cell", targetPos: floored, maxDist: 0.45 },
      {
        store: options.store,
        protectedCells: options.protectedCells,
        maxSteps: 48,
        isCancelled: options.isCancelled,
        markProgress: options.markProgress,
        onSubmitted: options.onSubmitted,
      },
    );
  }

  if (!options.isCancelled() && bot.entity) {
    await collectNearbyDrops(bot, floored, {
      store: options.store,
      maxRadius: 9,
      timeoutMs: 8_000,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    await syncInventoryWithServer(bot, 220);
  }

  const invAfter = Object.values(readInventory(bot).totals).reduce((a, b) => a + b, 0);
  const gained = Math.max(0, invAfter - invBefore);
  const remaining = findNearbyDrops(bot, options.store, 9).filter(
    (d) => d.pos.distanceTo(floored.offset(0.5, 0.5, 0.5)) <= 4.5,
  ).length;
  const ok = gained > 0 || remaining === 0;

  return {
    ok,
    summary: ok
      ? `Excavated ${tun.stepsExecuted} step(s) (${tun.blocksDug} block(s), ${tun.torchesPlaced} torch(es)) to (${floored.x},${floored.y},${floored.z}) and collected ${gained} item(s) (${remaining} drop(s) still nearby).`
      : `Could not recover trapped drops at (${floored.x},${floored.y},${floored.z}): ${tun.abortedReason ?? (tun.reached ? "drops_not_collected" : "blocked")} (${remaining} drop(s) remaining).`,
    data: {
      reached: tun.reached,
      steps_executed: tun.stepsExecuted,
      blocks_dug: tun.blocksDug,
      torches_placed: tun.torchesPlaced,
      bridges_placed: tun.bridgesPlaced,
      items_gained: gained,
      remaining_drops: remaining,
      ...(tun.abortedReason ? { aborted_reason: tun.abortedReason } : {}),
    },
  };
}

/**
 * Carves a clean, walkable 3D 1:1 stepped tunnel (avoiding lava, bridging gaps, and lighting dark
 * shafts) directly to an arbitrary underground 3D coordinate `targetPos`.
 */
export async function excavateToPosition(
  bot: Bot,
  targetPos: Vec3,
  options: {
    maxSteps?: number;
    store?: ObservationStore;
    protectedCells?: ReadonlySet<string>;
    isCancelled: () => boolean;
    markProgress?: () => void;
    onSubmitted?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const floored = targetPos.floored();
  const maxSteps = Math.min(96, Math.max(8, options.maxSteps ?? 64));
  const tun = await excavateToTarget(
    bot,
    { kind: "reach_cell", targetPos: floored, maxDist: 1.5 },
    {
      store: options.store,
      protectedCells: options.protectedCells,
      maxSteps,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
      onSubmitted: options.onSubmitted,
    },
  );
  const endPos = bot.entity.position.floored();
  const distM = Number(endPos.distanceTo(floored).toFixed(1));
  return {
    ok: tun.reached,
    summary: tun.reached
      ? `Tunneled to (${endPos.x},${endPos.y},${endPos.z}) near target (${floored.x},${floored.y},${floored.z}) in ${tun.stepsExecuted} step(s) (${tun.blocksDug} block(s) dug, ${tun.torchesPlaced} torch(es)).`
      : `Halted tunnel toward (${floored.x},${floored.y},${floored.z}) at (${endPos.x},${endPos.y},${endPos.z}) (dist=${distM}m) after ${tun.stepsExecuted} step(s): ${tun.abortedReason ?? "blocked"}.`,
    data: {
      reached: tun.reached,
      pos: { x: endPos.x, y: endPos.y, z: endPos.z },
      target: { x: floored.x, y: floored.y, z: floored.z },
      distance_m: distM,
      steps_executed: tun.stepsExecuted,
      blocks_dug: tun.blocksDug,
      torches_placed: tun.torchesPlaced,
      bridges_placed: tun.bridgesPlaced,
      ...(tun.abortedReason ? { aborted_reason: tun.abortedReason } : {}),
      ...(tun.missingToolSampleBlock ? { missing_tool_block: tun.missingToolSampleBlock } : {}),
    },
  };
}

/**
 * Climbs existing mine staircases or carves a safe 1:1 three-block-headroom upward staircase out
 * of underground caves/mines to sunlit surface (or a preferred surface waypoint) while avoiding lava.
 */
export async function excavateToSurface(
  bot: Bot,
  options: {
    preferPos?: Vec3;
    store?: ObservationStore;
    protectedCells?: ReadonlySet<string>;
    isCancelled: () => boolean;
    markProgress?: () => void;
    onSubmitted?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const tun = await excavateToTarget(
    bot,
    { kind: "reach_surface", preferPos: options.preferPos, minSkyLight: 12 },
    {
      store: options.store,
      protectedCells: options.protectedCells,
      maxSteps: 64,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
      onSubmitted: options.onSubmitted,
    },
  );
  const endPos = bot.entity.position.floored();
  return {
    ok: tun.reached,
    summary: tun.reached
      ? `Returned to open surface at (${endPos.x},${endPos.y},${endPos.z}) in ${tun.stepsExecuted} step(s) (${tun.blocksDug} block(s) dug, ${tun.torchesPlaced} torch(es)).`
      : `Halted surface climb at (${endPos.x},${endPos.y},${endPos.z}) after ${tun.stepsExecuted} step(s): ${tun.abortedReason ?? "blocked"}.`,
    data: {
      reached: tun.reached,
      pos: { x: endPos.x, y: endPos.y, z: endPos.z },
      steps_executed: tun.stepsExecuted,
      blocks_dug: tun.blocksDug,
      torches_placed: tun.torchesPlaced,
      bridges_placed: tun.bridgesPlaced,
      ...(tun.abortedReason ? { aborted_reason: tun.abortedReason } : {}),
    },
  };
}

/**
 * Checks whether a target block has an unobstructed straight line of sight from current eye position.
 */
export function hasUnobstructedMiningLineOfSight(bot: Bot, targetPos: Vec3): boolean {
  if (!bot.entity) return false;
  return readSight(bot, targetPos.offset(0.5, 0.5, 0.5), true).collision_blocked !== true;
}
