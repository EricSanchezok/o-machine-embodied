import type { Vec3 } from "vec3";

/** Canonical integer block-cell map key (`"x,y,z"`), shared across world records and action sets. */
export function formatBlockKey(position: Pick<Vec3, "x" | "y" | "z">): string {
  return `${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`;
}

export const COMPASS_DIRECTIONS: ReadonlyArray<{ name: string; dx: number; dz: number }> = [
  { name: "N", dx: 0, dz: -1 },
  { name: "NE", dx: 0.707, dz: -0.707 },
  { name: "E", dx: 1, dz: 0 },
  { name: "SE", dx: 0.707, dz: 0.707 },
  { name: "S", dx: 0, dz: 1 },
  { name: "SW", dx: -0.707, dz: 0.707 },
  { name: "W", dx: -1, dz: 0 },
  { name: "NW", dx: -0.707, dz: -0.707 },
];

export function getCompassDirectionFromDelta(deltaX: number, deltaZ: number): string {
  const angleRadians = Math.atan2(deltaX, -deltaZ);
  const degrees = ((angleRadians * 180) / Math.PI + 360) % 360;
  const directionIndex = Math.round(degrees / 45) % 8;
  return COMPASS_DIRECTIONS[directionIndex]!.name;
}
