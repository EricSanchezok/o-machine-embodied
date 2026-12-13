import { Vec3 } from "vec3";

export const regionShapes = [
  "sphere",
  "point",
  "column",
  "slice",
  "box",
  "cylinder",
  "ring",
  "sector",
  "ray",
  "frustum",
  "path",
  "connected",
  "surface",
] as const;
export type RegionShape = (typeof regionShapes)[number];
export type Point = { x: number; y: number; z: number };

export function pointToVec3(point: Point): Vec3 {
  return new Vec3(point.x, point.y, point.z);
}
export interface Region {
  shape?: RegionShape;
  center?: Point;
  end?: Point;
  radius?: number;
  height?: number;
  inner_radius?: number;
  angle?: number;
  path?: Point[];
  width?: number;
}

export interface Bounds {
  min: Vec3;
  max: Vec3;
}
export interface SearchRegion extends Bounds {
  shape: RegionShape;
  origin: Vec3;
  contains: (point: Vec3) => boolean;
}

function coordinates(a: Vec3, b: Vec3, op: (v: number, w: number) => number) {
  return new Vec3(op(a.x, b.x), op(a.y, b.y), op(a.z, b.z));
}

/** Block coordinates use a half-open cuboid. A negative world coordinate floors toward -infinity. */
export function searchRegion(
  params: Region,
  origin: Vec3,
  worldMin = -64,
  worldHeight = 384,
): SearchRegion {
  const shape = params.shape ?? "sphere";
  const center = params.center ? pointToVec3(params.center) : origin.clone();
  const end = params.end ? pointToVec3(params.end) : undefined;
  const radius = params.radius ?? 16;
  const extent = Math.ceil(radius);
  const height = Math.ceil(params.height ?? radius);
  let min = center.floored().offset(-extent, -extent, -extent);
  let max = center.floored().offset(extent + 1, extent + 1, extent + 1);
  let contains = (p: Vec3) => p.distanceTo(center) <= radius;
  if (shape === "box" || shape === "slice" || shape === "surface" || shape === "connected") {
    if (end) {
      min = center.floored();
      max = end.floored();
      if (min.x >= max.x || min.y >= max.y || min.z >= max.z)
        throw new Error("Use an exclusive end greater than the minimum on each axis.");
    } else if (shape === "box") throw new Error("Supply center and exclusive end for a box.");
    else if (shape === "slice") {
      min.y = Math.floor(center.y);
      max.y = min.y + 1;
    }
    contains = () => true;
  } else if (shape === "point" || shape === "column") {
    min = center.floored();
    max = min.offset(1, 1, 1);
    if (shape === "column") {
      min.y = worldMin;
      max.y = worldMin + worldHeight;
    }
    contains = () => true;
  } else if (shape === "cylinder" || shape === "ring" || shape === "sector") {
    min.y = Math.floor(center.y) - height;
    max.y = Math.floor(center.y) + height + 1;
    const direction = end?.minus(center);
    if (shape === "sector" && (!direction || !Math.hypot(direction.x, direction.z)))
      throw new Error("Supply an end point to define the sector direction.");
    const halfAngle = ((params.angle ?? 90) * Math.PI) / 360;
    contains = (p) => {
      const dx = p.x - center.x,
        dz = p.z - center.z;
      const distance = Math.hypot(dx, dz);
      if (distance > radius || distance < (params.inner_radius ?? 0)) return false;
      if (shape !== "sector" || !direction) return true;
      return (
        dx * direction.x + dz * direction.z >=
        Math.cos(halfAngle) * distance * Math.hypot(direction.x, direction.z)
      );
    };
  } else if (shape === "frustum") {
    const direction = end?.minus(center);
    if (!direction?.norm()) throw new Error("Supply the point the camera faces as end.");
    const forward = direction.normalize();
    const right = new Vec3(forward.z, 0, -forward.x);
    if (!right.norm()) right.x = 1;
    const side = right.normalize();
    const up = side.cross(forward);
    const slope = Math.tan(((params.angle ?? 90) * Math.PI) / 360);
    contains = (p) => {
      const d = p.minus(center),
        depth = d.dot(forward);
      return (
        depth >= 0 &&
        d.norm() <= radius &&
        Math.max(Math.abs(d.dot(up)), Math.abs(d.dot(side))) <= depth * slope
      );
    };
  } else if (shape === "ray" || shape === "path") {
    if (shape === "ray" && (params.path?.length || !end))
      throw new Error("Use a single end point for a ray.");
    const points = [center, ...(params.path ?? []).map(pointToVec3)];
    if (end) points.push(end);
    if (points.length < 2) throw new Error("Supply an end or path for this spatial search.");
    const padding = shape === "ray" ? 0 : (params.width ?? 0.6) / 2;
    const bodyHeight = shape === "ray" ? 0 : (params.height ?? 1.8);
    min = points
      .reduce((a, b) => coordinates(a, b, Math.min))
      .offset(-padding, 0, -padding)
      .floored();
    max = points
      .reduce((a, b) => coordinates(a, b, Math.max))
      .offset(padding, bodyHeight, padding)
      .floored()
      .offset(1, 1, 1);
    const ends = points.slice(1);
    contains = (p) =>
      ends.some((b, i) => {
        const a = points[i]!;
        return (
          segmentEntry(
            a,
            b,
            p.offset(-padding, -bodyHeight, -padding),
            p.offset(1 + padding, 1, 1 + padding),
          ) !== null
        );
      });
  }
  return { shape, origin: center, min, max, contains };
}

/** Parametric slab intersection, clipped to the finite ray. */
export function segmentEntry(a: Vec3, b: Vec3, min: Vec3, max: Vec3) {
  let near = 0,
    far = 1;
  for (const axis of ["x", "y", "z"] as const) {
    const delta = b[axis] - a[axis];
    if (!delta) {
      if (a[axis] < min[axis] || a[axis] >= max[axis]) return null;
      continue;
    }
    const start = (min[axis] - a[axis]) / delta,
      stop = (max[axis] - a[axis]) / delta;
    near = Math.max(near, Math.min(start, stop));
    far = Math.min(far, Math.max(start, stop));
    if (near > far) return null;
  }
  return near;
}
