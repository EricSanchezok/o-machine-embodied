/**
 * Observation View (`observation/view/blueprint_canvas.ts`) — Pure-TypeScript zero-dependency
 * RGBA raster canvas, Minecraft 1.21.4 material palette, 5x7 bitmap font, PNG encoder, and shared
 * 3D isometric voxel renderer used by exterior (`blueprint_preview.ts`) and interior cutaway
 * (`blueprint_interior_preview.ts`) review sheets.
 *
 * Boundary: Imports ONLY `knowledge/` + Node `zlib`. Zero live world or browser dependencies.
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

export type Rgb = readonly [number, number, number, number]; // r, g, b, alpha (0..255)

// Compact Minecraft 1.21.4 architectural material palette.
const MATERIAL_PALETTE: Array<[RegExp, Rgb]> = [
  [/glass|ice/, [158, 214, 240, 155]],
  [/water/, [58, 124, 212, 165]],
  [/lava/, [235, 108, 32, 235]],
  [
    /torch|lantern|glowstone|shroomlight|sea_lantern|campfire|jack_o_lantern|froglight|end_rod/,
    [250, 216, 105, 255],
  ],
  [
    /deepslate_tile|deepslate_brick|polished_deepslate|cobbled_deepslate|deepslate/,
    [76, 80, 92, 255],
  ],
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
  [
    /oak|wood|plank|chest|barrel|ladder|fence|door|trapdoor|crafting_table|bookshelf/,
    [176, 140, 88, 255],
  ],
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

export function blockColor(name: string): Rgb {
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
export const FONT_5X7: Record<string, string[]> = {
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
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  "*": ["00000", "10101", "01110", "11111", "01110", "10101", "00000"],
  "=": ["00000", "00000", "11111", "00000", "11111", "00000", "00000"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "00100", "00100"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

export class Canvas {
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

export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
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

export function shade(c: number, factor: number): number {
  return Math.max(0, Math.min(255, Math.round(c * factor)));
}

export interface VoxelBounds {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  occupied: Set<string>;
}

export function computeVoxelBounds(voxels: readonly PreviewVoxel[]): VoxelBounds {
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
  return {
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    sizeX: maxX - minX + 1,
    sizeY: maxY - minY + 1,
    sizeZ: maxZ - minZ + 1,
    occupied,
  };
}

export function selectSolidVoxels(voxels: readonly PreviewVoxel[]): readonly PreviewVoxel[] {
  const solid = voxels.filter((v) => !isAirBlock(v.block));
  return solid.length > 0 ? solid : voxels;
}

export function drawIsoPanel(
  canvas: Canvas,
  voxels: readonly PreviewVoxel[],
  bounds: VoxelBounds,
  panel: { px: number; py: number; pw: number; ph: number; rotate180: boolean; title: string },
): void {
  const { px, py, pw, ph, rotate180, title } = panel;
  const { minX, minY, minZ, sizeX, sizeY, sizeZ, occupied } = bounds;
  const padTop = 30;
  const padBot = 16;
  const usableW = pw - 28;
  const usableH = ph - padTop - padBot;
  const isoSpanX = Math.max(1, sizeX + sizeZ);
  const isoSpanY = Math.max(1, (sizeX + sizeZ) * 0.5 + sizeY * 1.05);
  const unit = Math.max(
    2,
    Math.min(26, Math.min(usableW / (isoSpanX * 1.05), usableH / (isoSpanY * 1.08))),
  );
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
    const aoTop = occupied.has(`${v.dx},${v.dy + 1},${v.dz}`) ? 0.85 : 1.0;

    const topFace: Array<[number, number]> = [
      [cx, cy - hh],
      [cx + hw, cy],
      [cx, cy + hh],
      [cx - hw, cy],
    ];
    const leftFace: Array<[number, number]> = [
      [cx - hw, cy],
      [cx, cy + hh],
      [cx, cy + hh + vz],
      [cx - hw, cy + vz],
    ];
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
}
