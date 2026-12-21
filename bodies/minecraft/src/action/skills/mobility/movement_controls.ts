import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { getWalkingAcceleration } from "../../../shared/mineflayer_ext.js";
import { CLIMBABLE_BLOCK_NAMES } from "../../../knowledge/mobility.js";
import { normalizeAngle } from "../../kinematics.js";
import { canWalkDirectly, hasClearance, shouldDescendInPlace } from "../../../observation/read/clearance.js";
import type { AmbientPresenceController } from "../../ambient.js";
import type { AttentionController } from "../../attention.js";

export interface MotionControls {
  gait: string;
  spacing: string;
  attention: AttentionController;
  ambient?: AmbientPresenceController;
  allowAmbientDrift?: boolean;
  hasDanger?: boolean;
}

const SPRINT_JUMP_INTERVAL_MS = 850;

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
  if (isFarmlandNearFoot(bot, here.plus(forwardMid)) || isFarmlandNearFoot(bot, here.plus(forwardFar))) {
    return false;
  }
  return canWalkDirectly(bot, forwardMid) && canWalkDirectly(bot, forwardFar);
}

/** Use ground traction to cancel sideways motion before leaving a ledge.
 * The velocity projected onto the normal of the stride determines the
 * fraction of this tick's input needed just to stay on course. */
function takeoffCorrection(bot: Bot, step: Vec3): number {
  const acceleration = getWalkingAcceleration(bot);
  const velocity = bot.entity.velocity;
  if (!acceleration || !velocity) return 0;
  const lateral = (velocity.x * step.z - velocity.z * step.x) / Math.hypot(step.x, step.z);
  return Math.max(-1, Math.min(1, lateral / acceleration));
}

/** The actual keys can point into the wall while the head is turning toward
 * a clear exit. Wait for a clear input so the wall cannot lift us back up. */
function clearsClimbExit(bot: Bot, yaw: number): boolean {
  const { position, velocity } = bot.entity;
  const input = getWalkingAcceleration(bot);
  if (!input) return true;
  const next = position.offset(
    (velocity?.x ?? 0) - Math.sin(yaw) * input,
    0,
    (velocity?.z ?? 0) - Math.cos(yaw) * input,
  );
  return hasClearance(bot, position, next);
}

export function applyMovementControls(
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
  const feet = bot.entity.position;
  const descending = !swim && step !== null && step.y < 0 && shouldDescendInPlace(bot, feet, feet.plus(step));
  const isMoving = !descending && step !== null && Math.hypot(step.x, step.z) > 0.05;
  const heading = isMoving ? Math.atan2(-step.x, -step.z) : bot.entity.yaw;

  // Step human head kinematics through the unified AttentionController.
  const head = controls.attention.step(bot, { step, isMoving, mode, companion, nowMs: now }, 50);
  const currentYaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : head.yaw;
  const turn = normalizeAngle(heading - currentYaw);

  // Non-combat locomotion NEVER backward crab-walks, while allowing smooth wide arcs (< 1.45 rad)
  // around corners without hard-braking to wait for head yaw.
  const allowTacticalBackstep = mode === "away";
  const canStep = isMoving && (allowTacticalBackstep || Math.abs(turn) < 1.45);
  const rising = canStep && step.y > 0.55;
  const launching = rising && !swim && bot.entity.onGround;
  const correction = launching ? takeoffCorrection(bot, step) : 0;
  const relative = turn - Math.asin(correction);

  const feetCell = feet.floored();
  const feetBlock = bot.blockAt(feetCell);
  const onClimbable = CLIMBABLE_BLOCK_NAMES.has(feetBlock?.name ?? "");
  const along = Math.cos(relative);
  const across = Math.sin(relative);
  const strafeThreshold = allowTacticalBackstep ? 0.35 : 0.42;
  const forward = along > 0.25 ? 1 : allowTacticalBackstep && along < -0.35 ? -1 : 0;
  const left = Math.abs(across) > strafeThreshold ? Math.sign(across) : 0;
  const canSteer = canStep && (
    !onClimbable || step.y > 0 || clearsClimbExit(bot, currentYaw + Math.atan2(left, forward))
  );
  bot.setControlState("forward", canSteer && forward > 0);
  bot.setControlState("back", canSteer && forward < 0);
  bot.setControlState("left", canSteer && left > 0);
  bot.setControlState("right", canSteer && left < 0);

  const belowBlock = bot.blockAt(feetCell.offset(0, -1, 0));
  const aheadCell = step
    ? bot.entity.position.offset(Math.sign(step.x), 0, Math.sign(step.z)).floored()
    : null;
  const aheadBlock = aheadCell ? bot.blockAt(aheadCell) : null;
  const isStairOrSlab = (name?: string | null) =>
    Boolean(name && (name.endsWith("_stairs") || name.endsWith("_slab")));
  const onOrEnteringStairs =
    isStairOrSlab(feetBlock?.name) || isStairOrSlab(belowBlock?.name) || isStairOrSlab(aheadBlock?.name);

  const shouldSprint =
    canSteer &&
    !onOrEnteringStairs &&
    !launching &&
    ((!swim && controls.gait === "run") || (swim && mode !== "surface" && mode !== "exit")) &&
    Math.abs(relative) < 0.55 &&
    (bot.food ?? 20) > 6;
  bot.setControlState("sprint", shouldSprint);
  bot.setControlState("sneak", (controls.gait === "sneak" || ambientCrouchHold) && !swim && !descending);

  // Disable sprinting on stairs/slabs so the bot never head-bonks 3-block ceilings or launches
  // off unguarded staircases; only suppress `jump` while smoothly stepping up stair treads (still
  // allow jumping onto a full 1.0-block stair side/back face or whenever horizontal speed stalls).
  const horizSpeed = bot.entity.velocity ? Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z) : 0;
  const smoothStairAscent = onOrEnteringStairs && (step?.y ?? 0) <= 0.75 && horizSpeed >= 0.04;
  let jump =
    swim || (onClimbable && (step?.y ?? 0) > 0) ||
    (rising && !smoothStairAscent && Math.abs(correction) < 1);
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
