/**
 * Action Skills (`action/skills/locomotion.ts`) — Unified human-like continuous movement &
 * elastic loose-tether companionship controller.
 *
 * Responsibility:
 * - Drive 50ms locomotion controls using `AttentionController` + `HeadKinematics` (zero linear
 *   gimbal servos and zero non-combat backward crab-walking).
 * - Smooth path corners via pure-pursuit lookahead waypoints along A* paths.
 * - Perform natural rhythmic sprint-jumps on clear flat runways when `gait === "run"`.
 * - Implement Elastic Accompany (`mode === "follow"`): adaptive open/confined comfort corridors,
 *   velocity-predictive parallel stride, zero `<1.5m` magnet bounce-back, graceful personal-space
 *   lateral yield, auto catch-up stride, and subtle speech listening beat.
 */

import { CLIMBABLE_BLOCK_NAMES } from "../../../knowledge/mobility.js";
import type { Bot } from "mineflayer";
import { readPassage } from "../../../observation/read/passage.js";
import { canWalkDirectly, climbStride, hasClearance, hasTravelSupport, resolveStride } from "../../../observation/read/clearance.js";
import { Vec3 } from "vec3";

import { evaluateTacticalPositions } from "../../../observation/read/tactical_terrain.js";
import {
  isStandableCell,
  resolveStandableTarget,
  type ResolvedStandableTarget,
} from "../../../observation/read/terrain_graph.js";
import { floorSeparates } from "../../../observation/read/destination.js";
import { APPROACH_DISTANCE, distanceBetween, inWalkingRange } from "../../../shared/coords.js";
import { delay } from "../../../shared/timing.js";
import type { PartnerSpatialState } from "../../eqs.js";
import { CompanionMotion } from "./companion_motion.js";
import {
  buildDoorAwareMovements,
  closePassedFenceGates,
  openClosedDoorAlongPath,
  type OpenedFenceGateRecord,
} from "../primitives/navigation.js";
import { applyMovementControls, type MotionControls } from "./movement_controls.js";
import { canExtendPassage, extendPassage } from "../primitives/traversal_primitives.js";
import { escapeSuffocation } from "./entrapment.js";
import {
  advancePathCarrot,
  canSwimToward,
  computePathDeviation,
  DEFAULT_TOTAL_BUDGET_MS,
  GoalProgressGuard,
  Incremental3DPathPlanner,
  isPathAheadBlocked,
  LONG_ROUTE_TOTAL_BUDGET_MS,
} from "./path_planner.js";

const PATH_DEVIATION_REPLAN_M = 1.8;
const PATH_GOAL_SHIFT_REPLAN_M = 1.5;
const PATH_GOAL_REPLAN_MIN_INTERVAL_MS = 320;
const FRONTIER_REFRESH_INTERVAL_MS = 500;
const BLOCKED_REPLAN_RETRY_MS = 250;
const EXPLORE_ROLL_TRIGGER_M = 3.5;
const EXPLORE_ROLL_STEP_M = 10;
const EXPLORE_MAX_RUN_M = 28;

export interface ContinuousMoveOptions {
  arrivalRange?: number;
  obstacles?: import("../../../observation/record/mobility_record.js").RouteObstacles;
  followStep?: () => Vec3 | undefined;
  /** When true on `mode === "travel"`, smoothly roll the exploration anchor forward instead of hard-braking every 7m. */
  continuousExplore?: boolean;
  /** Clear movement control states when exiting via cancellation (default true; executor passes false so replacement tasks aren't wiped). */
  clearOnCancel?: boolean;
}

/** Finds the closest nearby non-self player for idle social mirroring and crosshair courtesy. */
function findNearestPartnerState(bot: Bot): PartnerSpatialState | null {
  if (!bot.entity) return null;
  const here = bot.entity.position;
  let best: { state: PartnerSpatialState; dist: number } | null = null;
  for (const [name, player] of Object.entries(bot.players ?? {})) {
    if (name === bot.username || !player?.entity?.position) continue;
    const ent = player.entity;
    const dist = ent.position.distanceTo(here);
    if (dist > 12) continue;
    if (!best || dist < best.dist) {
      best = {
        dist,
        state: {
          pos: ent.position,
          yaw: Number.isFinite(ent.yaw) ? ent.yaw : 0,
          pitch: Number.isFinite(ent.pitch) ? ent.pitch : 0,
          isMoving: false,
          isSneaking: Boolean(
            (ent as { crouching?: boolean }).crouching ||
              ((Number((ent as { metadata?: unknown[] }).metadata?.[0] ?? 0) & 0x02) !== 0),
          ),
          heldItem: (ent as { heldItem?: { name?: string } }).heldItem?.name ?? null,
        },
      };
    }
  }
  return best?.state ?? null;
}

export type MoveOutcomeReason =
  | "arrived"
  | "target_gone"
  | "pickup_unconfirmed"
  | "route_blocked"
  | "still_in_water"
  | "interrupted";

export interface ContinuousMoveOutcome {
  ok: boolean;
  detail: string;
  reason: MoveOutcomeReason;
}

export async function moveContinuously(
  bot: Bot,
  mode: "hold" | "exit" | "follow" | "travel" | "approach" | "away" | "surface" | "collect",
  locate: () => {
    pos: Vec3;
    yaw?: number;
    pitch?: number;
    name?: string;
    isSneaking?: boolean;
    heldItem?: string | null;
  } | null,
  controls: () => MotionControls,
  cancelled: () => boolean,
  options: ContinuousMoveOptions = {},
): Promise<ContinuousMoveOutcome> {
  const started = Date.now();
  let activePath: Vec3[] = [];
  let pathIndex = 0;
  let pathGoal: Vec3 | null = null;
  let pathComputedAtMs = 0;
  let lastBlockedPlanAtMs = 0;
  let routeStatus = "no walkable 3D path";
  const planner = new Incremental3DPathPlanner();
  const progressGuard = new GoalProgressGuard();
  let cachedTravelResolution: {
    rawKey: string;
    resolved: ResolvedStandableTarget;
    checkedAtMs: number;
  } | null = null;
  let companion = new CompanionMotion();
  let rollingExploreGoal: Vec3 | null = null;
  let rollingExploreDir: { x: number; z: number } | null = null;
  const exploreOrigin = bot.entity.position.clone();
  let stepping = false;
  let lastProgress = started;
  let previous = bot.entity.position.clone();
  let holdAnchor = bot.entity.position.clone();
  let movements: ReturnType<typeof buildDoorAwareMovements> | undefined;
  let allowClosedFenceGates = false;
  const lastSprintJumpMs = { value: 0 };
  const doorCooldownByKey = new Map<string, number>();
  const openedFenceGates = new Map<string, OpenedFenceGateRecord>();
  const doorOpenState = { openingInFlight: false, lastPruneMs: 0 };

  try {
    while (!cancelled()) {
      const now = Date.now();
      const here = bot.entity.position;
      const inWater = Boolean((bot.entity as { isInWater?: boolean }).isInWater);
      const settings = controls();
      // Reset anchors, cached path, & stale EQS/ambient state immediately after any server teleport.
      if (here.distanceTo(previous) > 4.0) {
        holdAnchor = here.clone();
        previous = here.clone();
        activePath = [];
        pathIndex = 0;
        pathGoal = null;
        planner.reset();
        progressGuard.reset(now);
        cachedTravelResolution = null;
        rollingExploreGoal = null;
        companion = new CompanionMotion();
        settings.ambient?.clearActive();
        settings.attention.clearAmbientTarget();
      }
      const destination = locate();
      if (!destination) {
        return {
          ok: false,
          detail: "The selected instance is no longer visible.",
          reason: cancelled() ? "interrupted" : "target_gone",
        };
      }
      let effectiveDestinationPos = destination.pos;
      let routeTarget: Vec3 | null = null;
      if (options.continuousExplore && mode === "travel") {
        if (!rollingExploreGoal) {
          rollingExploreGoal = destination.pos.clone();
          const ex = destination.pos.x - here.x;
          const ez = destination.pos.z - here.z;
          const elen = Math.hypot(ex, ez);
          if (elen > 0.2) rollingExploreDir = { x: ex / elen, z: ez / elen };
        }
        if (rollingExploreDir && rollingExploreGoal) {
          const distToRoll = Math.hypot(
            rollingExploreGoal.x - here.x,
            rollingExploreGoal.z - here.z,
          );
          const distFromOrigin = Math.hypot(
            here.x - exploreOrigin.x,
            here.z - exploreOrigin.z,
          );
          if (distToRoll < EXPLORE_ROLL_TRIGGER_M && distFromOrigin < EXPLORE_MAX_RUN_M) {
            rollingExploreGoal = new Vec3(
              rollingExploreGoal.x + rollingExploreDir.x * EXPLORE_ROLL_STEP_M,
              here.y,
              rollingExploreGoal.z + rollingExploreDir.z * EXPLORE_ROLL_STEP_M,
            );
            cachedTravelResolution = null;
          }
          effectiveDestinationPos = rollingExploreGoal;
        }
      }
      if (mode === "travel") {
        const rawCell = effectiveDestinationPos.floored();
        const rawKey = `${rawCell.x},${rawCell.y},${rawCell.z}`;
        const needRefresh =
          !cachedTravelResolution ||
          cachedTravelResolution.rawKey !== rawKey ||
          (cachedTravelResolution.resolved.isFrontier &&
            (now - cachedTravelResolution.checkedAtMs >= FRONTIER_REFRESH_INTERVAL_MS ||
              here.distanceTo(cachedTravelResolution.resolved.pos) < 8));
        if (needRefresh) {
          cachedTravelResolution = {
            rawKey,
            resolved: resolveStandableTarget(bot, here, effectiveDestinationPos, {
              maxVerticalSnap: 12,
              allowAdjacentSnap: true,
              maxFrontierBlocks: 56,
            }),
            checkedAtMs: now,
          };
        }
        const resolved = cachedTravelResolution!.resolved;
        routeTarget = resolved.pos;
        if (options.arrivalRange === undefined && resolved.snapped && !resolved.isFrontier) {
          // Ground-snapped loaded destination replaces mid-air/buried Y for arrival & movement.
          effectiveDestinationPos = resolved.pos;
        }
      }
      let delta = effectiveDestinationPos.minus(here);
      const horizontal = Math.hypot(delta.x, delta.z);
      let effectiveGait = settings.gait;
      let ambientCrouchHold = false;
      let allowHoldStep = false;
      let ambientStepActive = false;
      let courtesyStepActive = false;
      let rejoining = false;

      if (mode === "surface" && !inWater) {
        return { ok: true, detail: "Left water.", reason: "arrived" };
      }
      if (mode === "surface" && now - started > 3_500) {
        return {
          ok: false,
          detail: "Still in water. Check air and nearby exits.",
          reason: "still_in_water",
        };
      }

      if (mode === "hold") {
        if (settings.ambient) {
          const ambientOut = settings.ambient.update({
            bot,
            mode: "hold",
            anchorPos: holdAnchor,
            partner: findNearestPartnerState(bot),
            allowAmbientDrift: Boolean(settings.allowAmbientDrift),
            hasDanger: Boolean(settings.hasDanger),
            gazeIsNatural: settings.attention.getExplicitGaze().kind === "natural",
            nowMs: now,
          });
          settings.attention.setAmbientTarget(ambientOut.lookTarget);
          ambientCrouchHold = ambientOut.crouchHold;
          if (ambientOut.moveTo) {
            delta = ambientOut.moveTo.minus(here);
            allowHoldStep = Math.hypot(delta.x, delta.z) > 0.7;
            ambientStepActive = allowHoldStep;
          } else {
            delta = new Vec3(0, 0, 0);
          }
        } else {
          delta = new Vec3(0, 0, 0);
        }
      } else if (mode === "follow") {
        const motion = companion.step(bot, destination, settings, now, options.followStep);
        delta = motion.delta;
        effectiveGait = motion.gait;
        courtesyStepActive = motion.purpose === "yield";
        ambientStepActive = motion.purpose === "ambient" && delta.norm() > 0.7;
        ambientCrouchHold = Boolean(motion.crouch);
        rejoining = motion.purpose === "rejoin";
        // A trail sample guides this stride. Recovery still routes to the companion.
        if (rejoining) routeTarget = destination.pos;
      }

      // Retreat safely to >= 12m (pathfinding around walls rather than backing 2m into corners).
      const safeAwayDistance = 12;
      if (mode === "away") {
        if (horizontal >= safeAwayDistance) {
          return {
            ok: true,
            detail: `Made safe distance (${horizontal.toFixed(1)}m).`,
            reason: "arrived",
          };
        }
        effectiveGait = "run";
        delta =
          horizontal < 0.1
            ? new Vec3(0, 0, safeAwayDistance)
            : delta.scaled(-safeAwayDistance / horizontal);
      }

      const distance = Math.hypot(delta.x, delta.z);
      if (mode === "exit" && !inWater && here.y >= destination.pos.y - 0.15 && bot.entity.onGround)
        return { ok: true, detail: "Standing on dry ground.", reason: "arrived" };

      const stop: number =
        mode === "exit"
          ? 0.15
          : mode === "approach"
            ? APPROACH_DISTANCE
            : mode === "collect"
              ? 0.45
              : mode === "follow"
                ? rejoining
                  ? 0.35
                  : stepping
                    ? 0.85
                    : 1.65
                : 1.05;
      const explicitRange = mode === "travel" ? options.arrivalRange : undefined;
      const outsideRange = rejoining
        ? delta.norm() > stop
        : explicitRange === undefined
          ? !inWalkingRange(distance, delta.y, stop)
          : distanceBetween(here, effectiveDestinationPos) > explicitRange ||
            !hasTravelSupport(bot) ||
            !isStandableCell(bot, effectiveDestinationPos.floored()) ||
            floorSeparates(bot, here, effectiveDestinationPos, explicitRange);
      stepping =
        mode === "exit" ||
        (mode === "hold" && allowHoldStep) ||
        (mode !== "hold" && mode !== "surface" && outsideRange);
      if (!stepping && !["hold", "follow", "surface"].includes(mode))
        return {
          ok: true,
          detail:
            mode === "collect"
              ? "Reached the drop. Check inventory for pickup."
              : "Reached destination.",
          reason: "arrived",
        };

      let step: Vec3 | null = stepping ? delta : null;
      const horizontalProgress = Math.hypot(previous.x - here.x, previous.z - here.z);
      const verticalProgress =
        (bot.entity.onGround ||
          inWater ||
          CLIMBABLE_BLOCK_NAMES.has(bot.blockAt(here.floored())?.name ?? "")) &&
        Math.abs(previous.y - here.y) > 0.45;
      if (!stepping || horizontalProgress > 0.45 || verticalProgress) {
        previous = here.clone();
        lastProgress = now;
      }
      const suffocationCheckMs = options.continuousExplore ? 1_600 : 2_000;
      const stallAbortMs = options.continuousExplore ? 2_800 : 4_500;
      const cancelSoftYieldStep = (): void => {
        if (ambientStepActive) {
          settings.ambient?.clearActive();
          settings.attention.clearAmbientTarget();
          allowHoldStep = false;
          ambientStepActive = false;
        }
        if (courtesyStepActive) {
          companion.cancelYield(now);
          courtesyStepActive = false;
        }
        stepping = false;
        step = null;
        activePath = [];
        pathIndex = 0;
        pathGoal = null;
        planner.reset();
        progressGuard.reset(now);
        if (bot.pathfinder) bot.pathfinder.setGoal(null);
        bot.clearControlStates();
        previous = here.clone();
        lastProgress = now;
      };

      const formatBlockedDetail = (targetPoint: Vec3, suffix: string): string => {
        const f = here.floored();
        if (!bot.blockAt(targetPoint.floored()) || cachedTravelResolution?.resolved.isFrontier)
          suffix = "terrain beyond the loaded frontier is unknown";
        else if (!hasClearance(bot, here, here)) suffix = "body obstructed in the starting cell";
        else if (planner.isSearching()) suffix = "route search still in progress";
        else if (suffix === "no walkable 3D path") {
          suffix = routeStatus;
          const span = readPassage(bot, here, targetPoint, 8);
          if (span && !canExtendPassage(bot, span.start, targetPoint))
            suffix +=
              "; a " +
              span.kind +
              " needs " +
              span.cells.length +
              (span.cells.length === 1 ? " safe placement" : " safe placements") +
              ". Check temporary_passage, protected cells and spare blocks";
        }
        const failed = activePath[pathIndex];
        if (failed) options.obstacles?.record(here, failed, now);
        const t = targetPoint.floored();
        return `Route blocked from (${f.x},${f.y},${f.z}) toward (${t.x},${t.y},${t.z}) (${suffix}).`;
      };

      const goalDirectedMode =
        mode === "travel" ||
        mode === "approach" ||
        mode === "collect" ||
        mode === "exit" ||
        mode === "follow";
      if (!stepping) progressGuard.reset(now);
      if (goalDirectedMode && stepping) {
        progressGuard.observePosition(
          here,
          effectiveDestinationPos,
          pathIndex,
          activePath.length,
          now,
        );
      }

      if ((ambientStepActive || courtesyStepActive) && now - lastProgress > 2_000) {
        // An ambient Smart Object micro-step or EQS courtesy yield got blocked (e.g. porch railing,
        // stairs, or furniture): silently cancel only the micro-shift and keep holding/following calmly.
        cancelSoftYieldStep();
      } else if (now - lastProgress > suffocationCheckMs && !planner.isSearching()) {
        const freed = await escapeSuffocation(bot, { isCancelled: cancelled });
        if (freed.ok) {
          lastProgress = Date.now();
          continue;
        }
      }
      if (mode !== "hold" && !courtesyStepActive && !ambientStepActive) {
        const loopCheck = goalDirectedMode ? progressGuard.checkBlocked(now) : { blocked: false };
        if (loopCheck.blocked) {
          return {
            ok: false,
            detail: formatBlockedDetail(
              effectiveDestinationPos,
              loopCheck.reason === "ping_pong"
                ? "no net progress toward destination"
                : "no walkable 3D path",
            ),
            reason: "route_blocked",
          };
        }
        if (now - lastProgress > stallAbortMs) {
          return {
            ok: false,
            detail: formatBlockedDetail(effectiveDestinationPos, "stalled against obstacle"),
            reason: "route_blocked",
          };
        }
      }

      const canRiseDirectly = (() => {
        const aboveHead = bot.blockAt(here.offset(0, 2, 0).floored());
        return Boolean(aboveHead && aboveHead.boundingBox === "empty");
      })();
      const climb = step && !inWater ? climbStride(bot, here, step) : null;
      // A falling pose can lie above the next tread, outside the walkable
      // grid. Steer along the verified route until we have a departure again.
      const airborne = !inWater && bot.entity.onGround === false && !hasTravelSupport(bot);
      const needsPathfinder =
        !climb &&
        Boolean(step) &&
        Boolean(bot.pathfinder) &&
        mode !== "exit" &&
        (mode === "away" ||
          planner.isSearching() ||
          (airborne && pathIndex < activePath.length) ||
          (inWater && !canSwimToward(bot, delta) && !(delta.y > 0.5 && canRiseDirectly)) ||
          (!inWater && (!canWalkDirectly(bot, step!) || now - lastProgress > 1_000)));

      if (openedFenceGates.size > 0) {
        closePassedFenceGates(bot, openedFenceGates, doorCooldownByKey, doorOpenState, now);
      }
      if (step && needsPathfinder) {
        let advanced = advancePathCarrot(bot, here, activePath, pathIndex);
        pathIndex = advanced.pathIndex;
        let carrot = advanced.carrot;

        const desiredGoal = mode === "away" ? null : (routeTarget ?? here.plus(step)).floored();

        const exhausted = activePath.length === 0 || pathIndex >= activePath.length || !carrot;
        const deviated = !exhausted && computePathDeviation(here, activePath, pathIndex) > PATH_DEVIATION_REPLAN_M;
        const aheadBlocked = !exhausted && isPathAheadBlocked(bot, activePath, pathIndex);
        const goalShifted =
          Boolean(
            desiredGoal &&
              (!pathGoal || pathGoal.distanceTo(desiredGoal) > PATH_GOAL_SHIFT_REPLAN_M) &&
              now - pathComputedAtMs >= PATH_GOAL_REPLAN_MIN_INTERVAL_MS,
          );
        const awayRefresh = mode === "away" && now - pathComputedAtMs >= 500;
        const retryCooldownOk = now - lastBlockedPlanAtMs >= BLOCKED_REPLAN_RETRY_MS;
        const shouldStepPlanner =
          planner.isSearching() ||
          (retryCooldownOk &&
            (exhausted ||
              ((deviated || aheadBlocked || goalShifted || awayRefresh) &&
                now - pathComputedAtMs >= 150)));

        if (shouldStepPlanner && !airborne) {
          movements ??= buildDoorAwareMovements(bot, mode === "away" ? "urgent" : "cautious", {
            obstacles: options.obstacles,
            allowOpenClosedDoors: mode !== "away",
            allowOpenClosedFenceGates: allowClosedFenceGates,
          });
          let plannedGoal = desiredGoal;
          if (mode === "away") {
            plannedGoal =
              evaluateTacticalPositions(bot, here, [{ pos: destination.pos }], {
                goalMode: "away",
                desiredDistance: safeAwayDistance,
                maxDropDown: movements.maxDropDown,
                maxResults: 1,
              })[0]?.pos ?? null;
          }
          if (plannedGoal) {
            const totalBudgetMs =
              here.distanceTo(plannedGoal) > 40 || (exhausted && now - lastProgress > 1_200)
                ? LONG_ROUTE_TOTAL_BUDGET_MS
                : DEFAULT_TOTAL_BUDGET_MS;
            const mayExtend =
              !cachedTravelResolution?.resolved.isFrontier &&
              !ambientStepActive &&
              !courtesyStepActive &&
              (mode === "follow" || mode === "approach" || mode === "travel");
            const planStep = planner.step(bot, movements, here, plannedGoal, {
              // A cell adjacent to a precise point can already satisfy GoalNear while
              // still outside the assignment. Plan into the cell, then steer to the point.
              goalRange:
                explicitRange !== undefined && !cachedTravelResolution?.resolved.isFrontier ? 0 : 1,
              canExtend: mayExtend ? (from) => canExtendPassage(bot, from, plannedGoal) : undefined,
              totalBudgetMs,
            });
            if (goalDirectedMode) {
              progressGuard.recordPlanResult(planStep, here, now);
            }
            if (planStep.state === "ready") {
              activePath = planStep.path;
              pathIndex = 0;
              pathGoal = planStep.goal;
              advanced = advancePathCarrot(bot, here, activePath, 0);
              pathIndex = advanced.pathIndex;
              carrot = advanced.carrot;
              pathComputedAtMs = now;
            } else if (planStep.state === "blocked") {
              routeStatus =
                planStep.reason === "no_progress_partial"
                  ? "search budget exhausted before a usable advance"
                  : "no walkable 3D path";
              // If the explicit destination or partner is genuinely behind a closed fence gate
              // (unreachable without opening one), escalate once to allow closed-gate traversal
              // (and automatically close the gate behind us after passing through).
              if (
                !allowClosedFenceGates &&
                !ambientStepActive &&
                !courtesyStepActive &&
                (mode === "travel" || mode === "approach" || mode === "follow")
              ) {
                allowClosedFenceGates = true;
                movements = buildDoorAwareMovements(bot, "cautious", {
                  obstacles: options.obstacles,
                  allowOpenClosedDoors: true,
                  allowOpenClosedFenceGates: true,
                });
                planner.reset();
                lastBlockedPlanAtMs = 0;
                pathComputedAtMs = 0;
              } else {
                lastBlockedPlanAtMs = now;
                pathComputedAtMs = now;
                if (ambientStepActive || courtesyStepActive) {
                  cancelSoftYieldStep();
                } else if (mode === "away" && !carrot) {
                  carrot = plannedGoal;
                } else if (goalDirectedMode) {
                  const blockedCheck = progressGuard.checkBlocked(now);
                  if (blockedCheck.blocked) {
                    if (
                      planStep.reason === "no_path" &&
                      mayExtend &&
                      (await extendPassage(bot, plannedGoal, { isCancelled: cancelled }))
                    ) {
                      lastProgress = Date.now();
                      progressGuard.reset(lastProgress);
                      activePath = [];
                      planner.reset();
                      continue;
                    }
                    return {
                      ok: false,
                      detail: formatBlockedDetail(effectiveDestinationPos, "no walkable 3D path"),
                      reason: "route_blocked",
                    };
                  }
                }
              }
            }
          } else {
            pathComputedAtMs = now;
          }
        }
        if (
          step &&
          activePath.length > 0 &&
          mode !== "away" &&
          !ambientStepActive &&
          !courtesyStepActive
        ) {
          openClosedDoorAlongPath(bot, activePath, pathIndex, doorCooldownByKey, doorOpenState, now, {
            allowFenceGates: allowClosedFenceGates,
            openedFenceGates,
          });
        }
        if (step) {
          step = carrot?.minus(here) ?? (mode === "away" && canWalkDirectly(bot, step) ? step : null);
        }
      } else if (step) {
        activePath = [];
        pathIndex = 0;
        pathGoal = null;
        planner.reset();
        // Preserve the same landing height that canWalkDirectly just validated.
        step = climb ?? step;
      }

      if (step && !inWater && mode !== "surface" && mode !== "exit") {
        step = resolveStride(bot, here, step, activePath.length > 0);
        if (!step && !airborne && !doorOpenState.openingInFlight) {
          if (activePath[pathIndex]) options.obstacles?.record(here, activePath[pathIndex]!, now);
          activePath = [];
          planner.reset();
        }
      }
      const swimming = mode === "surface" || mode === "exit" || (!!step && inWater);
      const swimProbe = step ? new Vec3(step.x, delta.y, step.z) : null;
      if (step && swimProbe && inWater && !canSwimToward(bot, swimProbe)) {
        if (delta.y > 0.5 && canRiseDirectly) {
          step = null;
        } else {
          const perpA = new Vec3(-step.z, 0, step.x);
          const perpB = new Vec3(step.z, 0, -step.x);
          if (canSwimToward(bot, perpA)) step = perpA;
          else if (canSwimToward(bot, perpB)) step = perpB;
          else step = null;
        }
      }

      applyMovementControls(
        bot,
        step,
        distance,
        { ...settings, gait: effectiveGait },
        mode,
        swimming,
        mode === "follow" ? destination : null,
        lastSprintJumpMs,
        now,
        ambientCrouchHold,
      );
      await delay(50);
    }
    return { ok: false, detail: "Interrupted.", reason: "interrupted" };
  } finally {
    const finalSettings = controls();
    finalSettings.attention.clearAmbientTarget();
    finalSettings.ambient?.clearActive();
    if (!cancelled() || options.clearOnCancel !== false) bot.clearControlStates();
  }
}
