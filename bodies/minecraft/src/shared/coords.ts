import type { Vec3 } from "vec3";

export type Position = Pick<Vec3, "x" | "y" | "z">;

export interface DestinationReading {
  /** A nearby landing or a suggestion if the requested point has no support. */
  resolvedDestination?: { pos: Vec3; snappedFromY: number; snapDeltaY: number };
  destinationUnverified?: boolean;
  destinationGap?: string;
  destinationSeparated?: boolean;
}

export const TRAVEL_RADIUS = 1.05;
export const APPROACH_DISTANCE = 2.4;

/** Local walking has separate horizontal and vertical tolerances. */
export function inWalkingRange(horizontal: number, height: number, radius: number) {
  return horizontal <= radius && Math.abs(height) <= 1.6;
}

export function inApproachRange(origin: Position, target: Position) {
  const horizontal = Math.hypot(target.x - origin.x, target.z - origin.z);
  return inWalkingRange(horizontal, target.y - origin.y, APPROACH_DISTANCE);
}

export function destinationRadius(params: Record<string, unknown>) {
  const requested = (params.until as { distance?: number } | undefined)?.distance;
  if (requested !== undefined) return requested;
  if (params.activity !== "guard") return TRAVEL_RADIUS;
  return typeof params.radius === "number" ? params.radius : 2;
}

export interface DestinationObservation extends DestinationReading {
  position: Position;
  controls?: { grounded: boolean };
  hazards?: readonly string[];
  isFlying?: boolean;
  mobility?: {
    mounted?: unknown;
    elytra?: { flying?: boolean };
    landing?: { phase: string; supported?: boolean };
    journey?: { phase: string; settled?: boolean; passenger_position: Position };
  };
}

/** A directive's radius is measured from the same resolved point on all three axes. */
export function measureDestination(
  params: Record<string, unknown>,
  view: DestinationObservation,
) {
  const radius = destinationRadius(params);
  if (!params.destination || typeof radius !== "number" || !Number.isFinite(radius)) return;
  const goal = view.resolvedDestination?.pos ?? (params.destination as Position);
  const distance = distanceBetween(view.position, goal);
  const { mounted, journey, landing, elytra } = view.mobility ?? {};
  const flying = view.isFlying || elytra?.flying;
  const stable = mounted
    ? journey?.phase === "moving" &&
      journey.settled &&
      distanceBetween(journey.passenger_position, view.position) < 0.5
    : (view.controls?.grounded !== false || flying || view.hazards?.includes("in_water")) &&
      (!landing || (landing.phase === "stable" && (landing.supported || flying)));
  const verified = !view.destinationGap && !view.destinationUnverified && journey?.phase !== "unknown";
  return {
    goal,
    radius,
    gap: view.destinationGap,
    routeRadius: view.destinationSeparated ? Math.min(TRAVEL_RADIUS, radius) : radius,
    distance,
    verified,
    stable: Boolean(stable),
    reached: Boolean(verified && stable && !view.destinationSeparated && distance <= radius),
  };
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
