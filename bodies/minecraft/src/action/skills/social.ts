/**
 * Action Skill (`action/skills/social.ts`) — Companion social posture & gaze skills:
 * natural follow-glance rhythm (`FollowGazeController`), shared gaze beside a player
 * (`standBesideAndShareGaze`, `refreshSharedGaze`), and friendly crouch-nod gestures.
 *
 * Responsibility: Execute social gaze and posture gestures over Mineflayer.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or write
 * `ObservationStore` directly.
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";

import { delay } from "../../shared/timing.js";
import { navigateToGoal } from "./navigation.js";

const { goals } = pathfinderPkg;

/**
 * Natural companion gaze while following: brief friendly glance on approach (1.8 s), then
 * relax gaze instead of locking onto the player's face every tick.
 */
export class FollowGazeController {
  private activeGlance: {
    targetUsername: string;
    glanceUntilMs: number;
    nextCasualGlanceMs: number;
  } | null = null;

  reset(): void {
    this.activeGlance = null;
  }

  refresh(bot: Bot, username: string, nowMs = unixNowMs()): void {
    const playerEntity = bot.players[username]?.entity;
    if (!playerEntity || !bot.entity) return;
    const distance = bot.entity.position.distanceTo(playerEntity.position);
    if (distance > 4.2) {
      if (this.activeGlance?.targetUsername === username) {
        this.activeGlance = null;
      }
      return;
    }

    if (!this.activeGlance || this.activeGlance.targetUsername !== username) {
      this.activeGlance = {
        targetUsername: username,
        glanceUntilMs: nowMs + 1_800,
        nextCasualGlanceMs: nowMs + 8_500,
      };
      void bot.lookAt(playerEntity.position.offset(0, 1.5, 0), false).catch(() => {});
      return;
    }

    if (nowMs <= this.activeGlance.glanceUntilMs) {
      void bot.lookAt(playerEntity.position.offset(0, 1.5, 0), false).catch(() => {});
      return;
    }

    if (nowMs >= this.activeGlance.nextCasualGlanceMs) {
      this.activeGlance.glanceUntilMs = nowMs + 700;
      this.activeGlance.nextCasualGlanceMs = nowMs + 8_500;
      void bot.lookAt(playerEntity.position.offset(0, 1.5, 0), false).catch(() => {});
    }
  }
}

export function refreshSharedGaze(bot: Bot, username: string): void {
  const playerEntity = bot.players[username]?.entity;
  if (!playerEntity || !bot.entity) return;
  const yaw = typeof playerEntity.yaw === "number" ? playerEntity.yaw : 0;
  const pitch = typeof playerEntity.pitch === "number" ? playerEntity.pitch : 0;
  void bot.look(yaw, pitch, false).catch(() => {});
}

export async function standBesideAndShareGaze(
  bot: Bot,
  username: string,
  isCancelled: () => boolean,
): Promise<{ ok: boolean; detail: string }> {
  const playerEntity = bot.players[username]?.entity;
  if (!playerEntity) {
    return { ok: false, detail: `Player '${username}' not visible` };
  }
  const playerYaw = typeof playerEntity.yaw === "number" ? playerEntity.yaw : 0;
  const playerPitch = typeof playerEntity.pitch === "number" ? playerEntity.pitch : 0;
  const sideSpot = playerEntity.position.offset(
    Math.cos(playerYaw) * 2.2,
    0,
    -Math.sin(playerYaw) * 2.2,
  );
  if (bot.entity.position.distanceTo(playerEntity.position) > 3.6) {
    await navigateToGoal(bot, new goals.GoalNear(sideSpot.x, sideSpot.y, sideSpot.z, 1.5), {
      timeoutMs: 7_000,
      isCancelled,
    });
  }
  if (isCancelled()) return { ok: true, detail: "cancelled" };
  const latestPlayer = bot.players[username]?.entity ?? playerEntity;
  await bot
    .look(
      typeof latestPlayer.yaw === "number" ? latestPlayer.yaw : playerYaw,
      typeof latestPlayer.pitch === "number" ? latestPlayer.pitch : playerPitch,
      false,
    )
    .catch(() => {});
  await friendlyCrouchNod(bot, isCancelled);
  return { ok: true, detail: `Standing beside ${username} sharing their view` };
}

export async function friendlyCrouchNod(bot: Bot, isCancelled: () => boolean): Promise<void> {
  if (isCancelled()) return;
  try {
    bot.setControlState("sneak", true);
    await delay(170);
    if (isCancelled()) return;
    bot.setControlState("sneak", false);
  } catch {
    // Ignore control-state errors on disconnect.
  }
}
