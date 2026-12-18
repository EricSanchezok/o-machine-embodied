/**
 * Action Kinematics (`action/kinematics.ts`) — Single human head-orientation and angular-motion
 * kinematics module for `@omachine/body-minecraft`.
 *
 * Responsibility: Drive all discrete and continuous head turns along smooth minimum-jerk /
 * acceleration-bounded trajectories with calibrated speed profiles (`relaxed`, `purposeful`,
 * `snappy`) and gentle stationary micro-sway — eliminating 1-tick teleport snaps without
 * degrading precision or timing budgets for combat, underfoot placement, or lava escape.
 * Non-responsibility: Does NOT select targets, arbitrate tasks, or mutate world blocks/items.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { delay } from "../shared/timing.js";

export type HeadSpeed = "relaxed" | "purposeful" | "snappy";

interface SpeedProfile {
  /** Base duration for async minimum-jerk turns (ms). */
  baseDurationMs: number;
  /** Additional duration per radian of turn (ms/rad). */
  msPerRad: number;
  minDurationMs: number;
  maxDurationMs: number;
  /** Sub-step period for async minimum-jerk turns (ms). */
  stepMs: number;
  /** Maximum angular speed (rad/s) for continuous 50ms stepping. */
  maxVelRadPerSec: number;
  /** Maximum angular acceleration (rad/s^2) for continuous 50ms stepping. */
  maxAccelRadPerSec2: number;
  /** Hard per-50ms ceiling (rad) guaranteeing zero 1-tick aimbot snaps (>45° = 0.785 rad). */
  maxStepPer50Ms: number;
}

const PROFILES: Readonly<Record<HeadSpeed, SpeedProfile>> = {
  relaxed: {
    baseDurationMs: 210,
    msPerRad: 110,
    minDurationMs: 210,
    maxDurationMs: 460,
    stepMs: 35,
    maxVelRadPerSec: 3.0,
    maxAccelRadPerSec2: 14,
    maxStepPer50Ms: 0.18,
  },
  purposeful: {
    baseDurationMs: 105,
    msPerRad: 52,
    minDurationMs: 105,
    maxDurationMs: 230,
    stepMs: 30,
    maxVelRadPerSec: 5.4,
    maxAccelRadPerSec2: 30,
    maxStepPer50Ms: 0.28,
  },
  snappy: {
    baseDurationMs: 55,
    msPerRad: 28,
    minDurationMs: 55,
    maxDurationMs: 125,
    stepMs: 25,
    maxVelRadPerSec: 7.2,
    maxAccelRadPerSec2: 56,
    maxStepPer50Ms: 0.36,
  },
};

export function normalizeAngle(rad: number): number {
  return Math.atan2(Math.sin(rad), Math.cos(rad));
}

export function clampPitch(rad: number): number {
  return Math.max(-Math.PI / 2, Math.min(Math.PI / 2, rad));
}

/** Quintic minimum-jerk interpolation curve: zero velocity & acceleration at both endpoints. */
export function minimumJerk(t: number): number {
  const u = Math.max(0, Math.min(1, t));
  return u * u * u * (10 + u * (-15 + 6 * u));
}

/** Computes Minecraft `(yaw, pitch)` looking from `eyePos` toward `targetPos`. */
export function lookAnglesToward(eyePos: Vec3, targetPos: Vec3): { yaw: number; pitch: number } {
  const dx = targetPos.x - eyePos.x;
  const dy = targetPos.y - eyePos.y;
  const dz = targetPos.z - eyePos.z;
  return {
    yaw: Math.atan2(-dx, -dz),
    pitch: clampPitch(Math.atan2(dy, Math.hypot(dx, dz))),
  };
}

/** Smooth organic idle micro-sway (bounded within ~±1.3° yaw, ~±0.5° pitch). */
export function computeIdleMicroSway(nowMs: number): { yawOffset: number; pitchOffset: number } {
  const t = nowMs / 1_000;
  return {
    yawOffset: 0.014 * Math.sin(t * 0.73) + 0.008 * Math.sin(t * 1.31 + 0.8),
    pitchOffset: 0.008 * Math.sin(t * 0.59 + 1.1),
  };
}

/**
 * Stateful acceleration-bounded continuous head controller driven at ~20Hz (`50ms`) during
 * locomotion and stationary idle.
 */
export class HeadKinematics {
  private yawVel = 0;
  private pitchVel = 0;

  reset(): void {
    this.yawVel = 0;
    this.pitchVel = 0;
  }

  /**
   * Advances the bot's head one smooth kinematics step toward `(desiredYaw, desiredPitch)`.
   * Returns `{ yaw, pitch, changed }` reflecting the applied angles.
   */
  step(
    bot: Bot,
    desiredYaw: number,
    desiredPitch: number,
    options: {
      speed?: HeadSpeed;
      dtMs?: number;
      nowMs?: number;
      idleMicroSway?: boolean;
    } = {},
  ): { yaw: number; pitch: number; changed: boolean } {
    if (!bot.entity) return { yaw: 0, pitch: 0, changed: false };
    const speed = options.speed ?? "relaxed";
    const profile = PROFILES[speed];
    const dtMs = Math.max(15, Math.min(120, options.dtMs ?? 50));
    const dt = dtMs / 1_000;
    const scale50 = dtMs / 50;

    let targetYaw = desiredYaw;
    let targetPitch = clampPitch(desiredPitch);
    if (options.idleMicroSway) {
      const sway = computeIdleMicroSway(options.nowMs ?? Date.now());
      targetYaw += sway.yawOffset;
      targetPitch = clampPitch(targetPitch + sway.pitchOffset);
    }

    const currentYaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
    const currentPitch = Number.isFinite(bot.entity.pitch) ? bot.entity.pitch : 0;
    const yawErr = normalizeAngle(targetYaw - currentYaw);
    const pitchErr = clampPitch(targetPitch) - currentPitch;

    // Critically damped target velocity with bell-curve deceleration into target.
    const gain = speed === "snappy" ? 13 : speed === "purposeful" ? 9 : 6;
    const desiredYawVel = Math.max(
      -profile.maxVelRadPerSec,
      Math.min(profile.maxVelRadPerSec, yawErr * gain),
    );
    const desiredPitchVel = Math.max(
      -profile.maxVelRadPerSec * 0.75,
      Math.min(profile.maxVelRadPerSec * 0.75, pitchErr * gain),
    );

    const maxdv = profile.maxAccelRadPerSec2 * dt;
    this.yawVel += Math.max(-maxdv, Math.min(maxdv, desiredYawVel - this.yawVel));
    this.pitchVel += Math.max(-maxdv, Math.min(maxdv, desiredPitchVel - this.pitchVel));

    const maxStep = profile.maxStepPer50Ms * scale50;
    let dYaw = Math.max(-maxStep, Math.min(maxStep, this.yawVel * dt));
    let dPitch = Math.max(-maxStep * 0.8, Math.min(maxStep * 0.8, this.pitchVel * dt));

    // Prevent overshooting past target on final settling step.
    if (Math.abs(yawErr) < Math.abs(dYaw) && Math.sign(yawErr) === Math.sign(dYaw)) {
      dYaw = yawErr;
      this.yawVel *= 0.25;
    }
    if (Math.abs(pitchErr) < Math.abs(dPitch) && Math.sign(pitchErr) === Math.sign(dPitch)) {
      dPitch = pitchErr;
      this.pitchVel *= 0.25;
    }

    const nextYaw = currentYaw + dYaw;
    const nextPitch = clampPitch(currentPitch + dPitch);
    const changed = Math.abs(dYaw) + Math.abs(dPitch) > 0.0015;
    if (changed && typeof bot.look === "function") {
      void Promise.resolve(bot.look(nextYaw, nextPitch, true)).catch(() => {});
    }
    return { yaw: nextYaw, pitch: nextPitch, changed };
  }
}

export interface SmoothLookOptions {
  speed?: HeadSpeed;
  isCancelled?: () => boolean;
}

/**
 * Smoothly rotates the bot's head to exact `(targetYaw, targetPitch)` along a minimum-jerk S-curve.
 * Always completes in bounded time and guarantees per-50ms angular steps stay strictly below human
 * saccade bounds (zero 1-tick aimbot snaps).
 */
export async function smoothLookAngles(
  bot: Bot,
  targetYaw: number,
  targetPitch: number,
  options: SmoothLookOptions = {},
): Promise<void> {
  if (!bot.entity || typeof bot.look !== "function") return;
  const isCancelled = options.isCancelled ?? (() => false);
  if (isCancelled()) return;

  const speed = options.speed ?? "purposeful";
  const profile = PROFILES[speed];
  const startYaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
  const startPitch = Number.isFinite(bot.entity.pitch) ? bot.entity.pitch : 0;
  const clampedTargetPitch = clampPitch(targetPitch);
  const deltaYaw = normalizeAngle(targetYaw - startYaw);
  const deltaPitch = clampedTargetPitch - startPitch;
  const totalAngle = Math.hypot(deltaYaw, deltaPitch);

  if (totalAngle < 0.035) {
    await Promise.resolve(bot.look(startYaw + deltaYaw, clampedTargetPitch, true)).catch(() => {});
    return;
  }

  // Ensure peak angular displacement over any 50ms Minecraft server tick on the quintic curve
  // (peak slope 1.875 at t=0.5) never exceeds maxStepPer50Ms (strictly < 45°).
  const minDurationForSnapSafetyMs = Math.ceil(
    (totalAngle * 1.875 * 50) / Math.max(0.15, profile.maxStepPer50Ms),
  );
  const nominalDurationMs = Math.max(
    profile.minDurationMs,
    minDurationForSnapSafetyMs,
    Math.min(profile.maxDurationMs, profile.baseDurationMs + totalAngle * profile.msPerRad),
  );
  const steps = Math.max(2, Math.round(nominalDurationMs / profile.stepMs));
  const stepDelayMs = Math.max(20, Math.round(nominalDurationMs / steps));

  for (let i = 1; i <= steps; i++) {
    if (isCancelled() || !bot.entity) return;
    const progress = minimumJerk(i / steps);
    const nextYaw = startYaw + deltaYaw * progress;
    const nextPitch = clampPitch(startPitch + deltaPitch * progress);
    await Promise.resolve(bot.look(nextYaw, nextPitch, true)).catch(() => {});
    if (i < steps) {
      await delay(stepDelayMs);
    }
  }
}

/** Smoothly rotates the bot's head toward a world `targetPos` along a minimum-jerk S-curve. */
export async function smoothLookAt(
  bot: Bot,
  targetPos: Vec3,
  options: SmoothLookOptions = {},
): Promise<void> {
  if (!bot.entity) return;
  const eyePos = bot.entity.position.offset(0, 1.62, 0);
  const { yaw, pitch } = lookAnglesToward(eyePos, targetPos);
  await smoothLookAngles(bot, yaw, pitch, options);
}

/**
 * Programmatic-precision 1-tick aim (`force = true`) reserved strictly for time-critical
 * execution modes: combat strikes, ballistic arrow release, shield facing, fireball deflection,
 * MLG fall-save placement, and high-throughput reach-sphere block placement.
 * Social, companion, and ambient gaze continue using smooth `HeadKinematics` / `smoothLookAt`.
 */
export async function aimAnglesImmediate(
  bot: Bot,
  yaw: number,
  pitch: number,
): Promise<void> {
  if (!bot.entity || typeof bot.look !== "function") return;
  await Promise.resolve(bot.look(yaw, clampPitch(pitch), true)).catch(() => {});
}

/** Programmatic-precision 1-tick world aim toward `targetPos`. */
export async function aimImmediate(bot: Bot, targetPos: Vec3): Promise<void> {
  if (!bot.entity || typeof bot.look !== "function") return;
  const eyeHeight = getLiveEyeHeight(bot);
  const eyePos = bot.entity.position.offset(0, eyeHeight, 0);
  const { yaw, pitch } = lookAnglesToward(eyePos, targetPos);
  await aimAnglesImmediate(bot, yaw, pitch);
}

/** Returns the bot's live eye height (`1.27` crouching, `1.62` standing, or live Mineflayer `eyeHeight`). */
export function getLiveEyeHeight(bot: Bot): number {
  const raw = (bot.entity as (Bot["entity"] & { eyeHeight?: number }) | undefined)?.eyeHeight;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0.2 && raw < 2.5) {
    return raw;
  }
  return bot.controlState?.sneak ? 1.27 : 1.62;
}

/**
 * Deterministic 2-tick server-raycast look flush exceeding Paper/Spigot's `10.0°` `PlayerMoveEvent`
 * throttle (`|Δyaw| + |Δpitch| > 10°`).
 *
 * Step 1 rotates to `targetYaw ± 0.24 rad` (`±13.75°`, choosing the side farthest from current yaw)
 * and waits one physics tick so Paper fires `PlayerMoveEvent` and updates `lastYaw`.
 * Step 2 rotates `0.24 rad` (`13.75° > 10°`) to exact `(targetYaw, targetPitch)` and waits one
 * physics tick + 60ms so Paper fires `PlayerMoveEvent` at the exact final ray vector (`0.00°`
 * residual error) strictly before the subsequent click packet arrives — even when retrying the
 * identical target coordinate twice in a row.
 */
export async function flushLookForServerRaycast(
  bot: Bot,
  targetPos: Vec3,
  isCancelled: () => boolean = () => false,
): Promise<{ yaw: number; pitch: number; eyePos: Vec3 }> {
  const eyePos = bot.entity.position.offset(0, getLiveEyeHeight(bot), 0);
  const { yaw: targetYaw, pitch: targetPitch } = lookAnglesToward(eyePos, targetPos);
  if (!bot.entity || typeof bot.look !== "function" || isCancelled()) {
    return { yaw: targetYaw, pitch: targetPitch, eyePos };
  }
  const currentYaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
  // 0.24 rad = 13.75°, safely above Paper's 10.0° PlayerMoveEvent threshold on both hops.
  const FLUSH_OFFSET_RAD = 0.24;
  const plusYaw = normalizeAngle(targetYaw + FLUSH_OFFSET_RAD);
  const minusYaw = normalizeAngle(targetYaw - FLUSH_OFFSET_RAD);
  const preYaw =
    Math.abs(normalizeAngle(plusYaw - currentYaw)) >=
    Math.abs(normalizeAngle(minusYaw - currentYaw))
      ? plusYaw
      : minusYaw;

  await aimAnglesImmediate(bot, preYaw, targetPitch);
  if (isCancelled() || !bot.entity) return { yaw: targetYaw, pitch: targetPitch, eyePos };
  await waitOnePhysicsTick(bot);
  if (isCancelled() || !bot.entity) return { yaw: targetYaw, pitch: targetPitch, eyePos };
  await aimAnglesImmediate(bot, targetYaw, targetPitch);
  if (isCancelled() || !bot.entity) return { yaw: targetYaw, pitch: targetPitch, eyePos };
  await waitOnePhysicsTick(bot);
  if (isCancelled() || !bot.entity) return { yaw: targetYaw, pitch: targetPitch, eyePos };
  await delay(60);
  return { yaw: targetYaw, pitch: targetPitch, eyePos };
}

/** Waits for a single Minecraft physics tick (with 90ms fallback when running against mock bots). */
export async function waitOnePhysicsTick(bot: Bot): Promise<void> {
  if (typeof bot.once !== "function") {
    await delay(55);
    return;
  }
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      bot.off("physicsTick", finish);
      resolve();
    };
    const timer = setTimeout(finish, 90);
    bot.once("physicsTick", finish);
  });
}
