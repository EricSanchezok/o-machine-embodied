import { isAirBlock } from "../knowledge/blocks.js";
import type { readBodyVolume, readBreathing } from "../observation/read/self.js";
import type { ObservationStore } from "../observation/record/store.js";

type Volume = ReturnType<typeof readBodyVolume>;
type Breathing = ReturnType<typeof readBreathing>;
type BodyEvidence = Pick<ObservationStore, "previousAir" | "air" | "lastMotion">;
type Clearance = "clear" | "blocked" | "unknown";

const MAX_ASCENT_WATER_DEPTH_BLOCKS = 8;
const VERTICAL_HAZARD_BLOCKS = new Set([
  "lava",
  "fire",
  "soul_fire",
  "powder_snow",
  "magma_block",
]);

function verticalClearance(volume: Volume, breathing: Breathing): Clearance {
  const { eye, surface, isSubmerged } = breathing;
  if (!volume || isSubmerged !== true || typeof surface !== "number") return "unknown";
  if (surface <= eye.y) return "blocked";
  const { x, y, z, height, radius, cells } = volume;

  const cellMap = new Map<string, (typeof cells)[number]>();
  for (const cell of cells) {
    cellMap.set(`${cell.x},${cell.y},${cell.z}`, cell);
  }

  const centerX = Math.floor(x);
  const centerZ = Math.floor(z);
  const startEyeY = Math.floor(eye.y);

  // Walk upward through the water column (up to 8 blocks) to find the first dry air exit cell.
  let exitY: number | null = null;
  for (let step = 1; step <= MAX_ASCENT_WATER_DEPTH_BLOCKS; step++) {
    const checkY = startEyeY + step;
    const centerCell = cellMap.get(`${centerX},${checkY},${centerZ}`);
    if (!centerCell || !centerCell.name || !centerCell.shapes) return "unknown";
    if (VERTICAL_HAZARD_BLOCKS.has(centerCell.name)) return "blocked";
    if (isAirBlock(centerCell.name) && !centerCell.waterlogged) {
      exitY = checkY;
      break;
    }
    if (centerCell.shapes.length > 0) {
      return "blocked";
    }
  }
  if (exitY === null) return "blocked";

  // Check swept body volume from feet up through the air exit cell (accounting for standing
  // height return upon surfacing) so ceilings, slabs, or shoulder-clipping overhangs still block.
  const top = Math.max(y + Math.max(height, 1.8), exitY + 1);
  for (const cell of cells) {
    if (cell.y >= top) continue;
    if (!cell.name || !cell.shapes) return "unknown";
    if (VERTICAL_HAZARD_BLOCKS.has(cell.name)) return "blocked";
    for (const shape of cell.shapes) {
      if (shape.length !== 6 || !shape.every(Number.isFinite)) return "unknown";
      if (
        cell.x + shape[0]! < x + radius &&
        cell.x + shape[3]! > x - radius &&
        cell.z + shape[2]! < z + radius &&
        cell.z + shape[5]! > z - radius &&
        cell.y + shape[1]! < top &&
        cell.y + shape[4]! > y
      ) {
        return "blocked";
      }
    }
  }
  return "clear";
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
    // Freshness tracks the latest received air sample, NOT the prior sample.
    airAgeMs: air ? nowMs - air.observedAtMs : null,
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
