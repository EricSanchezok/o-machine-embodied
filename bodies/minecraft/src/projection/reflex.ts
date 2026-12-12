import type { readBodyVolume, readBreathing } from "../observation/read/self.js";
import type { ObservationStore } from "../observation/record/store.js";

type Volume = ReturnType<typeof readBodyVolume>;
type Breathing = ReturnType<typeof readBreathing>;
type BodyEvidence = Pick<ObservationStore, "previousAir" | "air" | "lastMotion">;
type Clearance = "clear" | "blocked" | "unknown";

function verticalClearance(volume: Volume, breathing: Breathing): Clearance {
  const { eye, surface } = breathing;
  if (!volume || typeof surface !== "number") return "unknown";
  if (surface <= eye.y || surface - eye.y > 1) return "blocked";
  const { x, y, z, height, radius, cells } = volume;
  // On leaving the water a swimmer can return to standing posture.
  const top = y + Math.max(height, 1.8) + (surface - eye.y);
  let exitKnown = false;
  for (const cell of cells) {
    if (cell.y >= top) continue;
    if (!cell.name || !cell.shapes) return "unknown";
    if (cell.x === Math.floor(x) && cell.z === Math.floor(z) && cell.y === Math.floor(eye.y) + 1) {
      if (!["air", "cave_air", "void_air"].includes(cell.name) || cell.waterlogged)
        return "blocked";
      exitKnown = true;
    }
    if (["lava", "fire", "soul_fire", "powder_snow"].includes(cell.name)) return "blocked";
    for (const shape of cell.shapes) {
      if (shape.length !== 6 || !shape.every(Number.isFinite)) return "unknown";
      if (
        cell.x + shape[0]! < x + radius &&
        cell.x + shape[3]! > x - radius &&
        cell.z + shape[2]! < z + radius &&
        cell.z + shape[5]! > z - radius &&
        cell.y + shape[1]! < top &&
        cell.y + shape[4]! > y
      )
        return "blocked";
    }
  }
  return exitKnown ? "clear" : "unknown";
}

/** Derive local physical evidence. No polling, control or task selection. */
export function projectReflexInput(
  breathing: Breathing,
  volume: Volume,
  evidence: BodyEvidence,
  nowMs: number,
) {
  const { air, previousAir, lastMotion } = evidence;
  return {
    submerged: breathing.isSubmerged,
    airTicks: breathing.airTicks,
    airAgeMs: air && previousAir ? nowMs - previousAir.observedAtMs : null,
    fallingAir:
      !!air &&
      !!previousAir &&
      air.revision > previousAir.revision &&
      air.observedAtMs >= previousAir.observedAtMs &&
      air.ticks < previousAir.ticks,
    rising: !!lastMotion?.rising && nowMs - lastMotion.observedAtMs < 250,
    clearance: verticalClearance(volume, breathing),
  };
}
