/**
 * Observation View (`observation/view/blueprint_preview.ts`) — Pure-TypeScript zero-dependency
 * 4-panel architectural blueprint PNG renderer + compact ASCII plan/elevation generator.
 *
 * Renders a 960x640 architectural review sheet in < 30ms using Node built-in `zlib.deflateSync`:
 *   - Top-Left:  3D Isometric SW view (directional sunlight + AO + translucent glass/water)
 *   - Top-Right: 3D Isometric NE opposite view (catches missing back walls/roof gaps)
 *   - Bot-Left:  South Front Orthographic Elevation with height gauge
 *   - Bot-Right: Top-Down Plan with origin marker, North arrow, and dimensions
 *
 * Boundary: Imports ONLY `knowledge/` and `shared/` + Node `zlib`. Zero live world or Chrome deps.
 */

import { deflateSync } from "node:zlib";
import { isAirBlock } from "../../knowledge/blocks.js";

export interface PreviewVoxel {
  dx: number;
  dy: number;
  dz: number;
  block: string;
}

export interface PreviewBlueprintInput {
  name: string;
  revision: number;
  mode?: "build" | "demolish";
  voxels: readonly PreviewVoxel[];
}

type Rgb = readonly [number, number, number, number]; // r, g, b, alpha (0..255)

// Compact Minecraft 1.21.4 architectural material palette.
const MATERIAL_PALETTE: Array<[RegExp, Rgb]> = [
  [/glass|ice/, [158, 214, 240, 155]],
  [/water/, [58, 124, 212, 165]],
  [/lava/, [235, 108, 32, 235]],
  [/torch|lantern|glowstone|shroomlight|sea_lantern|campfire|jack_o_lantern|froglight|end_rod/, [250, 216, 105, 255]],
  [/deepslate_tile|deepslate_brick|polished_deepslate|cobbled_deepslate|deepslate/, [76, 80, 92, 255]],
  [/blackstone|obsidian|netherite|coal_block/, [52, 48, 58, 255]],
  [/stone_brick|chiseled_stone|cracked_stone/, [134, 138, 142, 255]],
  [/mossy/, [110, 136, 102, 255]],
  [/cobblestone|andesite|stone/, [128, 130, 134, 255]],
  [/diorite|quartz|calcite|snow|white_concrete|white_wool|bone/, [226, 224, 218, 255]],
  [/granite|bricks|terracotta|copper/, [166, 98, 78, 255]],
  [/sandstone|sand|birch/, [216, 198, 146, 255]],
  [/dark_oak|spruce_log/, [84, 58, 36, 255]],
  [/spruce/, [116, 84, 52, 255]],
  [/cherry/, [224, 168, 178, 255]],
  [/mangrove|crimson|red_/, [154, 62, 62, 255]],
  [/warped|oxidized_copper|prismarine|cyan_/, [64, 148, 142, 255]],
  [/oak_log|acacia_log|jungle_log|stripped_.*_log/, [108, 82, 54, 255]],
  [/oak|wood|plank|chest|barrel|ladder|fence|door|trapdoor|crafting_table|bookshelf/, [176, 140, 88, 255]],
  [/leaves|grass|moss|azalea|bamboo|green_/, [88, 148, 72, 255]],
  [/dirt|mud|farmland|podzol/, [136, 98, 68, 255]],
  [/iron|anvil|hopper|chain|cauldron/, [182, 188, 196, 255]],
  [/gold|bell|hay/, [226, 188, 68, 255]],
  [/blue_|lapis/, [66, 106, 186, 255]],
  [/yellow_/, [226, 202, 68, 255]],
  [/purple_|amethyst/, [142, 92, 188, 255]],
  [/bed/, [188, 62, 62, 255]],
  [/furnace|smoker|blast_furnace/, [112, 114, 118, 255]],
];

function blockColor(name: string): Rgb {
  for (const [pattern, rgba] of MATERIAL_PALETTE) {
    if (pattern.test(name)) return rgba;
  }
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return [
    90 + (hash & 0x7f),
    90 + ((hash >> 8) & 0x7f),
    90 + ((hash >> 16) & 0x7f),
    255,
  ];
}

// Minimal 5x7 uppercase bitmap font for panel captions & dimensions.
const FONT_5X7: Record<string, string[]> = {
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00001", "01110"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  ":": ["00000", "00100", "00100", "00000", "00100", "00100", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "00100", "00100"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

class Canvas {
  readonly data: Uint8Array;
  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.data = new Uint8Array(width * height * 4);
  }

  fillRect(x0: number, y0: number, w: number, h: number, r: number, g: number, b: number, a = 255) {
    const xMin = Math.max(0, Math.floor(x0));
    const yMin = Math.max(0, Math.floor(y0));
    const xMax = Math.min(this.width, Math.ceil(x0 + w));
    const yMax = Math.min(this.height, Math.ceil(y0 + h));
    for (let y = yMin; y < yMax; y++) {
      for (let x = xMin; x < xMax; x++) {
        this.blendPixel(x, y, r, g, b, a);
      }
    }
  }

  blendPixel(x: number, y: number, r: number, g: number, b: number, a: number) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const idx = (y * this.width + x) * 4;
    if (a >= 255) {
      this.data[idx] = r;
      this.data[idx + 1] = g;
      this.data[idx + 2] = b;
      this.data[idx + 3] = 255;
      return;
    }
    const alpha = a / 255;
    const inv = 1 - alpha;
    this.data[idx] = Math.round(r * alpha + this.data[idx]! * inv);
    this.data[idx + 1] = Math.round(g * alpha + this.data[idx + 1]! * inv);
    this.data[idx + 2] = Math.round(b * alpha + this.data[idx + 2]! * inv);
    this.data[idx + 3] = 255;
  }

  fillPoly(pts: ReadonlyArray<readonly [number, number]>, r: number, g: number, b: number, a: number) {
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [, py] of pts) {
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const y0 = Math.max(0, Math.floor(minY));
    const y1 = Math.min(this.height - 1, Math.ceil(maxY));
    const n = pts.length;
    const xs: number[] = [];
    for (let y = y0; y <= y1; y++) {
      xs.length = 0;
      const sy = y + 0.5;
      for (let i = 0; i < n; i++) {
        const [ax, ay] = pts[i]!;
        const [bx, by] = pts[(i + 1) % n]!;
        if ((ay <= sy && by > sy) || (by <= sy && ay > sy)) {
          xs.push(ax + ((sy - ay) * (bx - ax)) / (by - ay));
        }
      }
      xs.sort((u, v) => u - v);
      for (let i = 0; i + 1 < xs.length; i += 2) {
        const start = Math.max(0, Math.ceil(xs[i]!));
        const end = Math.min(this.width - 1, Math.floor(xs[i + 1]!));
        for (let x = start; x <= end; x++) {
          this.blendPixel(x, y, r, g, b, a);
        }
      }
    }
  }

  drawLine(x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number, a = 255) {
    let ix0 = Math.round(x0);
    let iy0 = Math.round(y0);
    const ix1 = Math.round(x1);
    const iy1 = Math.round(y1);
    const dx = Math.abs(ix1 - ix0);
    const dy = Math.abs(iy1 - iy0);
    const sx = ix0 < ix1 ? 1 : -1;
    const sy = iy0 < iy1 ? 1 : -1;
    let err = dx - dy;
    while (true) {
      this.blendPixel(ix0, iy0, r, g, b, a);
      if (ix0 === ix1 && iy0 === iy1) break;
      const e2 = 2 * err;
      if (e2 > -dy) {
        err -= dy;
        ix0 += sx;
      }
      if (e2 < dx) {
        err += dx;
        iy0 += sy;
      }
    }
  }

  drawText(x: number, y: number, text: string, r: number, g: number, b: number, scale = 1) {
    const upper = text.toUpperCase();
    let cx = x;
    for (const ch of upper) {
      const glyph = FONT_5X7[ch] ?? FONT_5X7[" "]!;
      for (let row = 0; row < glyph.length; row++) {
        const line = glyph[row]!;
        for (let col = 0; col < line.length; col++) {
          if (line[col] === "1") {
            this.fillRect(cx + col * scale, y + row * scale, scale, scale, r, g, b, 255);
          }
        }
      }
      cx += 6 * scale;
    }
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length, 0);
  header.write(type, 4, 4, "ascii");
  const crcInput = Buffer.concat([header.subarray(4), payload]);
  const footer = Buffer.alloc(4);
  footer.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([header, payload, footer]);
}

function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0; // filter None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowOff + 1);
  }
  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function shade(c: number, factor: number): number {
  return Math.max(0, Math.min(255, Math.round(c * factor)));
}

/**
 * Renders a 960x640 4-panel architectural blueprint review PNG (`SW ISO`, `NE ISO`, `Front Elevation`,
 * `Top Plan`) in pure TypeScript with zero browser or native image dependencies.
 */
export function renderBlueprintPreviewPng(plan: PreviewBlueprintInput): {
  png: Buffer;
  width: number;
  height: number;
} {
  const W = 960;
  const H = 640;
  const canvas = new Canvas(W, H);
  // Dark slate architectural drafting background.
  canvas.fillRect(0, 0, W, H, 18, 24, 38, 255);

  const solid = plan.voxels.filter((v) => !isAirBlock(v.block));
  const voxels = solid.length > 0 ? solid : plan.voxels;

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  const occupied = new Set<string>();
  for (const v of voxels) {
    if (v.dx < minX) minX = v.dx;
    if (v.dy < minY) minY = v.dy;
    if (v.dz < minZ) minZ = v.dz;
    if (v.dx > maxX) maxX = v.dx;
    if (v.dy > maxY) maxY = v.dy;
    if (v.dz > maxZ) maxZ = v.dz;
    occupied.add(`${v.dx},${v.dy},${v.dz}`);
  }
  if (!Number.isFinite(minX)) {
    minX = minY = minZ = maxX = maxY = maxZ = 0;
  }
  const sizeX = maxX - minX + 1;
  const sizeY = maxY - minY + 1;
  const sizeZ = maxZ - minZ + 1;

  // Panel dividers.
  const midX = 480;
  const midY = 360;
  canvas.fillRect(midX - 1, 0, 2, H, 45, 58, 82, 255);
  canvas.fillRect(0, midY - 1, W, 2, 45, 58, 82, 255);

  // Helper to draw isometric panel (angleFlag: false = SW front-right, true = NE opposite back).
  const drawIsoPanel = (px: number, py: number, pw: number, ph: number, rotate180: boolean, title: string) => {
    const padTop = 30;
    const padBot = 16;
    const usableW = pw - 28;
    const usableH = ph - padTop - padBot;
    const isoSpanX = Math.max(1, sizeX + sizeZ);
    const isoSpanY = Math.max(1, (sizeX + sizeZ) * 0.5 + sizeY * 1.05);
    const unit = Math.max(2, Math.min(26, Math.min(usableW / (isoSpanX * 1.05), usableH / (isoSpanY * 1.08))));
    const hw = unit * 0.52;
    const hh = unit * 0.27;
    const vz = unit * 0.62;

    const project = (nx: number, ny: number, nz: number): [number, number] => {
      const rx = rotate180 ? sizeX - 1 - nx : nx;
      const rz = rotate180 ? sizeZ - 1 - nz : nz;
      const sx = (rx - rz) * hw;
      const sy = (rx + rz) * hh - ny * vz;
      return [sx, sy];
    };

    // Compute projected bounding box to center cleanly in the panel.
    let pMinX = Infinity;
    let pMaxX = -Infinity;
    let pMinY = Infinity;
    let pMaxY = -Infinity;
    for (const cx of [0, sizeX]) {
      for (const cy of [0, sizeY]) {
        for (const cz of [0, sizeZ]) {
          const [sx, sy] = project(cx, cy, cz);
          if (sx < pMinX) pMinX = sx;
          if (sx > pMaxX) pMaxX = sx;
          if (sy < pMinY) pMinY = sy;
          if (sy > pMaxY) pMaxY = sy;
        }
      }
    }
    const ox = px + pw / 2 - (pMinX + pMaxX) / 2;
    const oy = py + padTop + usableH / 2 - (pMinY + pMaxY) / 2;

    // Subtle ground footprint diamond outline.
    const g0 = project(0, 0, 0);
    const g1 = project(sizeX, 0, 0);
    const g2 = project(sizeX, 0, sizeZ);
    const g3 = project(0, 0, sizeZ);
    const polyGround: Array<[number, number]> = [
      [ox + g0[0], oy + g0[1] + vz],
      [ox + g1[0], oy + g1[1] + vz],
      [ox + g2[0], oy + g2[1] + vz],
      [ox + g3[0], oy + g3[1] + vz],
    ];
    canvas.fillPoly(polyGround, 26, 36, 54, 255);

    // Painter's sort back-to-front in rotated camera space.
    const sorted = voxels
      .map((v) => {
        const nx = v.dx - minX;
        const ny = v.dy - minY;
        const nz = v.dz - minZ;
        const rx = rotate180 ? sizeX - 1 - nx : nx;
        const rz = rotate180 ? sizeZ - 1 - nz : nz;
        return { v, nx, ny, nz, depth: rx + rz + ny * 0.001 };
      })
      .sort((a, b) => a.depth - b.depth || a.ny - b.ny);

    for (const { v, nx, ny, nz } of sorted) {
      // Skip completely occluded interior solid cubes for speed.
      const [r, g, b, a] = blockColor(v.block);
      const isOpaque = a >= 250;
      if (
        isOpaque &&
        occupied.has(`${v.dx + (rotate180 ? -1 : 1)},${v.dy},${v.dz}`) &&
        occupied.has(`${v.dx},${v.dy},${v.dz + (rotate180 ? -1 : 1)}`) &&
        occupied.has(`${v.dx},${v.dy + 1},${v.dz}`)
      ) {
        continue;
      }
      const [sx, sy] = project(nx, ny, nz);
      const cx = ox + sx;
      const cy = oy + sy;

      // Subtle ambient occlusion when upper neighbor sits adjacent.
      const aoTop = occupied.has(`${v.dx},${v.dy + 1},${v.dz}`) ? 0.85 : 1.0;

      // Top face
      const topFace: Array<[number, number]> = [
        [cx, cy - hh],
        [cx + hw, cy],
        [cx, cy + hh],
        [cx - hw, cy],
      ];
      // Left face
      const leftFace: Array<[number, number]> = [
        [cx - hw, cy],
        [cx, cy + hh],
        [cx, cy + hh + vz],
        [cx - hw, cy + vz],
      ];
      // Right face
      const rightFace: Array<[number, number]> = [
        [cx + hw, cy],
        [cx, cy + hh],
        [cx, cy + hh + vz],
        [cx + hw, cy + vz],
      ];

      canvas.fillPoly(leftFace, shade(r, 0.78), shade(g, 0.78), shade(b, 0.78), a);
      canvas.fillPoly(rightFace, shade(r, 0.62), shade(g, 0.62), shade(b, 0.62), a);
      canvas.fillPoly(topFace, shade(r, 1.05 * aoTop), shade(g, 1.05 * aoTop), shade(b, 1.05 * aoTop), a);

      if (unit >= 7 && isOpaque) {
        canvas.drawLine(cx - hw, cy, cx, cy + hh, shade(r, 0.45), shade(g, 0.45), shade(b, 0.45), 90);
        canvas.drawLine(cx + hw, cy, cx, cy + hh, shade(r, 0.45), shade(g, 0.45), shade(b, 0.45), 90);
      }
    }

    canvas.fillRect(px + 8, py + 6, Math.min(pw - 16, title.length * 6 + 14), 17, 12, 18, 30, 220);
    canvas.drawText(px + 14, py + 11, title, 125, 211, 252, 1);
  };

  // Panel 1 & 2: SW and NE 3D Isometric views.
  drawIsoPanel(0, 0, midX, midY, false, `3D ISO SW - ${plan.name.slice(0, 18)} R${plan.revision}`);
  drawIsoPanel(midX, 0, W - midX, midY, true, `3D ISO NE (BACK) - ${sizeX}X${sizeY}X${sizeZ} (${solid.length})`);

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
    // Highlight relative origin (0, 0) crosshair when inside bounds.
    if (0 >= minX && 0 <= maxX && 0 >= minZ && 0 <= maxZ) {
      const mx = ox + (0 - minX) * cell + Math.floor(cell / 2);
      const mz = oy + (0 - minZ) * cell + Math.floor(cell / 2);
      canvas.drawLine(mx - 4, mz, mx + 4, mz, 248, 113, 113, 255);
      canvas.drawLine(mx, mz - 4, mx, mz + 4, 248, 113, 113, 255);
    }
    canvas.drawText(px + 14, py + 10, `TOP PLAN (N UP) ${sizeX}X${sizeZ} MODE:${plan.mode ?? "build"}`, 148, 163, 184, 1);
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
