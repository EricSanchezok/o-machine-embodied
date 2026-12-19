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
import { hasClearance } from "../primitives/clearance.js";
import { Vec3 } from "vec3";

import { evaluateTacticalPositions } from "../../../observation/read/tactical_terrain.js";
import {
  resolveStandableTarget,
  type ResolvedStandableTarget,
} from "../../../observation/read/terrain_graph.js";
import { distanceBetween } from "../../../shared/coords.js";
import { getWeatherState } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import type { AmbientPresenceController } from "../../ambient.js";
import { AttentionController } from "../../attention.js";
import {
  evaluateCompanionEqs,
  isConfinedSpace,
  isNearDoorwayOrChoke,
  isPredictiveCollisionImminent,
  type PartnerSpatialState,
} from "../../eqs.js";
import { normalizeAngle } from "../../kinematics.js";
import {
  buildDoorAwareMovements,
  closePassedFenceGates,
  openClosedDoorAlongPath,
  type OpenedFenceGateRecord,
} from "../primitives/navigation.js";
import { escapeSuffocation } from "./entrapment.js";
import {
  advancePathCarrot,
  canSwimToward,
  clearStep,
  computePathDeviation,
  DEFAULT_TOTAL_BUDGET_MS,
  GoalProgressGuard,
  Incremental3DPathPlanner,
  isPathAheadBlocked,
  LONG_ROUTE_TOTAL_BUDGET_MS,
} from "./path_planner.js";

export interface MotionControls {
  gait: string;
  spacing: string;
  attention: AttentionController;
  ambient?: AmbientPresenceController;
  allowAmbientDrift?: boolean;
  hasDanger?: boolean;
}

const SPRINT_JUMP_INTERVAL_MS = 850;
const PATH_DEVIATION_REPLAN_M = 1.8;
const PATH_GOAL_SHIFT_REPLAN_M = 1.5;
const PATH_GOAL_REPLAN_MIN_INTERVAL_MS = 320;
const FRONTIER_REFRESH_INTERVAL_MS = 500;
const BLOCKED_REPLAN_RETRY_MS = 250;
const FOLLOW_SPRINT_ON_M = 9.5;
const FOLLOW_SPRINT_OFF_M = 4.8;
const EXPLORE_ROLL_TRIGGER_M = 3.5;
const EXPLORE_ROLL_STEP_M = 10;
const EXPLORE_MAX_RUN_M = 28;

export interface ContinuousMoveOptions {
  arrivalRange?: number;
  /** When true on `mode === "travel"`, smoothly roll the exploration anchor forward instead of hard-braking every 7m. */
  continuousExplore?: boolean;
  /** Clear movement control states when exiting via cancellation (default true; executor passes false so replacement tasks aren't wiped). */
  clearOnCancel?: boolean;
}

/**
 * Computes lateral/trailing world offset relative to a companion facing `yaw`
 * (Mineflayer: forward = `(-sin(yaw), -cos(yaw))`, right = `(+cos(yaw), -sin(yaw))`,
 * left = `(-cos(yaw), +sin(yaw))`).
 */
export function companionOffset(yaw: number, spacing: string): Vec3 {
  const lateral = spacing === "left" ? -2.4 : spacing === "right" ? 2.4 : 0;
  const behind = spacing === "trail" ? 2.9 : spacing === "loose" ? 3.8 : 0.6;
  return new Vec3(
    lateral * Math.cos(yaw) + behind * Math.sin(yaw),
    0,
    -lateral * Math.sin(yaw) + behind * Math.cos(yaw),
  );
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

function isFarmlandNearFoot(bot: Bot, pos: Vec3): boolean {
  const standY = Math.floor(pos.y + 0.15);
  const atFeet = bot.blockAt(new Vec3(Math.floor(pos.x), standY, Math.floor(pos.z)));
  const below = bot.blockAt(new Vec3(Math.floor(pos.x), standY - 1, Math.floor(pos.z)));
  return atFeet?.name === "farmland" || below?.name === "farmland";
}

/** Checks whether the bot can safely perform a natural sprint-jump on long open straightaways (>12m). */
function canSprintJump(
  bot: Bot,
  step: Vec3,
  totalHorizontal: number,
  heading: number,
  lastJumpMs: number,
  now: number,
): boolean {
  if (totalHorizontal <= 12) return false;
  if (now - lastJumpMs < SPRINT_JUMP_INTERVAL_MS) return false;
  if (!bot.entity?.onGround || (bot.food ?? 20) <= 8) return false;
  if (Math.hypot(step.x, step.z) < 2.4 || Math.abs(step.y) > 0.25) return false;
  const here = bot.entity.position;
  if (isFarmlandNearFoot(bot, here)) return false;
  const above = bot.blockAt(
    new Vec3(Math.floor(here.x), Math.floor(here.y + 0.15) + 2, Math.floor(here.z)),
  );
  if (!above || above.boundingBox !== "empty") return false;
  const forwardMid = new Vec3(-Math.sin(heading) * 2.5, 0, -Math.cos(heading) * 2.5);
  const forwardFar = new Vec3(-Math.sin(heading) * 4.5, 0, -Math.cos(heading) * 4.5);
  if (
    isFarmlandNearFoot(bot, here.plus(forwardMid)) ||
    isFarmlandNearFoot(bot, here.plus(forwardFar))
  ) {
    return false;
  }
  return clearStep(bot, forwardMid) && clearStep(bot, forwardFar);
}

function applyMovementControls(
  bot: Bot,
  step: Vec3 | null,
  totalHorizontal: number,
  controls: MotionControls,
  mode: "hold" | "exit" | "follow" | "travel" | "approach" | "away" | "surface" | "collect",
  swim: boolean,
  companion: { pos: Vec3; yaw?: number; name?: string } | null,
  lastSprintJumpMs: { value: number },
  now: number,
  ambientCrouchHold = false,
): void {
  const isMoving = Boolean(step && Math.hypot(step.x, step.z) > 0.05);
  const heading = isMoving ? Math.atan2(-step!.x, -step!.z) : bot.entity.yaw;

  // Step human head kinematics through the unified AttentionController.
  const head = controls.attention.step(
    bot,
    { step, isMoving, mode, companion, nowMs: now },
    50,
  );
  const currentYaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : head.yaw;
  const relative = normalizeAngle(heading - currentYaw);

  // Non-combat locomotion NEVER backward crab-walks, while allowing smooth wide arcs (< 1.45 rad)
  // around corners without hard-braking to wait for head yaw.
  const allowTacticalBackstep = mode === "away";
  const canStep =
    isMoving && (allowTacticalBackstep || Math.abs(relative) < 1.45);

  bot.setControlState("forward", canStep && Math.cos(relative) > 0.25);
  bot.setControlState("back", allowTacticalBackstep && canStep && Math.cos(relative) < -0.35);
  // Allow smooth lateral corner arc trim in normal modes; full strafe in tactical retreat.
  const strafeThreshold = allowTacticalBackstep ? 0.35 : 0.42;
  bot.setControlState("left", canStep && Math.sin(relative) > strafeThreshold);
  bot.setControlState("right", canStep && Math.sin(relative) < -strafeThreshold);

  const feetCell = bot.entity.position.floored();
  const feetBlock = bot.blockAt(feetCell);
  const belowBlock = bot.blockAt(feetCell.offset(0, -1, 0));
  const aheadCell = step
    ? bot.entity.position.offset(Math.sign(step.x), 0, Math.sign(step.z)).floored()
    : null;
  const aheadBlock = aheadCell ? bot.blockAt(aheadCell) : null;
  const isStairOrSlab = (name?: string | null) =>
    Boolean(name && (name.endsWith("_stairs") || name.endsWith("_slab")));
  const onOrEnteringStairs =
    isStairOrSlab(feetBlock?.name) ||
    isStairOrSlab(belowBlock?.name) ||
    isStairOrSlab(aheadBlock?.name);

  const shouldSprint =
    canStep &&
    !onOrEnteringStairs &&
    ((!swim && controls.gait === "run") || (swim && mode !== "surface" && mode !== "exit")) &&
    Math.abs(relative) < 0.55 &&
    (bot.food ?? 20) > 6;
  bot.setControlState("sprint", shouldSprint);
  bot.setControlState("sneak", (controls.gait === "sneak" || ambientCrouchHold) && !swim);

  // Disable sprinting on stairs/slabs so the bot never head-bonks 3-block ceilings or launches
  // off unguarded staircases; only suppress `jump` while smoothly stepping up stair treads (still
  // allow jumping onto a full 1.0-block stair side/back face or whenever horizontal speed stalls).
  const horizSpeed = bot.entity.velocity
    ? Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z)
    : 0;
  const smoothStairAscent =
    onOrEnteringStairs && (step?.y ?? 0) <= 0.75 && horizSpeed >= 0.04;
  let jump = swim || (canStep && step!.y > 0.55 && !smoothStairAscent);
  if (
    !jump &&
    shouldSprint &&
    step &&
    canSprintJump(bot, step, totalHorizontal, heading, lastSprintJumpMs.value, now)
  ) {
    jump = true;
    lastSprintJumpMs.value = now;
  }
  bot.setControlState("jump", jump);
}

export type MoveOutcomeReason =
  | "arrived"
  | "target_gone"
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
  const planner = new Incremental3DPathPlanner();
  const progressGuard = new GoalProgressGuard();
  let cachedTravelResolution: {
    rawKey: string;
    resolved: ResolvedStandableTarget;
    checkedAtMs: number;
  } | null = null;
  let sprintCatchUp = false;
  let rollingExploreGoal: Vec3 | null = null;
  let rollingExploreDir: { x: number; z: number } | null = null;
  const exploreOrigin = bot.entity.position.clone();
  let stepping = false;
  let leader: Vec3 | undefined;
  let leaderAtMs = 0;
  let smoothedVel = new Vec3(0, 0, 0);
  let heading: number | undefined;
  let movingUntil = 0;
  let partnerStoppedSinceMs = started;
  let crowdSinceMs = 0;
  let eqsCommittedSpot: Vec3 | null = null;
  let politeShiftActive = false;
  let nextEqsAtMs = 0;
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
        eqsCommittedSpot = null;
        politeShiftActive = false;
        nextEqsAtMs = 0;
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
      let travelNavTarget: Vec3 | null = null;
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
        travelNavTarget = resolved.pos;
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
        if (!leader) {
          leader = destination.pos.clone();
          leaderAtMs = now;
        }
        const dtLeader = Math.max(0.05, (now - leaderAtMs) / 1_000);
        const change = destination.pos.minus(leader);
        const movedHoriz = Math.hypot(change.x, change.z);
        if (movedHoriz > 0.14) {
          const instVel = new Vec3(change.x / dtLeader, 0, change.z / dtLeader);
          smoothedVel = smoothedVel.scaled(0.55).plus(instVel.scaled(0.45));
          const direction = Math.atan2(-change.x, -change.z);
          heading = heading === undefined ? direction : heading + normalizeAngle(direction - heading) * 0.3;
          movingUntil = now + 450;
          partnerStoppedSinceMs = 0;
          leader = destination.pos.clone();
          leaderAtMs = now;
        } else if (now - leaderAtMs > 250) {
          smoothedVel = smoothedVel.scaled(0.6);
          if (partnerStoppedSinceMs === 0) partnerStoppedSinceMs = now;
        }
        heading ??= destination.yaw ?? 0;

        const partnerMoving = now < movingUntil;
        const confined = isConfinedSpace(bot, here);
        const loose = settings.spacing === "loose";
        const comfortMax = loose ? (confined ? 4.8 : 9.5) : confined ? 3.4 : 4.6;
        const comfortMin = 1.15;

        const partnerState: PartnerSpatialState = {
          pos: destination.pos,
          yaw: destination.yaw ?? heading,
          pitch: destination.pitch ?? 0,
          velocity: smoothedVel,
          isMoving: partnerMoving,
          isSneaking: destination.isSneaking,
          heldItem: destination.heldItem,
        };
        const collision = isPredictiveCollisionImminent(here, destination.pos, smoothedVel);
        const hereInDoorway = isNearDoorwayOrChoke(bot, here.floored());
        const weather = getWeatherState(bot);
        const isRaining = weather.isRaining || weather.rainState > 0 || weather.thunderState > 0;
        const dimName = String((bot.game as { dimension?: string } | undefined)?.dimension ?? "overworld").toLowerCase();
        const isOverworld = !dimName.includes("nether") && !dimName.includes("end");

        let eqsResult = null;
        if (now >= nextEqsAtMs || collision.imminent || hereInDoorway || !eqsCommittedSpot) {
          eqsResult = evaluateCompanionEqs(bot, {
            partner: partnerState,
            spacing: settings.spacing,
            committedSpot: eqsCommittedSpot,
            isRaining,
            isOverworld,
          });
          if (eqsResult) {
            eqsCommittedSpot = eqsResult.pos;
            if (eqsResult.currentBlocked && eqsCommittedSpot.distanceTo(here) > 0.8) {
              politeShiftActive = true;
            } else if (eqsCommittedSpot.distanceTo(here) <= 0.8) {
              politeShiftActive = false;
            }
          }
          nextEqsAtMs = now + 350;
        }
        if (politeShiftActive && (!eqsCommittedSpot || eqsCommittedSpot.distanceTo(here) <= 0.8)) {
          politeShiftActive = false;
        }

        // Graceful personal space: NEVER bounce backward like repelling magnets at 1.2–1.5m.
        // Only yield gently sideways if crowded inside < 1.05m for > 350ms.
        if (horizontal < 1.05 && Math.abs(delta.y) < 1.5 && !collision.imminent) {
          settings.ambient?.clearActive();
          settings.attention.clearAmbientTarget();
          if (crowdSinceMs === 0) crowdSinceMs = now;
          if (now - crowdSinceMs > 350) {
            const sideDir = heading + Math.PI / 2;
            const sideA = new Vec3(-Math.sin(sideDir) * 1.1, 0, -Math.cos(sideDir) * 1.1);
            const sideB = sideA.scaled(-1);
            delta = clearStep(bot, sideA) ? sideA : clearStep(bot, sideB) ? sideB : new Vec3(0, 0, 0);
          } else {
            delta = new Vec3(0, 0, 0);
          }
        } else {
          crowdSinceMs = 0;
          const listeningBeat =
            !partnerMoving && settings.attention.isInSpeechListeningBeat(now) && horizontal <= comfortMax + 2;

          if ((collision.imminent || hereInDoorway) && eqsCommittedSpot) {
            // Proactive EQS courtesy: yield laterally 1.5–2.2m early or step clear of doorway choke.
            settings.ambient?.clearActive();
            settings.attention.clearAmbientTarget();
            delta = eqsCommittedSpot.minus(here);
            if (horizontal <= comfortMax + 1.5 && Math.abs(destination.pos.y - here.y) <= 2.5) {
              courtesyStepActive = true;
            }
          } else if (listeningBeat) {
            settings.ambient?.clearActive();
            settings.attention.clearAmbientTarget();
            delta = new Vec3(0, 0, 0);
          } else if (
            !partnerMoving &&
            horizontal >= comfortMin &&
            horizontal <= comfortMax &&
            Math.abs(delta.y) < 1.6
          ) {
            // If current spot occludes partner crosshair or doorway, finish walking smoothly to EQS spot.
            if (politeShiftActive && eqsCommittedSpot) {
              settings.ambient?.clearActive();
              settings.attention.clearAmbientTarget();
              delta = eqsCommittedSpot.minus(here);
              courtesyStepActive = true;
            } else if (
              settings.ambient &&
              ((partnerStoppedSinceMs > 0 && now - partnerStoppedSinceMs >= 3_500) || isRaining)
            ) {
              const ambientOut = settings.ambient.update({
                bot,
                mode: "follow",
                anchorPos: destination.pos,
                partner: partnerState,
                allowAmbientDrift: Boolean(settings.allowAmbientDrift),
                hasDanger: Boolean(settings.hasDanger),
                gazeIsNatural: settings.attention.getExplicitGaze().kind === "natural",
                nowMs: now,
              });
              settings.attention.setAmbientTarget(ambientOut.lookTarget);
              ambientCrouchHold = ambientOut.crouchHold;
              delta = ambientOut.moveTo ? ambientOut.moveTo.minus(here) : new Vec3(0, 0, 0);
              ambientStepActive = Boolean(ambientOut.moveTo) && Math.hypot(delta.x, delta.z) > 0.7;
            } else {
              delta = new Vec3(0, 0, 0);
            }
          } else {
            settings.ambient?.clearActive();
            settings.attention.clearAmbientTarget();
            const leadPos = partnerMoving
              ? destination.pos.plus(smoothedVel.scaled(0.6))
              : destination.pos;
            const targetPoint =
              eqsCommittedSpot ?? leadPos.plus(companionOffset(heading, settings.spacing));
            delta = targetPoint.minus(here);
            // Smooth sprint catch-up hysteresis band (>9.5m on / <4.8m off) eliminates 10.5m jitter.
            if (horizontal > FOLLOW_SPRINT_ON_M) {
              sprintCatchUp = true;
            } else if (horizontal < FOLLOW_SPRINT_OFF_M) {
              sprintCatchUp = false;
            }
            if (sprintCatchUp && effectiveGait === "walk") {
              effectiveGait = "run";
            }
          }
        }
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
            ? 2.4
            : mode === "collect"
              ? 0.45
              : mode === "follow"
                ? stepping
                  ? 0.85
                  : 1.65
                : 1.05;
      const explicitRange = mode === "travel" ? options.arrivalRange : undefined;
      const outsideRange = explicitRange === undefined
        ? distance > stop || Math.abs(delta.y) > 1.6
        : distanceBetween(here, effectiveDestinationPos) > explicitRange ||
          (!bot.entity.onGround && !inWater);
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
          politeShiftActive = false;
          eqsCommittedSpot = null;
          nextEqsAtMs = now + 2_500;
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
        const t = targetPoint.floored();
        return `Route blocked from (${f.x},${f.y},${f.z}) toward (${t.x},${t.y},${t.z}) (${suffix}).`;
      };

      const goalDirectedMode =
        mode === "travel" || mode === "approach" || mode === "collect" || mode === "exit";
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
      const needsPathfinder =
        Boolean(step) &&
        Boolean(bot.pathfinder) &&
        mode !== "exit" &&
        (mode === "away" ||
          planner.isSearching() ||
          (inWater && !canSwimToward(bot, delta) && !(delta.y > 0.5 && canRiseDirectly)) ||
          (!inWater &&
            (!clearStep(bot, step!) || now - lastProgress > 1_000 || Math.abs(step!.y) > 1.6)));

      if (step && needsPathfinder) {
        let advanced = advancePathCarrot(bot, here, activePath, pathIndex);
        pathIndex = advanced.pathIndex;
        let carrot = advanced.carrot;

        const desiredGoal: Vec3 | null =
          mode === "away"
            ? null
            : mode === "travel" && travelNavTarget
              ? travelNavTarget.floored()
              : here.plus(step).floored();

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

        if (shouldStepPlanner) {
          movements ??= buildDoorAwareMovements(bot, mode === "away" ? "urgent" : "cautious", {
            allowOpenClosedDoors: mode !== "away",
            allowOpenClosedFenceGates: allowClosedFenceGates,
            allowDig: false,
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
            const planStep = planner.step(bot, movements, here, plannedGoal, {
              // A cell adjacent to a precise point can already satisfy GoalNear while
              // still outside the assignment. Plan into the cell, then steer to the point.
              goalRange: explicitRange !== undefined && !cachedTravelResolution?.resolved.isFrontier ? 0 : 1,
              totalBudgetMs,
              nowMs: now,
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
                  allowOpenClosedDoors: true,
                  allowOpenClosedFenceGates: true,
                  allowDig: false,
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
        if (openedFenceGates.size > 0) {
          closePassedFenceGates(bot, openedFenceGates, doorCooldownByKey, doorOpenState, now);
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
          step = carrot?.minus(here) ?? (mode === "away" && clearStep(bot, step) ? step : null);
        }
      } else if (step) {
        activePath = [];
        pathIndex = 0;
        pathGoal = null;
        planner.reset();
        step = new Vec3(step.x, 0, step.z);
      }

      if (step && !inWater && mode !== "surface" && mode !== "exit") {
        const stride = step.scaled(Math.min(1, 1.25 / Math.max(0.01, Math.hypot(step.x, step.z))));
        // Sweep a full stair transition even when its diagonal exceeds one stride.
        if (step.y > 0 && Math.abs(step.y) <= 1.25) stride.y = step.y;
        // Descend far enough to leave the upper tread before requiring full
        // standing height beneath the lower ceiling. Recheck on each physics tick.
        const descending = step.y < -0.35 && activePath.length > 0;
        const nextStep = descending ? stride.scaled(Math.min(1, 0.12 / stride.norm())) : null;
        if (!hasClearance(bot, here, here.plus(stride)) &&
            !(nextStep && hasClearance(bot, here, here.plus(nextStep)))) {
          step = null;
          if (!doorOpenState.openingInFlight) {
            activePath = [];
            planner.reset();
          }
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
