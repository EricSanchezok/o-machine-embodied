/**
 * Observation View (`observation/view/blueprint_preview.ts`) — Pure-TypeScript zero-dependency
 * 4-panel architectural exterior blueprint PNG renderer + compact ASCII plan/elevation generator.
 *
 * Renders a 960x640 architectural review sheet in < 30ms using `blueprint_canvas.ts`:
 *   - Top-Left:  3D Isometric SW view (directional sunlight + AO + translucent glass/water)
 *   - Top-Right: 3D Isometric NE opposite view (catches missing back walls/roof gaps)
 *   - Bot-Left:  South Front Orthographic Elevation with height gauge
 *   - Bot-Right: Top-Down Plan with origin marker, North arrow, and dimensions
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

export type { PreviewBlueprintInput, PreviewVoxel } from "./blueprint_canvas.js";

/**
 * Renders a 960x640 4-panel architectural blueprint review PNG (`SW ISO`, `NE ISO`, `Front Elevation`,
 * `Top Plan`) in pure TypeScript with zero browser or native image dependencies.
 */
export function renderBlueprintPreviewPng(plan: PreviewBlueprintInput, terrain: readonly PreviewVoxel[] = []): {
  png: Buffer;
  width: number;
  height: number;
} {
  const W = 960;
  const H = 640;
  const canvas = new Canvas(W, H);
  canvas.fillRect(0, 0, W, H, 18, 24, 38, 255);

  const solid = plan.voxels.filter((v) => !isAirBlock(v.block));
  const voxels = [...terrain, ...selectSolidVoxels(plan.voxels)];
  const bounds = computeVoxelBounds(voxels);
  const { minX, minY, minZ, maxX, maxZ, sizeX, sizeY, sizeZ } = bounds;

  const midX = 480;
  const midY = 360;
  canvas.fillRect(midX - 1, 0, 2, H, 45, 58, 82, 255);
  canvas.fillRect(0, midY - 1, W, 2, 45, 58, 82, 255);

  drawIsoPanel(canvas, voxels, bounds, {
    px: 0,
    py: 0,
    pw: midX,
    ph: midY,
    rotate180: false,
    title: `3D ISO SW - ${plan.name.slice(0, 18)} R${plan.revision}`,
  });
  drawIsoPanel(canvas, voxels, bounds, {
    px: midX,
    py: 0,
    pw: W - midX,
    ph: midY,
    rotate180: true,
    title: `3D ISO NE (BACK) - ${sizeX}X${sizeY}X${sizeZ} (${solid.length})`,
  });

  // Panel 3 (Bottom-Left): Front (South) Elevation (X horizontal, Y vertical, closest maxZ wins).
  {
    const px = 0;
    const py = midY;
    const pw = midX;
    const ph = H - midY;
    const cell = Math.max(2, Math.min(18, Math.floor(Math.min((pw - 36) / sizeX, (ph - 44) / sizeY))));
    const ox = px + Math.floor((pw - sizeX * cell) / 2);
    const oy = py + 28 + Math.floor((ph - 36 - sizeY * cell) / 2);
    const zBuf = new Map<string, { z: number; block: string }>();
    for (const v of voxels) {
      const k = `${v.dx - minX},${v.dy - minY}`;
      const prev = zBuf.get(k);
      if (!prev || v.dz > prev.z) zBuf.set(k, { z: v.dz, block: v.block });
    }
    for (const [k, { block }] of zBuf) {
      const [ix, iy] = k.split(",").map(Number) as [number, number];
      const [r, g, b, a] = blockColor(block);
      const sx = ox + ix * cell;
      const sy = oy + (sizeY - 1 - iy) * cell;
      canvas.fillRect(sx, sy, cell, cell, r, g, b, a);
    }
    canvas.drawText(px + 14, py + 10, `FRONT ELEVATION (SOUTH) H:${sizeY} W:${sizeX}`, 148, 163, 184, 1);
  }

  // Panel 4 (Bottom-Right): Top-Down Plan (X east, Z south, highest Y wins).
  {
    const px = midX;
    const py = midY;
    const pw = W - midX;
    const ph = H - midY;
    const cell = Math.max(2, Math.min(18, Math.floor(Math.min((pw - 36) / sizeX, (ph - 44) / sizeZ))));
    const ox = px + Math.floor((pw - sizeX * cell) / 2);
    const oy = py + 28 + Math.floor((ph - 36 - sizeZ * cell) / 2);
    const yBuf = new Map<string, { y: number; block: string }>();
    for (const v of voxels) {
      const k = `${v.dx - minX},${v.dz - minZ}`;
      const prev = yBuf.get(k);
      if (!prev || v.dy > prev.y) yBuf.set(k, { y: v.dy, block: v.block });
    }
    for (const [k, { y, block }] of yBuf) {
      const [ix, iz] = k.split(",").map(Number) as [number, number];
      const [r, g, b, a] = blockColor(block);
      const heightBoost = 0.78 + 0.32 * ((y - minY) / Math.max(1, sizeY - 1));
      canvas.fillRect(
        ox + ix * cell,
        oy + iz * cell,
        cell,
        cell,
        shade(r, heightBoost),
        shade(g, heightBoost),
        shade(b, heightBoost),
        a,
      );
    }
    if (0 >= minX && 0 <= maxX && 0 >= minZ && 0 <= maxZ) {
      const mx = ox + (0 - minX) * cell + Math.floor(cell / 2);
      const mz = oy + (0 - minZ) * cell + Math.floor(cell / 2);
      canvas.drawLine(mx - 4, mz, mx + 4, mz, 248, 113, 113, 255);
      canvas.drawLine(mx, mz - 4, mx, mz + 4, 248, 113, 113, 255);
    }
    canvas.drawText(
      px + 14,
      py + 10,
      `TOP PLAN (N UP) ${sizeX}X${sizeZ} MODE:${plan.mode ?? "build"}`,
      148,
      163,
      184,
      1,
    );
  }

  return {
    png: encodePngRgba(W, H, canvas.data),
    width: W,
    height: H,
  };
}

/**
 * Renders a compact ASCII top-down ground footprint + south elevation fallback so text-only models
 * also see exact spatial proportions and doorway layout without decoding raw voxel arrays.
 */
export function renderBlueprintAsciiSummary(plan: PreviewBlueprintInput, maxDim = 28): string {
  const solid = plan.voxels.filter((v) => !isAirBlock(v.block));
  if (solid.length === 0) return "(demolition / air-only blueprint)";

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const v of solid) {
    if (v.dx < minX) minX = v.dx;
    if (v.dy < minY) minY = v.dy;
    if (v.dz < minZ) minZ = v.dz;
    if (v.dx > maxX) maxX = v.dx;
    if (v.dy > maxY) maxY = v.dy;
    if (v.dz > maxZ) maxZ = v.dz;
  }

  const sizeX = maxX - minX + 1;
  const sizeY = maxY - minY + 1;
  const sizeZ = maxZ - minZ + 1;
  const stepX = Math.max(1, Math.ceil(sizeX / maxDim));
  const stepZ = Math.max(1, Math.ceil(sizeZ / maxDim));
  const stepY = Math.max(1, Math.ceil(sizeY / 14));

  const symbolFor = (block: string): string => {
    if (block.endsWith("_door")) return "D";
    if (block.includes("glass")) return "G";
    if (block.includes("stair")) return "/";
    if (block.includes("slab")) return "_";
    if (block.includes("torch") || block.includes("lantern")) return "*";
    if (block.includes("log") || block.includes("pillar")) return "O";
    if (block.includes("plank") || block.includes("wood")) return "=";
    if (block.includes("fence") || block.includes("bars")) return "|";
    return "#";
  };

  const frontMap = new Map<string, { z: number; ch: string }>();
  const topMap = new Map<string, { y: number; ch: string }>();
  for (const v of solid) {
    const ch = symbolFor(v.block);
    const gx = Math.floor((v.dx - minX) / stepX);
    const gy = Math.floor((v.dy - minY) / stepY);
    const gz = Math.floor((v.dz - minZ) / stepZ);
    const fk = `${gx},${gy}`;
    const prevF = frontMap.get(fk);
    if (!prevF || v.dz > prevF.z) frontMap.set(fk, { z: v.dz, ch });
    const tk = `${gx},${gz}`;
    const prevT = topMap.get(tk);
    if (!prevT || v.dy > prevT.y) topMap.set(tk, { y: v.dy, ch });
  }

  const cols = Math.ceil(sizeX / stepX);
  const rowsY = Math.ceil(sizeY / stepY);
  const rowsZ = Math.ceil(sizeZ / stepZ);

  const lines: string[] = [
    `ASCII Preview (scale x:${stepX} y:${stepY} z:${stepZ} | #=stone ==wood O=log /=stair _=slab G=glass D=door *=light):`,
    "Front Elevation (South -> North):",
  ];
  for (let gy = rowsY - 1; gy >= 0; gy--) {
    let row = "";
    for (let gx = 0; gx < cols; gx++) {
      row += frontMap.get(`${gx},${gy}`)?.ch ?? ".";
    }
    lines.push(`y+${String(minY + gy * stepY).padStart(2, " ")} | ${row}`);
  }
  lines.push("Top Plan (North up):");
  for (let gz = 0; gz < rowsZ; gz++) {
    let row = "";
    for (let gx = 0; gx < cols; gx++) {
      row += topMap.get(`${gx},${gz}`)?.ch ?? ".";
    }
    lines.push(`z+${String(minZ + gz * stepZ).padStart(2, " ")} | ${row}`);
  }
  return lines.join("\n");
}
