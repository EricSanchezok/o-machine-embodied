/**
 * Action Skill (`action/skills/navigation.ts`) — Door-aware, non-destructive movement, pathfinding,
 * shared block-reach approach, chunk-safe long-distance relays, and BFS lava/water escape.
 *
 * Responsibility: Configure `mineflayer-pathfinder` movements without tunneling (`canDig = false`),
 * handle open/closed hand-openable doors cleanly, cancel pathfinding immediately on abort/noPath,
 * compute chunk-safe relays, and escape lava pools via 6–8 block BFS.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or mutate `WorldRecord`.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  HAZARD_BLOCK_NAMES,
  isAirBlock,
  isDoorLikeBlock,
  isHandOpenableDoorLike,
  REPLACEABLE_BLOCK_NAMES,
} from "../../knowledge/blocks.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { delay } from "../../shared/timing.js";
import { smoothLookAt } from "../kinematics.js";

const { Movements, goals } = pathfinderPkg;

export interface MovementBuildOptions {
  /** Allow opening closed hand-openable doors/gates during intentional movement (default true). */
  allowOpenClosedDoors?: boolean;
  /** Only true for explicit excavation tasks; movement/approach defaults strictly to false. */
  allowDig?: boolean;
  /** Optional vertical drop ceiling (blocks); defaults to 2 (cautious) or 3 (normal/urgent). */
  maxDropDown?: number;
}

export interface TravelRelayTarget {
  isFinal: boolean;
  x: number;
  y: number;
  z: number;
}

type PathNodeLike = {
  x: number;
  y: number;
  z: number;
};

type PathfinderBlockLike = {
  name?: string;
  type?: number;
  position?: Vec3;
  safe?: boolean;
  physical?: boolean;
  shapes?: number[][];
  getProperties?: () => Record<string, unknown>;
};

export interface DoorAwareMovementInstance {
  canDig: boolean;
  canOpenDoors: boolean;
  allowOpenClosedDoors: boolean;
  allowSprinting: boolean;
  allowParkour: boolean;
  maxDropDown: number;
  scafoldingBlocks: number[];
  blocksToAvoid: Set<number>;
  exclusionAreasStep: Array<(block: PathfinderBlockLike) => number>;
}

/**
 * Constructs a `Movements` instance with global `canDig = false` (zero wall tunneling) and
 * clean wooden-door / fence-gate / trapdoor passability.
 */
export function buildDoorAwareMovements(
  bot: Bot,
  pace = "normal",
  options: MovementBuildOptions = {},
): DoorAwareMovementInstance {
  const allowOpenClosedDoors = options.allowOpenClosedDoors ?? true;
  const allowDig = options.allowDig ?? false;

  const movements = new Movements(bot) as unknown as DoorAwareMovementInstance & {
    getBlock: (pos: Vec3, dx: number, dy: number, dz: number) => PathfinderBlockLike;
  };
  movements.canDig = allowDig;
  movements.canOpenDoors = false;
  movements.allowOpenClosedDoors = allowOpenClosedDoors;
  movements.scafoldingBlocks = [];
  movements.allowSprinting = pace === "urgent";
  movements.allowParkour = pace === "urgent";
  movements.maxDropDown = options.maxDropDown ?? (pace === "cautious" ? 2 : 3);

  // Single-source physical hazard avoidance (+ farmland to avoid trampling crops).
  const registry = getMinecraftRegistry(bot);
  for (const hazardBlockName of [...HAZARD_BLOCK_NAMES, "farmland"]) {
    const blockDefinition = registry.blocksByName[hazardBlockName];
    if (blockDefinition) movements.blocksToAvoid.add(blockDefinition.id);
  }

  movements.exclusionAreasStep.push((block: PathfinderBlockLike) => {
    if (!block?.name || !isHandOpenableDoorLike(block.name)) return 0;
    const isOpen = Boolean(block.getProperties?.()?.["open"]);
    return isOpen ? 0 : 1.5;
  });

  const originalGetBlock = movements.getBlock.bind(movements);
  movements.getBlock = (pos: Vec3, dx: number, dy: number, dz: number): PathfinderBlockLike => {
    const block = originalGetBlock(pos, dx, dy, dz);
    if (!block || !block.name || !isDoorLikeBlock(block.name)) return block;

    const properties = block.getProperties?.() ?? {};
    const isOpen = Boolean(properties["open"]);
    if (isOpen) {
      block.safe = true;
      block.physical = false;
      return block;
    }

    if (
      movements.allowOpenClosedDoors &&
      isHandOpenableDoorLike(block.name) &&
      !block.name.endsWith("_trapdoor")
    ) {
      block.safe = true;
      block.physical = false;
    }
    return block;
  };

  return movements;
}

/**
 * Computes the walkable center offset `(offsetX, offsetZ)` inside a 1x1 door block that avoids
 * the thin 0.1875 door leaf so the bot does not snag on the doorframe.
 */
export function computeDoorClearCenter(shapes: readonly number[][] | undefined): [number, number] {
  if (!shapes || shapes.length === 0) return [0.5, 0.5];
  const firstShape = shapes[0];
  if (!firstShape || firstShape.length < 6) return [0.5, 0.5];
  const [minX, , minZ, maxX, , maxZ] = firstShape as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  let offsetX = 0.5;
  let offsetZ = 0.5;
  if (maxX <= 0.25) offsetX = 0.58;
  else if (minX >= 0.75) offsetX = 0.42;
  if (maxZ <= 0.25) offsetZ = 0.58;
  else if (minZ >= 0.75) offsetZ = 0.42;
  return [offsetX, offsetZ];
}

/**
 * Fixes `mineflayer-pathfinder`'s `postProcessPath` bug where `getPositionOnTopOf` lifts a
 * door waypoint's Y coordinate by `+1` onto the top of the door leaf.
 */
export function normalizeDoorWaypoints(bot: Bot, pathNodes: PathNodeLike[]): void {
  for (const node of pathNodes) {
    const floorX = Math.floor(node.x);
    const floorY = Math.floor(node.y);
    const floorZ = Math.floor(node.z);

    const blockBelow = bot.blockAt(new Vec3(floorX, floorY - 1, floorZ));
    if (blockBelow && isDoorLikeBlock(blockBelow.name)) {
      const [offsetX, offsetZ] = computeDoorClearCenter(
        (blockBelow as unknown as { shapes?: number[][] }).shapes,
      );
      node.x = floorX + offsetX;
      node.y = floorY - 1;
      node.z = floorZ + offsetZ;
      continue;
    }

    const blockAtNode = bot.blockAt(new Vec3(floorX, floorY, floorZ));
    if (blockAtNode && isDoorLikeBlock(blockAtNode.name)) {
      const [offsetX, offsetZ] = computeDoorClearCenter(
        (blockAtNode as unknown as { shapes?: number[][] }).shapes,
      );
      node.x = floorX + offsetX;
      node.z = floorZ + offsetZ;
    }
  }
}

/**
 * Attaches live doorway waypoint normalization and intentional-movement door opening to a bot.
 * Prunes stale cooldown entries so memory stays bounded over multi-hour sessions.
 */
export function attachDoorNavigationHelper(bot: Bot): () => void {
  let latestPath: PathNodeLike[] = [];
  const lastClickedDoorMsByKey = new Map<string, number>();
  let openingInFlight = false;
  let lastPruneMs = 0;

  const onPathUpdate = (results: { path?: PathNodeLike[] } | undefined) => {
    if (!results?.path || !Array.isArray(results.path)) return;
    normalizeDoorWaypoints(bot, results.path);
    latestPath = results.path;
  };

  const onPathReset = () => {
    latestPath = [];
  };

  const onPhysicsTick = () => {
    if (!bot.entity || openingInFlight || latestPath.length === 0) return;
    const pathfinder = (
      bot as unknown as {
        pathfinder?: {
          isMoving?: () => boolean;
          movements?: Partial<DoorAwareMovementInstance>;
        };
      }
    ).pathfinder;
    if (!pathfinder?.isMoving?.()) return;
    if (!pathfinder.movements?.allowOpenClosedDoors) return;

    const botPosition = bot.entity.position;
    const nowMs = Date.now();
    if (nowMs - lastPruneMs > 15_000 && lastClickedDoorMsByKey.size > 0) {
      lastPruneMs = nowMs;
      for (const [key, clickedAt] of lastClickedDoorMsByKey.entries()) {
        if (nowMs - clickedAt > 15_000) lastClickedDoorMsByKey.delete(key);
      }
    }

    const inspectCount = Math.min(3, latestPath.length);
    for (let index = 0; index < inspectCount; index++) {
      const node = latestPath[index]!;
      const cell = new Vec3(Math.floor(node.x), Math.floor(node.y), Math.floor(node.z));
      if (botPosition.distanceTo(cell.offset(0.5, 0.5, 0.5)) > 2.6) continue;

      const block = bot.blockAt(cell);
      if (!block || !isHandOpenableDoorLike(block.name) || block.name.endsWith("_trapdoor")) {
        continue;
      }
      const properties =
        (block as unknown as { getProperties?: () => Record<string, unknown> }).getProperties?.() ??
        {};
      if (properties["open"]) continue;

      const doorKey = `${cell.x},${cell.y},${cell.z}`;
      const lastClickedMs = lastClickedDoorMsByKey.get(doorKey) ?? 0;
      if (nowMs - lastClickedMs < 1_100) continue;

      lastClickedDoorMsByKey.set(doorKey, nowMs);
      openingInFlight = true;
      void bot
        .activateBlock(block)
        .catch(() => {})
        .finally(() => {
          openingInFlight = false;
        });
      return;
    }
  };

  bot.on("path_update", onPathUpdate as (...args: unknown[]) => void);
  bot.on("path_reset", onPathReset as (...args: unknown[]) => void);
  bot.on("path_stop", onPathReset as (...args: unknown[]) => void);
  bot.on("physicsTick", onPhysicsTick);

  const detach = () => {
    bot.off("path_update", onPathUpdate as (...args: unknown[]) => void);
    bot.off("path_reset", onPathReset as (...args: unknown[]) => void);
    bot.off("path_stop", onPathReset as (...args: unknown[]) => void);
    bot.off("physicsTick", onPhysicsTick);
    latestPath = [];
    lastClickedDoorMsByKey.clear();
  };
  bot.once("end", detach);
  return detach;
}

/**
 * Navigates cleanly to a pathfinder goal using `DoorAwareMovements` (`canDig = false`) with
 * immediate cancellation stop, fast empty-`noPath` exit, and bounded timeout.
 */
export async function navigateToGoal(
  bot: Bot,
  goal: unknown,
  options: {
    pace?: string;
    allowOpenClosedDoors?: boolean;
    maxDropDown?: number;
    timeoutMs?: number;
    isCancelled?: () => boolean;
  } = {},
): Promise<boolean> {
  const pathfinder = (
    bot as unknown as {
      pathfinder?: {
        setMovements: (movements: unknown) => void;
        setGoal: (goal: unknown, dynamic?: boolean) => void;
        goto: (goal: unknown) => Promise<void>;
      };
    }
  ).pathfinder;
  if (!pathfinder || options.isCancelled?.()) return false;

  pathfinder.setMovements(
    buildDoorAwareMovements(bot, options.pace ?? "normal", {
      allowOpenClosedDoors: options.allowOpenClosedDoors ?? true,
      allowDig: false,
      maxDropDown: options.maxDropDown,
    }),
  );

  const timeoutMs = options.timeoutMs ?? 8_000;
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timeoutHandle);
        clearInterval(cancelPoll);
        bot.off("path_update", onPathUpdate as (...args: unknown[]) => void);
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          pathfinder.setGoal(null);
        } catch {
          // Ignore pathfinder stop errors after disconnect.
        }
        reject(err);
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onPathUpdate = (result: { status?: string; path?: unknown[] } | undefined) => {
        if (
          result &&
          result.status === "noPath" &&
          (!Array.isArray(result.path) || result.path.length === 0)
        ) {
          fail(new Error("no path to goal"));
        }
      };

      const timeoutHandle = setTimeout(() => fail(new Error("navigation timeout")), timeoutMs);
      const cancelPoll = setInterval(() => {
        if (options.isCancelled?.() || !bot.entity) {
          fail(new Error("navigation cancelled"));
        }
      }, 50);

      bot.on("path_update", onPathUpdate as (...args: unknown[]) => void);
      pathfinder.goto(goal).then(succeed, (error) =>
        fail(error instanceof Error ? error : new Error(String(error))),
      );
    });
    return !options.isCancelled?.();
  } catch {
    try {
      if (!options.isCancelled?.()) pathfinder.setGoal(null);
    } catch {
      // Ignore pathfinder stop errors after disconnect.
    }
    return false;
  }
}

/**
 * Shared block-approach helper: walks within `standDistance` of `blockPos` if currently beyond
 * `walkThreshold`, returning whether the bot is now within `maxReach` of the block center.
 */
export async function approachBlockWithinReach(
  bot: Bot,
  blockPos: Vec3,
  options: {
    walkThreshold?: number;
    standDistance?: number;
    maxReach?: number;
    timeoutMs?: number;
    allowOpenClosedDoors?: boolean;
    isCancelled?: () => boolean;
  } = {},
): Promise<boolean> {
  if (!bot.entity || options.isCancelled?.()) return false;
  const center = blockPos.offset(0.5, 0.5, 0.5);
  const walkThreshold = options.walkThreshold ?? 3.4;
  const standDistance = options.standDistance ?? 2.3;
  const maxReach = options.maxReach ?? 4.5;

  if (bot.entity.position.distanceTo(center) > walkThreshold) {
    await navigateToGoal(
      bot,
      new goals.GoalNear(blockPos.x, blockPos.y, blockPos.z, standDistance),
      {
        timeoutMs: options.timeoutMs ?? 8_000,
        allowOpenClosedDoors: options.allowOpenClosedDoors ?? true,
        isCancelled: options.isCancelled,
      },
    );
  }
  if (!bot.entity || options.isCancelled?.()) return false;
  return bot.entity.position.distanceTo(center) <= maxReach;
}

/**
 * Computes a chunk-safe local relay waypoint for long-distance travel so pathfinder A*
 * always solves inside loaded chunks instead of stalling against unloaded chunk borders.
 */
export function computeChunkSafeTravelRelay(
  currentPosition: Vec3,
  targetPosition: Vec3,
  relayDistance = 38,
  angleOffsetRadians = 0,
): TravelRelayTarget {
  const deltaX = targetPosition.x - currentPosition.x;
  const deltaZ = targetPosition.z - currentPosition.z;
  const horizontalDistance = Math.hypot(deltaX, deltaZ);
  if (horizontalDistance <= 48) {
    return {
      isFinal: true,
      x: Math.floor(targetPosition.x),
      y: Math.floor(targetPosition.y),
      z: Math.floor(targetPosition.z),
    };
  }
  const unitX = deltaX / horizontalDistance;
  const unitZ = deltaZ / horizontalDistance;
  const cosAngle = Math.cos(angleOffsetRadians);
  const sinAngle = Math.sin(angleOffsetRadians);
  const rotatedX = unitX * cosAngle - unitZ * sinAngle;
  const rotatedZ = unitX * sinAngle + unitZ * cosAngle;
  return {
    isFinal: false,
    x: Math.round(currentPosition.x + rotatedX * relayDistance),
    y: Math.round(currentPosition.y),
    z: Math.round(currentPosition.z + rotatedZ * relayDistance),
  };
}

export function startAscent(bot: Bot): () => void {
  bot.setControlState("jump", true);
  return () => bot.setControlState("jump", false);
}

const LAVA_ESCAPE_CARDINALS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

function isPassableLandingCell(bot: Bot, point: Vec3): boolean {
  const block = bot.blockAt(point);
  if (!block) return false;
  if (HAZARD_BLOCK_NAMES.has(block.name)) return false;
  return (
    isAirBlock(block.name) ||
    block.name === "water" ||
    (REPLACEABLE_BLOCK_NAMES.has(block.name) && block.boundingBox === "empty") ||
    block.boundingBox === "empty"
  );
}

function isSafeLavaEscapeLanding(bot: Bot, feet: Vec3): boolean {
  const feetBlock = bot.blockAt(feet);
  if (!feetBlock || HAZARD_BLOCK_NAMES.has(feetBlock.name)) return false;
  // Adjacent water immediately extinguishes fire and floats the bot safely.
  if (feetBlock.name === "water") {
    return isPassableLandingCell(bot, feet.offset(0, 1, 0));
  }
  const support = bot.blockAt(feet.offset(0, -1, 0));
  return (
    support?.boundingBox === "block" &&
    !HAZARD_BLOCK_NAMES.has(support.name) &&
    isPassableLandingCell(bot, feet) &&
    isPassableLandingCell(bot, feet.offset(0, 1, 0))
  );
}

/**
 * Finds the nearest dry ground or extinguishing water shore within 7 blocks of a lava pool via BFS.
 */
function findNearestLavaEscapeTarget(bot: Bot, origin: Vec3, maxRadius = 7): Vec3 | null {
  const key = (p: Vec3) => `${p.x},${p.y},${p.z}`;
  const visited = new Set<string>([key(origin)]);
  const queue: Array<{ pos: Vec3; dist: number }> = [{ pos: origin, dist: 0 }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.dist > 0 && isSafeLavaEscapeLanding(bot, current.pos)) {
      return current.pos;
    }
    if (current.dist >= maxRadius) continue;

    for (const [dx, dz] of LAVA_ESCAPE_CARDINALS) {
      for (const dy of [0, 1, -1]) {
        const next = current.pos.offset(dx, dy, dz);
        const k = key(next);
        if (visited.has(k)) continue;
        visited.add(k);

        // Landing cell check first (can climb +1 onto a bank from lava).
        if (isSafeLavaEscapeLanding(bot, next)) {
          return next;
        }

        // Otherwise only traverse through lava/air/water cells with headroom.
        const nextBlock = bot.blockAt(next);
        const headBlock = bot.blockAt(next.offset(0, 1, 0));
        if (!nextBlock || !headBlock) continue;
        const canSwimThrough =
          (nextBlock.name === "lava" ||
            nextBlock.name === "water" ||
            isAirBlock(nextBlock.name) ||
            nextBlock.boundingBox === "empty") &&
          (headBlock.name === "lava" ||
            headBlock.name === "water" ||
            isAirBlock(headBlock.name) ||
            headBlock.boundingBox === "empty");
        if (canSwimThrough && dy <= 0) {
          queue.push({ pos: next, dist: current.dist + 1 });
        }
      }
    }
  }
  return null;
}

/**
 * Escapes lava pools (including multi-block 3x3+ pools) by running BFS up to 7 blocks to the
 * nearest dry bank or water shore and continuously re-aiming while swimming + jumping out.
 */
export async function escapeLava(bot: Bot, isCancelled: () => boolean): Promise<boolean> {
  if (isCancelled() || !bot.entity) return false;
  const immersed = () =>
    Boolean((bot.entity as Bot["entity"] & { isInLava?: boolean }).isInLava) ||
    bot.blockAt(bot.entity.position.floored())?.name === "lava";
  if (!immersed()) return false;

  const origin = bot.entity.position.floored();
  let landing = findNearestLavaEscapeTarget(bot, origin, 7);
  if (!landing) return false;

  const deadline = Date.now() + 4_500;
  let lastReaimMs = 0;
  let controlsActive = false;
  try {
    while (!isCancelled() && Date.now() < deadline && bot.entity) {
      if (!isSafeLavaEscapeLanding(bot, landing)) {
        landing = findNearestLavaEscapeTarget(bot, bot.entity.position.floored(), 7);
        if (!landing) return false;
      }

      const now = Date.now();
      if (now - lastReaimMs >= 120) {
        lastReaimMs = now;
        await smoothLookAt(bot, landing.offset(0.5, 0.9, 0.5), { speed: "snappy", isCancelled }).catch(
          () => {},
        );
        if (isCancelled() || !bot.entity) return false;
      }

      const { position, onGround } = bot.entity;
      const inWaterNow = bot.blockAt(position.floored())?.name === "water";
      if (inWaterNow && !immersed()) {
        return true;
      }
      if (position.floored().equals(landing)) {
        if (controlsActive) bot.setControlState("jump", false);
        if (
          position.x >= landing.x + 0.25 &&
          position.x <= landing.x + 0.75 &&
          position.z >= landing.z + 0.25 &&
          position.z <= landing.z + 0.75
        ) {
          if (controlsActive) bot.setControlState("forward", false);
        }
        if ((onGround || inWaterNow) && !immersed()) return true;
      } else {
        controlsActive = true;
        bot.setControlState("jump", true);
        bot.setControlState("forward", true);
      }
      await delay(30);
    }
    return !immersed();
  } finally {
    if (controlsActive && !isCancelled()) {
      bot.setControlState("jump", false);
      bot.setControlState("forward", false);
    }
  }
}
