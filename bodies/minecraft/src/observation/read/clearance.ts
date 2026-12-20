import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { CLIMBABLE_BLOCK_NAMES } from "../../knowledge/mobility.js";
import { HAZARD_BLOCK_NAMES, isHandOpenableDoorLike, isWalkableStandingFootBlock } from "../../knowledge/blocks.js";
import { getBlockProperties, getBlockShapes } from "../../shared/mineflayer_ext.js";

type Point = Pick<Vec3, "x" | "y" | "z">;

function footprintRadius(bot: Bot) {
  return (bot.entity?.width || 0.6) / 2 - 1e-5;
}

// Intersect the path of the avatar centre with the expanded collision box.
// A tangent contact is legal. End-point tests alone miss thin leaves and corners.
function crosses(a: Point, b: Point, x1: number, x2: number, z1: number, z2: number) {
  let enter = 0,
    leave = 1;
  for (const [start, end, low, high] of [
    [a.x, b.x, x1, x2],
    [a.z, b.z, z1, z2],
  ] as const) {
    const d = end - start;
    if (Math.abs(d) < 1e-7) {
      if (start <= low || start >= high) return false;
      continue;
    }
    const t1 = (low - start) / d,
      t2 = (high - start) / d;
    enter = Math.max(enter, Math.min(t1, t2));
    leave = Math.min(leave, Math.max(t1, t2));
    if (enter >= leave) return false;
  }
  return true;
}

type Block = NonNullable<ReturnType<Bot["blockAt"]>>;
const solidCube = [[0, 0, 0, 1, 1, 1]];

function collisionBoxes(block: Block) {
  return getBlockShapes(block) ?? (block.boundingBox === "block" ? solidCube : []);
}

/** The pathfinder handles jump/drop support. Check the swept body above the higher tread. */
export function hasClearance(bot: Bot, from: Point, to: Point, mayOpen = false): boolean {
  const radius = footprintRadius(bot);
  const feet = Math.max(from.y, to.y);
  let support = feet;
  return sweep(feet) && (support === feet || sweep(support));

  // A player can step onto shallow floor shapes. Recheck the entire raised
  // volume for headroom without allowing a second rise in the same sweep.
  function sweep(base: number): boolean {
    const top = base + (bot.entity?.height || 1.8);
    const maxX = Math.floor(Math.max(from.x, to.x) + radius);
    const maxZ = Math.floor(Math.max(from.z, to.z) + radius);
    if (Math.abs(from.x - to.x) + Math.abs(from.z - to.z) > 10) return false;
    for (let x = Math.floor(Math.min(from.x, to.x) - radius); x <= maxX; x++) {
      for (let z = Math.floor(Math.min(from.z, to.z) - radius); z <= maxZ; z++) {
        for (let y = Math.floor(base) - 1; y < top; y++) {
          const cell = new Vec3(x, y, z);
          const block = bot.blockAt(cell);
          if (!block) return false;
          const shapes = collisionBoxes(block);
          if (!shapes?.length) continue;
          if (mayOpen && isHandOpenableDoorLike(block.name) && !getBlockProperties(block).open) continue;
          for (const shape of shapes) {
            const [left, bottom, near, right, high, far] = shape as [
              number,
              number,
              number,
              number,
              number,
              number,
            ];
            if (y + high <= base + 0.001 || y + bottom >= top - 0.001) continue;
            if (
              crosses(
                from,
                to,
                x + left - radius,
                x + right + radius,
                z + near - radius,
                z + far + radius,
              )
            ) {
              // A narrow raised face is a step only when another face of
              // this same block already supports the departing footprint.
              const fullTread = left === 0 && right === 1 && near === 0 && far === 1;
              if (
                base === feet &&
                y + bottom <= feet &&
                y + high <= feet + 0.6 &&
                high < 1 &&
                !HAZARD_BLOCK_NAMES.has(block.name) &&
                (fullTread || (from.y === feet && overlapsSupport(bot, from, cell, block, 0.001)))
              ) {
                support = Math.max(support, y + high);
                continue;
              }
              return false;
            }
          }
        }
      }
    }
    return true;
  }
}

export type StepObstacle = "unknown" | "hazard" | "unsupported" | "drop" | "rise" | "collision";

export interface StepLimits {
  mayOpen?: boolean;
  maxDrop?: number;
  allowWater?: boolean;
}

/** A landing must actually overlap a support shape. A fence in the current
 * cell, a thin door leaf or headroom at the joint can invalidate both ends. */
function landingObstacle(bot: Bot, at: Vec3, limits: StepLimits): StepObstacle | null {
  const cell = at.floored();
  const below = cell.offset(0, -1, 0);
  const floor = bot.blockAt(below);
  const feet = bot.blockAt(cell);
  const head = bot.blockAt(cell.offset(0, 1, 0));
  if (!floor || !feet || !head) return "unknown";
  if (
    HAZARD_BLOCK_NAMES.has(feet.name) ||
    HAZARD_BLOCK_NAMES.has(head.name) ||
    HAZARD_BLOCK_NAMES.has(floor.name)
  )
    return "hazard";
  if (CLIMBABLE_BLOCK_NAMES.has(feet.name) || CLIMBABLE_BLOCK_NAMES.has(floor.name)) return null;
  if (feet.name === "water" || floor.name === "water") return limits.allowWater ? null : "unsupported";
  return overlapsSupport(bot, at, below, floor, 0.6) || overlapsSupport(bot, at, cell, feet, 0.6)
    ? null
    : "unsupported";
}

function overlapsSupport(
  bot: Bot,
  at: Point,
  cell: Vec3,
  block: Block,
  tolerance: number,
  maxTop = 1,
) {
  const radius = footprintRadius(bot);
  const { x, y, z } = cell;
  for (const box of collisionBoxes(block)) {
    if (Math.abs(y + box[4]! - at.y) > tolerance || box[4]! > maxTop) continue;
    if (
      at.x + radius > x + box[0]! &&
      at.x - radius < x + box[3]! &&
      at.z + radius > z + box[2]! &&
      at.z - radius < z + box[5]!
    )
      return true;
  }
  return false;
}

/** Contact at the current pose is different from planning a safe step.
 * A player can stand across an edge or on a tall shape they cannot walk up.
 * A missing neighbour leaves support unknown unless another face proves it. */
export function readFootContact(bot: Bot): boolean | undefined {
  const at = bot.entity?.position;
  if (!at || !bot.blockAt(at)) return;
  const radius = footprintRadius(bot);
  const tolerance = 0.001;
  const feet = Math.floor(at.y + tolerance);
  const maxX = Math.floor(at.x + radius);
  const maxZ = Math.floor(at.z + radius);
  let loaded = true;
  for (let x = Math.floor(at.x - radius); x <= maxX; x++) {
    for (let z = Math.floor(at.z - radius); z <= maxZ; z++) {
      for (let y = feet - 1; y <= feet; y++) {
        const cell = new Vec3(x, y, z);
        const block = bot.blockAt(cell);
        if (!block) loaded = false;
        else if (overlapsSupport(bot, at, cell, block, tolerance, Infinity)) return true;
      }
    }
  }
  return loaded ? false : undefined;
}

/** A walkable floor shape may occupy the requested cell itself. A* uses
 * the space above the shape, while physics reports the actual tread height. */
export function landingSurface(bot: Bot, cell: Vec3) {
  const block = bot.blockAt(cell);
  if (block?.boundingBox === "block" && isWalkableStandingFootBlock(block.name)) return block;
}

export function occupiesLanding(bot: Bot, cell: Vec3): boolean {
  const position = bot.entity.position;
  const feet = position.floored();
  if (feet.equals(cell)) return true;
  if (feet.x !== cell.x || feet.z !== cell.z || feet.y !== cell.y + 1) return false;
  const surface = landingSurface(bot, cell);
  return !!surface && overlapsSupport(bot, position, cell, surface, 0.001);
}

/** A normal walk ends on solid support. Water and climbing permit a stable
 * stop without a floor. An unloaded cell never confirms either case. */
export function hasTravelSupport(bot: Bot): boolean {
  if (!bot.entity) return false;
  const feet = bot.blockAt(bot.entity.position.floored());
  if (!feet) return false;
  if (feet.name === "water" || CLIMBABLE_BLOCK_NAMES.has(feet.name)) return true;
  return bot.entity.onGround !== false && readFootContact(bot) === true;
}

/** Only the floor below the cell will remain after removing the current support. */
export function hasFloorAt(bot: Bot, feet: Vec3) {
  const below = feet.floored().offset(0, -1, 0);
  const floor = bot.blockAt(below);
  return (
    !!floor &&
    floor.boundingBox === "block" &&
    !HAZARD_BLOCK_NAMES.has(floor.name) &&
    overlapsSupport(bot, feet, below, floor, 0.01)
  );
}

/** The same geometry is checked on expansion, selection and immediately before
 * actuation. Only a plan may anticipate an open door. */
export function stepObstacle(
  bot: Bot,
  from: Vec3,
  to: Vec3,
  limits: StepLimits = {},
): StepObstacle | null {
  if (to.y - from.y > 1.25) return "rise";
  if (from.y - to.y > (limits.maxDrop ?? 2) + 0.01) return "drop";
  const landing = landingObstacle(bot, to, limits);
  if (landing) return landing;
  if (!hasClearance(bot, from, to, limits.mayOpen)) return "collision";
  if (to.y < from.y && !hasClearance(bot, to, to, limits.mayOpen)) return "collision";
  if (to.y > from.y && !hasClearance(bot, from, from, limits.mayOpen)) return "collision";
  return null;
}

/** The moving target may still be climbing. Its current cell need not have
 * a walkable floor. Prove only the next vertical stride, then sample again. */
export function climbStride(bot: Bot, from: Vec3, delta: Vec3): Vec3 | null {
  if (delta.y <= 0.3) return null;
  const feet = from.floored();
  const goal = from.plus(delta).floored();
  if (
    feet.x !== goal.x ||
    feet.z !== goal.z ||
    !CLIMBABLE_BLOCK_NAMES.has(bot.blockAt(feet)?.name ?? "")
  )
    return null;
  const up = new Vec3(0, Math.min(1, delta.y), 0);
  return stepObstacle(bot, from, from.plus(up)) ? null : up;
}

/** Validate one movement tick along an existing route. At a ceiling boundary,
 * move out from under the beam before jumping or off the high tread before falling. */
export function resolveStride(
  bot: Bot,
  here: Vec3,
  step: Vec3,
  onPath: boolean,
  limits: StepLimits = { allowWater: onPath, maxDrop: onPath ? 3 : 2 },
): Vec3 | null {
  const flat = Math.hypot(step.x, step.z);
  const stride = step.scaled(Math.min(1, 1.25 / Math.max(0.01, flat)));
  if (step.y > 0 && step.y <= 1.25) stride.y = step.y;
  const end = here.plus(stride);
  const obstacle = stepObstacle(bot, here, end, limits);
  if (!obstacle) return step;
  if (obstacle !== "collision") return null;
  if (!onPath || Math.abs(step.y) <= 0.35 || flat < 0.05) return null;
  if (step.y < 0) {
    const next = stride.scaled(Math.min(1, 0.12 / stride.norm()));
    return hasClearance(bot, here, here.plus(next), limits.mayOpen) ? next : null;
  }
  const radius = (bot.entity.width || 0.6) / 2;
  const approach = new Vec3(step.x, 0, step.z).scaled(Math.min(1, radius / flat));
  const edge = here.plus(approach);
  return !stepObstacle(bot, here, edge, limits) && !stepObstacle(bot, edge, end, limits)
    ? approach
    : null;
}

/** A route can leave a low beam horizontally before rising. Revalidation must
 * accept the same approach as the actuator, including fractional landings. */
export function canTraverseEdge(bot: Bot, from: Vec3, to: Vec3, limits: StepLimits = {}) {
  const blocked = stepObstacle(bot, from, to, limits);
  if (!blocked) return true;
  if (blocked !== "collision" || to.y <= from.y || Math.abs(to.y - from.y) <= 0.35) return false;
  if (Math.hypot(to.x - from.x, to.z - from.z) > 1.5) return false;
  return !!resolveStride(bot, from, to.minus(from), true, limits);
}

/** A voxel route starts at the top of a solid cell even when our feet still
 * occupy its lower tread. Find a supported step before turning into the next cell. */
function approachUpperTread(bot: Bot, here: Vec3, next: Vec3, limits: StepLimits) {
  const climb = next.y - here.y;
  if (!bot.entity.onGround || climb <= 0) return;
  const cell = here.floored();
  const foot = bot.blockAt(cell);
  if (!foot || HAZARD_BLOCK_NAMES.has(foot.name)) return;
  const shapes = collisionBoxes(foot);
  if (shapes.length < 2) return;
  // Even a half-step needs a separate approach when turning past a projecting corner.
  if (climb <= 0.6 && canTraverseEdge(bot, here, next, limits)) return;
  const candidates: Vec3[] = [];
  for (const shape of shapes) {
    const [x0, , z0, x1, h, z1] = shape as [number, number, number, number, number, number];
    const rise = cell.y + h - here.y;
    if (rise <= 0.001 || rise > 0.6) continue;
    const tread = cell.offset((x0 + x1 + 1) / 4, h, (z0 + z1 + 1) / 4);
    if (canTraverseEdge(bot, here, tread, limits) && canTraverseEdge(bot, tread, next, limits)) {
      candidates.push(tread);
    }
  }
  return candidates.sort((a, b) => a.distanceTo(next) - b.distanceTo(next))[0];
}

/** A voxel node describes a whole cell. A turn that clips the inside corner from
 * the actual feet can still be reached by crossing the same cell in two clear legs. */
export function routeDeparture(bot: Bot, from: Vec3, to: Vec3, limits: StepLimits) {
  if (from.equals(bot.entity.position)) {
    const tread = approachUpperTread(bot, from, to, limits);
    if (tread) return tread;
  }
  if (canTraverseEdge(bot, from, to, limits)) return from;
  const center = new Vec3(Math.floor(from.x) + 0.5, from.y, Math.floor(from.z) + 0.5);
  if (center.distanceTo(from) < 0.05) return null;
  return canTraverseEdge(bot, from, center, limits) && canTraverseEdge(bot, center, to, limits)
    ? center
    : null;
}
