import type { Bot } from "mineflayer";
import type { Shape } from "prismarine-block";
import type { Vec3 } from "vec3";

// Java horizontal offset limits for blocks with a nonempty collision shape.
// Source: Minecraft Java 1.21.4 block offsets and position seed, verified
// against Paper build 232 with BlockData.getCollisionShape(Location).
// https://mappings.dev/1.21.4/net/minecraft/world/level/block/state/BlockBehaviour.html
// https://mappings.dev/1.21.4/net/minecraft/util/Mth.html
const horizontalLimits = new Map([
  ["bamboo", 0.25],
  ["pointed_dripstone", 0.125],
]);

/** Prismarine's registry stores boxes sampled at (0, 0), where both Java
 * offsets are at their negative limits. Never modify shared registry arrays. */
export function positionedShapes(name: string, shapes: Shape[], cell: Pick<Vec3, "x" | "z">): Shape[] {
  const limit = horizontalLimits.get(name);
  if (!limit || shapes.length !== 1) return shapes;
  const [x0, y0, z0, x1, y1, z1] = shapes[0]!;
  const originCenter = 0.5 - limit;
  if ((x0 + x1) / 2 !== originCenter || (z0 + z1) / 2 !== originCenter) return shapes;

  // Java's horizontal block model offset uses bits 16–19 and 24–27 of
  // the position seed. Only its low 32 bits matter, even near the world edge.
  const column = Math.imul(cell.x, 3_129_871) ^ Math.imul(cell.z, 116_129_781);
  const seed = Math.imul(column, Math.imul(column, 42_317_861) + 11);
  const shift = (bits: number) => {
    const offset = (Math.fround((bits & 15) / 15) - 0.5) * 0.5;
    return Math.max(-limit, Math.min(limit, offset)) + limit;
  };
  const dx = shift(seed >>> 16);
  const dz = shift(seed >>> 24);
  if (!dx && !dz) return shapes;
  return [[x0 + dx, y0, z0 + dz, x1 + dx, y1, z1 + dz]];
}

/** Physics, route planning and observation all use the same live block read.
 * Mineflayer's plugin loader installs this once per connection. */
export function installPositionedCollisions(bot: Bot): void {
  const read = bot.blockAt.bind(bot);
  bot.blockAt = (point, extraInfos) => {
    const block = read(point, extraInfos);
    if (block) {
      const shapes = positionedShapes(block.name, block.shapes, block.position);
      if (shapes !== block.shapes) block.shapes = shapes;
    }
    return block;
  };
}
