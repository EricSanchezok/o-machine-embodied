/**
 * Observation View (`observation/view/blueprint_interior_preview.ts`) — Pure-TypeScript
 * architectural interior review sheet renderer (960x640 PNG).
 *
 * Layout:
 *   - Left (480x616):  3D Isometric SW Cutaway (clipped at `cutawayY` so roofs/ceilings are sliced
 *                      open, revealing interior rooms, walls, stairs, doors, furniture, lighting)
 *   - Right (480x616): 2x2 multi-floor 2D interior floorplan slices (auto-detected walkable floors
 *                      or explicit `floorYs`) highlighting doors (D), beds (B), chests (C),
 *                      workstations/furnaces (F), lighting (*), stairs (/), and low headroom (!).
 *   - Bottom bar:      Legend strip.
 *
 * Boundary: Imports ONLY `knowledge/` and `observation/view/blueprint_canvas.ts`.
 */

import { isAirBlock } from "../../knowledge/blocks.js";
import {
  blockColor,
  Canvas,
  computeVoxelBounds,
  drawIsoPanel,
  encodePngRgba,
  selectSolidVoxels,
  shade,
  type PreviewBlueprintInput,
  type PreviewVoxel,
} from "./blueprint_canvas.js";

export interface InteriorPreviewOptions {
  /** Relative Y ceiling for the 3D cutaway (voxels with `dy > cutawayY` are clipped). */
  cutawayY?: number;
  /** Explicit relative floor Y levels (standing-foot Y) for the 2D floorplan tiles (max 4). */
  floorYs?: readonly number[];
}

interface FloorFeature {
  glyph: string;
  rgb: readonly [number, number, number];
}

function classifyInteriorFeature(block: string): FloorFeature | null {
  if (block.endsWith("_door") || block.endsWith("_gate")) {
    return { glyph: "D", rgb: [56, 189, 248] };
  }
  if (block.endsWith("_bed")) {
    return { glyph: "B", rgb: [248, 113, 113] };
  }
  if (block.includes("chest") || block === "barrel" || block.includes("shulker_box")) {
    return { glyph: "C", rgb: [251, 191, 36] };
  }
  if (
    block.includes("furnace") ||
    block === "smoker" ||
    block === "crafting_table" ||
    block === "anvil" ||
    block === "enchanting_table" ||
    block === "brewing_stand" ||
    block === "smithing_table" ||
    block === "stonecutter"
  ) {
    return { glyph: "F", rgb: [251, 146, 60] };
  }
  if (
    block.includes("torch") ||
    block.includes("lantern") ||
    block === "glowstone" ||
    block === "shroomlight" ||
    block === "sea_lantern" ||
    block.includes("campfire") ||
    block.includes("froglight") ||
    block === "end_rod"
  ) {
    return { glyph: "*", rgb: [254, 240, 138] };
  }
  if (block.includes("stairs") || block === "ladder" || block === "scaffolding") {
    return { glyph: "/", rgb: [129, 140, 248] };
  }
  return null;
}

function isWalkThroughBlock(block: string | undefined): boolean {
  if (!block || isAirBlock(block)) return true;
  return (
    block.includes("torch") ||
    block.endsWith("_carpet") ||
    block.endsWith("_pressure_plate") ||
    block.endsWith("_sign") ||
    block.endsWith("_button") ||
    block.endsWith("_banner") ||
    block.endsWith("_door") ||
    block === "ladder" ||
    block === "scaffolding" ||
    block === "rail" ||
    block.endsWith("_rail")
  );
}

/**
 * Auto-detects up to 4 candidate walkable standing-foot `dy` levels from the voxel set by scoring
 * how many columns have solid support at `dy - 1` and open air/walkthrough at `dy` and `dy + 1`.
 */
export function detectInteriorFloorYs(
  voxels: readonly PreviewVoxel[],
  minY: number,
  maxY: number,
): number[] {
  const byCoord = new Map<string, string>();
  const cols = new Set<string>();
  for (const v of voxels) {
    byCoord.set(`${v.dx},${v.dy},${v.dz}`, v.block);
    cols.add(`${v.dx},${v.dz}`);
  }

  const scores: Array<{ y: number; walkable: number }> = [];
  for (let y = minY + 1; y <= maxY; y++) {
    let walkable = 0;
    for (const col of cols) {
      const [dxStr, dzStr] = col.split(",");
      const dx = Number(dxStr);
      const dz = Number(dzStr);
      const under = byCoord.get(`${dx},${y - 1},${dz}`);
      if (!under || isAirBlock(under) || under.includes("stairs")) continue;
      const feet = byCoord.get(`${dx},${y},${dz}`);
      const head = byCoord.get(`${dx},${y + 1},${dz}`);
      if (isWalkThroughBlock(feet) && isWalkThroughBlock(head)) {
        walkable++;
      }
    }
    if (walkable >= 2) {
      scores.push({ y, walkable });
    }
  }

  // Pick distinct floor stories spaced at least 3 blocks apart vertically, prioritizing broadest floors.
  scores.sort((a, b) => b.walkable - a.walkable || a.y - b.y);
  const picked: number[] = [];
  for (const candidate of scores) {
    if (picked.every((existing) => Math.abs(existing - candidate.y) >= 3)) {
      picked.push(candidate.y);
      if (picked.length >= 4) break;
    }
  }
  picked.sort((a, b) => a - b);
  if (picked.length > 0) return picked;

  // Fallback for compact or open structures: evenly spaced horizontal slices.
  const span = maxY - minY + 1;
  const fallback = [minY + Math.min(1, span - 1)];
  if (span >= 4) fallback.push(minY + Math.floor(span / 2));
  return fallback;
}

/**
 * Renders a 960x640 interior review PNG containing a 3D SW cutaway on the left and up to four 2D
 * floorplan slices on the right.
 */
export function renderBlueprintInteriorPng(
  plan: PreviewBlueprintInput,
  options: InteriorPreviewOptions = {},
): {
  png: Buffer;
  width: number;
  height: number;
  cutawayY: number;
  floorYs: number[];
} {
  const W = 960;
  const H = 640;
  const legendH = 24;
  const bodyH = H - legendH;
  const midX = 480;

  const canvas = new Canvas(W, H);
  canvas.fillRect(0, 0, W, H, 16, 22, 35, 255);

  const solid = selectSolidVoxels(plan.voxels);
  const fullBounds = computeVoxelBounds(solid);
  const { minX, minY, minZ, maxX, maxY, maxZ, sizeX, sizeY, sizeZ } = fullBounds;

  const detectedFloors = detectInteriorFloorYs(plan.voxels, minY, maxY);
  const floorYs = (
    options.floorYs && options.floorYs.length > 0
      ? [...new Set(options.floorYs.map((y) => Math.trunc(y)))].sort((a, b) => a - b)
      : detectedFloors
  ).slice(0, 4);

  const defaultCutawayY =
    floorYs.length > 0
      ? Math.min(maxY - 1, Math.max(minY + 1, floorYs[0]! + 2))
      : minY + Math.max(1, Math.floor(sizeY * 0.62) - 1);
  const cutawayY =
    typeof options.cutawayY === "number" && Number.isFinite(options.cutawayY)
      ? Math.trunc(options.cutawayY)
      : defaultCutawayY;

  const cutawayVoxels = solid.filter((v) => v.dy <= cutawayY);
  const isoVoxels = cutawayVoxels.length > 0 ? cutawayVoxels : solid;
  const isoBounds = computeVoxelBounds(isoVoxels);

  // Panel dividers & legend bar.
  canvas.fillRect(midX - 1, 0, 2, bodyH, 45, 58, 82, 255);
  canvas.fillRect(0, bodyH - 1, W, 2, 45, 58, 82, 255);
  canvas.fillRect(0, bodyH + 1, W, legendH - 1, 11, 16, 28, 255);

  drawIsoPanel(canvas, isoVoxels, isoBounds, {
    px: 0,
    py: 0,
    pw: midX,
    ph: bodyH,
    rotate180: false,
    title: `3D CUTAWAY Y<=${cutawayY} - ${plan.name.slice(0, 16)} R${plan.revision}`,
  });

  const byCoord = new Map<string, string>();
  for (const v of plan.voxels) {
    byCoord.set(`${v.dx},${v.dy},${v.dz}`, v.block);
  }

  // Render 1..4 2D floorplan tiles on the right half.
  const tileCols = floorYs.length <= 1 ? 1 : 2;
  const tileRows = floorYs.length <= 2 ? 1 : 2;
  const tileW = Math.floor((W - midX) / tileCols);
  const tileH = Math.floor(bodyH / tileRows);

  if (tileCols === 2) {
    canvas.fillRect(midX + tileW - 1, 0, 2, bodyH, 38, 49, 70, 255);
  }
  if (tileRows === 2) {
    canvas.fillRect(midX, tileH - 1, W - midX, 2, 38, 49, 70, 255);
  }

  for (let i = 0; i < floorYs.length; i++) {
    const fy = floorYs[i]!;
    const col = i % tileCols;
    const row = Math.floor(i / tileCols);
    const px = midX + col * tileW;
    const py = row * tileH;
    const headerH = 24;
    const cell = Math.max(
      3,
      Math.min(
        22,
        Math.floor(Math.min((tileW - 22) / Math.max(1, sizeX), (tileH - headerH - 16) / Math.max(1, sizeZ))),
      ),
    );
    const ox = px + Math.floor((tileW - sizeX * cell) / 2);
    const oy = py + headerH + Math.floor((tileH - headerH - sizeZ * cell) / 2);

    for (let dz = minZ; dz <= maxZ; dz++) {
      for (let dx = minX; dx <= maxX; dx++) {
        const sx = ox + (dx - minX) * cell;
        const sy = oy + (dz - minZ) * cell;
        const under = byCoord.get(`${dx},${fy - 1},${dz}`);
        const feet = byCoord.get(`${dx},${fy},${dz}`);
        const head = byCoord.get(`${dx},${fy + 1},${dz}`);

        // Base floor shading when solid underfoot.
        if (under && !isAirBlock(under)) {
          const [r, g, b] = blockColor(under);
          canvas.fillRect(sx, sy, cell, cell, shade(r, 0.42), shade(g, 0.42), shade(b, 0.42), 255);
        } else {
          canvas.fillRect(sx, sy, cell, cell, 22, 30, 46, 255);
        }

        const featFeet = feet ? classifyInteriorFeature(feet) : null;
        const featHead = head ? classifyInteriorFeature(head) : null;
        const feature = featFeet ?? featHead;

        if (feature) {
          const [fr, fg, fb] = feature.rgb;
          canvas.fillRect(sx, sy, cell, cell, shade(fr, 0.38), shade(fg, 0.38), shade(fb, 0.38), 255);
          if (cell >= 7) {
            canvas.drawText(
              sx + Math.max(1, Math.floor((cell - 5) / 2)),
              sy + Math.max(1, Math.floor((cell - 7) / 2)),
              feature.glyph,
              fr,
              fg,
              fb,
              1,
            );
          } else {
            canvas.fillRect(sx + 1, sy + 1, Math.max(1, cell - 2), Math.max(1, cell - 2), fr, fg, fb, 255);
          }
        } else if (feet && !isAirBlock(feet)) {
          const [r, g, b, a] = blockColor(feet);
          canvas.fillRect(sx, sy, cell, cell, r, g, b, a);
        } else if (head && !isAirBlock(head)) {
          // Low headroom obstacle at eye height (y+1) above an open foot cell.
          const [r, g, b] = blockColor(head);
          canvas.fillRect(sx, sy, cell, cell, shade(r, 0.72), shade(g, 0.72), shade(b, 0.72), 185);
          if (cell >= 6) {
            canvas.drawLine(sx, sy, sx + cell - 1, sy + cell - 1, 248, 113, 113, 210);
          }
        }

        if (cell >= 8) {
          canvas.drawLine(sx, sy, sx + cell - 1, sy, 32, 42, 62, 70);
          canvas.drawLine(sx, sy, sx, sy + cell - 1, 32, 42, 62, 70);
        }
      }
    }

    if (0 >= minX && 0 <= maxX && 0 >= minZ && 0 <= maxZ) {
      const mx = ox + (0 - minX) * cell + Math.floor(cell / 2);
      const mz = oy + (0 - minZ) * cell + Math.floor(cell / 2);
      canvas.drawLine(mx - 3, mz, mx + 3, mz, 248, 113, 113, 255);
      canvas.drawLine(mx, mz - 3, mx, mz + 3, 248, 113, 113, 255);
    }

    const label = `FLOOR ${i + 1} (DY=${fy >= 0 ? `+${fy}` : fy})`;
    canvas.fillRect(px + 8, py + 4, Math.min(tileW - 16, label.length * 6 + 12), 16, 12, 18, 30, 220);
    canvas.drawText(px + 14, py + 8, label, 186, 230, 253, 1);
  }

  canvas.drawText(
    14,
    bodyH + 9,
    "INTERIOR LEGEND: D=DOOR  B=BED  C=CHEST  F=FURNACE/STATION  *=LIGHT  /=STAIR  RED-SLASH=LOW HEADROOM  (N UP)",
    148,
    163,
    184,
    1,
  );

  return {
    png: encodePngRgba(W, H, canvas.data),
    width: W,
    height: H,
    cutawayY,
    floorYs,
  };
}
