import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { eyeHeight } from "./self.js";
import { segmentEntry } from "./spatial.js";

/** Walk the voxels crossed by the segment. Treat an unknown prefix as an unknown first hit. */
function firstObstruction(bot: Bot, eye: Vec3, target: Vec3, excludeTarget: boolean) {
  const cell = eye.floored();
  const last = target.floored();
  const direction = target.minus(eye);
  const axes = ["x", "y", "z"] as const;
  const steps = axes.map((axis) => Math.sign(direction[axis]));
  const stride = axes.map((axis) => 1 / Math.abs(direction[axis]));
  const next = axes.map((axis, i) =>
    steps[i] === 0
      ? Infinity
      : (cell[axis] + (steps[i]! > 0 ? 1 : 0) - eye[axis]) / direction[axis],
  );
  for (let i = 0; i < 1024; i++) {
    if (cell.equals(last) && excludeTarget) return { collision_blocked: false };
    const block = bot.blockAt(cell);
    if (!block?.name || !block.shapes) return { collision_blocked: null, unknown_at: cell.clone() };
    for (const [x1, y1, z1, x2, y2, z2] of block.shapes) {
      if (segmentEntry(eye, target, cell.offset(x1, y1, z1), cell.offset(x2, y2, z2)) !== null)
        return {
          collision_blocked: true,
          first_collision: { name: block.name, pos: cell.clone() },
        };
    }
    if (cell.equals(last)) return { collision_blocked: false };
    const entry = Math.min(...next);
    for (const [i, axis] of axes.entries()) {
      if (next[i] !== entry) continue;
      cell[axis] += steps[i]!;
      next[i] = entry + stride[i]!;
    }
  }
  return { collision_blocked: null, unknown_at: cell };
}

/** A square 90° geometric view and a collision ray, independent of rendered pixels and pathfinding. */
export function readSight(bot: Bot, target: Vec3, excludeTarget: boolean) {
  const { position, yaw, pitch } = bot.entity;
  const eye = position.offset(0, eyeHeight(bot), 0);
  const delta = target.minus(eye);
  const horizontal = Math.cos(pitch);
  const forward = new Vec3(
    -Math.sin(yaw) * horizontal,
    Math.sin(pitch),
    -Math.cos(yaw) * horizontal,
  );
  const right = new Vec3(Math.cos(yaw), 0, -Math.sin(yaw));
  const depth = delta.dot(forward);
  const across = delta.dot(right),
    up = delta.dot(right.cross(forward));
  return {
    eye,
    target,
    distance_m: delta.norm(),
    bearing_rad: Number.isFinite(depth) ? Math.atan2(across, depth) : null,
    elevation_rad: Number.isFinite(up) ? Math.atan2(up, Math.hypot(across, depth)) : null,
    in_square_90deg_view: Number.isFinite(depth)
      ? depth > 0 && Math.max(Math.abs(across), Math.abs(up)) <= depth
      : null,
    ...firstObstruction(bot, eye, target, excludeTarget),
  };
}
