import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { CLIMBABLE_BLOCK_NAMES } from "../../../knowledge/mobility.js";
import { isWalkableStandingFootBlock } from "../../../knowledge/blocks.js";
import { readFootContact } from "../../../observation/read/clearance.js";
import { readGroundDestination, floorSeparates } from "../../../observation/read/destination.js";
import type { AtomicActionParams } from "../../../shared/actions.js";
import { formatBlockKey, measureDestination } from "../../../shared/coords.js";
import { getMountedVehicle } from "../../../shared/mineflayer_ext.js";
import type { AtomicActionContext, AtomicActionOutcome } from "../../space_types.js";
import { escapeSuffocation } from "./entrapment.js";
import { flyDirectlyToTarget } from "./flight.js";
import { travelToTarget } from "./travel.js";

/** Resolve the requested landing before committing to a route, then verify it
 * from the live world. A path ending is never itself an arrival receipt. */
export async function executeMoveToAction(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  const { isCancelled, store, markProgress, shouldYieldForDialogue } = context;
  if (params.mode === "escape_entrapment") {
    return escapeSuffocation(bot, { isCancelled, markProgress });
  }
  const player = params.player ? bot.players[params.player]?.entity : undefined;
  let destination: Vec3;
  let targetLabel = "";
  if (params.player) {
    if (!player) {
      return {
        ok: false,
        summary: `Player '${params.player}' is not currently visible nearby.`,
      };
    }
    destination = player.position.clone();
    targetLabel = `player ${params.player}`;
  } else if (params.pos) {
    destination = new Vec3(params.pos.x, params.pos.y, params.pos.z);
    targetLabel = `(${params.pos.x}, ${params.pos.y}, ${params.pos.z})`;
  } else {
    return { ok: false, summary: "move_to requires either 'pos' or 'player'." };
  }

  const arrivalRange = context.arrivalRange ?? (params.player ? 2.4 : 1.5);

  if (getMountedVehicle(bot)) {
    return travelToTarget(bot, destination, {
      store,
      arrivalRange,
      isCancelled,
      shouldYieldForDialogue,
      markProgress,
    });
  }

  // Server-authorized flight (e.g. elevated minigame board seats, creative flight): use direct 3D
  // free-flight instead of ground-floor checks and ground 3D A* which push hovering bots sideways.
  if (store?.serverFlying) {
    const flyDist = bot.entity.position.distanceTo(destination);
    const flyTimeoutMs = Math.min(45_000, Math.max(12_000, Math.round(flyDist * 450)));
    return flyDirectlyToTarget(bot, destination, {
      arrivalRange,
      store,
      timeoutMs: flyTimeoutMs,
      isCancelled,
      shouldYieldForDialogue,
      markProgress,
    });
  }

  const exact = params.mode?.trim().toLowerCase() === "exact";
  const requested = destination;
  const resolve = () => readGroundDestination(bot, bot.entity.position, requested, arrivalRange, exact);
  const initial = player ? {} : resolve();
  const goal = initial.resolvedDestination?.pos ?? requested;
  const footBlock = bot.blockAt(goal.floored());
  const swimmingOrClimbing =
    footBlock && (footBlock.name === "water" || CLIMBABLE_BLOCK_NAMES.has(footBlock.name));
  const standExactCell = !player && !swimmingOrClimbing && context.arrivalRange === undefined;
  const startDistance = bot.entity.position.distanceTo(goal);
  const result = initial.destinationGap
    ? undefined
    : await travelToTarget(bot, goal, {
        arrivalRange,
        standExactCell,
        allowAutoElytra: !player,
        store,
        isCancelled,
        shouldYieldForDialogue,
        markProgress,
        timeoutMs: Math.min(90_000, Math.max(35_000, Math.round(startDistance * 650))),
      });
  if (!bot.entity) return { ok: false, summary: "Lost connection during travel." };
  const snap =
    initial.resolvedDestination && !initial.destinationGap
      ? { snapped_from: requested.floored(), snapped_to: goal.floored() }
      : {};
  if (result?.data?.yielded_for_dialogue === true)
    return { ...result, data: { ...result.data, ...snap, arrived: false } };
  if (player && (bot.players[params.player!]?.entity !== player || player.isValid === false))
    return { ok: false, summary: "The player left sight. The last position cannot confirm arrival." };

  const current = bot.entity.position;
  const feet = current.floored();
  const target = player?.position ?? requested;
  const live = player
    ? { destinationSeparated: floorSeparates(bot, current, target, arrivalRange) }
    : initial.destinationGap
      ? initial
      : resolve();
  const landing = live.resolvedDestination?.pos ?? target;
  const cell = landing.floored();
  const distance = current.distanceTo(target);
  const block = bot.blockAt(cell);
  const sameCell =
    feet.equals(cell) ||
    Boolean(
      block &&
        isWalkableStandingFootBlock(block.name) &&
        feet.x === cell.x &&
        feet.z === cell.z &&
        Math.abs(current.y - landing.y) <= 0.75,
    );
  const footing = bot.blockAt(feet);
  const grounded = Boolean(
    (bot.entity.onGround !== false && readFootContact(bot)) ||
      footing?.name === "water" ||
      (footing && CLIMBABLE_BLOCK_NAMES.has(footing.name)),
  );
  const approach = measureDestination(
    { destination: target, until: { distance: arrivalRange } },
    {
      position: current,
      controls: { grounded },
      ...live,
    },
  );
  const landingReached = Boolean(approach?.reached && (!standExactCell || sameCell));
  const requestedReached = live.resolvedDestination ? distance <= arrivalRange : landingReached;
  const arrived = !isCancelled() && landingReached && requestedReached;
  const metres = Number(distance.toFixed(1));
  const at = "(" + formatBlockKey(feet) + "), dist=" + metres + "m";
  function blockedReason() {
    if (live.destinationGap) return live.destinationGap;
    if (isCancelled()) return "travel interrupted";
    if (!grounded) return "waiting for stable footing";
    if (live.destinationUnverified) return "destination is not loaded";
    if (live.destinationSeparated) return "a floor still separates you from the target";
    const obstacle = live.resolvedDestination && bot.blockAt(requested.floored());
    if (obstacle?.boundingBox === "block" && !isWalkableStandingFootBlock(obstacle.name))
      return "target cell (" + formatBlockKey(requested) + ") is occupied by " + obstacle.name;
    if (standExactCell && !sameCell)
      return "did not enter the target cell (" + formatBlockKey(cell) + ")";
    if (result && !result.ok) return result.summary;
    return "outside the requested arrival tolerance";
  }
  const reason = arrived ? undefined : blockedReason();
  return {
    ok: arrived,
    summary: arrived
      ? "Moved to " + targetLabel + " (now at " + at + ")."
      : "Could not reach " + targetLabel + " (" + reason + ", now at " + at + ").",
    data: {
      ...result?.data,
      ...snap,
      pos: { x: current.x, y: current.y, z: current.z },
      feet_cell: feet,
      distance_m: metres,
      arrival_range_m: arrivalRange,
      within_pickup_reach: distance <= 1.5,
      target_cell_reached: sameCell,
      requested_pos: params.pos ?? target,
      landing_reached: landingReached,
      requested_reached: requestedReached,
      arrived,
      ...(live.destinationGap && live.resolvedDestination && { suggested_pos: cell }),
      ...(!arrived && { blocked_reason: reason }),
    },
  };
}
