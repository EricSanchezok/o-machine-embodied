import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { formatBlockKey, type DestinationReading } from "../../shared/coords.js";
import { hasTravelSupport } from "./clearance.js";
import { isStandableCell, resolveStandableTarget } from "./terrain_graph.js";

/** Check a walker's already resolved landing against the live world. */
export function reachedLanding(bot: Bot, goal: Vec3, radius: number): boolean {
  const here = bot.entity.position;
  return (
    here.distanceTo(goal) <= radius &&
    hasTravelSupport(bot) &&
    isStandableCell(bot, goal.floored()) &&
    !floorSeparates(bot, here, goal, radius)
  );
}

/** Compare the two block cells, independent of where the player is standing
 * inside either one. A plausible landing outside this budget is a suggestion. */
export function readGroundDestination(
  bot: Bot,
  here: Vec3,
  requested: Vec3,
  radius: number,
  exact = false,
): DestinationReading {
  const landing = resolveStandableTarget(bot, here, requested, { allowAdjacentSnap: true });
  const { targetLoaded, originalStandable, pos, snapped } = landing;
  const usable = targetLoaded && (originalStandable || snapped);
  const offset = snapped ? pos.floored().distanceTo(requested.floored()) : 0;
  const goal = snapped ? pos : requested;
  const tile = targetLoaded && !originalStandable ? bot.blockAt(requested.floored()) : undefined;
  const occupied = tile?.boundingBox === "block";
  let gap: string | undefined;
  if (targetLoaded && (!usable || (snapped && (exact || offset > radius)))) {
    const problem = occupied
      ? "target cell (" + formatBlockKey(requested) + ") is occupied by " + tile.name
      : "no solid floor under (" + formatBlockKey(requested) + ") or insufficient clearance";
    const suggestion = snapped
      ? " The available landing (" +
        formatBlockKey(pos) +
        ") is " +
        offset.toFixed(1) +
        " blocks from the requested cell, outside " +
        (exact ? "the exact cell" : "the " + radius + " block tolerance") +
        "."
      : " No safe landing found nearby.";
    gap = problem + "." + suggestion;
  }
  return {
    ...(snapped && {
      resolvedDestination: { pos, snappedFromY: requested.y, snapDeltaY: landing.snapDeltaY },
    }),
    ...(!usable && { destinationUnverified: true }),
    ...(gap && { destinationGap: gap }),
    ...(usable && !gap && floorSeparates(bot, here, goal, radius) && { destinationSeparated: true }),
  };
}

/** A numerical arrival radius cannot connect different stories of a building.
 * Inspect the space over the lower feet only while in range. A slope or an
 * open shaft can span several heights without putting a ceiling in the way. */
export function floorSeparates(bot: Bot, here: Vec3, goal: Vec3, radius: number) {
  if (here.distanceTo(goal) > radius) return false;
  const lower = (here.y < goal.y ? here : goal).floored();
  const upper = Math.floor(Math.max(here.y, goal.y));
  for (let y = lower.y + 2; y < upper; y++) {
    const block = bot.blockAt(lower.offset(0, y - lower.y, 0));
    if (!block || block.boundingBox === "block") return true;
  }
  return false;
}
