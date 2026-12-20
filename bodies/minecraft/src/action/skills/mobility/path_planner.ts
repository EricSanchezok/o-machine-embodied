/**
 * Pure-3D Incremental Path Planner & Ping-Pong Loop Guard (`action/skills/mobility/path_planner.ts`).
 *
 * Responsibility:
 * - Drive `mineflayer-pathfinder`'s `getPathFromTo` generator across multiple 50ms locomotion ticks
 *   (`30ms` per slice, `450–750ms` total budget) so complex multi-room indoor exits, fenced porches,
 *   and 50–100m loaded 3D routes are solved without hitting `getPathTo`'s hidden 40ms `tickTimeout`
 *   cap or blocking Node's event loop.
 * - Explicitly inspect `route.status` (`"success" | "partial" | "timeout" | "noPath"`) and accept
 *   timed-out partial frontier paths ONLY when they make genuine monotonic progress toward the goal.
 * - Detect dead-end ping-pong oscillation cleanly (`GoalProgressGuard`) while NEVER falsely aborting
 *   valid U-shaped detours (e.g. walking away from an outdoor east target to exit a south door first)
 *   as long as the bot advances monotonically along a complete `"success"` 3D path.
 */

import { DEFAULT_SLICE_BUDGET_MS } from "../../../shared/timing.js";
import type { Bot } from "mineflayer";
import pathfinder from "mineflayer-pathfinder";
import {
  canTraverseEdge,
  hasClearance,
  resolveStride,
  stepObstacle,
} from "../../../observation/read/clearance.js";
import { Vec3 } from "vec3";

import { HAZARD_BLOCK_NAMES } from "../../../knowledge/blocks.js";
import {
  getBlockShapes,
  getPathfinderEx,
  type PathfinderResultLike,
} from "../../../shared/mineflayer_ext.js";
import { type DoorAwareMovementInstance, normalizeRouteWaypoints } from "../primitives/navigation.js";

const PATH_MOVEMENT_HAZARDS = new Set<string>(HAZARD_BLOCK_NAMES);

export function clearStep(bot: Bot, delta: Vec3): boolean {
  const feet = bot.entity.position;
  const length = Math.hypot(delta.x, delta.z);
  if (length < 0.05 || Math.abs(delta.y) > 0.6) return false;
  // The lookahead samples the corridor. The controller takes a specific
  // stride there, which can land in a different cell between two samples.
  if (!resolveStride(bot, feet, delta, false)) return false;
  if (length <= 0.45) return true;
  const reach = Math.min(length, 3.2);
  let from = feet;
  for (let distance = 0.45; ; distance += 0.45) {
    const to = feet.plus(delta.scaled(Math.min(distance, reach) / length));
    if (stepObstacle(bot, from, to)) return false;
    if (distance >= reach) return true;
    from = to;
  }
}

/** A voxel route starts at the top of a solid cell even when our feet still
 * occupy its lower tread. Find a supported step before turning into the next cell. */
export function approachUpperTread(bot: Bot, here: Vec3, next: Vec3): Vec3 | undefined {
  const climb = next.y - here.y;
  if (!bot.entity.onGround || climb <= 0) return;
  const cell = here.floored();
  const foot = bot.blockAt(cell);
  if (!foot || PATH_MOVEMENT_HAZARDS.has(foot.name)) return;
  const shapes = getBlockShapes(foot);
  if (!shapes || shapes.length < 2) return;
  // Even a half-step needs a separate approach when turning past a projecting corner.
  if (climb <= 0.6 && hasClearance(bot, here, next)) return;
  const candidates: Vec3[] = [];
  for (const shape of shapes) {
    const [x0, , z0, x1, h, z1] = shape as [number, number, number, number, number, number];
    const rise = cell.y + h - here.y;
    if (rise <= 0.001 || rise > 0.6) continue;
    const pt = cell.offset((x0 + x1 + 1) / 4, h, (z0 + z1 + 1) / 4);
    if (hasClearance(bot, here, pt) && hasClearance(bot, pt, next, true)) candidates.push(pt);
  }
  return candidates.sort((a, b) => a.distanceTo(next) - b.distanceTo(next))[0];
}

/**
 * Monotonically advances `pathIndex` past reached or already-overshot A* nodes and picks a smooth
 * pure-pursuit lookahead carrot `2.0–3.2m` ahead along `activePath` so sprinting never overshoots
 * a stale tile center and triggers a 180° emergency brake.
 */
export function advancePathCarrot(
  bot: Bot,
  here: Vec3,
  activePath: readonly Vec3[],
  pathIndex: number,
): { pathIndex: number; carrot: Vec3 | null } {
  let idx = Math.max(0, pathIndex);
  while (idx < activePath.length) {
    const node = activePath[idx]!;
    const horiz = Math.hypot(node.x - here.x, node.z - here.z);
    const dy = node.y - here.y;
    // Overlapping the landing in XZ does not prove the feet left the old tread.
    const reachedVertical = Math.abs(dy) <= 0.35;
    if (!reachedVertical || horiz >= 1.45) break;
    const next = activePath[idx + 1];
    // A short path can consist of just the next cell. Dropping that cell
    // before entry leaves no steering target and repeats the same search.
    if (!next && !here.floored().equals(node.floored())) break;
    // If we already passed `node` along the horizontal segment toward `next`, skip monotonically.
    if (horiz >= 0.72) {
      if (!next) break;
      const segX = next.x - node.x;
      const segZ = next.z - node.z;
      const toNodeX = node.x - here.x;
      const toNodeZ = node.z - here.z;
      if (segX * toNodeX + segZ * toNodeZ >= -0.15) break;
    }
    // Near a corner, proximity or projection alone can skip the only clear approach.
    if (next && next.y - here.y > 1.25) break;
    if (next && horiz > 0.05 && !resolveStride(bot, here, next.minus(here), true)) break;
    idx++;
  }

  if (idx >= activePath.length) {
    return { pathIndex: idx, carrot: null };
  }

  const immediate = activePath[idx]!;
  // Keep exact step-up node when climbing a ledge so jump triggers at the right edge.
  if (immediate.y - here.y > 0.35) {
    return { pathIndex: idx, carrot: immediate };
  }

  let carrot: Vec3 | null = null;
  for (let j = idx; j < activePath.length; j++) {
    const pt = activePath[j]!;
    const dist = Math.hypot(pt.x - here.x, pt.z - here.z);
    if (dist > 3.2) break;
    const dy = pt.y - here.y;
    if (dy > 0.35 || dy < -0.55) {
      // Stop lookahead right before a climb or drop so we don't diagonal-cut a ledge.
      break;
    }
    if (clearStep(bot, pt.minus(here))) {
      carrot = pt;
    }
  }
  return { pathIndex: idx, carrot: carrot ?? immediate };
}

export function isPathAheadBlocked(
  bot: Bot,
  activePath: readonly Vec3[],
  pathIndex: number,
): boolean {
  const end = Math.min(activePath.length, pathIndex + 2);
  for (let i = pathIndex; i < end; i++) {
    const node = activePath[i]!;
    const from = i === pathIndex ? bot.entity.position : activePath[i - 1]!;
    if (!canTraverseEdge(bot, from, node, { mayOpen: true, maxDrop: 3, allowWater: true })) return true;
  }
  return false;
}

export function computePathDeviation(
  here: Vec3,
  activePath: readonly Vec3[],
  pathIndex: number,
): number {
  if (activePath.length === 0 || pathIndex >= activePath.length) return Infinity;
  const cur = activePath[pathIndex]!;
  let minDist = Math.hypot(cur.x - here.x, cur.z - here.z);
  if (pathIndex > 0) {
    const prev = activePath[pathIndex - 1]!;
    minDist = Math.min(minDist, Math.hypot(prev.x - here.x, prev.z - here.z));
  }
  if (Math.abs(cur.y - here.y) > 1.8) return Infinity;
  return minDist;
}

export const DEFAULT_TOTAL_BUDGET_MS = 450;
export const LONG_ROUTE_TOTAL_BUDGET_MS = 750;
const MIN_PARTIAL_NET_GAIN_M = 2.0;
const SHORT_PARTIAL_NET_GAIN_M = 0.75;

export type PathPlanStep =
  | { state: "searching"; slices: number }
  | {
      state: "ready";
      status: "success" | "partial";
      path: Vec3[];
      goal: Vec3;
      netGainM: number;
    }
  | {
      state: "blocked";
      reason: "no_path" | "no_progress_partial";
      visitedNodes: number;
      bestDistM: number;
    };

export interface IncrementalPathStepOptions {
  canExtend?: (from: Vec3) => boolean;
  goalRange?: number;
  totalBudgetMs?: number;
  sliceBudgetMs?: number;
  nowMs?: number;
}

interface PendingSearch {
  generator: Generator<{ result: PathfinderResultLike; astarContext?: unknown }, void, unknown>;
  startPos: Vec3;
  goalPos: Vec3;
  goalRange: number;
  startedAtMs: number;
  totalBudgetMs: number;
  maxSlices: number;
  slices: number;
}

function finalizePathResult(
  bot: Bot,
  result: PathfinderResultLike | undefined,
  startPos: Vec3,
  goalPos: Vec3,
  canExtend?: (from: Vec3) => boolean,
): PathPlanStep {
  const startDist = startPos.distanceTo(goalPos);
  if (!result) {
    return { state: "blocked", reason: "no_path", visitedNodes: 0, bestDistM: startDist };
  }
  const rawPath = Array.isArray(result.path) ? result.path : [];
  const status = result.status ?? (rawPath.length > 0 ? "success" : "noPath");

  if (rawPath.length === 0 || (status === "noPath" && !canExtend)) {
    return {
      state: "blocked",
      reason: "no_path",
      visitedNodes: result.visitedNodes ?? 0,
      bestDistM: startDist,
    };
  }

  normalizeRouteWaypoints(bot, rawPath);
  const path = rawPath.map((n) => new Vec3(n.x, n.y, n.z));
  const tread = approachUpperTread(bot, startPos, path[0]!);
  if (tread && status === "success") path.unshift(tread);
  const endPos = path[path.length - 1]!;
  const endDist = endPos.distanceTo(goalPos);
  const netGainM = startDist - endDist;

  if (status === "noPath") {
    // An exhausted search may reach the start of an authorized span. It
    // never proves arrival, and a partial route alone cannot authorize a write.
    if (netGainM > 0 && !endPos.floored().equals(startPos.floored()) && canExtend?.(endPos))
      return { state: "ready", status: "partial", path, goal: goalPos.clone(), netGainM };
    return {
      state: "blocked",
      reason: "no_path",
      visitedNodes: result.visitedNodes ?? 0,
      bestDistM: endDist,
    };
  }
  if (status === "success") {
    return {
      state: "ready",
      status: "success",
      path,
      goal: goalPos.clone(),
      netGainM,
    };
  }

  // Timed-out / final partial path: accept ONLY as a valid 3D frontier advance when it genuinely
  // moves closer to the goal (reject dead-end wall corners where netGainM < minGain).
  const minGain = startDist <= 4 ? SHORT_PARTIAL_NET_GAIN_M : MIN_PARTIAL_NET_GAIN_M;
  if (path.length >= 2 && netGainM >= minGain) {
    return {
      state: "ready",
      status: "partial",
      path,
      goal: goalPos.clone(),
      netGainM,
    };
  }
  return {
    state: "blocked",
    reason: "no_progress_partial",
    visitedNodes: result.visitedNodes ?? 0,
    bestDistM: endDist,
  };
}

/**
 * Multi-tick incremental pure-3D A* driver backed by `bot.pathfinder.getPathFromTo`.
 * Preserves the open/closed A* heap across 50ms locomotion frames until solved, noPath, or budget cap.
 */
export class Incremental3DPathPlanner {
  private pending: PendingSearch | null = null;

  reset(): void {
    this.pending = null;
  }

  isSearching(): boolean {
    return this.pending !== null;
  }

  step(
    bot: Bot,
    movements: DoorAwareMovementInstance,
    startPos: Vec3,
    goalPos: Vec3,
    options: IncrementalPathStepOptions = {},
  ): PathPlanStep {
    // The caller still needs movement. An adjacent goal inside GoalNear's
    // radius would return a successful empty path, even across two levels.
    const radius = options.goalRange ?? 1;
    const goalRange = startPos.floored().distanceTo(goalPos.floored()) <= radius ? 0 : radius;
    const nowMs = options.nowMs ?? Date.now();
    const sliceBudgetMs = Math.max(10, options.sliceBudgetMs ?? DEFAULT_SLICE_BUDGET_MS);
    const totalBudgetMs =
      options.totalBudgetMs ??
      (startPos.distanceTo(goalPos) > 40 ? LONG_ROUTE_TOTAL_BUDGET_MS : DEFAULT_TOTAL_BUDGET_MS);

    if (
      this.pending &&
      (this.pending.goalPos.distanceTo(goalPos) > 1.5 ||
        this.pending.goalRange !== goalRange ||
        this.pending.startPos.distanceTo(startPos) > 6.0)
    ) {
      this.pending = null;
    }

    const pf = getPathfinderEx(bot);
    if (!pf) {
      this.pending = null;
      return {
        state: "blocked",
        reason: "no_path",
        visitedNodes: 0,
        bestDistM: startPos.distanceTo(goalPos),
      };
    }

    if (!this.pending) {
      const goalObj = new pathfinder.goals.GoalNear(goalPos.x, goalPos.y, goalPos.z, goalRange);
      if (typeof pf.getPathFromTo === "function") {
        const generator = pf.getPathFromTo(movements, startPos, goalObj, {
          timeout: totalBudgetMs,
          tickTimeout: sliceBudgetMs,
        });
        const maxSlices = Math.max(4, Math.ceil(totalBudgetMs / sliceBudgetMs) + 3);
        this.pending = {
          generator,
          startPos: startPos.clone(),
          goalPos: goalPos.clone(),
          goalRange,
          startedAtMs: nowMs,
          totalBudgetMs,
          maxSlices,
          slices: 0,
        };
      } else if (typeof pf.getPathTo === "function") {
        // Lightweight single-shot adapter for minimal test stubs that omit `getPathFromTo`.
        const result = pf.getPathTo(movements, goalObj, totalBudgetMs);
        return finalizePathResult(bot, result, startPos, goalPos, options.canExtend);
      } else {
        return {
          state: "blocked",
          reason: "no_path",
          visitedNodes: 0,
          bestDistM: startPos.distanceTo(goalPos),
        };
      }
    }

    const active = this.pending;
    const iter = active.generator.next();
    active.slices += 1;

    if (iter.done || !iter.value?.result) {
      this.pending = null;
      return {
        state: "blocked",
        reason: "no_path",
        visitedNodes: 0,
        bestDistM: active.startPos.distanceTo(active.goalPos),
      };
    }

    const result = iter.value.result;
    if (result.status === "partial" && active.slices < active.maxSlices) {
      return { state: "searching", slices: active.slices };
    }

    this.pending = null;
    return finalizePathResult(bot, result, active.startPos, active.goalPos, options.canExtend);
  }
}

export interface GoalProgressCheck {
  blocked: boolean;
  reason?: "no_path" | "ping_pong";
}

/**
 * Tracks monotonic net progress toward the active navigation goal.
 * - Immediately stops dead-end ping-pong oscillation (even when local jitter > 0.45m keeps resetting
 *   micro-displacement timers) after 2 consecutive blocked/non-progress plans or 8.5s without net gain.
 * - Preserves valid U-shaped detours (e.g. walking west to exit a house door before heading east)
 *   whenever the bot is monotonically advancing along a complete `"success"` 3D A* path.
 */
export class GoalProgressGuard {
  private goalAnchor: Vec3 | null = null;
  private bestGoalDistM = Number.POSITIVE_INFINITY;
  private lastGoalProgressMs = 0;
  private activePathKind: "none" | "complete" | "partial" = "none";
  private highestPathIndex = 0;
  private consecutiveBlockedPlans = 0;
  private replanOriginAnchor: Vec3 | null = null;
  private replanAnchorSinceMs = 0;
  private replanCountInAnchor = 0;

  reset(nowMs = Date.now()): void {
    this.goalAnchor = null;
    this.bestGoalDistM = Number.POSITIVE_INFINITY;
    this.lastGoalProgressMs = nowMs;
    this.activePathKind = "none";
    this.highestPathIndex = 0;
    this.consecutiveBlockedPlans = 0;
    this.replanOriginAnchor = null;
    this.replanAnchorSinceMs = nowMs;
    this.replanCountInAnchor = 0;
  }

  observePosition(
    here: Vec3,
    goal: Vec3,
    pathIndex: number,
    pathLength: number,
    nowMs: number,
  ): void {
    const dist = here.distanceTo(goal);
    if (!this.goalAnchor) {
      this.goalAnchor = goal.clone();
      this.bestGoalDistM = dist;
      this.lastGoalProgressMs = nowMs;
      this.consecutiveBlockedPlans = 0;
      this.replanOriginAnchor = here.clone();
      this.replanAnchorSinceMs = nowMs;
      this.replanCountInAnchor = 0;
      return;
    }

    // The leader moving changes distance, never the evidence about our own motion.
    if (this.goalAnchor.distanceTo(goal) > 2) {
      this.goalAnchor = goal.clone();
      this.bestGoalDistM = dist;
    }
    if (here.distanceTo(this.goalAnchor) <= this.bestGoalDistM - 0.8) {
      this.bestGoalDistM = here.distanceTo(this.goalAnchor);
      this.lastGoalProgressMs = nowMs;
      this.consecutiveBlockedPlans = 0;
    }

    if (this.activePathKind === "complete" && pathLength > 0 && pathIndex > this.highestPathIndex) {
      this.highestPathIndex = pathIndex;
      if (this.replanOriginAnchor && this.replanOriginAnchor.distanceTo(here) >= 1) {
        this.lastGoalProgressMs = nowMs;
      }
    }
  }

  recordPlanResult(step: PathPlanStep, here: Vec3, nowMs: number): void {
    if (step.state === "searching") return;

    if (step.state === "blocked") {
      this.activePathKind = "none";
      this.consecutiveBlockedPlans += 1;
      return;
    }

    this.activePathKind = step.status === "success" ? "complete" : "partial";
    this.highestPathIndex = 0;
    if (step.status === "success") {
      this.consecutiveBlockedPlans = 0;
    }

    if (!this.replanOriginAnchor || here.distanceTo(this.replanOriginAnchor) > 2.5) {
      this.replanOriginAnchor = here.clone();
      this.replanAnchorSinceMs = nowMs;
      this.replanCountInAnchor = 1;
    } else {
      this.replanCountInAnchor += 1;
    }
  }

  checkBlocked(nowMs: number): GoalProgressCheck {
    if (this.consecutiveBlockedPlans >= 2) {
      return { blocked: true, reason: "no_path" };
    }
    if (
      this.goalAnchor &&
      this.activePathKind !== "complete" &&
      nowMs - this.lastGoalProgressMs > 8_500
    ) {
      return { blocked: true, reason: "ping_pong" };
    }
    if (
      this.goalAnchor &&
      this.replanCountInAnchor >= 3 &&
      nowMs - this.replanAnchorSinceMs > 10_000 &&
      nowMs - this.lastGoalProgressMs > 8_500
    ) {
      return { blocked: true, reason: "ping_pong" };
    }
    return { blocked: false };
  }
}

/**
 * Checks whether direct swimming toward `delta` is safe (clear at head height `y = 1` and
 * climb headroom `y = 1..climb` when ascending toward a bank; stepping onto a solid shoreline
 * bank requires at least 2 empty cells above the bank block).
 */
export function canSwimToward(bot: Bot, delta: Vec3): boolean {
  const distance = Math.hypot(delta.x, delta.z);
  if (distance < 0.05) return false;
  for (const reach of [0.45, 0.9]) {
    const scale = Math.min(distance, reach) / distance;
    const next = bot.entity.position.offset(delta.x * scale, 0, delta.z * scale).floored();
    const feet = bot.blockAt(next);
    const below = bot.blockAt(next.offset(0, -1, 0));
    if (
      !feet ||
      !below ||
      PATH_MOVEMENT_HAZARDS.has(feet.name) ||
      PATH_MOVEMENT_HAZARDS.has(below.name)
    ) {
      return false;
    }
    const minHeadroom = feet.boundingBox !== "empty" ? 2 : 1;
    const climb = Math.max(
      minHeadroom,
      Math.min(4, Math.floor(bot.entity.position.y + delta.y) - next.y),
    );
    for (let y = 1; y <= climb; y++) {
      const cell = bot.blockAt(next.offset(0, y, 0));
      if (!cell || PATH_MOVEMENT_HAZARDS.has(cell.name)) return false;
      if (cell.boundingBox !== "empty") return false;
    }
    if (
      feet.name !== "water" &&
      feet.boundingBox === "empty" &&
      below.name !== "water" &&
      below.boundingBox === "empty"
    ) {
      return false;
    }
  }
  return true;
}
