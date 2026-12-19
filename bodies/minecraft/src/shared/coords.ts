import type { Vec3 } from "vec3";

type Position = Pick<Vec3, "x" | "y" | "z">;

/** A directive's radius is measured from the same resolved point on all three axes. */
export function measureDestination(
  params: Record<string, unknown>,
  view: {
    position: Position;
    resolvedDestination?: { pos: Position };
    controls?: { grounded: boolean };
    hazards?: readonly string[];
    isFlying?: boolean;
  },
) {
  const radius = (params.until as { distance?: number } | undefined)?.distance;
  if (!params.destination || typeof radius !== "number" || !Number.isFinite(radius)) return;
  const goal = view.resolvedDestination?.pos ?? (params.destination as Position);
  const distance = distanceBetween(view.position, goal);
  const stable = view.controls?.grounded !== false || view.isFlying || view.hazards?.includes("in_water");
  return { goal, radius, distance, reached: Boolean(stable && distance <= radius) };
}

export function distanceBetween(a: Position, b: Position): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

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
