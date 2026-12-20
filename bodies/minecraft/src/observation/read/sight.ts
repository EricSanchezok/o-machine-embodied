import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { ObservationStore } from "../record/store.js";
import { eyeHeight } from "./self.js";
import { segmentEntry } from "./spatial.js";

export interface LookCandidate {
  kind: "entity" | "block";
  name: string;
  ref: string | null;
  pos: { x: number; y: number; z: number };
  distance_m: number;
}

const axes = ["x", "y", "z"] as const;

type CollisionTrace =
  | { collision_blocked: true; first_collision: { name: string; pos: Vec3 }; unknown_at?: never }
  | { collision_blocked: null; unknown_at: Vec3; first_collision?: never }
  | { collision_blocked: false; first_collision?: never; unknown_at?: never };

/** A crossing at an edge or vertex touches cells on both sides. Inspect the
 * intermediate cells before entering the diagonal cell. Otherwise two solid
 * faces meeting at a corner can appear to have an opening between them. */
function boundaryCells(
  cell: Vec3,
  next: readonly number[],
  steps: readonly number[],
  entry: number,
) {
  const cells = [cell];
  for (const [i, axis] of axes.entries()) {
    if (next[i] !== entry) continue;
    const count = cells.length;
    for (let j = 0; j < count; j++) {
      const adjacent = cells[j]!.clone();
      adjacent[axis] += steps[i]!;
      cells.push(adjacent);
    }
  }
  return cells.slice(1, -1);
}

/** Walk the voxels crossed by the segment. Treat an unknown prefix as an unknown first hit. */
export function firstObstruction(
  bot: Bot,
  eye: Vec3,
  target: Vec3,
  excludeTarget: boolean,
): CollisionTrace {
  const cell = eye.floored();
  const last = target.floored();
  const direction = target.minus(eye);
  const steps = axes.map((axis) => Math.sign(direction[axis]));
  const stride = axes.map((axis) => 1 / Math.abs(direction[axis]));
  const next = axes.map((axis, i) =>
    cell[axis] === last[axis]
      ? Infinity
      : (cell[axis] + (steps[i]! > 0 ? 1 : 0) - eye[axis]) / direction[axis],
  );
  const obstructionAt = (cell: Vec3): CollisionTrace | undefined => {
    const block = bot.blockAt(cell);
    if (!block?.name || !block.shapes) return { collision_blocked: null, unknown_at: cell.clone() };
    for (const [x1, y1, z1, x2, y2, z2] of block.shapes) {
      if (segmentEntry(eye, target, cell.offset(x1, y1, z1), cell.offset(x2, y2, z2)) !== null)
        return {
          collision_blocked: true,
          first_collision: { name: block.name, pos: cell.clone() },
        };
    }
  };
  for (let i = 0; i < 1024; i++) {
    if (cell.equals(last) && excludeTarget) return { collision_blocked: false };
    const hit = obstructionAt(cell);
    if (hit) return hit;
    if (cell.equals(last)) return { collision_blocked: false };
    const entry = Math.min(...next);
    if (next.indexOf(entry) !== next.lastIndexOf(entry)) {
      for (const boundary of boundaryCells(cell, next, steps, entry)) {
        const side = obstructionAt(boundary);
        if (side) return side;
      }
    }
    for (const [i, axis] of axes.entries()) {
      if (next[i] !== entry) continue;
      cell[axis] += steps[i]!;
      // Freeze each axis on arrival so a tie at a corner cannot pass the target.
      next[i] = cell[axis] === last[axis] ? Infinity : entry + stride[i]!;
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

/**
 * Pure geometric ray/cone lookup of the 1–3 concrete entities or first solid block along a
 * speaker's line of sight at speech time (factual grounding for demonstrative speech).
 */
export function readLookCandidates(
  bot: Bot,
  store: ObservationStore,
  eye: Vec3,
  yaw: number,
  pitch: number,
  options: { maxDistance?: number; excludeEntityId?: number; limit?: number } = {},
): LookCandidate[] {
  if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) return [];
  const maxDistance = options.maxDistance ?? 14;
  const limit = options.limit ?? 3;
  const horizontal = Math.cos(pitch);
  const forward = new Vec3(
    -Math.sin(yaw) * horizontal,
    Math.sin(pitch),
    -Math.cos(yaw) * horizontal,
  );
  const candidates: Array<{ score: number; item: LookCandidate }> = [];

  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity?.position || entity.id === options.excludeEntityId) continue;
    const entityName = entity.username ?? entity.name;
    if (!entityName) continue;
    const center = entity.position.offset(0, (entity.height ?? 1.6) * 0.5, 0);
    const delta = center.minus(eye);
    const dist = delta.norm();
    if (dist < 0.3 || dist > maxDistance) continue;
    const alignment = delta.dot(forward) / dist;
    if (alignment < 0.94) continue; // ~19.9° half-cone
    const hit = firstObstruction(bot, eye, center, true);
    if (hit.collision_blocked !== false) continue;
    candidates.push({
      score: (1 - alignment) * 10 + dist * 0.05,
      item: {
        kind: "entity",
        name: entityName,
        ref: store.entityRef(entity.id, entity.uuid),
        pos: {
          x: Number(entity.position.x.toFixed(1)),
          y: Number(entity.position.y.toFixed(1)),
          z: Number(entity.position.z.toFixed(1)),
        },
        distance_m: Number(dist.toFixed(1)),
      },
    });
  }

  const rayEnd = eye.plus(forward.scaled(maxDistance));
  const blockHit = firstObstruction(bot, eye, rayEnd, false);
  if (blockHit.collision_blocked === true && blockHit.first_collision) {
    const { name, pos } = blockHit.first_collision;
    const dist = pos.offset(0.5, 0.5, 0.5).distanceTo(eye);
    candidates.push({
      score: 0.5 + dist * 0.05,
      item: {
        kind: "block",
        name,
        ref: store.blockRef(pos),
        pos: { x: pos.x, y: pos.y, z: pos.z },
        distance_m: Number(dist.toFixed(1)),
      },
    });
  }

  candidates.sort((a, b) => a.score - b.score);
  return candidates.slice(0, limit).map((c) => c.item);
}
