import type { Vec3 } from "vec3";
import { directionToFaceName, getBlockShapes } from "../../../shared/mineflayer_ext.js";

export interface RayBlockFaceHit {
  /** Minecraft protocol face direction (`0=-Y, 1=+Y, 2=-Z, 3=+Z, 4=-X, 5=+X`). */
  direction: number;
  faceName: "down" | "up" | "north" | "south" | "west" | "east";
  /** Normalized cursor coordinates `[0..1]` on the struck block. */
  cursor: { x: number; y: number; z: number };
}

/**
 * Exact slab-method ray-AABB intersection against a block's world bounding box(es), returning the
 * struck protocol face direction and normalized `[0..1]` cursor coordinates.
 */
export function intersectRayBlockFace(
  eyePos: Vec3,
  rayDir: Vec3,
  block: { position: Vec3; shapes?: number[][] },
): RayBlockFaceHit {
  const bx = block.position.x;
  const by = block.position.y;
  const bz = block.position.z;
  const rawShapes = getBlockShapes(block);
  const boxes: number[][] =
    rawShapes && rawShapes.length > 0 ? rawShapes : [[0, 0, 0, 1, 1, 1]];

  const dx = rayDir.x;
  const dy = rayDir.y;
  const dz = rayDir.z;
  let bestT = Number.POSITIVE_INFINITY;
  let bestDir = -1;

  for (const box of boxes) {
    if (box.length < 6) continue;
    const minX = bx + box[0]!;
    const minY = by + box[1]!;
    const minZ = bz + box[2]!;
    const maxX = bx + box[3]!;
    const maxY = by + box[4]!;
    const maxZ = bz + box[5]!;

    let tMin = 0;
    let tMax = Number.POSITIVE_INFINITY;
    let hitDir = -1;

    const testAxis = (
      origin: number,
      dir: number,
      lo: number,
      hi: number,
      loDir: number,
      hiDir: number,
    ): boolean => {
      if (Math.abs(dir) < 1e-9) {
        return origin >= lo && origin <= hi;
      }
      let t1 = (lo - origin) / dir;
      let t2 = (hi - origin) / dir;
      let enterDir = loDir;
      if (t1 > t2) {
        const tmp = t1;
        t1 = t2;
        t2 = tmp;
        enterDir = hiDir;
      }
      if (t1 > tMin) {
        tMin = t1;
        hitDir = enterDir;
      }
      if (t2 < tMax) tMax = t2;
      return tMin <= tMax;
    };

    if (
      testAxis(eyePos.x, dx, minX, maxX, 4, 5) &&
      testAxis(eyePos.y, dy, minY, maxY, 0, 1) &&
      testAxis(eyePos.z, dz, minZ, maxZ, 2, 3) &&
      tMax >= 0 &&
      tMin < bestT
    ) {
      bestT = tMin;
      bestDir = hitDir;
    }
  }

  if (bestDir >= 0 && Number.isFinite(bestT)) {
    const hitPoint = eyePos.plus(rayDir.scaled(bestT));
    return {
      direction: bestDir,
      faceName: directionToFaceName(bestDir),
      cursor: {
        x: Math.max(0, Math.min(1, hitPoint.x - bx)),
        y: Math.max(0, Math.min(1, hitPoint.y - by)),
        z: Math.max(0, Math.min(1, hitPoint.z - bz)),
      },
    };
  }

  // Fallback when ray originates inside the block or grazes a corner: choose dominant eye-offset face.
  const fromCenter = eyePos.minus(block.position.offset(0.5, 0.5, 0.5));
  const ax = Math.abs(fromCenter.x);
  const ay = Math.abs(fromCenter.y);
  const az = Math.abs(fromCenter.z);
  const direction =
    ay >= ax && ay >= az
      ? fromCenter.y >= 0
        ? 1
        : 0
      : az >= ax
        ? fromCenter.z >= 0
          ? 3
          : 2
        : fromCenter.x >= 0
          ? 5
          : 4;
  return {
    direction,
    faceName: directionToFaceName(direction),
    cursor: {
      x: direction === 4 ? 0 : direction === 5 ? 1 : 0.5,
      y: direction === 0 ? 0 : direction === 1 ? 1 : 0.5,
      z: direction === 2 ? 0 : direction === 3 ? 1 : 0.5,
    },
  };
}
