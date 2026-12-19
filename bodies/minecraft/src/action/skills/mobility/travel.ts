/**
 * Mobility Orchestrator (`action/skills/mobility/travel.ts`) — Unified single-track pure-3D
 * smart expedition router (`travelToTarget`) combining pure-3D voxel A*, unloaded-chunk frontier
 * projection, forward open-water boat crossings, auto-Elytra aviation, vertical shafts,
 * self-cleaning bridges/pillars, and L2/L3 entrapment recovery.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import type { Vec3 } from "vec3";

import {
  CLIMBABLE_BLOCK_NAMES,
  ELYTRA_MIN_TAKEOFF_DURABILITY,
  getBestTemporaryTraversalMaterial,
  isBoatItemName,
} from "../../../knowledge/mobility.js";
import { readCarriedItems, readInventory } from "../../../observation/read/inventory.js";
import { readSelfMobilityState } from "../../../observation/read/self.js";
import {
  detectForwardWaterCrossing,
  resolveStandableTarget,
} from "../../../observation/read/terrain_graph.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { formatBlockKey } from "../../../shared/coords.js";
import { getMountedVehicle } from "../../../shared/mineflayer_ext.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { navigateToGoal } from "../primitives/navigation.js";
import {
  bridgeGap,
  pillarUp,
  reclaimTemporaryTraversalBlocks,
  safeDescend,
} from "../primitives/traversal_primitives.js";
import { climbVerticalShaft, digStaircaseEscape, escapeSuffocation } from "./entrapment.js";
import { elytraTravelToTarget } from "./flight.js";
import { deployBoatOnWater, driveBoatToTarget, rideMountToTarget } from "./vehicles.js";

const { goals } = pathfinderPkg;

/**
 * Unified single-track pure-3D smart expedition router (`travelToTarget`):
 * 1. L2 suffocation self-rescue if trapped in gravel/cobweb/leaves.
 * 2. If already mounted -> delegates directly to 1.21.4 vehicle/mount controller.
 * 3. Auto-Elytra (>60m outdoors with durability>=20 & safe fireworks) and auto-Boat
 *    (forward open-water crossings >=20m via `detectForwardWaterCrossing` -> deploy, cross, reclaim).
 * 4. Pure-3D voxel A* execution at ALL loaded distances (projecting a loaded chunk frontier ONLY
 *    when the destination chunk is genuinely unloaded or >64m away), plus climbable shafts,
 *    zero-damage `safeDescend`, self-cleaning temporary bridge/pillar, and L3 sealed-cavity escape.
 */
export async function travelToTarget(
  bot: Bot,
  destination: Vec3,
  options: {
    arrivalRange?: number;
    standExactCell?: boolean;
    allowTerrainBlocks?: boolean;
    allowAutoBoat?: boolean;
    allowAutoElytra?: boolean;
    forbiddenCells?: ReadonlySet<string>;
    store?: ObservationStore;
    timeoutMs?: number;
    isCancelled: () => boolean;
    shouldYieldForDialogue?: () => boolean;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Travel cancelled." };
  }
  const stopForTravel = () =>
    options.isCancelled() || Boolean(options.shouldYieldForDialogue?.());

  const arrivalRange = options.arrivalRange ?? 1.8;
  const deadline = Date.now() + (options.timeoutMs ?? 40_000);

  // 0. L2 Suffocation/Entanglement self-rescue before moving!
  const mobility = options.store ? readSelfMobilityState(bot, options.store) : null;
  if (mobility?.suffocating_or_trapped.blocked) {
    await escapeSuffocation(bot, {
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    if (options.isCancelled() || !bot.entity) return { ok: false, summary: "Travel cancelled." };
  }

  // 1. If already mounted on a boat/horse/strider/minecart -> pilot it directly, then finish exact final steps on foot!
  if (getMountedVehicle(bot)) {
    const rideRes = await rideMountToTarget(bot, destination, {
      dismountOnArrival: true,
      timeoutMs: Math.max(8_000, deadline - Date.now()),
      store: options.store,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    if (!rideRes.ok || options.isCancelled() || !bot.entity) return rideRes;
    const postDist = bot.entity.position.distanceTo(destination);
    const exactOk = options.standExactCell
      ? bot.entity.position.floored().equals(destination.floored())
      : postDist <= arrivalRange;
    if (exactOk) return rideRes;
  }

  // 2. Auto-Elytra for long outdoor expeditions (>60m) with safe rockets & durability >= 20!
  const startHoriz = Math.hypot(
    destination.x - bot.entity.position.x,
    destination.z - bot.entity.position.z,
  );
  if (
    options.allowAutoElytra !== false &&
    startHoriz >= 60 &&
    mobility &&
    mobility.elytra.in_inventory &&
    mobility.elytra.remaining_durability >= ELYTRA_MIN_TAKEOFF_DURABILITY &&
    mobility.safe_fireworks_count > 0
  ) {
    const flightRes = await elytraTravelToTarget(bot, destination, {
      store: options.store,
      timeoutMs: Math.min(35_000, Math.max(10_000, deadline - Date.now())),
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    if (
      flightRes.ok &&
      bot.entity.position.distanceTo(destination) <= Math.max(arrivalRange, 4.0)
    ) {
      return flightRes;
    }
    if (options.isCancelled() || !bot.entity) return { ok: false, summary: "Travel cancelled." };
  }

  // 3. Pure-3D iterative travel loop (handles multi-chunk expeditions, boats, cliffs, climbs & caves).
  const carried = readCarriedItems(bot);
  const carriedBoat = carried.find((i) => isBoatItemName(i.name))?.name ?? null;

  const targetCell = destination.floored();
  const hasReachedTarget = (): boolean => {
    if (!bot.entity) return false;
    if (options.standExactCell) {
      return bot.entity.position.floored().equals(targetCell);
    }
    return bot.entity.position.distanceTo(destination) <= arrivalRange;
  };

  let consecutiveNoProgressHops = 0;
  let yieldedForDialogue = false;
  for (
    let hop = 0;
    hop < 8 && Date.now() < deadline && !options.isCancelled() && bot.entity;
    hop++
  ) {
    if (options.shouldYieldForDialogue?.()) {
      yieldedForDialogue = true;
      break;
    }
    const here = bot.entity.position;
    if (hasReachedTarget()) break;

    const horizToDest = Math.hypot(destination.x - here.x, destination.z - here.z);
    const targetLoaded = bot.blockAt(targetCell) !== null;

    // Auto-Boat when crossing a >=20m forward open-water span with a carried boat.
    if (carriedBoat && options.allowAutoBoat !== false && horizToDest >= 20) {
      const crossing = detectForwardWaterCrossing(bot, here, destination, {
        minSpanBlocks: 20,
        maxRange: 96,
      });
      if (crossing && here.distanceTo(crossing.start) <= 22) {
        if (here.distanceTo(crossing.start) > 4.5) {
          await navigateToGoal(
            bot,
            new goals.GoalNear(crossing.start.x, crossing.start.y, crossing.start.z, 3.0),
            { pace: "urgent", timeoutMs: 8_000, isCancelled: options.isCancelled },
          );
        }
        if (options.isCancelled() || !bot.entity) break;
        const deployed = await deployBoatOnWater(bot, {
          boatItem: carriedBoat,
          isCancelled: options.isCancelled,
          markProgress: options.markProgress,
        });
        if (deployed.ok) {
          await driveBoatToTarget(bot, crossing.end, {
            reclaimBoatOnArrival: true,
            timeoutMs: Math.min(35_000, Math.max(8_000, deadline - Date.now())),
            store: options.store,
            isCancelled: options.isCancelled,
            markProgress: options.markProgress,
          });
          options.markProgress?.();
          continue;
        }
      }
    }

    // Check if target is vertically reachable via a nearby ladder/vine/scaffolding shaft!
    if (
      Math.abs(destination.y - here.y) >= 3 &&
      Math.hypot(destination.x - here.x, destination.z - here.z) <= 10
    ) {
      const climbBlk = bot.findBlock({
        maxDistance: 5,
        matching: (b) => Boolean(b) && CLIMBABLE_BLOCK_NAMES.has(b.name),
      });
      if (climbBlk) {
        if (climbBlk.position.distanceTo(here) > 2.0) {
          await navigateToGoal(
            bot,
            new goals.GoalBlock(climbBlk.position.x, climbBlk.position.y, climbBlk.position.z),
            { pace: "normal", timeoutMs: 4_000, isCancelled: options.isCancelled },
          );
        }
        const climbed = await climbVerticalShaft(bot, destination.y, {
          isCancelled: options.isCancelled,
          markProgress: options.markProgress,
        });
        if (climbed) continue;
      }
    }

    // Pure-3D direct navigation for loaded targets (project loaded frontier ONLY if unloaded or >64m).
    const isFinalHop = targetLoaded && horizToDest <= 64;
    const hopTarget = isFinalHop
      ? destination
      : resolveStandableTarget(bot, here, destination, {
          maxVerticalSnap: 0,
          maxFrontierBlocks: 56,
        }).pos;
    const beforeHopPos = bot.entity.position.clone();
    const goal =
      isFinalHop && options.standExactCell
        ? new goals.GoalBlock(
            Math.floor(hopTarget.x),
            Math.floor(hopTarget.y),
            Math.floor(hopTarget.z),
          )
        : new goals.GoalNear(
            hopTarget.x,
            hopTarget.y,
            hopTarget.z,
            isFinalHop ? arrivalRange : 3.2,
          );
    const hopPace = here.y - hopTarget.y > 2.5 ? "cautious" : "normal";
    const hopDist = Math.hypot(hopTarget.x - here.x, hopTarget.z - here.z);
    const hopTimeoutMs = Math.min(
      18_000,
      Math.max(hopDist > 30 ? 12_000 : 8_000, Math.min(18_000, deadline - Date.now())),
    );
    const navOk = await navigateToGoal(bot, goal, {
      pace: hopPace,
      timeoutMs: Math.min(hopTimeoutMs, Math.max(3_000, deadline - Date.now())),
      isCancelled: stopForTravel,
    });
    if (options.shouldYieldForDialogue?.()) {
      yieldedForDialogue = true;
      break;
    }
    if (options.isCancelled() || !bot.entity) break;
    if (navOk || bot.entity.position.distanceTo(beforeHopPos) >= 2.0) {
      consecutiveNoProgressHops = 0;
      options.markProgress?.();
      if (hasReachedTarget()) break;
      continue;
    }

    // --- Self-Healing 3D Recovery Ladder (only when local A* stalled / returned noPath!) ---
    const recordRecoveryProgress = (): boolean => {
      if (!bot.entity) return false;
      if (bot.entity.position.distanceTo(beforeHopPos) >= 0.6) {
        consecutiveNoProgressHops = 0;
        return true;
      }
      return false;
    };

    // R1: L2 Suffocation/Leaf/Cobweb clearance
    const suff = await escapeSuffocation(bot, {
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    if (suff.ok) {
      consecutiveNoProgressHops = 0;
      continue;
    }

    // R2: Safe zero-damage cliff descent if destination is >3 blocks lower!
    if (bot.entity.position.y - destination.y > 3.2) {
      const descended = await safeDescend(bot, {
        targetY: Math.floor(destination.y),
        preferNear: destination,
        store: options.store,
        isCancelled: options.isCancelled,
        markProgress: options.markProgress,
      });
      if (descended && recordRecoveryProgress()) continue;
    }

    // R3: Self-cleaning temporary bridge or climb pillar (when allowed and material available).
    if (options.allowTerrainBlocks !== false) {
      const mat = getBestTemporaryTraversalMaterial(readInventory(bot).totals);
      if (mat) {
        if (destination.y - bot.entity.position.y >= 2.5) {
          const placedRefs = new Map<string, string | null>();
          const pillared = await pillarUp(bot, {
            material: mat,
            targetStandY: Math.min(
              Math.floor(destination.y),
              Math.floor(bot.entity.position.y) + 5,
            ),
            forbiddenCells: options.forbiddenCells,
            isCancelled: options.isCancelled,
            markProgress: options.markProgress,
            onBlockPlaced: (p) => {
              placedRefs.set(formatBlockKey(p), options.store?.blockRef(p) ?? null);
              options.store?.mobility.temporaryTraversalCells.add(formatBlockKey(p));
            },
          });
          if (pillared.placed > 0) {
            const stepForward = await navigateToGoal(
              bot,
              new goals.GoalNear(hopTarget.x, hopTarget.y, hopTarget.z, 2.5),
              { pace: "normal", timeoutMs: 3_500, isCancelled: options.isCancelled },
            );
            if (stepForward) {
              await reclaimTemporaryTraversalBlocks(bot, pillared.placedCells, {
                material: mat,
                placedRefs,
                isCancelled: options.isCancelled,
                markProgress: options.markProgress,
                store: options.store,
              });
            }
            if (recordRecoveryProgress()) continue;
          }
        }
        const bridged = await bridgeGap(bot, {
          targetPos: hopTarget,
          material: mat,
          maxBlocks: 6,
          forbiddenCells: options.forbiddenCells,
          isCancelled: options.isCancelled,
          markProgress: options.markProgress,
          onBlockPlaced: (p) =>
            options.store?.mobility.temporaryTraversalCells.add(formatBlockKey(p)),
        });
        if (bridged > 0 && recordRecoveryProgress()) continue;
      }
    }

    // R4: L3 Topological Zero-Exit Sealed-Cavity Escape (escalates cleanly on structural rooms!).
    const cav = await digStaircaseEscape(bot, {
      protectedCells: options.forbiddenCells,
      maxSteps: 8,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    if (cav.blockedByStructural) return cav;
    if (cav.ok && recordRecoveryProgress()) continue;

    // Fast-fail after 2 consecutive zero-progress hops so unreachable targets never stall 50-59s.
    consecutiveNoProgressHops++;
    if (consecutiveNoProgressHops >= 2 || bot.entity.position.distanceTo(beforeHopPos) < 0.6) {
      break;
    }
  }

  const finalPos = bot.entity.position;
  const remaining = finalPos.distanceTo(destination);
  const feetCell = finalPos.floored();
  if (yieldedForDialogue && !options.isCancelled()) {
    return {
      ok: true,
      summary: `Paused move_to at (${feetCell.x}, ${feetCell.y}, ${feetCell.z}) (${remaining.toFixed(1)}m remaining) because new player dialogue arrived.`,
      data: {
        pos: { x: finalPos.x, y: finalPos.y, z: finalPos.z },
        feet_cell: feetCell,
        distance_m: Number(remaining.toFixed(1)),
        arrival_range_m: arrivalRange,
        within_pickup_reach: remaining <= 1.5,
        arrived: false,
        yielded_for_dialogue: true,
      },
    };
  }
  const arrived =
    !options.isCancelled() &&
    (options.standExactCell ? feetCell.equals(targetCell) : remaining <= arrivalRange);
  return {
    ok: arrived,
    summary: arrived
      ? `Arrived at (${feetCell.x}, ${feetCell.y}, ${feetCell.z}) (dist=${remaining.toFixed(1)}m).`
      : `Could not reach within ${arrivalRange.toFixed(1)}m of (${Math.floor(destination.x)}, ${Math.floor(destination.y)}, ${Math.floor(destination.z)}); stopped ${remaining.toFixed(1)}m away at (${feetCell.x}, ${feetCell.y}, ${feetCell.z}).`,
    data: {
      pos: { x: finalPos.x, y: finalPos.y, z: finalPos.z },
      feet_cell: feetCell,
      distance_m: Number(remaining.toFixed(1)),
      arrival_range_m: arrivalRange,
      within_pickup_reach: remaining <= 1.5,
      arrived,
    },
  };
}
