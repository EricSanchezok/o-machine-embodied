import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { firstObstruction, readLookCandidates } from "./sight.js";
import type { ObservationStore } from "../record/store.js";
import type { EyeView } from "../record/visual_memory.js";
import { segmentEntry } from "./spatial.js";
import { eyeHeight } from "./self.js";
import { isStandableCell } from "./terrain_graph.js";

type Point = Pick<Vec3, "x" | "y" | "z">;
export const vector = (p: Point) => new Vec3(p.x, p.y, p.z);

type Orientation = Pick<EyeView, "yaw" | "pitch">;

// Mineflayer yaw increases to the left. Report the shortest relative change
// in the image's frame of reference, independent of the yaw wrap.
export function relativeOrientation(first: Orientation, next: Orientation) {
  const yaw = first.yaw - next.yaw;
  return {
    right_degrees: Math.round((Math.atan2(Math.sin(yaw), Math.cos(yaw)) * 180) / Math.PI),
    up_degrees: Math.round(((next.pitch - first.pitch) * 180) / Math.PI),
  };
}

function basis(view: EyeView) {
  const { yaw, pitch, verticalFov } = view;
  const sy = Math.sin(yaw),
    cy = Math.cos(yaw),
    sp = Math.sin(pitch),
    cp = Math.cos(pitch);
  return {
    forward: new Vec3(-sy * cp, sp, -cy * cp),
    right: new Vec3(cy, 0, -sy),
    up: new Vec3(sy * sp, cp, cy * sp),
    scale: Math.tan((verticalFov * Math.PI) / 360),
  };
}

/** Screen coordinates are relative to the delivered crop, measured from the upper left. */
export function viewRay(view: EyeView, u: number, v: number) {
  const { forward, right, up, scale } = basis(view);
  const [x, y, r, b] = view.region;
  return forward
    .plus(right.scaled((2 * (x + u * (r - x)) - 1) * view.aspect * scale))
    .plus(up.scaled((1 - 2 * (y + v * (b - y))) * scale))
    .normalize();
}

export function screenPoint(view: EyeView, target: Vec3) {
  const { forward, right, up, scale } = basis(view);
  const delta = target.minus(vector(view.eyePos)),
    depth = delta.dot(forward);
  if (depth <= 0) return null;
  const [x, y, r, b] = view.region;
  const u = ((1 + delta.dot(right) / (depth * scale * view.aspect)) / 2 - x) / (r - x);
  const v = ((1 - delta.dot(up) / (depth * scale)) / 2 - y) / (b - y);
  return u >= 0 && u <= 1 && v >= 0 && v <= 1 ? [u, v] : null;
}

/** Compare entity bounds with the first physical surface on the same ray.
 * Stop at unknown terrain. This is geometric evidence, not a promise of interactability. */
export function traceSight(bot: Bot, start: Vec3, end: Vec3, includeEntities = true) {
  type Hit = { t: number; cell: Vec3; name: string; entity?: number; unknown?: boolean };
  const delta = end.minus(start);
  let nearest: Hit | undefined;
  if (includeEntities) {
    for (const e of Object.values(bot.entities ?? {})) {
      if (!e || e === bot.entity || !e.position || !e.width || !e.height || e.isValid === false) continue;
      const radius = e.width / 2;
      const t = segmentEntry(
        start,
        end,
        e.position.offset(-radius, 0, -radius),
        e.position.offset(radius, e.height, radius),
      );
      if (t !== null && t > 0 && t < (nearest?.t ?? Infinity)) {
        nearest = { t, name: e.name ?? "entity", entity: e.id, cell: e.position.floored() };
      }
    }
  }
  const block = firstObstruction(bot, start, nearest ? start.plus(delta.scaled(nearest.t)) : end, false);
  if (block.unknown_at) return { t: 0, name: "unknown", unknown: true, cell: block.unknown_at } as Hit;
  const collision = block.first_collision;
  if (collision) {
    const cell = collision.pos;
    for (const [a, b, c, x, y, z] of bot.blockAt(cell)?.shapes ?? []) {
      const t = segmentEntry(start, end, cell.offset(a, b, c), cell.offset(x, y, z));
      if (t !== null && t < (nearest?.t ?? Infinity)) nearest = { t, cell, name: collision.name };
    }
  }
  return nearest;
}

export function inspectRay(bot: Bot, store: ObservationStore, view: EyeView, point: [number, number]) {
  const origin = vector(view.eyePos),
    ray = viewRay(view, ...point);
  const range = 32;
  const hit = traceSight(bot, origin, origin.plus(ray.scaled(range)));
  if (!hit || hit.unknown) return { status: hit ? "unloaded" : "no_hit", point, range };
  const pos = origin.plus(ray.scaled(range * hit.t));
  return {
    status: "geometry",
    point,
    pos,
    cell: hit.cell,
    name: hit.name,
    distance: range * hit.t,
    entity_id: hit.entity,
    ref:
      hit.entity != null
        ? store.entityRef(hit.entity, bot.entities[hit.entity]?.uuid)
        : store.blockRef(hit.cell),
  };
}

/** Compare a visible player's current gaze with our own projection. The
 * candidates are observations, not a claim about the player's intent. */
export function sharedGaze(bot: Bot, store: ObservationStore, view: EyeView, username: string) {
  const player = bot.players?.[username]?.entity;
  if (!player?.position || player.isValid === false) return { status: "unavailable" };
  const head = player.position.offset(0, player.height * 0.9, 0);
  const eye = vector(view.eyePos);
  const point = screenPoint(view, head);
  if (
    !point ||
    eye.distanceTo(head) > 32 ||
    firstObstruction(bot, eye, head, false).collision_blocked !== false
  )
    return { status: "outside_sight" };
  const candidates = readLookCandidates(bot, store, head, player.yaw, player.pitch, {
    excludeEntityId: player.id,
    limit: 3,
  }).map(({ ref, kind, pos }) => {
    const center = kind === "block" ? vector(pos).offset(0.5, 0.5, 0.5) : vector(pos);
    const hit = firstObstruction(bot, eye, center, true);
    return { ref, kind, pos, in_picture: hit.collision_blocked === false ? screenPoint(view, center) : null };
  });
  return { status: "estimated", head: point, candidates };
}

export function inspectTarget(bot: Bot, view: EyeView, target: Vec3) {
  const eye = vector(view.eyePos);
  if (eye.distanceTo(target) > 32) return { status: "outside_sample" };
  const point = screenPoint(view, target);
  const hit = traceSight(bot, eye, target);
  const cell = target.floored();
  const blocked = hit && !hit.cell.equals(cell);
  const status = !point ? "outside_view" : hit?.unknown ? "unloaded" : blocked ? "obstructed" : "in_view";
  const alternatives: Vec3[] = [];
  const here = bot.entity.position.floored();
  const height = eyeHeight(bot);
  if (blocked || !point) {
    // Report a small set of sight lines. Movement still validates the path at execution.
    for (const radius of [1, 2, 3]) {
      for (let i = 0; i < 8 && alternatives.length < 3; i++) {
        const angle = (i * Math.PI) / 4;
        const next = here.offset(
          Math.round(Math.cos(angle) * radius),
          0,
          Math.round(Math.sin(angle) * radius),
        );
        if (!isStandableCell(bot, next, { allowFluidOrClimbable: false })) continue;
        const stand = next.offset(0.5, 0, 0.5);
        const test = traceSight(bot, stand.offset(0, height, 0), target);
        if (!test || (!test.unknown && test.cell.equals(cell))) alternatives.push(stand);
      }
    }
  }
  return {
    status,
    point,
    target,
    first_obstruction: blocked ? hit.cell : undefined,
    possible_standing_points: alternatives,
  };
}
