/**
 * Action Skill (`action/skills/navigation.ts`) — Door-aware, non-destructive movement, pathfinding,
 * shared block-reach approach, chunk-safe long-distance relays, and BFS lava/water escape.
 *
 * Responsibility: Configure `mineflayer-pathfinder` movements without tunneling (`canDig = false`),
 * handle open/closed hand-openable doors cleanly, cancel pathfinding immediately on abort/noPath,
 * compute chunk-safe relays, and escape lava pools via 6–8 block BFS.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or mutate `WorldRecord`.
 */

import { countPickupsDuring } from "../../../observation/ingest/pickups.js";
import type { Bot } from "mineflayer";
import type { RouteObstacles } from "../../../observation/record/mobility_record.js";
import { readDoor, sameDoor, toggleDoor, type DoorState } from "./doorway.js";
import { landingSurface, routeDeparture } from "../../../observation/read/clearance.js";
import pathfinderPkg, { type Move } from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  HAZARD_BLOCK_NAMES,
  isAirBlock,
  isDoorLikeBlock,
  isHandOpenableDoorLike,
  isHandOpenableTrapdoor,
} from "../../../knowledge/blocks.js";
import { CLIMBABLE_BLOCK_NAMES } from "../../../knowledge/mobility.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { findNearbyDrops } from "../../../observation/read/sensors.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import {
  getBlockInteractionRange,
  getBlockShapes,
  getPathfinderEx,
} from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { aimImmediate } from "../../kinematics.js";

const { Movements, goals } = pathfinderPkg;

/** Plan both legal representations of a partial floor. Actual arrival
 * still needs the live footprint on the target, including its height. */
export function landingGoal(bot: Bot, position: Vec3) {
  const cell = position.floored();
  const goal = new goals.GoalBlock(cell.x, cell.y, cell.z);
  if (!landingSurface(bot, cell)) return goal;
  return new goals.GoalCompositeAny([goal, new goals.GoalBlock(cell.x, cell.y + 1, cell.z)]);
}

/** A* stops as soon as it expands a goal. A lower-value landing may also be
 * the only way to a better one. Offer two outcomes for the same legal step:
 * continue at its normal cost, or stop and pay the loss of choosing this exit.
 * The physical route contains the step once in either case. */
export class LandingGoal extends goals.Goal {
  private readonly through = new WeakSet<Move>();
  private readonly exits;

  constructor(candidates: readonly { pos: Vec3; score: number }[]) {
    super();
    const best = Math.max(...candidates.map((candidate) => candidate.score));
    this.exits = candidates.map(({ pos, score }) => ({
      goal: new goals.GoalBlock(pos.x, pos.y, pos.z),
      loss: best - score,
    }));
  }

  offerStops(steps: Move[]) {
    const stops: Move[] = [];
    for (const step of steps) {
      const exit = this.exits.find(({ goal }) => goal.isEnd(step));
      if (!exit?.loss) continue;
      this.through.add(step);
      stops.push(
        Object.assign(new Vec3(step.x, step.y, step.z), step, {
          hash: step.hash + ":stop",
          cost: step.cost + exit.loss,
        }),
      );
    }
    return steps.concat(stops);
  }

  override isEnd(node: Move) {
    return !this.through.has(node) && this.exits.some(({ goal }) => goal.isEnd(node));
  }

  override heuristic(node: Move) {
    let cost = Infinity;
    for (const { goal, loss } of this.exits) {
      if (goal.isEnd(node) && !this.through.has(node)) return 0;
      cost = Math.min(cost, goal.heuristic(node) + loss);
    }
    return cost;
  }
}

export interface MovementBuildOptions {
  obstacles?: RouteObstacles;
  /** Nonnegative cost of one already traversable edge, in block equivalents. */
  stepPenalty?: (from: Vec3, to: Vec3) => number;
  /** Allow opening closed hand-openable doors during intentional movement (default true). */
  allowOpenClosedDoors?: boolean;
  /** Allow routing through closed `*_fence_gate` blocks (default follows `allowOpenClosedDoors`; set false for pass-by/companion routing). */
  allowOpenClosedFenceGates?: boolean;
  /** Optional vertical drop ceiling (blocks); defaults to 2 (cautious) or 3 (normal/urgent). */
  maxDropDown?: number;
}

type PathNodeLike = {
  x: number;
  y: number;
  z: number;
};

function nodeCenter(node: PathNodeLike) {
  return new Vec3(node.x + 0.5, node.y, node.z + 0.5);
}

/** The solver can start one cell above a partial floor. Use the actual feet
 * there for both departure clearance and the goal's contact tests. */
export function routeNodePosition(bot: Bot, node: PathNodeLike) {
  const feet = bot.entity.position;
  const here = feet.floored();
  const atFeet = node.y === here.y || (bot.entity.onGround && node.y === Math.ceil(feet.y));
  return here.x === node.x && here.z === node.z && atFeet ? feet : nodeCenter(node);
}

export type DoorAwareMovementInstance = InstanceType<typeof Movements> & {
  allowOpenClosedDoors: boolean;
  allowOpenClosedFenceGates: boolean;
};

/**
 * Constructs a `Movements` instance with global `canDig = false` (zero wall tunneling) and
 * clean wooden-door / fence-gate / trapdoor passability.
 */
export function buildDoorAwareMovements(
  bot: Bot,
  pace = "normal",
  options: MovementBuildOptions = {},
  goal?: unknown,
): DoorAwareMovementInstance {
  const allowOpenClosedDoors = options.allowOpenClosedDoors ?? true;
  const allowOpenClosedFenceGates = options.allowOpenClosedFenceGates ?? allowOpenClosedDoors;

  const movements = Object.assign(new Movements(bot), {
    allowOpenClosedDoors,
    allowOpenClosedFenceGates,
  });
  movements.canDig = false;
  movements.canOpenDoors = false;
  movements.scafoldingBlocks = [];
  movements.allowSprinting = pace !== "cautious" && (bot.food ?? 20) > 6;
  movements.allowParkour = pace === "urgent";
  movements.maxDropDown = options.maxDropDown ?? (pace === "cautious" ? 2 : 3);

  // Single-source lethal/damage physical hazard avoidance (farmland uses a soft step preference below
  // rather than a hard wall so navigating across or out of farms never returns `noPath`).
  const registry = getMinecraftRegistry(bot);
  for (const hazardBlockName of HAZARD_BLOCK_NAMES) {
    const blockDefinition = registry.blocksByName[hazardBlockName];
    if (blockDefinition) movements.blocksToAvoid.add(blockDefinition.id);
  }

  movements.exclusionAreasStep.push((block) => {
    if (!block?.name) return 0;
    if (isHandOpenableDoorLike(block.name)) {
      const isOpen = Boolean(block.getProperties?.()?.["open"]);
      if (isOpen) return 0;
      if (block.name.endsWith("_fence_gate")) return 14;
      if (block.name.endsWith("_door")) return 5;
      return 4;
    }
    if (block.name === "farmland") return 2.5;
    if (block.position) {
      const below = bot.blockAt(block.position.offset(0, -1, 0));
      if (below?.name === "farmland") return 2.5;
    }
    return 0;
  });

  const originalGetBlock = movements.getBlock.bind(movements);
  movements.getBlock = (pos, dx, dy, dz) => {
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
      isHandOpenableDoorLike(block.name)
    ) {
      if (block.name.endsWith("_fence_gate") && !movements.allowOpenClosedFenceGates) {
        return block;
      }
      // Allow wooden doors/gates AND wooden trapdoors capping ladder/vine/scaffolding shafts!
      const isShaftTrapdoor =
        isHandOpenableTrapdoor(block.name) &&
        (CLIMBABLE_BLOCK_NAMES.has(originalGetBlock(pos, dx, dy - 1, dz)?.name ?? "") ||
          CLIMBABLE_BLOCK_NAMES.has(originalGetBlock(pos, dx, dy + 1, dz)?.name ?? ""));
      if (!block.name.endsWith("_trapdoor") || isShaftTrapdoor) {
        block.safe = true;
        block.physical = false;
      }
    }
    return block;
  };

  const neighbors = movements.getNeighbors.bind(movements);
  movements.getNeighbors = (node) => {
    const from = routeNodePosition(bot, node);
    const steps = neighbors(node).filter((next) => {
      if (next.toBreak?.length || next.toPlace?.length) return false;
      const to = nodeCenter(next);
      if (
        !routeDeparture(bot, from, to, {
          mayOpen: allowOpenClosedDoors,
          maxDrop: movements.maxDropDown,
          allowWater: true,
        })
      )
        return false;
      if (next.cost !== undefined) {
        if (options.obstacles) next.cost += options.obstacles.penalty(from, to);
        if (options.stepPenalty) next.cost += options.stepPenalty(from, to);
      }
      return true;
    });
    return goal instanceof LandingGoal ? goal.offerStops(steps) : steps;
  };
  return movements;
}

/**
 * Computes the walkable center offset `(offsetX, offsetZ)` inside a 1x1 door block that avoids
 * the thin 0.1875 door leaf so the bot does not snag on the doorframe.
 */
export function clearWaypointCenter(shapes: readonly number[][] | undefined): [number, number] {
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
 * Shift waypoints off thin collision shapes after pathfinding. Only the
 * owner of the route can construct an additional step for its executor.
 */
function alignRoute<T extends PathNodeLike>(
  bot: Bot,
  pathNodes: T[],
  makeTurn: (point: Vec3, next: T) => T,
): void {
  for (const [index, node] of pathNodes.entries()) {
    const floorX = Math.floor(node.x);
    const floorY = Math.floor(node.y);
    const floorZ = Math.floor(node.z);

    const blockBelow = bot.blockAt(new Vec3(floorX, floorY - 1, floorZ));
    // A pathfinder waypoint on the upper rim of a thin climbable intersects
    // its backing wall. Walk into the shaft, climb from each foothold, then exit.
    if (blockBelow && CLIMBABLE_BLOCK_NAMES.has(blockBelow.name)) {
      const next = pathNodes[index + 1];
      const previous = pathNodes[index - 1] ?? bot.entity.position;
      if (previous.y < floorY && next && next.y >= floorY && getBlockShapes(blockBelow)?.length)
        node.y = floorY - 1;
      node.x = floorX + 0.5;
      node.z = floorZ + 0.5;
      continue;
    }
    if (blockBelow && isDoorLikeBlock(blockBelow.name)) {
      const [offsetX, offsetZ] = clearWaypointCenter(getBlockShapes(blockBelow));
      node.x = floorX + offsetX;
      node.y = floorY - 1;
      node.z = floorZ + offsetZ;
      continue;
    }

    const blockAtNode = bot.blockAt(new Vec3(floorX, floorY, floorZ));
    if (blockAtNode && isDoorLikeBlock(blockAtNode.name)) {
      const [offsetX, offsetZ] = clearWaypointCenter(getBlockShapes(blockAtNode));
      node.x = floorX + offsetX;
      node.z = floorZ + offsetZ;
    }
  }
  const first = pathNodes[0];
  const feet = bot.entity?.position;
  if (!first || !feet) return;
  const departure = routeDeparture(bot, feet, new Vec3(first.x, first.y, first.z), {
    mayOpen: true,
    maxDrop: 3,
    allowWater: true,
  });
  if (departure && departure !== feet) pathNodes.unshift(makeTurn(departure, first));
}

/** Only finalized grid cells become steering targets. Resolve the actual
 * tread before checking the departure, without writing to the search nodes.
 * Source: mineflayer-pathfinder 2.4.5, getPositionOnTopOf (bias toward the
 * center of the highest faces). https://unpkg.com/mineflayer-pathfinder@2.4.5/index.js */
export function routePositions(bot: Bot, nodes: readonly PathNodeLike[]): Vec3[] {
  const positions = nodes.map((node) => {
    const cell = new Vec3(node.x, node.y, node.z);
    const surface = landingSurface(bot, cell) ?? landingSurface(bot, cell.offset(0, -1, 0));
    const shapes = surface && getBlockShapes(surface);
    if (!surface || !shapes?.length) return nodeCenter(node);
    const top = Math.max(...shapes.map((box) => box[4]!));
    const treads = shapes.filter((box) => box[4] === top);
    const center = (axis: number) =>
      treads.reduce((sum, box) => sum + (box[axis]! + box[axis + 3]!) / 2, 0) / treads.length;
    return new Vec3(
      cell.x + (0.5 + center(0)) / 2,
      surface.position.y + top,
      cell.z + (0.5 + center(2)) / 2,
    );
  });
  alignRoute(bot, positions, (point) => point);
  return positions;
}

/** The native executor consumes the same array it publishes on path_update.
 * A turn inside the current cell is a walk, with no block work of its own. */
function centeringMove(point: Vec3, next: Move): Move {
  const { x, y, z } = point.floored();
  return Object.assign(point, {
    hash: `${x},${y},${z}`,
    cost: 0,
    remainingBlocks: next.remainingBlocks,
    toBreak: [],
    toPlace: [],
    parkour: false,
  });
}

export interface OpenedFenceGateRecord extends DoorState {
  openedAtMs: number;
  entered: boolean;
}

export interface DoorOpenAlongPathOptions {
  allowFenceGates?: boolean;
  openedFenceGates?: Map<string, OpenedFenceGateRecord>;
}

/**
 * Shared intentional-movement door opener: inspects only the immediate next 2 path nodes within
 * 1.75m of the bot and opens any closed hand-openable wooden door, permitted fence gate, or
 * ladder-shaft trapdoor with per-door 1.1s debouncing. Never opens terminal bounce fence gates or
 * closed fence gates when `allowFenceGates` is false.
 */
export function openClosedDoorAlongPath(
  bot: Bot,
  pathNodes: readonly PathNodeLike[],
  startIndex: number,
  lastClickedDoorMsByKey: Map<string, number>,
  state: { openingInFlight: boolean; lastPruneMs: number },
  nowMs = Date.now(),
  options: DoorOpenAlongPathOptions = {},
): boolean {
  if (!bot.entity || state.openingInFlight || pathNodes.length === 0) return false;

  if (nowMs - state.lastPruneMs > 15_000 && lastClickedDoorMsByKey.size > 0) {
    state.lastPruneMs = nowMs;
    for (const [key, clickedAt] of lastClickedDoorMsByKey.entries()) {
      if (nowMs - clickedAt > 15_000) lastClickedDoorMsByKey.delete(key);
    }
  }

  const allowFenceGates = options.allowFenceGates ?? true;
  const botPosition = bot.entity.position;
  const start = Math.max(0, startIndex);
  const end = Math.min(pathNodes.length, start + 3);
  for (let index = start; index < end; index++) {
    const node = pathNodes[index]!;
    const cell = new Vec3(Math.floor(node.x), Math.floor(node.y), Math.floor(node.z));
    const block = bot.blockAt(cell);
    if (!block || !isHandOpenableDoorLike(block.name)) {
      continue;
    }
    const isFenceGate = block.name.endsWith("_fence_gate");
    if (isFenceGate && !allowFenceGates) {
      continue;
    }
    const maxDist = isFenceGate ? 1.75 : 2.2;
    if (botPosition.distanceTo(cell.offset(0.5, 0.5, 0.5)) > maxDist) continue;
    if (block.name.endsWith("_trapdoor")) {
      const below = bot.blockAt(cell.offset(0, -1, 0));
      const above = bot.blockAt(cell.offset(0, 1, 0));
      if (
        !CLIMBABLE_BLOCK_NAMES.has(below?.name ?? "") &&
        !CLIMBABLE_BLOCK_NAMES.has(above?.name ?? "")
      ) {
        continue;
      }
    }
    const before = readDoor(bot, block);
    if (!before || before.open) continue;

    const doorKey = `${cell.x},${cell.y},${cell.z}`;
    const lastClickedMs = lastClickedDoorMsByKey.get(doorKey) ?? Number.NEGATIVE_INFINITY;
    if (nowMs - lastClickedMs < 1_100) continue;

    lastClickedDoorMsByKey.set(doorKey, nowMs);
    state.openingInFlight = true;
    void toggleDoor(bot, before, (live) => bot.activateBlock(live))
      .then((after) => {
        if (after && isFenceGate)
          options.openedFenceGates?.set(doorKey, {
            ...after,
            openedAtMs: nowMs,
            entered: false,
          });
      })
      .catch(() => {})
      .finally(() => {
        state.openingInFlight = false;
      });
    return true;
  }
  return false;
}

/**
 * Automatically closes any fence gate intentionally opened during transit once the bot has stepped
 * cleanly past it (`>= 1.15m`) or moved away without crossing.
 */
export function closePassedFenceGates(
  bot: Bot,
  openedFenceGates: Map<string, OpenedFenceGateRecord>,
  lastClickedDoorMsByKey: Map<string, number>,
  state: { openingInFlight: boolean },
  nowMs = Date.now(),
): boolean {
  if (!bot.entity || state.openingInFlight || openedFenceGates.size === 0) return false;
  const botPosition = bot.entity.position;
  for (const [doorKey, rec] of openedFenceGates.entries()) {
    const dist = botPosition.distanceTo(rec.cell.offset(0.5, 0.5, 0.5));
    if (dist > 4.5 || nowMs - rec.openedAtMs > 12_000) {
      openedFenceGates.delete(doorKey);
      continue;
    }
    if (dist < 0.85) {
      rec.entered = true;
      continue;
    }
    const readyToClose =
      (rec.entered && dist >= 1.15) || (!rec.entered && nowMs - rec.openedAtMs >= 2_500 && dist >= 1.35);
    if (!readyToClose) continue;
    openedFenceGates.delete(doorKey);
    if (!sameDoor(bot, rec)) continue;
    lastClickedDoorMsByKey.set(doorKey, nowMs);
    state.openingInFlight = true;
    void toggleDoor(bot, rec, (live) => bot.activateBlock(live))
      .then((after) => {
        if (!after && sameDoor(bot, rec)) openedFenceGates.set(doorKey, rec);
      })
      .catch(() => {})
      .finally(() => {
        state.openingInFlight = false;
      });
    return true;
  }
  return false;
}

/**
 * Attaches live doorway waypoint normalization and intentional-movement door opening to a bot.
 * Prunes stale cooldown entries so memory stays bounded over multi-hour sessions.
 */
export function attachDoorNavigationHelper(bot: Bot): () => void {
  let latestPath: PathNodeLike[] = [];
  const lastClickedDoorMsByKey = new Map<string, number>();
  const openedFenceGates = new Map<string, OpenedFenceGateRecord>();
  const doorState = { openingInFlight: false, lastPruneMs: 0 };

  const onPathUpdate = (results: { path?: Move[] } | undefined) => {
    if (!results?.path || !Array.isArray(results.path)) return;
    alignRoute(bot, results.path, centeringMove);
    latestPath = results.path;
  };

  const onPathReset = () => {
    latestPath = [];
  };

  const onPhysicsTick = () => {
    if (!bot.entity || doorState.openingInFlight) return;
    if (openedFenceGates.size > 0) {
      closePassedFenceGates(bot, openedFenceGates, lastClickedDoorMsByKey, doorState);
      if (doorState.openingInFlight) return;
    }
    if (latestPath.length === 0) return;
    const pathfinder = getPathfinderEx(bot);
    if (!pathfinder?.isMoving?.()) return;
    if (!pathfinder.movements?.allowOpenClosedDoors) return;
    const allowFenceGates = pathfinder.movements.allowOpenClosedFenceGates !== false;
    openClosedDoorAlongPath(bot, latestPath, 0, lastClickedDoorMsByKey, doorState, Date.now(), {
      allowFenceGates,
      openedFenceGates,
    });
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
  options: MovementBuildOptions & {
    pace?: string;
    onFrontier?: (end: Vec3) => void;
    timeoutMs?: number;
    isCancelled?: () => boolean;
  } = {},
): Promise<boolean> {
  const pathfinder = getPathfinderEx(bot);
  if (!pathfinder?.setMovements || !pathfinder.setGoal || !pathfinder.goto || options.isCancelled?.()) {
    return false;
  }

  pathfinder.setMovements(buildDoorAwareMovements(bot, options.pace ?? "normal", options, goal));

  const timeoutMs = options.timeoutMs ?? 8_000;
  const origin = bot.entity.position.clone();
  let departure: Vec3 | undefined;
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
        if (options.isCancelled?.()) return reject(err);
        if (bot.entity && departure && origin.distanceTo(bot.entity.position) < 0.5)
          options.obstacles?.record(origin, departure);
        try {
          pathfinder.setGoal?.(null);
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
        const first = result?.path?.[0] as PathNodeLike | undefined;
        if (first) departure = new Vec3(first.x, first.y, first.z);
        if (result?.status === "noPath") {
          const end = result.path?.at(-1) as PathNodeLike | undefined;
          if (end) options.onFrontier?.(new Vec3(end.x, end.y, end.z));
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
      pathfinder.goto!(goal).then(succeed, (error) =>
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
 * `walkThreshold`, measuring reach from Minecraft's true eye height (`y + 1.62`) and falling back
 * to horizontal approach for overhead blocks (tall gravel columns, tree trunks, ceilings).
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
  const reach = getBlockInteractionRange(bot);
  const walkThreshold = options.walkThreshold ?? Math.max(3.4, reach - 1.1);
  const standDistance = options.standDistance ?? Math.min(Math.max(2.3, reach - 2.2), 5.5);
  const maxReach = Math.min(reach, options.maxReach ?? reach);
  const eyeDist = () => bot.entity.position.offset(0, 1.62, 0).distanceTo(center);

  if (eyeDist() > Math.min(walkThreshold, maxReach)) {
    const isOverhead = blockPos.y > bot.entity.position.y + 2.2;
    const goal = isOverhead
      ? new goals.GoalNear(blockPos.x, Math.floor(bot.entity.position.y), blockPos.z, 1.5)
      : new goals.GoalNear(blockPos.x, blockPos.y, blockPos.z, standDistance);
    const reached = await navigateToGoal(bot, goal, {
      timeoutMs: options.timeoutMs ?? 8_000,
      allowOpenClosedDoors: options.allowOpenClosedDoors ?? true,
      isCancelled: options.isCancelled,
    });
    if (!reached && isOverhead && eyeDist() > maxReach) {
      await navigateToGoal(bot, new goals.GoalXZ(blockPos.x, blockPos.z), {
        timeoutMs: Math.min(4_000, options.timeoutMs ?? 6_000),
        allowOpenClosedDoors: options.allowOpenClosedDoors ?? true,
        isCancelled: options.isCancelled,
      });
    }
  }
  if (!bot.entity || options.isCancelled?.()) return false;
  return eyeDist() <= maxReach;
}

/**
 * Tier-0 sub-block horizontal nudge toward `target` with floor/hazard/cliff safety checks.
 * Bridges the ~0.6–1.35m integer-grid dead zone where `mineflayer-pathfinder`'s `GoalNear` stops
 * just outside Minecraft's true 1.0m horizontal item pickup box.
 */
export async function nudgeTowardPointSafely(
  bot: Bot,
  target: Vec3,
  options: {
    stopDist?: number;
    maxMs?: number;
    isCancelled?: () => boolean;
  } = {},
): Promise<void> {
  if (!bot.entity || options.isCancelled?.()) return;
  const stopDist = options.stopDist ?? 0.45;
  const deadline = Date.now() + (options.maxMs ?? 750);
  try {
    while (!options.isCancelled?.() && bot.entity && Date.now() < deadline) {
      const dx = target.x - bot.entity.position.x;
      const dz = target.z - bot.entity.position.z;
      const horiz = Math.hypot(dx, dz);
      if (horiz <= stopDist) break;
      const probePos = bot.entity.position
        .offset((dx / horiz) * 0.55, 0, (dz / horiz) * 0.55)
        .floored();
      const probeFeet = bot.blockAt(probePos);
      const probeHead = bot.blockAt(probePos.offset(0, 1, 0));
      const probeFloor = bot.blockAt(probePos.offset(0, -1, 0));
      const probeTwoBelow = bot.blockAt(probePos.offset(0, -2, 0));
      const steppingDownPit =
        probeFloor?.boundingBox === "empty" &&
        probeFloor.name !== "water" &&
        Boolean(
          probeTwoBelow &&
            (probeTwoBelow.boundingBox === "block" || probeTwoBelow.name === "water") &&
            !HAZARD_BLOCK_NAMES.has(probeTwoBelow.name),
        );
      if (
        !probeFeet ||
        !probeFloor ||
        probeFeet.boundingBox !== "empty" ||
        (probeHead && probeHead.boundingBox !== "empty") ||
        HAZARD_BLOCK_NAMES.has(probeFeet.name) ||
        HAZARD_BLOCK_NAMES.has(probeFloor.name) ||
        (probeFloor.boundingBox === "empty" && probeFloor.name !== "water" && !steppingDownPit)
      ) {
        break;
      }
      await aimImmediate(bot, new Vec3(target.x, bot.entity.position.y + 1.2, target.z));
      if (options.isCancelled?.() || !bot.entity) break;
      bot.setControlState("forward", true);
      await delay(65);
    }
  } finally {
    try {
      if (!options.isCancelled?.()) bot.setControlState("forward", false);
    } catch {
      // Ignore disconnect control errors.
    }
  }
}

export interface CollectNearbyDropsOptions {
  targets?: ReadonlySet<Bot["entity"]>;
  store?: ObservationStore;
  maxRadius?: number;
  timeoutMs?: number;
  /** Optional wait for elevated/falling drops (e.g. felled tall trees) to settle before sweeping. */
  settleFallingMs?: number;
  isCancelled?: () => boolean;
  markProgress?: () => void;
}

/**
 * Tier-0 thorough item-drop collector:
 * - Evaluates true Minecraft pickup geometry (`horiz <= 0.55m && |dy| <= 0.85m`), fixing the old
 *   1.2m 3D dead zone where drops sat just outside pickup range uncollected.
 * - Uses two-stage approach (`GoalNear(..., 0.35)` + `nudgeTowardPointSafely`) to step onto drops.
 * - Caps per-entity attempts (`attemptedCounts < 2`) so a single leaf-stuck or cliff-perched drop
 *   NEVER starves the remaining ground loot.
 */
export async function collectNearbyDrops(
  bot: Bot,
  center: Vec3,
  options: CollectNearbyDropsOptions = {},
): Promise<number> {
  if (!bot.entity || options.isCancelled?.()) return 0;
  const { byDrop } = await countPickupsDuring(
    bot,
    () => sweepNearbyDrops(bot, center, options),
    options,
  );
  return byDrop.size;
}

async function sweepNearbyDrops(bot: Bot, center: Vec3, options: CollectNearbyDropsOptions) {
  const maxRadius = options.maxRadius ?? 8;
  const timeoutMs = options.timeoutMs ?? 12_000;
  const settleFallingMs = options.settleFallingMs ?? 0;
  const isCancelled = options.isCancelled ?? (() => false);
  const deadline = Date.now() + timeoutMs;

  const isSafeDropPos = (pos: Vec3): boolean => {
    const cell = pos.floored();
    const at = bot.blockAt(cell);
    const below = bot.blockAt(cell.offset(0, -1, 0));
    return !HAZARD_BLOCK_NAMES.has(at?.name ?? "") && !HAZARD_BLOCK_NAMES.has(below?.name ?? "");
  };

  const readCandidates = (attemptedCounts: Map<number, number>) => {
    if (!bot.entity) return [];
    const botPos = bot.entity.position;
    return findNearbyDrops(bot, options.store, maxRadius + 2)
      .filter((d) => {
        const entity = bot.entities[d.id];
        if (!entity || (options.targets && !options.targets.has(entity))) return false;
        if ((attemptedCounts.get(d.id) ?? 0) >= 2) return false;
        const fromCenter = Math.hypot(d.pos.x - center.x, d.pos.z - center.z);
        const fromBot = Math.hypot(d.pos.x - botPos.x, d.pos.z - botPos.z);
        if (fromCenter > maxRadius + 2 && fromBot > maxRadius) return false;
        if (Math.abs(d.pos.y - botPos.y) > 6) return false;
        return isSafeDropPos(d.pos);
      })
      .sort((a, b) => {
        const scoreA =
          Math.hypot(a.pos.x - botPos.x, a.pos.z - botPos.z) + Math.abs(a.pos.y - botPos.y) * 1.5;
        const scoreB =
          Math.hypot(b.pos.x - botPos.x, b.pos.z - botPos.z) + Math.abs(b.pos.y - botPos.y) * 1.5;
        return scoreA - scoreB;
      });
  };

  // Optional fall-settle wait (e.g. felled tall trees / Timber plugins) or brief WAN spawn grace.
  if (settleFallingMs > 0) {
    const settleDeadline = Math.min(deadline, Date.now() + settleFallingMs);
    await delay(Math.min(240, Math.max(0, settleDeadline - Date.now())));
    while (!isCancelled() && bot.entity && Date.now() < settleDeadline) {
      const raw = findNearbyDrops(bot, options.store, maxRadius + 2);
      const anyFalling = raw.some((d) => {
        const ent = bot.entities?.[d.id];
        return Boolean(ent?.isValid && Math.abs(ent.velocity?.y ?? 0) >= 0.05);
      });
      if (raw.length > 0 && !anyFalling) break;
      await delay(100);
    }
  } else {
    const initial = findNearbyDrops(bot, options.store, maxRadius + 2);
    if (initial.length === 0) {
      await delay(Math.min(260, Math.max(0, deadline - Date.now())));
    }
  }

  const attemptedCounts = new Map<number, number>();

  while (!isCancelled() && bot.entity && Date.now() < deadline) {
    const candidates = readCandidates(attemptedCounts);
    if (candidates.length === 0) break;

    const drop = candidates[0]!;
    const selected = bot.entities[drop.id];
    attemptedCounts.set(drop.id, (attemptedCounts.get(drop.id) ?? 0) + 1);

    const horiz = Math.hypot(drop.pos.x - bot.entity.position.x, drop.pos.z - bot.entity.position.z);
    const dy = Math.abs(drop.pos.y - bot.entity.position.y);

    // True Minecraft horizontal/vertical pickup box: only wait in place when genuinely inside it.
    if (horiz <= 0.55 && dy <= 0.85) {
      await delay(130);
      continue;
    }

    let reached = false;
    if (horiz > 1.35 || dy > 1.1) {
      reached = await navigateToGoal(
        bot,
        new goals.GoalNear(drop.pos.x, drop.pos.y, drop.pos.z, 0.35),
        {
          timeoutMs: Math.min(3_200, Math.max(400, deadline - Date.now())),
          isCancelled,
        },
      );
      // 1-block-pit / 1-block-tall alcove fallback: when a 1.8m player cannot enter `0.35m`
      // directly, step onto the closest walkable adjacent rim cell (`horiz <= 1.25m, |dy| <= 1.15`)
      // so the drop enters Minecraft's 1.0m horizontal pickup box (followed by safe sub-block nudge).
      if (!reached && !isCancelled() && bot.entities?.[drop.id]?.isValid) {
        const dropCell = drop.pos.floored();
        let bestRim: { cell: Vec3; score: number } | null = null;
        for (let dx = -1; dx <= 1; dx++) {
          for (let dz = -1; dz <= 1; dz++) {
            for (let dy = -1; dy <= 1; dy++) {
              if (dx === 0 && dz === 0 && dy === 0) continue;
              const cand = dropCell.offset(dx, dy, dz);
              const horizRim = Math.hypot(cand.x + 0.5 - drop.pos.x, cand.z + 0.5 - drop.pos.z);
              if (horizRim > 1.35 || Math.abs(cand.y - drop.pos.y) > 1.15) continue;
              const below = bot.blockAt(cand.offset(0, -1, 0));
              const feet = bot.blockAt(cand);
              const head = bot.blockAt(cand.offset(0, 1, 0));
              if (
                !below ||
                !feet ||
                !head ||
                below.boundingBox !== "block" ||
                feet.boundingBox !== "empty" ||
                head.boundingBox !== "empty" ||
                HAZARD_BLOCK_NAMES.has(below.name) ||
                HAZARD_BLOCK_NAMES.has(feet.name) ||
                HAZARD_BLOCK_NAMES.has(head.name)
              ) {
                continue;
              }
              const score = horizRim + Math.abs(cand.y - drop.pos.y) * 0.5 + cand.distanceTo(bot.entity.position) * 0.1;
              if (!bestRim || score < bestRim.score) {
                bestRim = { cell: cand, score };
              }
            }
          }
        }
        const fallbackGoal = bestRim
          ? new goals.GoalBlock(bestRim.cell.x, bestRim.cell.y, bestRim.cell.z)
          : new goals.GoalNear(drop.pos.x, drop.pos.y, drop.pos.z, 1.05);
        reached = await navigateToGoal(bot, fallbackGoal, {
          timeoutMs: Math.min(2_600, Math.max(400, deadline - Date.now())),
          isCancelled,
        });
      }
    }

    if (isCancelled() || !bot.entity) break;
    const live = bot.entities?.[drop.id];
    if (!live?.isValid || live !== selected) continue;

    const horiz2 = Math.hypot(
      live.position.x - bot.entity.position.x,
      live.position.z - bot.entity.position.z,
    );
    const dy2 = Math.abs(live.position.y - bot.entity.position.y);
    const inWater = Boolean((bot.entity as { isInWater?: boolean }).isInWater);

    if (horiz2 > 0.5 && horiz2 <= 2.2 && dy2 <= 1.25) {
      await nudgeTowardPointSafely(bot, live.position, {
        stopDist: 0.45,
        maxMs: 750,
        isCancelled,
      });
    } else if (!reached && inWater && horiz2 <= maxRadius) {
      // Underwater / floating drop fallback: swim directly onto item entity.
      await aimImmediate(bot, live.position);
      if (isCancelled() || !live.isValid || live !== bot.entities[drop.id]) continue;
      bot.setControlState("forward", true);
      if (live.position.y > bot.entity.position.y + 0.4) bot.setControlState("jump", true);
      try {
        await delay(500);
      } finally {
        if (!isCancelled()) {
          bot.setControlState("forward", false);
          bot.setControlState("jump", false);
        }
      }
    }
    await delay(120);
  }
}
