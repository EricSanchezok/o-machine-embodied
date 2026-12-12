/**
 * Action Skill (`action/skills/locomotion.ts`) — Multi-step locomotion skills: continuous player
 * following, chunk-safe relayed travel to coordinates, compass scouting, and nearest-drop pickup.
 *
 * Responsibility: Drive Mineflayer pathfinder goals for player follow, long-distance landmark
 * travel with detour recovery, compass exploration, and ground item collection.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, interpret Cerebellum option prefixes,
 * or maintain policy tabu history.
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import type { Vec3 } from "vec3";

import { syncInventoryWithServer } from "../inventory_resync.js";
import { delay } from "../../shared/timing.js";
import { computeChunkSafeTravelRelay, navigateToGoal } from "./navigation.js";
import type { FollowGazeController } from "./social.js";

const { goals } = pathfinderPkg;

const COMPASS_UNIT_VECTORS: Record<string, [number, number]> = {
  N: [0, -1],
  NE: [0.707, -0.707],
  E: [1, 0],
  SE: [0.707, 0.707],
  S: [0, 1],
  SW: [-0.707, 0.707],
  W: [-1, 0],
  NW: [-0.707, -0.707],
};

interface PathfinderHandle {
  setGoal: (goal: unknown, dynamic?: boolean) => void;
}

function getPathfinder(bot: Bot): PathfinderHandle | undefined {
  return (bot as unknown as { pathfinder?: PathfinderHandle }).pathfinder;
}

export function followPlayer(
  bot: Bot,
  username: string,
  gaze: FollowGazeController,
): { ok: boolean; detail: string } {
  const playerEntity = bot.players[username]?.entity;
  const pathfinder = getPathfinder(bot);
  if (!playerEntity || !pathfinder) {
    return { ok: false, detail: `Player '${username}' not currently visible` };
  }
  pathfinder.setGoal(new goals.GoalFollow(playerEntity, 2.8), true);
  gaze.refresh(bot, username);
  return { ok: true, detail: `Following ${username}` };
}

export async function travelToPosition(
  bot: Bot,
  targetPos: Vec3,
  label: string,
  isCancelled: () => boolean,
): Promise<{ arrived: boolean; detail: string }> {
  const pathfinder = getPathfinder(bot);
  if (!pathfinder) {
    return { arrived: false, detail: `Pathfinder unavailable for '${label}'` };
  }

  const detourAngles = [0, 0.61, -0.61, 1.13, -1.13];
  let detourIndex = 0;
  let lastCheckpointPos = bot.entity.position.clone();
  let lastCheckpointMs = unixNowMs();

  const applyRelayGoal = () => {
    const relay = computeChunkSafeTravelRelay(
      bot.entity.position,
      targetPos,
      38,
      detourAngles[detourIndex % detourAngles.length] ?? 0,
    );
    if (relay.isFinal) {
      pathfinder.setGoal(new goals.GoalNear(targetPos.x, targetPos.y, targetPos.z, 2), true);
    } else {
      pathfinder.setGoal(new goals.GoalXZ(relay.x, relay.z), true);
    }
    return relay;
  };

  let activeRelay = applyRelayGoal();
  while (!isCancelled()) {
    const botPosition = bot.entity.position;
    const distanceToFinal = Math.hypot(
      botPosition.x - targetPos.x,
      botPosition.z - targetPos.z,
    );
    if (distanceToFinal <= 3.2 && Math.abs(botPosition.y - targetPos.y) <= 5) {
      pathfinder.setGoal(null);
      return {
        arrived: true,
        detail: `Arrived at '${label}' (${targetPos.x},${targetPos.y},${targetPos.z})`,
      };
    }

    if (!activeRelay.isFinal) {
      const distanceToRelay = Math.hypot(
        botPosition.x - activeRelay.x,
        botPosition.z - activeRelay.z,
      );
      if (distanceToRelay <= 12) {
        detourIndex = 0;
        activeRelay = applyRelayGoal();
        lastCheckpointPos = botPosition.clone();
        lastCheckpointMs = unixNowMs();
      }
    }

    const nowMs = unixNowMs();
    if (nowMs - lastCheckpointMs >= 5_000) {
      const movedHorizontal = Math.hypot(
        botPosition.x - lastCheckpointPos.x,
        botPosition.z - lastCheckpointPos.z,
      );
      lastCheckpointPos = botPosition.clone();
      lastCheckpointMs = nowMs;
      if (movedHorizontal < 2.0 && !activeRelay.isFinal) {
        detourIndex = (detourIndex + 1) % detourAngles.length;
        activeRelay = applyRelayGoal();
      }
    }

    await delay(300);
  }
  return { arrived: false, detail: `Travel to '${label}' cancelled` };
}

export async function scoutDirection(
  bot: Bot,
  direction: string,
  isCancelled: () => boolean,
): Promise<string> {
  const unitVector = COMPASS_UNIT_VECTORS[direction] ?? [1, 0];
  const origin = bot.entity.position;
  const targetX = Math.round(origin.x + unitVector[0] * 14);
  const targetZ = Math.round(origin.z + unitVector[1] * 14);
  await navigateToGoal(bot, new goals.GoalXZ(targetX, targetZ), {
    timeoutMs: 7_000,
    isCancelled,
  });
  return `Scouted ${direction} toward (${targetX},${targetZ})`;
}

export async function collectNearestDrop(
  bot: Bot,
  isCancelled: () => boolean,
): Promise<string> {
  const origin = bot.entity.position;
  const closestDrop = Object.values(bot.entities)
    .filter(
      (entity) => entity && entity.name === "item" && entity.position.distanceTo(origin) <= 14,
    )
    .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin))[0];
  if (!closestDrop) {
    return "No drops nearby";
  }
  await navigateToGoal(
    bot,
    new goals.GoalNear(closestDrop.position.x, closestDrop.position.y, closestDrop.position.z, 0.7),
    { timeoutMs: 6_000, isCancelled },
  );
  await delay(220);
  if (isCancelled()) return "Pickup interrupted";
  await syncInventoryWithServer(bot);
  return "Collected nearby drop";
}
