/**
 * Action Skills (`action/skills/social.ts`) — Authentic, non-mutating Minecraft non-verbal
 * social micro-expressions (double-crouch greeting, friendly arm wave, playful mini-hop).
 *
 * Zero world or inventory mutations; always interruptible.
 */

import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

import { delay } from "../../../shared/timing.js";
import { smoothLookAt } from "../../kinematics.js";

function findNearestPlayerEye(bot: Bot, maxDistance = 12): Vec3 | null {
  if (!bot.entity) return null;
  let best: { dist: number; eye: Vec3 } | null = null;
  for (const [name, player] of Object.entries(bot.players ?? {})) {
    if (name === bot.username || !player.entity?.position) continue;
    const dist = player.entity.position.distanceTo(bot.entity.position);
    if (dist <= maxDistance && (!best || dist < best.dist)) {
      best = {
        dist,
        eye: player.entity.position.offset(0, (player.entity.height ?? 1.8) * 0.88, 0),
      };
    }
  }
  return best?.eye ?? null;
}

/** Classic Minecraft double-crouch greeting with smooth eye contact. */
export async function friendlyCrouchNod(
  bot: Bot,
  isCancelled: () => boolean,
  targetPos?: Vec3,
): Promise<void> {
  if (isCancelled()) return;
  try {
    const eye = targetPos ?? findNearestPlayerEye(bot);
    if (eye) {
      await smoothLookAt(bot, eye, { speed: "purposeful", isCancelled });
      if (isCancelled()) return;
    }
    for (let i = 0; i < 2; i++) {
      bot.setControlState("sneak", true);
      await delay(115);
      if (isCancelled()) return;
      bot.setControlState("sneak", false);
      if (i === 0) {
        await delay(105);
        if (isCancelled()) return;
      }
    }
  } catch {
    // Ignore control-state errors on disconnect.
  } finally {
    if (!isCancelled()) {
      try {
        bot.setControlState("sneak", false);
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

/** Friendly Minecraft arm-swing wave while glancing toward a nearby player. */
export async function friendlyWave(
  bot: Bot,
  isCancelled: () => boolean,
  targetPos?: Vec3,
): Promise<void> {
  if (isCancelled()) return;
  try {
    const eye = targetPos ?? findNearestPlayerEye(bot);
    if (eye) {
      await smoothLookAt(bot, eye, { speed: "purposeful", isCancelled });
      if (isCancelled()) return;
    }
    if (typeof bot.swingArm === "function") {
      bot.swingArm("right");
    }
    await delay(180);
  } catch {
    // Ignore animation errors on disconnect.
  }
}

/** Brief joyful single hop + arm swing (only when safely grounded). */
export async function playfulHop(bot: Bot, isCancelled: () => boolean): Promise<void> {
  if (isCancelled() || !bot.entity?.onGround) return;
  try {
    bot.setControlState("jump", true);
    if (typeof bot.swingArm === "function") {
      bot.swingArm("right");
    }
    await delay(140);
    if (!isCancelled()) bot.setControlState("jump", false);
  } catch {
    // Ignore control-state errors on disconnect.
  }
}
