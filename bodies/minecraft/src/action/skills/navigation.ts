/**
 * Action Skill (`action/skills/navigation.ts`) — Door-aware, non-destructive movement, pathfinding,
 * chunk-safe long-distance relays, and pit/water escape primitives.
 *
 * Responsibility: Configure `mineflayer-pathfinder` movements without tunneling (`canDig = false`),
 * handle open/closed hand-openable doors cleanly, compute chunk-safe relays, and escape pits/water.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or mutate `WorldRecord`.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  isDoorLikeBlock,
  isHandOpenableDoorLike,
  REPLACEABLE_BLOCK_NAMES,
} from "../../knowledge/blocks.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { delay } from "../../shared/timing.js";

const { Movements } = pathfinderPkg;

export interface MovementBuildOptions {
  /** Allow opening closed hand-openable doors/gates during intentional movement (default true). */
  allowOpenClosedDoors?: boolean;
  /** Only true for explicit excavation tasks; movement/approach defaults strictly to false. */
  allowDig?: boolean;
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
  // Disable upstream broken `useOne` path; handled cleanly by `attachDoorNavigationHelper`.
  movements.canOpenDoors = false;
  movements.allowOpenClosedDoors = allowOpenClosedDoors;
  movements.scafoldingBlocks = [];
  movements.allowSprinting = pace !== "cautious";
  movements.allowParkour = pace === "urgent";
  movements.maxDropDown = pace === "cautious" ? 2 : 3;

  // Natural physical hazard avoidance only (zero constructed-block blacklists).
  const registry = getMinecraftRegistry(bot);
  for (const hazardBlockName of [
    "lava",
    "fire",
    "soul_fire",
    "magma_block",
    "cactus",
    "sweet_berry_bush",
    "farmland",
    "wither_rose",
    "campfire",
    "soul_campfire",
  ]) {
    const blockDefinition = registry.blocksByName[hazardBlockName];
    if (blockDefinition) movements.blocksToAvoid.add(blockDefinition.id);
  }

  // Slight preference (+1.5 step cost) for already-open doors over closed ones.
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

    // Closed door/gate: passable ONLY when intentional movement permits opening AND hand-openable.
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
  // Thin leaf along west edge (0..0.1875) -> shift slightly east; east edge -> shift west.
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

    // Case 1: `postProcessPath` placed `node.y` on top of the lower door block (`floorY - 1`).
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

    // Case 2: waypoint already at door foot height; ensure horizontal center clears the leaf.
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
 *
 * Strictly bound to active pathfinder movement when `movements.allowOpenClosedDoors === true`:
 * never triggers during idle/hold, flee_danger, or System-0 reflexes.
 */
export function attachDoorNavigationHelper(bot: Bot): () => void {
  let latestPath: PathNodeLike[] = [];
  const lastClickedDoorMsByKey = new Map<string, number>();
  let openingInFlight = false;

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
    // Inspect the next 3 waypoints on the active path for a closed hand-openable door/gate.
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
 * bounded timeout and cancellation support.
 */
export async function navigateToGoal(
  bot: Bot,
  goal: unknown,
  options: {
    pace?: string;
    allowOpenClosedDoors?: boolean;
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
    }),
  );

  const timeoutMs = options.timeoutMs ?? 8_000;
  try {
    await new Promise<void>((resolve, reject) => {
      const timeoutHandle = setTimeout(() => {
        try {
          if (!options.isCancelled?.()) pathfinder.setGoal(null);
        } catch {
          // Ignore pathfinder stop errors after disconnect.
        }
        reject(new Error("navigation timeout"));
      }, timeoutMs);
      pathfinder.goto(goal).then(
        () => {
          clearTimeout(timeoutHandle);
          resolve();
        },
        (error) => {
          clearTimeout(timeoutHandle);
          reject(error);
        },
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
      x: Math.round(targetPosition.x),
      y: Math.round(targetPosition.y),
      z: Math.round(targetPosition.z),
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

/**
 * Swim to a visible adjacent ledge. Land pathfinding assumes solid footing and
 * can drop jump while still in lava. Keep both inputs under the chosen task.
 */
export async function escapeLava(bot: Bot, isCancelled: () => boolean): Promise<boolean> {
  if (isCancelled() || !bot.entity) return false;
  const immersed = () =>
    (bot.entity as Bot["entity"] & { isInLava?: boolean }).isInLava ||
    bot.blockAt(bot.entity.position.floored())?.name === "lava";
  if (!immersed()) return false;
  const origin = bot.entity.position.floored();
  const clear = (point: Vec3) => ["air", "cave_air"].includes(bot.blockAt(point)?.name ?? "");
  const safeLanding = (feet: Vec3) => {
    const support = bot.blockAt(feet.offset(0, -1, 0));
    return (
      support?.boundingBox === "block" &&
      !["magma_block", "campfire", "soul_campfire", "cactus"].includes(support.name) &&
      clear(feet) &&
      clear(feet.offset(0, 1, 0))
    );
  };
  const landing = [0, 1]
    .flatMap((y) => [
      origin.offset(1, y, 0),
      origin.offset(-1, y, 0),
      origin.offset(0, y, 1),
      origin.offset(0, y, -1),
    ])
    .find(safeLanding);
  if (!landing || !clear(origin.offset(0, 1, 0)) || !clear(origin.offset(0, 2, 0))) return false;
  await bot.lookAt(landing.offset(0.5, 1, 0.5), true);
  if (isCancelled() || !immersed() || !safeLanding(landing)) return false;
  const deadline = Date.now() + 2_200;
  bot.setControlState("jump", true);
  bot.setControlState("forward", true);
  try {
    while (!isCancelled() && Date.now() < deadline && safeLanding(landing)) {
      const { position, onGround } = bot.entity;
      if (position.floored().equals(landing)) {
        bot.setControlState("jump", false);
        if (
          position.x >= landing.x + 0.3 &&
          position.x <= landing.x + 0.7 &&
          position.z >= landing.z + 0.3 &&
          position.z <= landing.z + 0.7
        ) {
          bot.setControlState("forward", false);
        }
        if (onGround && !immersed()) return true;
      }
      await delay(25);
    }
    return false;
  } finally {
    if (!isCancelled()) {
      bot.setControlState("jump", false);
      bot.setControlState("forward", false);
    }
  }
}

export function isStuckInPitOrWater(bot: Bot): boolean {
  if (!bot.entity) return false;
  if ((bot.entity as unknown as { isInWater?: boolean }).isInWater) return true;
  const feetCell = bot.entity.position.floored();
  let blockedSides = 0;
  for (const [offsetX, offsetZ] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    const sideBlock = bot.blockAt(feetCell.offset(offsetX, 0, offsetZ));
    if (sideBlock && sideBlock.boundingBox === "block") blockedSides += 1;
  }
  return blockedSides >= 3;
}

/**
 * Escapes a 1-block pit or water pocket by swimming forward or jumping and pillaring one block up.
 */
export async function tryEscapePitOrWater(bot: Bot, isCancelled: () => boolean): Promise<boolean> {
  if (!bot.entity || isCancelled()) return false;
  if ((bot.entity as unknown as { isInWater?: boolean }).isInWater) {
    bot.setControlState("jump", true);
    bot.setControlState("forward", true);
    await delay(1_200);
    if (isCancelled()) return false;
    bot.setControlState("jump", false);
    bot.setControlState("forward", false);
    return true;
  }
  const pillarBlock = bot.inventory
    .items()
    .find(
      (item) =>
        item.name === "dirt" || item.name === "cobblestone" || item.name.endsWith("_planks"),
    );
  if (!pillarBlock) return false;
  const blockBelow = bot.blockAt(bot.entity.position.floored().offset(0, -1, 0));
  if (!blockBelow || REPLACEABLE_BLOCK_NAMES.has(blockBelow.name)) return false;
  await bot.equip(pillarBlock, "hand").catch(() => {});
  if (isCancelled()) return false;
  bot.setControlState("jump", true);
  await delay(220);
  if (isCancelled()) return false;
  try {
    await bot.placeBlock(blockBelow, new Vec3(0, 1, 0));
  } catch {
    // Ignore occasional Paper anti-cheat block-place rejection mid-jump.
  }
  await delay(180);
  if (isCancelled()) return false;
  bot.setControlState("jump", false);
  return true;
}
