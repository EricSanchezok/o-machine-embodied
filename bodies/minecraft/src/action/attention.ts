/**
 * Action Attention (`action/attention.ts`) — 3-tier event-driven visual attention state machine.
 *
 * Tier 1: Motor Action Lock (discrete skills own head turns while executing).
 * Tier 2: Explicit S1/S2 Attention Intent (`at_<player>`, `with_<player>`, `see:*`, vista, `keep`).
 * Tier 3: Natural Autonomous Baseline (`gaze === "natural"`):
 *   - Instant (<300ms) one-shot reflexive glance toward nearby speech, alert sounds, explosions,
 *     hostile spawns, or player waves, with per-source refractory cooldowns.
 *   - Smooth forward terrain-pitch lookahead while walking + rare warm check-in glance at a nearby
 *     companion (never prolonged rear/crab-walk staring).
 *   - Calm resting horizon with subtle micro-sway while stationary.
 *
 * Non-responsibility: Purely manages head orientation & listening-beat telemetry; NEVER writes
 * blocks, clicks windows, swaps inventory, or calls `BodyArbiter`.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import type { SalientStimulus } from "../observation/record/store.js";
import {
  clampPitch,
  HeadKinematics,
  type HeadSpeed,
  lookAnglesToward,
  normalizeAngle,
} from "./kinematics.js";

export type ExplicitGazeTarget =
  | { kind: "natural" }
  | { kind: "keep" }
  | { kind: "direction"; yaw: number; pitch: number }
  | { kind: "point"; pos: Vec3 }
  | { kind: "entity"; entityId?: number; player?: string; shareView?: boolean; fallbackPos: Vec3 };

interface TransientGlance {
  reason: string;
  urgency: SalientStimulus["urgency"];
  speed: HeadSpeed;
  targetPos: Vec3 | null;
  entityId?: number;
  speaker?: string;
  startedAtMs: number;
  expiresAtMs: number;
}

export interface AttentionFrameContext {
  step: Vec3 | null;
  isMoving: boolean;
  mode: string;
  companion?: { pos: Vec3; yaw?: number; name?: string } | null;
  nowMs?: number;
}

export interface AmbientLookTarget {
  reason: string;
  pos?: Vec3 | null;
  entityId?: number;
  direction?: { yaw: number; pitch: number };
  expiresAtMs: number;
}

export interface ResolvedHeadTarget {
  yaw: number;
  pitch: number;
  speed: HeadSpeed;
  idleMicroSway: boolean;
  source: "explicit" | "glance" | "travel" | "ambient" | "rest";
}

const SPEECH_LISTENING_BEAT_MS = 650;
const MAX_OFF_AXIS_GLANCE_WHILE_WALKING_MS = 950;
const EXPLICIT_GAZE_CORNER_YIELD_RAD = 1.05;
const COMPANION_CHECKIN_MIN_MS = 8_500;
const COMPANION_CHECKIN_MAX_MS = 12_500;
const COMPANION_CHECKIN_DURATION_MS = 900;

export class AttentionController {
  readonly kinematics = new HeadKinematics();
  private actionLockCount = 0;
  private explicitGaze: ExplicitGazeTarget = { kind: "natural" };
  private explicitSinceMs = 0;
  private transientGlance: TransientGlance | null = null;
  private ambientTarget: AmbientLookTarget | null = null;
  private readonly refractoryUntilMs = new Map<string, number>();
  private lastSpeechAtMs = 0;
  private lastSpeechSpeaker: string | null = null;
  private nextCompanionCheckInMs = 0;

  reset(): void {
    this.actionLockCount = 0;
    this.explicitGaze = { kind: "natural" };
    this.explicitSinceMs = 0;
    this.transientGlance = null;
    this.ambientTarget = null;
    this.refractoryUntilMs.clear();
    this.lastSpeechAtMs = 0;
    this.lastSpeechSpeaker = null;
    this.nextCompanionCheckInMs = 0;
    this.kinematics.reset();
  }

  /**
   * Acquires a reference-counted motor head lock and returns an idempotent release handle.
   * Prevents overlapping S1/S2 actions from prematurely clearing each other's head ownership.
   */
  acquireActionLock(): () => void {
    if (this.actionLockCount === 0) {
      this.kinematics.reset();
    }
    this.actionLockCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.actionLockCount = Math.max(0, this.actionLockCount - 1);
    };
  }

  isActionLocked(): boolean {
    return this.actionLockCount > 0;
  }

  setExplicitGaze(target: ExplicitGazeTarget, nowMs = Date.now()): void {
    this.explicitGaze = target;
    this.explicitSinceMs = nowMs;
    if (target.kind !== "natural") {
      this.transientGlance = null;
      this.ambientTarget = null;
    }
  }

  /** Sets a low-priority Tier 3c ambient Smart-Object look target (strictly preempted by Tiers 1–3b). */
  setAmbientTarget(target: AmbientLookTarget | null): void {
    if (this.explicitGaze.kind !== "natural") {
      this.ambientTarget = null;
      return;
    }
    this.ambientTarget = target;
  }

  clearAmbientTarget(): void {
    this.ambientTarget = null;
  }

  getAmbientTarget(nowMs = Date.now()): AmbientLookTarget | null {
    if (!this.ambientTarget || nowMs >= this.ambientTarget.expiresAtMs) return null;
    return this.ambientTarget;
  }

  getExplicitGaze(): ExplicitGazeTarget {
    return this.explicitGaze;
  }

  /** True briefly (<650ms) after a nearby player speaks, allowing a subtle listening beat. */
  isInSpeechListeningBeat(nowMs = Date.now()): boolean {
    return this.lastSpeechAtMs > 0 && nowMs - this.lastSpeechAtMs < SPEECH_LISTENING_BEAT_MS;
  }

  getActiveGlance(nowMs = Date.now()): { reason: string; remainingMs: number } | null {
    if (!this.transientGlance || nowMs >= this.transientGlance.expiresAtMs) return null;
    return {
      reason: this.transientGlance.reason,
      remainingMs: this.transientGlance.expiresAtMs - nowMs,
    };
  }

  /**
   * Ingests a real-time observation stimulus (`sound`, `explosion`, `player_speech`,
   * `player_swing`, `hostile_appeared`, `player_hurt`) to trigger a <300ms smooth glance.
   */
  onStimulus(stimulus: SalientStimulus, bot: Bot | null, nowMs = Date.now()): boolean {
    const selfPos = bot?.entity?.position ?? null;
    const distance = selfPos && stimulus.pos ? selfPos.distanceTo(stimulus.pos) : null;

    if (stimulus.kind === "player_speech" && (distance === null || distance <= 16)) {
      this.lastSpeechAtMs = nowMs;
      this.lastSpeechSpeaker = stimulus.speaker ?? null;
    }

    if (this.isActionLocked() || this.explicitGaze.kind !== "natural") {
      return false;
    }

    const maxRange =
      stimulus.kind === "player_speech"
        ? 20
        : stimulus.urgency === "alert"
          ? 24
          : stimulus.urgency === "social"
            ? 14
            : 12;
    if (distance !== null && distance > maxRange) return false;
    if (!stimulus.pos && stimulus.entityId === undefined && !stimulus.speaker) return false;

    const key = `${stimulus.kind}:${stimulus.label}:${stimulus.speaker ?? stimulus.entityId ?? "world"}`;
    const blockedUntil = this.refractoryUntilMs.get(key) ?? 0;
    if (nowMs < blockedUntil) return false;

    // Never let an ambient or social stimulus preempt an active alert/speech glance.
    if (
      this.transientGlance &&
      nowMs < this.transientGlance.expiresAtMs &&
      this.transientGlance.urgency === "alert" &&
      stimulus.urgency !== "alert"
    ) {
      return false;
    }

    const config =
      stimulus.kind === "player_speech"
        ? { speed: "purposeful" as HeadSpeed, durationMs: 2_100, refractoryMs: 1_500 }
        : stimulus.urgency === "alert"
          ? { speed: "snappy" as HeadSpeed, durationMs: 1_500, refractoryMs: 2_200 }
          : stimulus.urgency === "social"
            ? { speed: "relaxed" as HeadSpeed, durationMs: 1_050, refractoryMs: 4_500 }
            : { speed: "relaxed" as HeadSpeed, durationMs: 850, refractoryMs: 8_000 };

    this.refractoryUntilMs.set(key, nowMs + config.refractoryMs);
    if (this.refractoryUntilMs.size > 48) {
      for (const [entryKey, until] of this.refractoryUntilMs) {
        if (until <= nowMs) this.refractoryUntilMs.delete(entryKey);
      }
    }

    this.transientGlance = {
      reason: stimulus.label,
      urgency: stimulus.urgency,
      speed: config.speed,
      targetPos: stimulus.pos ? stimulus.pos.clone() : null,
      entityId: stimulus.entityId,
      speaker: stimulus.speaker,
      startedAtMs: nowMs,
      expiresAtMs: nowMs + config.durationMs,
    };
    return true;
  }

  /** Computes the desired head target for the current 50ms locomotion/idle tick. */
  resolveLook(bot: Bot, context: AttentionFrameContext): ResolvedHeadTarget {
    const nowMs = context.nowMs ?? Date.now();
    const currentYaw = Number.isFinite(bot.entity?.yaw) ? bot.entity.yaw : 0;
    const currentPitch = Number.isFinite(bot.entity?.pitch) ? bot.entity.pitch : 0;
    const eyePos = bot.entity.position.offset(0, 1.62, 0);
    const travelHeading =
      context.isMoving && context.step && Math.hypot(context.step.x, context.step.z) > 0.05
        ? Math.atan2(-context.step.x, -context.step.z)
        : null;

    // Tier 2: Explicit S1/S2 gaze intent (deliberate looking preserved at full capability,
    // while yielding smoothly around sharp >60° corners during forward locomotion so walking
    // never hard-brakes waiting for an off-axis `at_<player>` head lock).
    const yieldForCornerTurn = (targetYaw: number): ResolvedHeadTarget | null => {
      if (
        travelHeading === null ||
        context.mode === "away" ||
        Math.abs(normalizeAngle(targetYaw - travelHeading)) <= EXPLICIT_GAZE_CORNER_YIELD_RAD
      ) {
        return null;
      }
      return {
        yaw: travelHeading,
        pitch: estimateTerrainLookaheadPitch(bot, travelHeading),
        speed: "purposeful",
        idleMicroSway: false,
        source: "travel",
      };
    };

    if (this.explicitGaze.kind !== "natural") {
      if (this.explicitGaze.kind === "keep") {
        return {
          yaw: currentYaw,
          pitch: currentPitch,
          speed: "relaxed",
          idleMicroSway: !context.isMoving,
          source: "explicit",
        };
      }
      if (this.explicitGaze.kind === "direction") {
        return {
          yaw: this.explicitGaze.yaw,
          pitch: clampPitch(this.explicitGaze.pitch),
          speed: "relaxed",
          idleMicroSway: !context.isMoving,
          source: "explicit",
        };
      }
      if (this.explicitGaze.kind === "point") {
        const angles = lookAnglesToward(eyePos, this.explicitGaze.pos);
        const corner = yieldForCornerTurn(angles.yaw);
        if (corner) return corner;
        return {
          ...angles,
          speed: "purposeful",
          idleMicroSway: !context.isMoving,
          source: "explicit",
        };
      }
      const entity = this.explicitGaze.player
        ? bot.players?.[this.explicitGaze.player]?.entity
        : this.explicitGaze.entityId !== undefined
          ? bot.entities?.[this.explicitGaze.entityId]
          : null;
      if (entity) {
        if (this.explicitGaze.shareView) {
          return {
            yaw: Number.isFinite(entity.yaw) ? entity.yaw : currentYaw,
            pitch: clampPitch(Number.isFinite(entity.pitch) ? entity.pitch : 0),
            speed: "relaxed",
            idleMicroSway: !context.isMoving,
            source: "explicit",
          };
        }
        const angles = lookAnglesToward(
          eyePos,
          entity.position.offset(0, (entity.height ?? 1.8) * 0.88, 0),
        );
        const corner = yieldForCornerTurn(angles.yaw);
        if (corner) return corner;
        return {
          ...angles,
          speed: "purposeful",
          idleMicroSway: !context.isMoving,
          source: "explicit",
        };
      }
      const fallbackAngles = lookAnglesToward(eyePos, this.explicitGaze.fallbackPos);
      const corner = yieldForCornerTurn(fallbackAngles.yaw);
      if (corner) return corner;
      return {
        ...fallbackAngles,
        speed: "relaxed",
        idleMicroSway: !context.isMoving,
        source: "explicit",
      };
    }

    // Tier 3a: Active reflexive stimulus glance (<300ms onset, bounded duration, auto-returns).
    if (this.transientGlance) {
      if (nowMs >= this.transientGlance.expiresAtMs) {
        this.transientGlance = null;
      } else {
        const target = this.resolveGlancePosition(bot, this.transientGlance);
        if (target) {
          const angles = lookAnglesToward(eyePos, target);
          const offAxisDuringTravel =
            travelHeading !== null &&
            context.mode !== "away" &&
            Math.abs(normalizeAngle(angles.yaw - travelHeading)) > 1.35;
          if (
            offAxisDuringTravel &&
            nowMs - this.transientGlance.startedAtMs > MAX_OFF_AXIS_GLANCE_WHILE_WALKING_MS
          ) {
            this.transientGlance = null;
          } else {
            return {
              ...angles,
              speed: this.transientGlance.speed,
              idleMicroSway: false,
              source: "glance",
            };
          }
        } else {
          this.transientGlance = null;
        }
      }
    }

    // Tier 3b: Natural locomotion baseline with terrain pitch lookahead + rare warm companion glance.
    if (travelHeading !== null) {
      if (context.companion && context.mode === "follow") {
        const companionTarget = context.companion.pos.offset(0, 1.55, 0);
        const compDist = companionTarget.distanceTo(eyePos);
        const compAngles = lookAnglesToward(eyePos, companionTarget);
        const inFrontHemisphere = Math.abs(normalizeAngle(compAngles.yaw - travelHeading)) < 1.25;
        if (this.nextCompanionCheckInMs === 0) {
          this.nextCompanionCheckInMs = nowMs + COMPANION_CHECKIN_MIN_MS;
        } else if (
          nowMs >= this.nextCompanionCheckInMs &&
          compDist >= 2.2 &&
          compDist <= 9.5 &&
          inFrontHemisphere
        ) {
          const jitter =
            ((Math.abs(Math.round(bot.entity.position.x * 13 + bot.entity.position.z * 7)) % 40) /
              40) *
            (COMPANION_CHECKIN_MAX_MS - COMPANION_CHECKIN_MIN_MS);
          this.nextCompanionCheckInMs = nowMs + COMPANION_CHECKIN_MIN_MS + Math.round(jitter);
          this.transientGlance = {
            reason: "companion check-in",
            urgency: "social",
            speed: "relaxed",
            targetPos: companionTarget,
            speaker: context.companion.name,
            startedAtMs: nowMs,
            expiresAtMs: nowMs + COMPANION_CHECKIN_DURATION_MS,
          };
          return {
            ...compAngles,
            speed: "relaxed",
            idleMicroSway: false,
            source: "glance",
          };
        }
      }

      const terrainPitch = estimateTerrainLookaheadPitch(bot, travelHeading);
      return {
        yaw: travelHeading,
        pitch: terrainPitch,
        speed: context.mode === "away" ? "snappy" : "purposeful",
        idleMicroSway: false,
        source: "travel",
      };
    }

    // Tier 3c: Ambient Smart-Object gentle observation (strictly below explicit gaze, stimuli & walking).
    if (this.ambientTarget) {
      if (nowMs >= this.ambientTarget.expiresAtMs) {
        this.ambientTarget = null;
      } else if (this.ambientTarget.entityId !== undefined) {
        const entity = bot.entities?.[this.ambientTarget.entityId];
        if (entity?.position && entity.position.distanceTo(eyePos) <= 12) {
          const angles = lookAnglesToward(
            eyePos,
            entity.position.offset(0, (entity.height ?? 1.4) * 0.72, 0),
          );
          return {
            ...angles,
            speed: "relaxed",
            idleMicroSway: true,
            source: "ambient",
          };
        }
        this.ambientTarget = null;
      } else if (this.ambientTarget.pos) {
        const angles = lookAnglesToward(eyePos, this.ambientTarget.pos);
        return {
          ...angles,
          speed: "relaxed",
          idleMicroSway: true,
          source: "ambient",
        };
      } else if (this.ambientTarget.direction) {
        return {
          yaw: this.ambientTarget.direction.yaw,
          pitch: clampPitch(this.ambientTarget.direction.pitch),
          speed: "relaxed",
          idleMicroSway: true,
          source: "ambient",
        };
      }
    }

    // Tier 3d: Stationary natural rest — hold comfortable angle, gently level extreme pitch.
    const restingPitch =
      Math.abs(currentPitch) > 0.35 ? currentPitch * 0.85 : Math.max(-0.18, Math.min(0.14, currentPitch));
    return {
      yaw: currentYaw,
      pitch: restingPitch,
      speed: "relaxed",
      idleMicroSway: true,
      source: "rest",
    };
  }

  /** Steps the underlying `HeadKinematics` controller toward the resolved target for one tick. */
  step(bot: Bot, context: AttentionFrameContext, dtMs = 50): ResolvedHeadTarget {
    const resolved = this.resolveLook(bot, context);
    if (!this.isActionLocked()) {
      this.kinematics.step(bot, resolved.yaw, resolved.pitch, {
        speed: resolved.speed,
        dtMs,
        nowMs: context.nowMs,
        idleMicroSway: resolved.idleMicroSway,
      });
    }
    return resolved;
  }

  private resolveGlancePosition(bot: Bot, glance: TransientGlance): Vec3 | null {
    if (glance.speaker) {
      const entity = bot.players?.[glance.speaker]?.entity;
      if (entity?.position) {
        return entity.position.offset(0, (entity.height ?? 1.8) * 0.88, 0);
      }
    }
    if (glance.entityId !== undefined) {
      const entity = bot.entities?.[glance.entityId];
      if (entity?.position) {
        return entity.position.offset(0, (entity.height ?? 1.6) * 0.72, 0);
      }
    }
    return glance.targetPos ? glance.targetPos.offset(0, 0.8, 0) : null;
  }
}

function estimateTerrainLookaheadPitch(bot: Bot, headingYaw: number): number {
  if (!bot.entity || typeof bot.blockAt !== "function") return 0;
  const feet = bot.entity.position;
  const probeX = Math.floor(feet.x - Math.sin(headingYaw) * 3.2);
  const probeZ = Math.floor(feet.z - Math.cos(headingYaw) * 3.2);
  const baseY = Math.floor(feet.y);
  for (let dy = 2; dy >= -3; dy--) {
    const block = bot.blockAt(new Vec3(probeX, baseY + dy, probeZ));
    if (block && block.boundingBox === "block") {
      const groundDelta = baseY + dy + 1 - feet.y;
      return clampPitch(Math.max(-0.28, Math.min(0.22, Math.atan2(groundDelta, 4.0) * 0.6)));
    }
  }
  return 0;
}
