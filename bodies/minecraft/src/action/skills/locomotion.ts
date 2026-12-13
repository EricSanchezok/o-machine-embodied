/** One movement owner. Route planning never writes the keys or controls attention. */
import type { Bot } from "mineflayer";
import pathfinder from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { HAZARD_BLOCK_NAMES } from "../../knowledge/blocks.js";
import { delay } from "../../shared/timing.js";
import {
  buildDoorAwareMovements,
  computeChunkSafeTravelRelay,
  normalizeDoorWaypoints,
} from "./navigation.js";

export interface MotionControls {
  gait: string;
  spacing: string;
  look: "path" | "keep" | Vec3 | { yaw: number; pitch: number };
}

const MOVEMENT_HAZARDS = new Set<string>([...HAZARD_BLOCK_NAMES, "farmland"]);

function angle(value: number) {
  return Math.atan2(Math.sin(value), Math.cos(value));
}

function clamp(value: number, limit: number) {
  return Math.max(-limit, Math.min(limit, value));
}

/**
 * Computes lateral/trailing world offset relative to a companion facing `yaw`
 * (Mineflayer: forward = `(-sin(yaw), -cos(yaw))`, right = `(+cos(yaw), -sin(yaw))`,
 * left = `(-cos(yaw), +sin(yaw))`).
 */
export function companionOffset(yaw: number, spacing: string) {
  const lateral = spacing === "left" ? -2.6 : spacing === "right" ? 2.6 : 0;
  const behind = spacing === "trail" ? 3.1 : 0.8;
  return new Vec3(
    lateral * Math.cos(yaw) + behind * Math.sin(yaw),
    0,
    -lateral * Math.sin(yaw) + behind * Math.cos(yaw),
  );
}

function steer(bot: Bot, step: Vec3 | null, controls: MotionControls, swim: boolean) {
  const { yaw, pitch, position } = bot.entity;
  const heading = step ? Math.atan2(-step.x, -step.z) : yaw;
  const look = controls.look;
  let desiredYaw = heading;
  let desiredPitch = step ? 0 : pitch;
  if (look instanceof Vec3) {
    const delta = look.minus(position.offset(0, 1.62, 0));
    desiredYaw = Math.atan2(-delta.x, -delta.z);
    desiredPitch = Math.atan2(delta.y, Math.hypot(delta.x, delta.z));
  } else if (typeof look === "object") {
    desiredYaw = look.yaw;
    desiredPitch = look.pitch;
  } else if (look === "keep") {
    desiredYaw = yaw;
    desiredPitch = pitch;
  }
  const followPath = look === "path";
  const nextYaw = yaw + clamp(angle(desiredYaw - yaw) * 0.28, followPath ? 0.19 : 0.105);
  const nextPitch = pitch + clamp((desiredPitch - pitch) * 0.28, 0.075);
  if (Math.abs(nextYaw - yaw) + Math.abs(nextPitch - pitch) > 0.001)
    void bot.look(nextYaw, nextPitch, true).catch(() => {});
  const relative = angle(heading - nextYaw);
  const moving = !!step && (look !== "path" || Math.abs(relative) < 0.85);
  bot.setControlState("forward", moving && Math.cos(relative) > 0.4);
  bot.setControlState("back", moving && Math.cos(relative) < -0.4);
  bot.setControlState("left", moving && Math.sin(relative) > 0.4);
  bot.setControlState("right", moving && Math.sin(relative) < -0.4);
  bot.setControlState("jump", swim || (moving && step!.y > 0.55));
  bot.setControlState("sneak", controls.gait === "sneak" && !swim);
  bot.setControlState(
    "sprint",
    moving && controls.gait === "run" && Math.abs(relative) < 0.4 && bot.food > 6,
  );
}

/**
 * Checks whether direct swimming toward `delta` is safe (clear at head height `y = 1` and
 * climb headroom `y = 1..climb` when ascending toward a bank; stepping onto a solid shoreline
 * bank requires at least 2 empty cells above the bank block).
 */
function canSwimToward(bot: Bot, delta: Vec3) {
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

function clearStep(bot: Bot, delta: Vec3) {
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
      const node = route.path.find((n) => Math.hypot(n.x - here.x, n.z - here.z) > 0.35);
      if (node) return new Vec3(node.x, node.y, node.z);
    }
  }
  return null;
}

export async function moveContinuously(
  bot: Bot,
  mode: "hold" | "exit" | "follow" | "travel" | "approach" | "away" | "surface" | "collect",
  locate: () => { pos: Vec3; yaw?: number } | null,
  controls: () => MotionControls,
  cancelled: () => boolean,
) {
  const started = Date.now();
  let waypoint: Vec3 | null = null;
  let replanAt = 0;
  let stepping = false;
  let leader: Vec3 | undefined, heading: number | undefined;
  let movingUntil = 0;
  let lastProgress = started;
  let previous = bot.entity.position.clone();
  let movements: ReturnType<typeof buildDoorAwareMovements> | undefined;
  try {
    while (!cancelled()) {
      const now = Date.now();
      const here = bot.entity.position;
      const inWater = Boolean((bot.entity as { isInWater?: boolean }).isInWater);
      const settings = controls();
      const destination = locate();
      if (!destination) return { ok: false, detail: "The selected instance is no longer visible." };
      let delta = destination.pos.minus(here);
      const horizontal = Math.hypot(delta.x, delta.z);
      if (mode === "surface" && !inWater) return { ok: true, detail: "Left water." };
      if (mode === "surface" && now - started > 3_500)
        return { ok: false, detail: "Still in water. Check air and nearby exits." };
      if (mode === "follow") {
        leader ??= destination.pos.clone();
        const change = destination.pos.minus(leader);
        if (Math.hypot(change.x, change.z) > 0.12) {
          const direction = Math.atan2(-change.x, -change.z);
          heading = heading === undefined ? direction : heading + angle(direction - heading) * 0.32;
          movingUntil = now + 310;
          leader = destination.pos.clone();
        }
        heading ??= destination.yaw ?? 0;
        const loose = settings.spacing === "loose";
        if (
          now >= movingUntil &&
          horizontal >= 1.75 &&
          horizontal <= (loose ? 4.8 : 3.8) &&
          Math.abs(delta.y) < 1.6
        )
          delta = new Vec3(0, 0, 0);
        else if (horizontal < 1.5 && now >= movingUntil)
          delta = delta.scaled(-2 / Math.max(0.01, horizontal));
        else {
          delta = delta.plus(companionOffset(heading, loose ? "trail" : settings.spacing));
          if (now < movingUntil) {
            const forward = new Vec3(-Math.sin(heading), 0, -Math.cos(heading));
            const along = delta.dot(forward);
            if (along > -0.55)
              delta = delta
                .minus(forward.scaled(along))
                .scaled(0.65)
                .plus(forward.scaled(Math.max(2, along)));
          }
        }
      }

      // Retreat safely to >= 12m (pathfinding around walls rather than backing 2m into corners).
      const safeAwayDistance = 12;
      if (mode === "away") {
        if (horizontal >= safeAwayDistance) {
          return { ok: true, detail: `Made safe distance (${horizontal.toFixed(1)}m).` };
        }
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
            ? 2.5
            : mode === "collect"
              ? 0.45
              : mode === "follow"
                ? stepping
                  ? 0.8
                  : 1.55
                : 1.05;
      stepping =
        mode === "exit" ||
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
            const node = route.path.find((n) => Math.hypot(n.x - here.x, n.z - here.z) > 0.35);
            waypoint = node ? new Vec3(node.x, node.y, node.z) : null;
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
          // Rise straight up first before steering forward under an overhanging bank.
          step = null;
        } else {
          // Lateral overhang escape: try stepping perpendicular around an overhanging ceiling/bank.
          const perpA = new Vec3(-step.z, 0, step.x);
          const perpB = new Vec3(step.z, 0, -step.x);
          if (canSwimToward(bot, perpA)) step = perpA;
          else if (canSwimToward(bot, perpB)) step = perpB;
          else step = null;
        }
      }
      const effectiveControls =
        mode === "away" ? { ...settings, gait: "run" } : settings;
      steer(bot, step, effectiveControls, swimming);
      await delay(50);
    }
    return { ok: false, detail: "Interrupted." };
  } finally {
    if (!cancelled()) bot.clearControlStates();
  }
}
