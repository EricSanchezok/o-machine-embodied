/** Finite travel for direct actions and the approach legs of other skills. */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import type { Vec3 } from "vec3";

import { CLIMBABLE_BLOCK_NAMES, ELYTRA_MIN_TAKEOFF_DURABILITY } from "../../../knowledge/mobility.js";
import { hasTravelSupport, occupiesLanding } from "../../../observation/read/clearance.js";
import { floorSeparates } from "../../../observation/read/destination.js";
import { readSelfMobilityState } from "../../../observation/read/self.js";
import { resolveStandableTarget } from "../../../observation/read/terrain_graph.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { getMountedVehicle } from "../../../shared/mineflayer_ext.js";
import { waitOnePhysicsTick } from "../../kinematics.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { landingGoal, navigateToGoal } from "../primitives/navigation.js";
import { extendPassage, safeDescend } from "../primitives/traversal_primitives.js";
import { climbVerticalShaft, digStaircaseEscape, escapeSuffocation } from "./entrapment.js";
import { elytraTravelToTarget } from "./flight.js";
import { rideMountToTarget } from "./vehicles.js";

const { goals } = pathfinderPkg;

/** Travel under a single physical owner. Boarding, dismounting and reclaiming
 * transport are separate choices. A local detour still needs the requested endpoint. */
export async function travelToTarget(
  bot: Bot,
  destination: Vec3,
  options: {
    arrivalRange?: number;
    standExactCell?: boolean;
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

  const targetCell = destination.floored();
  const insideTarget = (): boolean => {
    if (!bot.entity) return false;
    if (options.standExactCell) return occupiesLanding(bot, targetCell);
    return (
      bot.entity.position.distanceTo(destination) <= arrivalRange &&
      !floorSeparates(bot, bot.entity.position, destination, arrivalRange)
    );
  };

  // A route can finish in midair. Observe the rest of the jump without
  // issuing controls, then check the position again after landing.
  const waitForLanding = async () => {
    const until = Math.min(deadline, Date.now() + 800);
    while (bot.entity && !stopForTravel() && Date.now() < until && !hasTravelSupport(bot)) {
      await waitOnePhysicsTick(bot);
    }
  };
  const hasReachedTarget = () => insideTarget() && hasTravelSupport(bot);

  if (options.store?.mobility.transit.journey?.phase === "unknown")
    return { ok: false, summary: "Seat lost. Awaiting an observed passenger position before travel." };
  if (getMountedVehicle(bot)) {
    return rideMountToTarget(bot, destination, {
      arrivalRange,
      timeoutMs: Math.max(0, deadline - Date.now()),
      store: options.store,
      isCancelled: stopForTravel,
      markProgress: options.markProgress,
    });
  }

  // A passenger may be inside a vehicle collision shape. Only check on foot.
  const mobility = options.store ? readSelfMobilityState(bot, options.store) : null;
  if (mobility?.suffocating_or_trapped.blocked) {
    await escapeSuffocation(bot, {
      isCancelled: stopForTravel,
      markProgress: options.markProgress,
    });
    if (options.isCancelled() || !bot.entity) return { ok: false, summary: "Travel cancelled." };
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
      isCancelled: stopForTravel,
      markProgress: options.markProgress,
    });
    if (flightRes.ok && hasReachedTarget()) return flightRes;
    if (options.isCancelled() || !bot.entity) return { ok: false, summary: "Travel cancelled." };
  }

  // 3. Pure-3D iterative travel loop (handles multi-chunk expeditions, boats, cliffs, climbs & caves).

  let consecutiveNoProgressHops = 0;
  for (
    let hop = 0;
    hop < 8 && Date.now() < deadline && !options.isCancelled() && bot.entity;
    hop++
  ) {
    if (insideTarget()) {
      await waitForLanding();
      if (!bot.entity || insideTarget() || !hasTravelSupport(bot)) break;
    }
    if (stopForTravel()) break;
    const here = bot.entity.position;

    const horizToDest = Math.hypot(destination.x - here.x, destination.z - here.z);
    const targetLoaded = bot.blockAt(targetCell) !== null;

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
            { pace: "normal", timeoutMs: 4_000, isCancelled: stopForTravel },
          );
        }
        const climbed = await climbVerticalShaft(bot, destination.y, {
          isCancelled: stopForTravel,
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
    // GoalNear rounds both positions down. If the rounded goal already holds
    // but our measured arrival does not, aim for the actual destination cell.
    const goal =
      isFinalHop &&
      (options.standExactCell ||
        here.floored().distanceTo(targetCell) <= arrivalRange ||
        floorSeparates(bot, here, destination, arrivalRange))
        ? landingGoal(bot, hopTarget)
        : new goals.GoalNear(hopTarget.x, hopTarget.y, hopTarget.z, isFinalHop ? arrivalRange : 3.2);
    const hopPace = here.y - hopTarget.y > 2.5 ? "cautious" : "normal";
    const hopDist = Math.hypot(hopTarget.x - here.x, hopTarget.z - here.z);
    const hopTimeoutMs = Math.min(
      18_000,
      Math.max(hopDist > 30 ? 12_000 : 8_000, Math.min(18_000, deadline - Date.now())),
    );
    let frontier: Vec3 | undefined;
    const routeEnded = await navigateToGoal(bot, goal, {
      onFrontier: (end) => {
        frontier = end;
      },
      pace: hopPace,
      timeoutMs: Math.min(hopTimeoutMs, Math.max(3_000, deadline - Date.now())),
      isCancelled: stopForTravel,
    });
    if (routeEnded || insideTarget()) await waitForLanding();
    if (stopForTravel() || !bot.entity || !hasTravelSupport(bot)) break;
    const moved = bot.entity.position.distanceTo(beforeHopPos);
    if (insideTarget()) {
      if (moved > 0) options.markProgress?.();
      break;
    }
    if (moved >= 0.6) {
      consecutiveNoProgressHops = 0;
      options.markProgress?.();
      continue;
    }
    if (routeEnded) break;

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
      isCancelled: stopForTravel,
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
        isCancelled: stopForTravel,
        markProgress: options.markProgress,
      });
      if (descended && recordRecoveryProgress()) continue;
    }

    if (
      isFinalHop &&
      (await extendPassage(bot, hopTarget, { ...options, frontier, isCancelled: stopForTravel }))
    ) {
      consecutiveNoProgressHops = 0;
      continue;
    }

    // R4: L3 Topological Zero-Exit Sealed-Cavity Escape (escalates cleanly on structural rooms!).
    const cav = await digStaircaseEscape(bot, {
      protectedCells: options.forbiddenCells,
      maxSteps: 8,
      isCancelled: stopForTravel,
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

  if (!bot.entity) return { ok: false, summary: "Lost connection during travel." };
  const finalPos = bot.entity.position;
  const remaining = finalPos.distanceTo(destination);
  const feetCell = finalPos.floored();
  if (options.shouldYieldForDialogue?.() && !options.isCancelled()) {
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
  const arrived = !options.isCancelled() && hasReachedTarget();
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
