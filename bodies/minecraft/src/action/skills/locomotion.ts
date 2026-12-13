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

import type { Bot } from "mineflayer";
import pathfinder from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { HAZARD_BLOCK_NAMES } from "../../knowledge/blocks.js";
import { delay } from "../../shared/timing.js";
import type { AmbientPresenceController } from "../ambient.js";
import { AttentionController } from "../attention.js";
import {
  evaluateCompanionEqs,
  isConfinedSpace,
  isNearDoorwayOrChoke,
  isPredictiveCollisionImminent,
  type PartnerSpatialState,
} from "../eqs.js";
import { normalizeAngle } from "../kinematics.js";
import {
  buildDoorAwareMovements,
  computeChunkSafeTravelRelay,
  normalizeDoorWaypoints,
} from "./navigation.js";

export interface MotionControls {
  gait: string;
  spacing: string;
  attention: AttentionController;
  ambient?: AmbientPresenceController;
  allowAmbientDrift?: boolean;
  hasDanger?: boolean;
}

const MOVEMENT_HAZARDS = new Set<string>([...HAZARD_BLOCK_NAMES, "farmland"]);
const SPRINT_JUMP_INTERVAL_MS = 620;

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
              ((ent as { metadata?: unknown[] }).metadata?.[0] as number | undefined) === 0x02,
          ),
          heldItem: (ent as { heldItem?: { name?: string } }).heldItem?.name ?? null,
        },
      };
    }
  }
  return best?.state ?? null;
}

/** Checks whether the bot can safely perform a natural sprint-jump straight ahead on open ground. */
function canSprintJump(bot: Bot, step: Vec3, heading: number, lastJumpMs: number, now: number): boolean {
  if (now - lastJumpMs < SPRINT_JUMP_INTERVAL_MS) return false;
  if (!bot.entity?.onGround || (bot.food ?? 20) <= 8) return false;
  if (Math.hypot(step.x, step.z) < 2.4 || Math.abs(step.y) > 0.25) return false;
  const above = bot.blockAt(bot.entity.position.offset(0, 2, 0).floored());
  if (!above || above.boundingBox !== "empty") return false;
  const forward = new Vec3(-Math.sin(heading) * 2.5, 0, -Math.cos(heading) * 2.5);
  return clearStep(bot, forward);
}

/**
 * Checks whether direct swimming toward `delta` is safe (clear at head height `y = 1` and
 * climb headroom `y = 1..climb` when ascending toward a bank; stepping onto a solid shoreline
 * bank requires at least 2 empty cells above the bank block).
 */
function canSwimToward(bot: Bot, delta: Vec3): boolean {
  const distance = Math.hypot(delta.x, delta.z);
  if (distance < 0.05) return false;
  for (const reach of [0.45, 0.9]) {
    const scale = Math.min(distance, reach) / distance;
    const next = bot.entity.position.offset(delta.x * scale, 0, delta.z * scale).floored();
    const feet = bot.blockAt(next);
    const below = bot.blockAt(next.offset(0, -1, 0));
    if (!feet || !below || MOVEMENT_HAZARDS.has(feet.name) || MOVEMENT_HAZARDS.has(below.name)) {
      return false;
    }
    const minHeadroom = feet.boundingBox !== "empty" ? 2 : 1;
    const climb = Math.max(
      minHeadroom,
      Math.min(4, Math.floor(bot.entity.position.y + delta.y) - next.y),
    );
    for (let y = 1; y <= climb; y++) {
      const cell = bot.blockAt(next.offset(0, y, 0));
      if (!cell || MOVEMENT_HAZARDS.has(cell.name)) return false;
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

function clearStep(bot: Bot, delta: Vec3): boolean {
  const feet = bot.entity.position;
  const length = Math.hypot(delta.x, delta.z);
  if (length < 0.05) return false;
  for (const distance of [0.45, 1, 1.7]) {
    const scale = Math.min(length, distance) / length;
    const cell = feet.offset(delta.x * scale, 0, delta.z * scale).floored();
    const floor = bot.blockAt(cell.offset(0, -1, 0));
    const body = bot.blockAt(cell);
    const head = bot.blockAt(cell.offset(0, 1, 0));
    if (
      !floor ||
      !body ||
      !head ||
      MOVEMENT_HAZARDS.has(floor.name) ||
      MOVEMENT_HAZARDS.has(body.name) ||
      MOVEMENT_HAZARDS.has(head.name)
    )
      return false;
    if (
      floor.boundingBox !== "block" ||
      body.boundingBox !== "empty" ||
      head.boundingBox !== "empty"
    )
      return false;
  }
  return true;
}

/**
 * Picks a pure-pursuit lookahead waypoint 1.6–2.6 blocks ahead along the A* path when line of
 * walk is unobstructed so turns arc smoothly instead of zigzagging on tile centers.
 */
function pickLookaheadWaypoint(
  bot: Bot,
  here: Vec3,
  path: Array<{ x: number; y: number; z: number }>,
): Vec3 | null {
  let nearest: Vec3 | null = null;
  let lookahead: Vec3 | null = null;
  for (const node of path) {
    const pt = new Vec3(node.x, node.y, node.z);
    const dist = Math.hypot(pt.x - here.x, pt.z - here.z);
    if (dist <= 0.35) continue;
    nearest ??= pt;
    if (dist <= 2.6 && Math.abs(pt.y - here.y) <= 0.5 && clearStep(bot, pt.minus(here))) {
      lookahead = pt;
    } else if (dist > 2.6) {
      break;
    }
  }
  return lookahead ?? nearest;
}

/**
 * Selects a pathfindable retreat destination `safeDistance` away from `threatPos` using a fan
 * of escape bearings so `away` routes around walls/corners instead of backing blindly into a wall.
 */
function planRetreatWaypoint(
  bot: Bot,
  here: Vec3,
  threatPos: Vec3,
  movements: ReturnType<typeof buildDoorAwareMovements>,
  safeDistance: number,
): Vec3 | null {
  const awayX = here.x - threatPos.x;
  const awayZ = here.z - threatPos.z;
  const len = Math.hypot(awayX, awayZ) || 1;
  const baseAngle = Math.atan2(awayZ / len, awayX / len);

  const fanOffsets = [0, 0.55, -0.55, 1.15, -1.15, 1.75, -1.75];
  for (const offset of fanOffsets) {
    const dir = baseAngle + offset;
    const goalX = Math.floor(here.x + Math.cos(dir) * safeDistance);
    const goalZ = Math.floor(here.z + Math.sin(dir) * safeDistance);
    const route = bot.pathfinder.getPathTo(
      movements as unknown as pathfinder.Movements,
      new pathfinder.goals.GoalXZ(goalX, goalZ),
      24,
    );
    if (route.path.length > 0) {
      normalizeDoorWaypoints(bot, route.path);
      const chosen = pickLookaheadWaypoint(bot, here, route.path);
      if (chosen) return chosen;
    }
  }
  return null;
}

function applyMovementControls(
  bot: Bot,
  step: Vec3 | null,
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

  // Non-combat locomotion NEVER backward crab-walks: turn toward travel heading before stepping.
  const allowTacticalBackstep = mode === "away";
  const canStep =
    isMoving && (allowTacticalBackstep || Math.abs(relative) < 1.15);

  bot.setControlState("forward", canStep && Math.cos(relative) > 0.35);
  bot.setControlState("back", allowTacticalBackstep && canStep && Math.cos(relative) < -0.35);
  // Allow only gentle lateral alignment trim in normal modes; full strafe only in tactical retreat.
  const strafeThreshold = allowTacticalBackstep ? 0.35 : 0.45;
  bot.setControlState("left", canStep && Math.sin(relative) > strafeThreshold);
  bot.setControlState("right", canStep && Math.sin(relative) < -strafeThreshold);

  const shouldSprint =
    canStep &&
    controls.gait === "run" &&
    !swim &&
    Math.abs(relative) < 0.38 &&
    (bot.food ?? 20) > 6;
  bot.setControlState("sprint", shouldSprint);
  bot.setControlState("sneak", (controls.gait === "sneak" || ambientCrouchHold) && !swim);

  let jump = swim || (canStep && step!.y > 0.55);
  if (!jump && shouldSprint && step && canSprintJump(bot, step, heading, lastSprintJumpMs.value, now)) {
    jump = true;
    lastSprintJumpMs.value = now;
  }
  bot.setControlState("jump", jump);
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
) {
  const started = Date.now();
  let waypoint: Vec3 | null = null;
  let replanAt = 0;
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
  const lastSprintJumpMs = { value: 0 };

  try {
    while (!cancelled()) {
      const now = Date.now();
      const here = bot.entity.position;
      const inWater = Boolean((bot.entity as { isInWater?: boolean }).isInWater);
      const settings = controls();
      // Reset anchors & stale EQS/ambient state immediately after any server teleport (/tp, /tpa, /home).
      if (here.distanceTo(previous) > 4.0) {
        holdAnchor = here.clone();
        previous = here.clone();
        eqsCommittedSpot = null;
        politeShiftActive = false;
        nextEqsAtMs = 0;
        settings.ambient?.clearActive();
        settings.attention.clearAmbientTarget();
      }
      const destination = locate();
      if (!destination) return { ok: false, detail: "The selected instance is no longer visible." };
      let delta = destination.pos.minus(here);
      const horizontal = Math.hypot(delta.x, delta.z);
      let effectiveGait = settings.gait;
      let ambientCrouchHold = false;
      let allowHoldStep = false;

      if (mode === "surface" && !inWater) return { ok: true, detail: "Left water." };
      if (mode === "surface" && now - started > 3_500)
        return { ok: false, detail: "Still in water. Check air and nearby exits." };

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
        const bRain = bot as unknown as { isRaining?: boolean; rainState?: number; thunderState?: number };
        const isRaining = Boolean(bRain.isRaining || (bRain.rainState ?? 0) > 0 || (bRain.thunderState ?? 0) > 0);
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
            } else {
              delta = new Vec3(0, 0, 0);
            }
          } else if (
            loose &&
            partnerMoving &&
            horizontal >= 3.0 &&
            horizontal <= comfortMax * 0.72 &&
            Math.abs(delta.y) < 1.6
          ) {
            settings.ambient?.clearActive();
            settings.attention.clearAmbientTarget();
            delta = new Vec3(0, 0, 0);
          } else {
            settings.ambient?.clearActive();
            settings.attention.clearAmbientTarget();
            const leadPos = partnerMoving
              ? destination.pos.plus(smoothedVel.scaled(0.6))
              : destination.pos;
            const targetPoint =
              eqsCommittedSpot ?? leadPos.plus(companionOffset(heading, settings.spacing));
            delta = targetPoint.minus(here);
            // Smooth catch-up pace if far behind an adventuring partner, easing back once close.
            if (horizontal > 10.5 && effectiveGait === "walk") {
              effectiveGait = "run";
            }
          }
        }
      }

      // Retreat safely to >= 12m (pathfinding around walls rather than backing 2m into corners).
      const safeAwayDistance = 12;
      if (mode === "away") {
        if (horizontal >= safeAwayDistance) {
          return { ok: true, detail: `Made safe distance (${horizontal.toFixed(1)}m).` };
        }
        effectiveGait = "run";
        delta =
          horizontal < 0.1
            ? new Vec3(0, 0, safeAwayDistance)
            : delta.scaled(-safeAwayDistance / horizontal);
      }

      const distance = Math.hypot(delta.x, delta.z);
      if (mode === "exit" && !inWater && here.y >= destination.pos.y - 0.15 && bot.entity.onGround)
        return { ok: true, detail: "Standing on dry ground." };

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
      stepping =
        mode === "exit" ||
        (mode === "hold" && allowHoldStep) ||
        (mode !== "hold" && mode !== "surface" && (distance > stop || Math.abs(delta.y) > 1.6));
      if (!stepping && !["hold", "follow", "surface"].includes(mode))
        return {
          ok: true,
          detail:
            mode === "collect"
              ? "Reached the drop. Check inventory for pickup."
              : "Reached destination.",
        };

      let step: Vec3 | null = stepping ? delta : null;
      if (!stepping || previous.distanceTo(here) > 0.45) {
        previous = here.clone();
        lastProgress = now;
      }
      if (now - lastProgress > 4_500)
        return { ok: false, detail: "Route blocked. Try another approach." };

      const canRiseDirectly = (() => {
        const aboveHead = bot.blockAt(here.offset(0, 2, 0).floored());
        return Boolean(aboveHead && aboveHead.boundingBox === "empty");
      })();
      const needsPathfinder =
        Boolean(step) &&
        Boolean(bot.pathfinder) &&
        mode !== "exit" &&
        (mode === "away" ||
          (inWater && !canSwimToward(bot, delta) && !(delta.y > 0.5 && canRiseDirectly)) ||
          (!inWater &&
            (!clearStep(bot, step!) || now - lastProgress > 1_000 || Math.abs(step!.y) > 1.6)));

      if (step && needsPathfinder) {
        if (now >= replanAt) {
          movements ??= buildDoorAwareMovements(bot, mode === "away" ? "urgent" : "cautious", {
            allowOpenClosedDoors: mode !== "away",
            allowDig: false,
          });
          if (mode === "away") {
            waypoint = planRetreatWaypoint(bot, here, destination.pos, movements, safeAwayDistance);
          } else {
            const end = here.plus(step).floored();
            const goal =
              mode === "travel"
                ? computeChunkSafeTravelRelay(here, end, 32, now - lastProgress > 2_500 ? 0.55 : 0)
                : end;
            const route = bot.pathfinder.getPathTo(
              movements as unknown as pathfinder.Movements,
              new pathfinder.goals.GoalNear(goal.x, goal.y, goal.z, 1),
              20,
            );
            normalizeDoorWaypoints(bot, route.path);
            waypoint = pickLookaheadWaypoint(bot, here, route.path);
          }
          replanAt = now + 250;
        }
        step = waypoint?.minus(here) ?? (mode === "away" && clearStep(bot, step) ? step : null);
      } else if (step) {
        step = new Vec3(step.x, 0, step.z);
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
    return { ok: false, detail: "Interrupted." };
  } finally {
    const finalSettings = controls();
    finalSettings.attention.clearAmbientTarget();
    finalSettings.ambient?.clearActive();
    if (!cancelled()) bot.clearControlStates();
  }
}
