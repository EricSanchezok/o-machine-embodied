import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isAirBlock } from "../../knowledge/blocks.js";
import type { ObservationStore } from "../record/store.js";

/** One horizontal layer. Rows run north to south, columns west to east, null denotes unknown. */
export function readMapSlice(bot: Bot, store: ObservationStore, center: Vec3, radius: number) {
  const min = center.floored().offset(-radius, 0, -radius);
  const rows = [];
  for (let z = 0; z <= radius * 2; z++) {
    const cells = [];
    for (let x = 0; x <= radius * 2; x++) {
      const block = bot.blockAt(min.offset(x, 0, z));
      cells.push(block?.name || null);
    }
    rows.push({ z: min.z + z, cells });
  }
  return { revision: store.revision, min, rows, dimension: bot.game?.dimension ?? null };
}

export type SliceAxis = "y" | "x" | "z";

export interface AsciiSliceOptions {
  center: Vec3;
  radius: number;
  axis: SliceAxis;
  layers: number;
}

export interface AsciiSliceResult {
  revision: number;
  dimension: string | null;
  axis: SliceAxis;
  center: { x: number; y: number; z: number };
  radius: number;
  layers: number;
  unknown_cells: number;
  block_counts: Record<string, number>;
  legend: Record<string, string>;
  ascii: string;
}

const FALLBACK_GLYPHS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789^&+=/:;<>[]{}()";

function preferredGlyph(blockName: string): string | null {
  if (blockName === "water" || blockName === "bubble_column") return "~";
  if (blockName === "lava") return "!";
  if (blockName.endsWith("_door")) return "D";
  if (blockName.endsWith("_fence_gate")) return "G";
  if (blockName.includes("glass")) return "g";
  if (
    blockName.includes("torch") ||
    blockName.includes("lantern") ||
    blockName === "glowstone" ||
    blockName === "shroomlight" ||
    blockName === "jack_o_lantern"
  )
    return "*";
  if (
    blockName === "chest" ||
    blockName === "trapped_chest" ||
    blockName === "ender_chest" ||
    blockName === "barrel" ||
    blockName.endsWith("shulker_box")
  )
    return "C";
  if (blockName === "furnace" || blockName === "blast_furnace" || blockName === "smoker")
    return "F";
  if (blockName === "crafting_table") return "T";
  if (blockName.endsWith("_bed")) return "B";
  if (blockName === "ladder" || blockName === "scaffolding") return "H";
  if (blockName.endsWith("_stairs")) return "s";
  if (blockName.endsWith("_slab")) return "_";
  if (blockName.endsWith("_leaves")) return "%";
  if (
    blockName.endsWith("_log") ||
    blockName.endsWith("_wood") ||
    blockName.endsWith("_stem") ||
    blockName.endsWith("_hyphae")
  )
    return "L";
  if (blockName.endsWith("_planks")) return "P";
  if (blockName.endsWith("_fence") || blockName.endsWith("_wall") || blockName === "iron_bars")
    return "|";
  if (
    blockName.includes("stone") ||
    blockName.includes("brick") ||
    blockName.includes("deepslate") ||
    blockName === "andesite" ||
    blockName === "diorite" ||
    blockName === "granite" ||
    blockName === "tuff"
  )
    return "#";
  if (
    blockName === "grass_block" ||
    blockName === "dirt" ||
    blockName === "coarse_dirt" ||
    blockName === "podzol" ||
    blockName === "mud" ||
    blockName === "moss_block"
  )
    return ",";
  if (blockName === "sand" || blockName === "red_sand" || blockName === "gravel") return ":";
  return null;
}

function buildLegend(counts: Record<string, number>): {
  blockToGlyph: Map<string, string>;
  legend: Record<string, string>;
} {
  const blockToGlyph = new Map<string, string>();
  const usedGlyphs = new Set<string>([".", "?", "@"]);
  const sortedBlocks = Object.entries(counts)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name);

  for (const name of sortedBlocks) {
    const preferred = preferredGlyph(name);
    if (preferred && !usedGlyphs.has(preferred)) {
      blockToGlyph.set(name, preferred);
      usedGlyphs.add(preferred);
    }
  }
  let fallbackIndex = 0;
  for (const name of sortedBlocks) {
    if (blockToGlyph.has(name)) continue;
    while (
      fallbackIndex < FALLBACK_GLYPHS.length &&
      usedGlyphs.has(FALLBACK_GLYPHS[fallbackIndex]!)
    ) {
      fallbackIndex++;
    }
    const glyph = FALLBACK_GLYPHS[fallbackIndex] ?? "$";
    usedGlyphs.add(glyph);
    blockToGlyph.set(name, glyph);
  }

  const legend: Record<string, string> = {};
  for (const [name, glyph] of blockToGlyph.entries()) {
    legend[glyph] = name;
  }
  return { blockToGlyph, legend };
}

/**
 * Render 1..8 compact 2D ASCII architectural slices along the requested axis.
 * - axis "y": horizontal floorplans stacked upward from center.y
 * - axis "x": vertical north-south cross-sections stepping eastward from center.x
 * - axis "z": vertical west-east cross-sections stepping southward from center.z
 */
export function renderAsciiSlices(
  bot: Bot,
  store: ObservationStore,
  options: AsciiSliceOptions,
): AsciiSliceResult {
  const center = options.center.floored();
  const radius = Math.max(1, Math.min(24, Math.floor(options.radius)));
  const layers = Math.max(1, Math.min(8, Math.floor(options.layers)));
  const axis = options.axis;
  const botCell = bot.entity?.position ? bot.entity.position.floored() : null;

  const blockCounts: Record<string, number> = Object.create(null);
  let unknownCells = 0;

  interface LayerCells {
    label: string;
    rowAxisLabel: string;
    colRangeLabel: string;
    rows: Array<{ coord: number; cells: Array<string | null> }>;
  }
  const layerData: LayerCells[] = [];
  const cursor = new Vec3(0, 0, 0);

  for (let layerIndex = 0; layerIndex < layers; layerIndex++) {
    const rows: Array<{ coord: number; cells: Array<string | null> }> = [];
    if (axis === "y") {
      const y = center.y + layerIndex;
      for (let z = center.z - radius; z <= center.z + radius; z++) {
        const cells: Array<string | null> = [];
        for (let x = center.x - radius; x <= center.x + radius; x++) {
          cursor.set(x, y, z);
          const block = bot.blockAt(cursor, false);
          if (!block?.name) {
            unknownCells++;
            cells.push(null);
          } else if (isAirBlock(block.name)) {
            cells.push("air");
          } else {
            blockCounts[block.name] = (blockCounts[block.name] ?? 0) + 1;
            cells.push(block.name);
          }
        }
        rows.push({ coord: z, cells });
      }
      layerData.push({
        label: `Y=${y}`,
        rowAxisLabel: "z",
        colRangeLabel: `x=${center.x - radius}..${center.x + radius} (W->E), z=${center.z - radius}..${center.z + radius} (N->S)`,
        rows,
      });
    } else if (axis === "z") {
      const z = center.z + layerIndex;
      for (let y = center.y + radius; y >= center.y - radius; y--) {
        const cells: Array<string | null> = [];
        for (let x = center.x - radius; x <= center.x + radius; x++) {
          cursor.set(x, y, z);
          const block = bot.blockAt(cursor, false);
          if (!block?.name) {
            unknownCells++;
            cells.push(null);
          } else if (isAirBlock(block.name)) {
            cells.push("air");
          } else {
            blockCounts[block.name] = (blockCounts[block.name] ?? 0) + 1;
            cells.push(block.name);
          }
        }
        rows.push({ coord: y, cells });
      }
      layerData.push({
        label: `Z=${z}`,
        rowAxisLabel: "y",
        colRangeLabel: `x=${center.x - radius}..${center.x + radius} (W->E), y=${center.y + radius}..${center.y - radius} (top->down)`,
        rows,
      });
    } else {
      const x = center.x + layerIndex;
      for (let y = center.y + radius; y >= center.y - radius; y--) {
        const cells: Array<string | null> = [];
        for (let z = center.z - radius; z <= center.z + radius; z++) {
          cursor.set(x, y, z);
          const block = bot.blockAt(cursor, false);
          if (!block?.name) {
            unknownCells++;
            cells.push(null);
          } else if (isAirBlock(block.name)) {
            cells.push("air");
          } else {
            blockCounts[block.name] = (blockCounts[block.name] ?? 0) + 1;
            cells.push(block.name);
          }
        }
        rows.push({ coord: y, cells });
      }
      layerData.push({
        label: `X=${x}`,
        rowAxisLabel: "y",
        colRangeLabel: `z=${center.z - radius}..${center.z + radius} (N->S), y=${center.y + radius}..${center.y - radius} (top->down)`,
        rows,
      });
    }
  }

  const { blockToGlyph, legend } = buildLegend(blockCounts);
  const lines: string[] = [];
  const legendEntries = Object.entries(legend).map(([glyph, name]) => `${glyph}=${name}`);
  lines.push(
    `Legend: .=air ?=unloaded @=you${legendEntries.length ? " | " + legendEntries.join(" ") : ""}`,
  );

  for (let layerIndex = 0; layerIndex < layerData.length; layerIndex++) {
    const layer = layerData[layerIndex]!;
    lines.push(`=== ${layer.label} (${layer.colRangeLabel}) ===`);
    const maxCoordWidth = Math.max(
      ...layer.rows.map((r) => String(r.coord).length),
      2,
    );
    for (const row of layer.rows) {
      let rowStr = "";
      for (let colIdx = 0; colIdx < row.cells.length; colIdx++) {
        let isBotHere = false;
        if (botCell) {
          if (axis === "y") {
            isBotHere =
              botCell.y === center.y + layerIndex &&
              botCell.z === row.coord &&
              botCell.x === center.x - radius + colIdx;
          } else if (axis === "z") {
            isBotHere =
              botCell.z === center.z + layerIndex &&
              botCell.y === row.coord &&
              botCell.x === center.x - radius + colIdx;
          } else {
            isBotHere =
              botCell.x === center.x + layerIndex &&
              botCell.y === row.coord &&
              botCell.z === center.z - radius + colIdx;
          }
        }
        if (isBotHere) {
          rowStr += "@";
          continue;
        }
        const cell = row.cells[colIdx];
        if (cell == null) rowStr += "?";
        else if (cell === "air") rowStr += ".";
        else rowStr += blockToGlyph.get(cell) ?? "$";
      }
      lines.push(`${layer.rowAxisLabel}=${String(row.coord).padStart(maxCoordWidth, " ")} ${rowStr}`);
    }
  }

  return {
    revision: store.revision,
    dimension: bot.game?.dimension ?? null,
    axis,
    center: { x: center.x, y: center.y, z: center.z },
    radius,
    layers,
    unknown_cells: unknownCells,
    block_counts: blockCounts,
    legend,
    ascii: lines.join("\n"),
  };
}

export interface TerrainSpan {
  z: number;
  from_x: number;
  to_x: number;
  top_y: number | null;
  block: string | null;
  status: string;
}

export interface FlatOriginCandidate {
  corner: { x: number; y: number; z: number };
  center: { x: number; y: number; z: number };
  floor_y: number;
  size: number;
  height_span: number;
  ground_y_range: [number, number];
  dominant_block: string;
  foliage_cells: number;
  distance_m: number;
}

export interface TerrainSurveyResult {
  origin: { x: number; z: number };
  width: number;
  depth: number;
  min_y: number;
  max_y: number;
  base_y: number;
  observed_min_y: number | null;
  observed_max_y: number | null;
  spans: TerrainSpan[];
  heights?: Array<Array<number | null>>;
  surface_blocks?: Array<Array<string | null>>;
  coverage_stats: {
    total_columns: number;
    observed_columns: number;
    unknown_columns: number;
    empty_columns: number;
    at_upper_limit_columns: number;
    water_columns: number;
    foliage_columns: number;
    surface_block_counts: Record<string, number>;
  };
  flattest_origins: FlatOriginCandidate[];
  ascii: string;
}

function isFluidSurface(name: string | null): boolean {
  return name === "water" || name === "lava" || name === "bubble_column";
}

function isFoliageSurface(name: string | null): boolean {
  if (!name) return false;
  return (
    name.endsWith("_leaves") ||
    name.endsWith("_log") ||
    name === "vine" ||
    name === "bamboo" ||
    name === "cactus"
  );
}

/**
 * Survey terrain columns inside [center.y - height .. center.y + height], returning:
 * - lossless RLE spans
 * - compact ASCII elevation heightmap relative to median base_y
 * - flattest_origins candidate build pads (7x7, and 11x11 when radius >= 8)
 */
export function renderTerrainHeightmap(
  bot: Bot,
  _store: ObservationStore,
  options: { center: Vec3; radius: number; height: number; includeGrid?: boolean },
): TerrainSurveyResult {
  const center = options.center.floored();
  const radius = options.radius;
  const height = options.height;
  const dimension = bot.game as { minY?: number; height?: number };
  const bottom = dimension.minY ?? -64;
  const minY = Math.max(bottom, center.y - height);
  const maxY = Math.min(bottom + (dimension.height ?? 384) - 1, center.y + height);
  if (maxY < minY) throw new Error("Choose a vertical band inside this dimension.");

  const width = radius * 2 + 1;
  const gridY: Array<number | null> = new Array(width * width).fill(null);
  const gridBlock: Array<string | null> = new Array(width * width).fill(null);
  const gridStatus: string[] = new Array(width * width).fill("empty");
  const spans: TerrainSpan[] = [];

  const observedHeights: number[] = [];
  let observedColumns = 0;
  let unknownColumns = 0;
  let emptyColumns = 0;
  let atUpperLimitColumns = 0;
  let waterColumns = 0;
  let foliageColumns = 0;
  const surfaceCounts: Record<string, number> = Object.create(null);

  const pos = center.clone();
  for (let zi = 0; zi < width; zi++) {
    pos.z = center.z - radius + zi;
    for (let xi = 0; xi < width; xi++) {
      pos.x = center.x - radius + xi;
      let top: number | null = null;
      let name: string | null = null;
      let status = "empty";
      for (pos.y = maxY; pos.y >= minY; pos.y--) {
        const block = bot.blockAt(pos, false);
        if (!block) {
          status = "unknown";
          break;
        }
        if (isAirBlock(block.name)) continue;
        name = block.name;
        top = pos.y;
        status = top === maxY ? "at_upper_limit" : "observed";
        break;
      }
      const idx = zi * width + xi;
      gridY[idx] = top;
      gridBlock[idx] = name;
      gridStatus[idx] = status;

      if (status === "unknown") unknownColumns++;
      else if (status === "empty") emptyColumns++;
      else {
        if (status === "at_upper_limit") atUpperLimitColumns++;
        observedColumns++;
        if (top !== null) observedHeights.push(top);
        if (name) {
          surfaceCounts[name] = (surfaceCounts[name] ?? 0) + 1;
          if (isFluidSurface(name)) waterColumns++;
          if (isFoliageSurface(name)) foliageColumns++;
        }
      }

      const last = spans.at(-1);
      if (
        last &&
        last.z === pos.z &&
        last.top_y === top &&
        last.block === name &&
        last.status === status
      ) {
        last.to_x = pos.x;
      } else {
        spans.push({ z: pos.z, from_x: pos.x, to_x: pos.x, top_y: top, block: name, status });
      }
    }
  }

  observedHeights.sort((a, b) => a - b);
  const baseY =
    observedHeights.length > 0
      ? observedHeights[Math.floor(observedHeights.length / 2)]!
      : center.y;
  const observedMinY = observedHeights.length > 0 ? observedHeights[0]! : null;
  const observedMaxY =
    observedHeights.length > 0 ? observedHeights[observedHeights.length - 1]! : null;

  // Find flattest dry buildable pads (7x7, and 11x11 if survey is large enough).
  const padSizes = radius >= 8 ? [11, 7] : radius >= 3 ? [7] : [];
  const rawCandidates: FlatOriginCandidate[] = [];
  for (const padSize of padSizes) {
    if (width < padSize) continue;
    const step = padSize >= 11 ? 2 : 1;
    for (let zi = 0; zi <= width - padSize; zi += step) {
      for (let xi = 0; xi <= width - padSize; xi += step) {
        let padMin = Infinity;
        let padMax = -Infinity;
        let foliage = 0;
        let valid = true;
        const blockTally: Record<string, number> = Object.create(null);
        for (let dz = 0; dz < padSize && valid; dz++) {
          for (let dx = 0; dx < padSize; dx++) {
            const idx = (zi + dz) * width + (xi + dx);
            const st = gridStatus[idx];
            const y = gridY[idx];
            const blk = gridBlock[idx];
            if (st !== "observed" || y == null || !blk || isFluidSurface(blk)) {
              valid = false;
              break;
            }
            if (y < padMin) padMin = y;
            if (y > padMax) padMax = y;
            if (isFoliageSurface(blk)) foliage++;
            blockTally[blk] = (blockTally[blk] ?? 0) + 1;
          }
        }
        if (!valid) continue;
        const cornerX = center.x - radius + xi;
        const cornerZ = center.z - radius + zi;
        const midX = cornerX + Math.floor(padSize / 2);
        const midZ = cornerZ + Math.floor(padSize / 2);
        const dist = Number(Math.hypot(midX - center.x, midZ - center.z).toFixed(1));
        const dominant =
          Object.entries(blockTally).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "unknown";
        rawCandidates.push({
          corner: { x: cornerX, y: padMax, z: cornerZ },
          center: { x: midX, y: padMax, z: midZ },
          floor_y: padMax + 1,
          size: padSize,
          height_span: padMax - padMin,
          ground_y_range: [padMin, padMax],
          dominant_block: dominant,
          foliage_cells: foliage,
          distance_m: dist,
        });
      }
    }
  }
  rawCandidates.sort(
    (a, b) =>
      a.height_span - b.height_span ||
      a.foliage_cells - b.foliage_cells ||
      b.size - a.size ||
      a.distance_m - b.distance_m,
  );
  const flattestOrigins: FlatOriginCandidate[] = [];
  for (const cand of rawCandidates) {
    if (flattestOrigins.length >= 5) break;
    const tooClose = flattestOrigins.some(
      (existing) =>
        existing.size === cand.size &&
        Math.max(
          Math.abs(existing.center.x - cand.center.x),
          Math.abs(existing.center.z - cand.center.z),
        ) < Math.max(4, Math.floor(cand.size / 2)),
    );
    if (!tooClose) flattestOrigins.push(cand);
  }

  const origin = { x: center.x - radius, z: center.z - radius };
  let heights: Array<Array<number | null>> | undefined;
  let surfaceBlocks: Array<Array<string | null>> | undefined;
  if (options.includeGrid) {
    heights = [];
    surfaceBlocks = [];
    for (let zi = 0; zi < width; zi++) {
      const rowOffset = zi * width;
      heights.push(gridY.slice(rowOffset, rowOffset + width));
      surfaceBlocks.push(gridBlock.slice(rowOffset, rowOffset + width));
    }
  }

  // Render compact ASCII heightmap when summary mode is requested (stride auto-scales within ~41 cols).
  const lines: string[] = [];
  if (!options.includeGrid) {
    const stride = radius <= 20 ? 1 : radius <= 40 ? 2 : 3;
    const botCell = bot.entity?.position ? bot.entity.position.floored() : null;
    lines.push(
      `Terrain heightmap around (${center.x},${center.y},${center.z}), r=${radius}, y=${minY}..${maxY}, base_y=${baseY}, stride=${stride} (W->E, N->S)`,
    );
    lines.push(
      `Legend: '='=base_y(${baseY}) 1..9=+1..+9 '+'=>=+10 a..i=-1..-9 '-'=>=-10 '~'=fluid 'T'=tree '@'=${botCell ? "you" : "center"} '?'=unloaded '.'=empty`,
    );
    const rowIndices: number[] = [];
    for (let zi = 0; zi < width; zi += stride) rowIndices.push(zi);
    const maxZWidth = Math.max(
      ...rowIndices.map((zi) => String(center.z - radius + zi).length),
      2,
    );
    for (const zi of rowIndices) {
      const worldZ = center.z - radius + zi;
      let rowStr = "";
      for (let xi = 0; xi < width; xi += stride) {
        const worldX = center.x - radius + xi;
        if (
          botCell &&
          Math.abs(botCell.x - worldX) < stride &&
          Math.abs(botCell.z - worldZ) < stride
        ) {
          rowStr += "@";
          continue;
        }
        const idx = zi * width + xi;
        const st = gridStatus[idx];
        const y = gridY[idx];
        const blk = gridBlock[idx] ?? null;
        if (st === "unknown") rowStr += "?";
        else if (st === "empty" || y == null) rowStr += ".";
        else if (isFluidSurface(blk)) rowStr += "~";
        else if (isFoliageSurface(blk)) rowStr += "T";
        else {
          const dy = y - baseY;
          if (dy === 0) rowStr += "=";
          else if (dy >= 1 && dy <= 9) rowStr += String(dy);
          else if (dy >= 10) rowStr += "+";
          else if (dy <= -1 && dy >= -9) rowStr += String.fromCharCode(96 - dy); // -1 -> 'a', -9 -> 'i'
          else rowStr += "-";
        }
      }
      lines.push(`z=${String(worldZ).padStart(maxZWidth, " ")} ${rowStr}`);
    }
  }

  return {
    origin,
    width,
    depth: width,
    min_y: minY,
    max_y: maxY,
    base_y: baseY,
    observed_min_y: observedMinY,
    observed_max_y: observedMaxY,
    spans,
    ...(heights ? { heights } : {}),
    ...(surfaceBlocks ? { surface_blocks: surfaceBlocks } : {}),
    coverage_stats: {
      total_columns: width * width,
      observed_columns: observedColumns,
      unknown_columns: unknownColumns,
      empty_columns: emptyColumns,
      at_upper_limit_columns: atUpperLimitColumns,
      water_columns: waterColumns,
      foliage_columns: foliageColumns,
      surface_block_counts: surfaceCounts,
    },
    flattest_origins: flattestOrigins,
    ascii: lines.join("\n"),
  };
}
