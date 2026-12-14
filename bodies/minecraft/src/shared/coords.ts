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

/**
 * Computes 8-way Minecraft compass bearing (`N|NE|E|SE|S|SW|W|NW`, where `-Z = N`, `+Z = S`,
 * `+X = E`, `-X = W`) and rounded vertical elevation delta `dy` relative to `from`.
 */
export function describeRelativeOffset(
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
): { bearing: string | null; dy: number } {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  return {
    bearing: Math.hypot(dx, dz) < 0.5 ? null : getCompassDirectionFromDelta(dx, dz),
    dy: Math.round(to.y - from.y),
  };
}
