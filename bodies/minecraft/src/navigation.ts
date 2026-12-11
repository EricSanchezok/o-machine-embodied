/**
 * Door-aware, non-destructive movement & pathfinding layer for `@omachine/body-minecraft`.
 *
 * Fixes all four upstream `mineflayer-pathfinder` wooden-door bugs without touching
 * `node_modules` and without any hardcoded anti-grief house-block blacklist:
 * 1. Global `canDig = false` during ALL movement/navigation so walking never tunnels through
 *    walls or floors regardless of what material a player built with.
 * 2. Open wooden doors, fence gates, and trapdoors (`open === true`) are treated as walkable
 *    (`safe = true, physical = false`) instead of solid walls.
 * 3. Closed hand-openable doors/gates (`*_door`, `*_fence_gate`, excluding `iron_door`) are
 *    navigable when `allowOpenClosedDoors = true` (intentional movement, NEVER System-0),
 *    without using `mineflayer-pathfinder`'s broken `toPlace.useOne` path.
 * 4. `normalizeDoorWaypoints` fixes `postProcessPath`'s `getPositionOnTopOf` bug that lifted
 *    door waypoints by `+1` Y onto the top of the door leaf, steering cleanly through the
 *    open 0.8125 side of the doorway.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { getMcData, isDoorLikeBlock, isHandOpenableDoorLike } from "./catalog.js";

const { Movements } = pathfinderPkg;

export interface MovementBuildOptions {
  /** Allow opening closed hand-openable doors/gates during intentional movement (default true). */
  allowOpenClosedDoors?: boolean;
  /** Only true for explicit excavation tasks; movement/approach defaults strictly to false. */
  allowDig?: boolean;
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

  const moves = new Movements(bot) as unknown as DoorAwareMovementInstance & {
    getBlock: (pos: Vec3, dx: number, dy: number, dz: number) => PathfinderBlockLike;
  };
  moves.canDig = allowDig;
  // Disable upstream broken `useOne` path; handled cleanly by our doorway assistant below.
  moves.canOpenDoors = false;
  moves.allowOpenClosedDoors = allowOpenClosedDoors;
  moves.scafoldingBlocks = [];
  moves.allowSprinting = pace !== "cautious";
  moves.allowParkour = pace === "urgent";
  moves.maxDropDown = pace === "cautious" ? 2 : 3;

  // Natural physical hazard avoidance only (zero constructed-block blacklists).
  const mcData = getMcData(bot);
  for (const hazard of [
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
    const def = mcData.blocksByName[hazard];
    if (def) moves.blocksToAvoid.add(def.id);
  }

  // Slight preference (+1.5 step cost) for already-open doors over closed ones.
  moves.exclusionAreasStep.push((block: PathfinderBlockLike) => {
    if (!block?.name || !isHandOpenableDoorLike(block.name)) return 0;
    const open = Boolean(block.getProperties?.()?.["open"]);
    return open ? 0 : 1.5;
  });

  const origGetBlock = moves.getBlock.bind(moves);
  moves.getBlock = (pos: Vec3, dx: number, dy: number, dz: number): PathfinderBlockLike => {
    const b = origGetBlock(pos, dx, dy, dz);
    if (!b || !b.name || !isDoorLikeBlock(b.name)) return b;

    const props = b.getProperties?.() ?? {};
    const isOpen = Boolean(props["open"]);
    if (isOpen) {
      b.safe = true;
      b.physical = false;
      return b;
    }

    // Closed door/gate: passable ONLY when intentional movement permits opening AND hand-openable.
    if (moves.allowOpenClosedDoors && isHandOpenableDoorLike(b.name) && !b.name.endsWith("_trapdoor")) {
      b.safe = true;
      b.physical = false;
    }
    return b;
  };

  return moves;
}

/**
 * Computes the walkable center offset `(ox, oz)` inside a 1x1 door block that avoids the
 * thin 0.1875 door leaf so the bot does not snag on the doorframe.
 */
export function computeDoorClearCenter(shapes: readonly number[][] | undefined): [number, number] {
  if (!shapes || shapes.length === 0) return [0.5, 0.5];
  const s = shapes[0];
  if (!s || s.length < 6) return [0.5, 0.5];
  const [minX, , minZ, maxX, , maxZ] = s as [number, number, number, number, number, number];
  let ox = 0.5;
  let oz = 0.5;
  // Thin leaf along west edge (0..0.1875) -> shift slightly east; east edge -> shift west.
  if (maxX <= 0.25) ox = 0.58;
  else if (minX >= 0.75) ox = 0.42;
  if (maxZ <= 0.25) oz = 0.58;
  else if (minZ >= 0.75) oz = 0.42;
  return [ox, oz];
}

/**
 * Fixes `mineflayer-pathfinder`'s `postProcessPath` bug where `getPositionOnTopOf` lifts a
 * door waypoint's Y coordinate by `+1` onto the top of the door leaf.
 */
export function normalizeDoorWaypoints(bot: Bot, pathNodes: PathNodeLike[]): void {
  for (const pt of pathNodes) {
    const fx = Math.floor(pt.x);
    const fy = Math.floor(pt.y);
    const fz = Math.floor(pt.z);

    // Case 1: `postProcessPath` placed `pt.y` on top of the lower door block (`fy - 1`).
    const below = bot.blockAt(new Vec3(fx, fy - 1, fz));
    if (below && isDoorLikeBlock(below.name)) {
      const [ox, oz] = computeDoorClearCenter(
        (below as unknown as { shapes?: number[][] }).shapes,
      );
      pt.x = fx + ox;
      pt.y = fy - 1;
      pt.z = fz + oz;
      continue;
    }

    // Case 2: waypoint already at door foot height; ensure horizontal center clears the leaf.
    const here = bot.blockAt(new Vec3(fx, fy, fz));
    if (here && isDoorLikeBlock(here.name)) {
      const [ox, oz] = computeDoorClearCenter(
        (here as unknown as { shapes?: number[][] }).shapes,
      );
      pt.x = fx + ox;
      pt.z = fz + oz;
    }
  }
}

/**
 * Attaches live doorway waypoint normalization and intentional-movement door opening to a bot.
 *
 * Strictly bound to active pathfinder movement when `movements.allowOpenClosedDoors === true`:
 * never triggers during idle/hold, flee_danger, or System-0 reflexes, and imposes no hardcoded
 * mob-distance or auto-close rules.
 */
export function attachDoorNavigationHelper(bot: Bot): () => void {
  let latestPath: PathNodeLike[] = [];
  const lastClickedDoorMs = new Map<string, number>();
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
    const pf = (
      bot as unknown as {
        pathfinder?: {
          isMoving?: () => boolean;
          movements?: Partial<DoorAwareMovementInstance>;
        };
      }
    ).pathfinder;
    if (!pf?.isMoving?.()) return;
    if (!pf.movements?.allowOpenClosedDoors) return;

    const me = bot.entity.position;
    const now = Date.now();
    // Inspect the next 3 waypoints on the active path for a closed hand-openable door/gate.
    const inspectCount = Math.min(3, latestPath.length);
    for (let i = 0; i < inspectCount; i++) {
      const pt = latestPath[i]!;
      const cell = new Vec3(Math.floor(pt.x), Math.floor(pt.y), Math.floor(pt.z));
      if (me.distanceTo(cell.offset(0.5, 0.5, 0.5)) > 2.6) continue;

      const blk = bot.blockAt(cell);
      if (!blk || !isHandOpenableDoorLike(blk.name) || blk.name.endsWith("_trapdoor")) continue;
      const props = (blk as unknown as { getProperties?: () => Record<string, unknown> }).getProperties?.() ?? {};
      if (props["open"]) continue;

      const key = `${cell.x},${cell.y},${cell.z}`;
      const last = lastClickedDoorMs.get(key) ?? 0;
      if (now - last < 1_100) continue;

      lastClickedDoorMs.set(key, now);
      openingInFlight = true;
      void bot
        .activateBlock(blk)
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

  const cleanup = () => {
    bot.off("path_update", onPathUpdate as (...args: unknown[]) => void);
    bot.off("path_reset", onPathReset as (...args: unknown[]) => void);
    bot.off("path_stop", onPathReset as (...args: unknown[]) => void);
    bot.off("physicsTick", onPhysicsTick);
    latestPath = [];
    lastClickedDoorMs.clear();
  };
  bot.once("end", cleanup);
  return cleanup;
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
  const pf = (
    bot as unknown as {
      pathfinder?: {
        setMovements: (m: unknown) => void;
        setGoal: (g: unknown, dynamic?: boolean) => void;
        goto: (g: unknown) => Promise<void>;
      };
    }
  ).pathfinder;
  if (!pf || options.isCancelled?.()) return false;

  pf.setMovements(
    buildDoorAwareMovements(bot, options.pace ?? "normal", {
      allowOpenClosedDoors: options.allowOpenClosedDoors ?? true,
      allowDig: false,
    }),
  );

  const timeoutMs = options.timeoutMs ?? 8_000;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          pf.setGoal(null);
        } catch {
          // ignore
        }
        reject(new Error("navigation timeout"));
      }, timeoutMs);
      pf.goto(goal).then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
    return !options.isCancelled?.();
  } catch {
    try {
      pf.setGoal(null);
    } catch {
      // ignore
    }
    return false;
  }
}
