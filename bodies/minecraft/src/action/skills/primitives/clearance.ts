import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isHandOpenableDoorLike } from "../../../knowledge/blocks.js";
import { getBlockProperties, getBlockShapes } from "../../../shared/mineflayer_ext.js";

type Point = Pick<Vec3, "x" | "y" | "z">;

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

/** The pathfinder handles jump/drop support. Check the swept body above the higher tread. */
export function hasClearance(bot: Bot, from: Point, to: Point, mayOpen = false): boolean {
  const radius = (bot.entity?.width || 0.6) / 2 - 1e-5;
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
          const block = bot.blockAt(new Vec3(x, y, z));
          if (!block) return false;
          const shapes = getBlockShapes(block);
          if (!shapes?.length) continue;
          if (mayOpen && isHandOpenableDoorLike(block.name) && !getBlockProperties(block).open)
            continue;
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
              if (base === feet && y + bottom <= feet && y + high <= feet + 0.6 &&
                  left === 0 && right === 1 && near === 0 && far === 1 && high < 1) {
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

/** Validate one movement tick along an existing route. At a ceiling boundary,
 * move out from under the beam before jumping or off the high tread before falling. */
export function resolveStride(bot: Bot, here: Vec3, step: Vec3, onPath: boolean): Vec3 | null {
  const flat = Math.hypot(step.x, step.z);
  const stride = step.scaled(Math.min(1, 1.25 / Math.max(0.01, flat)));
  if (step.y > 0 && step.y <= 1.25) stride.y = step.y;
  const end = here.plus(stride);
  if (hasClearance(bot, here, end)) return step;
  if (!onPath || Math.abs(step.y) <= 0.35 || flat < 0.05) return null;
  if (step.y < 0) {
    const next = stride.scaled(Math.min(1, 0.12 / stride.norm()));
    return hasClearance(bot, here, here.plus(next)) ? next : null;
  }
  const radius = (bot.entity.width || 0.6) / 2;
  const approach = new Vec3(step.x, 0, step.z).scaled(Math.min(1, radius / flat));
  const edge = here.plus(approach);
  return hasClearance(bot, here, edge) && hasClearance(bot, edge, end) ? approach : null;
}
