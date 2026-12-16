import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import {
  classifyInteractableBlock,
  isAirBlock,
  isContainerBlock,
  isFurnaceBlock,
  isSignBlock,
} from "../../knowledge/blocks.js";
import { scanMatchingBlockNamesFast } from "./chunk_scanner.js";
import { detectBiomeName, readLight } from "./sensors.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { describeRelativeOffset } from "../../shared/coords.js";
import { publicEvidence } from "../decode/evidence.js";
import { readBlockSignText } from "../decode/signs.js";
import type { ObservationStore } from "../record/store.js";
import { readSight } from "./sight.js";
import { pointToVec3, searchRegion, segmentEntry, type Region } from "./spatial.js";
import {
  findAttachedContainerLabels,
  isChestLidBlocked,
  resolveDoubleChestPair,
} from "./warehouse.js";

type Block = NonNullable<ReturnType<Bot["blockAt"]>>;
interface BlockSearch extends Region {
  query?: string;
  interactable_only?: boolean;
  include_air?: boolean;
  detail?: boolean;
  ref?: string;
}

const directions = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
] as const;
const maxScanCells = 65_536;
const maxMatchBytes = 20 * 1024 * 1024;

export interface NearbySignSummary {
  pos: { x: number; y: number; z: number };
  block: string;
  facing?: string;
  lines: string[];
  back_lines?: string[];
  distance_m: number;
}

function containerDetails(bot: Bot, block: Block, position: Vec3, store: ObservationStore) {
  const pair = resolveDoubleChestPair(bot, position);
  const last =
    store.worldRecord.getContainerAt(pair.canonicalPos) ??
    (pair.otherHalfPos ? store.worldRecord.getContainerAt(pair.otherHalfPos) : undefined);
  const lidBlocked = isChestLidBlocked(bot, pair.canonicalPos, pair.otherHalfPos);
  const labels = findAttachedContainerLabels(bot, pair.canonicalPos, pair.otherHalfPos);
  const customName = last?.customName;
  const label = labels.label || customName || "";
  return {
    inspected: Boolean(last),
    known_items: last ? { ...last.items } : null,
    contents: last ? "last_observed" : "unknown",
    checked_at: last ? new Date(last.updatedAtMs).toISOString() : null,
    canonical_pos: { x: pair.canonicalPos.x, y: pair.canonicalPos.y, z: pair.canonicalPos.z },
    other_half: pair.otherHalfPos,
    is_double: pair.isDouble,
    lid_blocked: lidBlocked,
    ...(customName ? { custom_name: customName } : {}),
    ...(labels.signs.length > 0 ? { signs: labels.signs } : {}),
    ...(labels.signLines.length > 0 ? { sign_lines: labels.signLines } : {}),
    ...(labels.framedItems.length > 0 ? { framed_items: labels.framedItems } : {}),
    ...(label ? { label } : {}),
    scope: block.name === "ender_chest" ? "player" : "block",
  };
}

function blockDetails(bot: Bot, block: Block, position: Vec3, store: ObservationStore) {
  const column = store.columns.get(Math.floor(position.x / 16) + "," + Math.floor(position.z / 16));
  const properties = block.getProperties?.();
  const { light, skyLight } = readLight(bot, store, position, block);
  const entity = (block as Block & { entity?: unknown }).entity;
  const signDecoded = isSignBlock(block.name) ? readBlockSignText(block) : null;
  return {
    state_id: block.stateId,
    biome: column?.biomes ? detectBiomeName(bot, position, store) : null,
    light,
    sky_light: skyLight,
    block_entity: entity ? publicEvidence(entity, store.redactor) : null,
    ...(signDecoded ? { sign_text: signDecoded.front, sign_back_text: signDecoded.back, sign_waxed: signDecoded.isWaxed } : {}),
    collision: block.shapes?.map((shape) => [...shape]) ?? null,
    bounding_box: block.boundingBox,
    fluid: properties?.waterlogged
      ? "water"
      : ["water", "lava", "bubble_column"].includes(block.name)
        ? block.name
        : null,
  };
}

function reachableCells(bot: Bot, start: Vec3, min: Vec3, max: Vec3) {
  const startCell = start.floored();
  const queue = [startCell];
  const seen = new Set<string>([startCell.toString()]);
  const result = new Set<string>();
  for (let i = 0; i < queue.length; i++) {
    const p = queue[i]!;
    if (p.x < min.x || p.y < min.y || p.z < min.z || p.x >= max.x || p.y >= max.y || p.z >= max.z)
      continue;
    const block = bot.blockAt(p);
    if (!block?.name || block.boundingBox !== "empty") continue;
    result.add(p.toString());
    for (const [x, y, z] of directions) {
      const next = p.offset(x, y, z);
      const nextKey = next.toString();
      if (!seen.has(nextKey)) {
        seen.add(nextKey);
        queue.push(next);
      }
    }
  }
  return result;
}

/** 3D Amanatides-Woo DDA voxel traversal for fast exact ray scanning without scanning a full AABB. */
function* traverseRayVoxels(origin: Vec3, end: Vec3, maxSteps: number): Generator<Vec3> {
  const dx = end.x - origin.x;
  const dy = end.y - origin.y;
  const dz = end.z - origin.z;
  let x = Math.floor(origin.x);
  let y = Math.floor(origin.y);
  let z = Math.floor(origin.z);
  const endX = Math.floor(end.x);
  const endY = Math.floor(end.y);
  const endZ = Math.floor(end.z);

  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;

  const tDeltaX = stepX !== 0 ? Math.abs(1 / dx) : Number.POSITIVE_INFINITY;
  const tDeltaY = stepY !== 0 ? Math.abs(1 / dy) : Number.POSITIVE_INFINITY;
  const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dz) : Number.POSITIVE_INFINITY;

  let tMaxX =
    stepX > 0
      ? (x + 1 - origin.x) * tDeltaX
      : stepX < 0
        ? (origin.x - x) * tDeltaX
        : Number.POSITIVE_INFINITY;
  let tMaxY =
    stepY > 0
      ? (y + 1 - origin.y) * tDeltaY
      : stepY < 0
        ? (origin.y - y) * tDeltaY
        : Number.POSITIVE_INFINITY;
  let tMaxZ =
    stepZ > 0
      ? (z + 1 - origin.z) * tDeltaZ
      : stepZ < 0
        ? (origin.z - z) * tDeltaZ
        : Number.POSITIVE_INFINITY;

  for (let step = 0; step < maxSteps; step++) {
    yield new Vec3(x, y, z);
    if (x === endX && y === endY && z === endZ) break;
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      x += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxY <= tMaxZ) {
      y += stepY;
      tMaxY += tDeltaY;
    } else {
      z += stepZ;
      tMaxZ += tDeltaZ;
    }
  }
}

/** Count the selected volume before pagination. Only materialize matching rows. */
export function scanRegion(
  bot: Bot,
  store: ObservationStore,
  params: BlockSearch,
  containers = false,
) {
  const dimension = bot.game as { minY?: number; height?: number };
  const minY = dimension?.minY ?? -64,
    height = dimension?.height ?? 384;
  if (params.ref) {
    const match = /^\d+:\d+:(-?\d+),(-?\d+),(-?\d+):\d+$/.exec(params.ref);
    if (!match) throw new Error("Use a block or container ref from a previous search.");
    const point = match.slice(1).map(Number);
    if (!point.every(Number.isSafeInteger)) throw new Error("Use a valid block ref.");
    params = { ...params, shape: "point", center: { x: point[0]!, y: point[1]!, z: point[2]! } };
  }
  const region = searchRegion(params, bot.entity.position, minY, height);
  const { min, max, shape, origin } = region;
  const volume = (max.x - min.x) * (max.y - min.y) * (max.z - min.z);
  if (!Number.isSafeInteger(volume) || volume <= 0)
    throw new Error("Use a finite, non-empty area.");
  if (shape === "connected" && volume > 65536)
    throw new Error("Choose a smaller region to check connected cells.");
  const connected = shape === "connected" ? reachableCells(bot, origin, min, max) : undefined;
  const query = params.query
    ?.toLowerCase()
    .replace(/^minecraft:/, "")
    .trim();
  const counts: Record<string, number> = Object.create(null);
  const matches: Array<Record<string, unknown> & { distance_m: number }> = [];
  const unknown = new Set<string>();
  const unknownStates: Array<{ pos: Vec3; state_id: number | null }> = [];
  let unknownStateCount = 0;
  const includeAir =
    params.include_air ||
    query === "air" ||
    ["point", "slice", "column", "connected", "ray", "path"].includes(shape);
  let requested = 0,
    scanned = 0,
    examined = 0,
    omitted = false;
  let matchBytes = 0;
  const cursor = new Vec3(0, 0, 0);
  const end = params.end ? pointToVec3(params.end) : undefined;
  const path = [origin, ...(params.path ?? []).map(pointToVec3), ...(end ? [end] : [])];
  const ends = path.slice(1);
  let firstUnknown = Infinity;
  let firstHit: { ref: string; entry: number } | undefined;
  let next: Vec3 | undefined;
  // Keep the requested origin in the work area even if the entire volume is too big.
  const clip =
    volume > maxScanCells && ["sphere", "frustum", "sector", "cylinder", "ring"].includes(shape);
  const span = Math.floor(Math.cbrt(maxScanCells) / 2);
  const start = clip ? origin.floored().offset(-span, -span, -span) : min;
  const stop = clip ? origin.floored().offset(span + 1, span + 1, span + 1) : max;
  if (clip)
    for (const axis of ["x", "y", "z"] as const) {
      start[axis] = Math.max(start[axis], min[axis]);
      stop[axis] = Math.min(stop[axis], max[axis]);
    }
  const seenCanonicalContainers = containers ? new Set<string>() : undefined;
  const nearbySigns: NearbySignSummary[] = [];
  const visitCell = (x: number, y: number, z: number): boolean => {
    cursor.set(x, y, z);
    if (examined++ >= maxScanCells) {
      next = cursor.clone();
      return false;
    }
    if (shape !== "ray" && !region.contains(cursor)) return true;
    requested++;
    const block = y < minY || y >= minY + height ? null : bot.blockAt(cursor);
    if (!block?.name) {
      if (block) {
        unknownStateCount++;
        if (unknownStates.length < 12) {
          unknownStates.push({ pos: cursor.clone(), state_id: block.stateId ?? null });
        }
      }
      unknown.add([Math.floor(x / 16), Math.floor(y / 16), Math.floor(z / 16)].join(","));
      if (shape === "ray" && end) {
        firstUnknown = Math.min(
          firstUnknown,
          segmentEntry(origin, end, cursor, cursor.offset(1, 1, 1)) ?? Infinity,
        );
      }
      return true;
    }
    scanned++;
    if (connected && !connected.has(cursor.toString())) return true;
    if (!includeAir && isAirBlock(block.name)) return true;
    if (shape === "surface") {
      if (block.boundingBox === "empty") return true;
      const above = bot.blockAt(cursor.offset(0, 1, 0));
      if (!above?.name) {
        omitted = true;
        return true;
      }
      if (above.boundingBox !== "empty") return true;
    }
    const ref = store.blockRef(cursor);
    let hit: boolean | undefined;
    if (shape === "ray" || shape === "path") {
      const width = shape === "path" ? (params.width ?? 0.6) / 2 : 0;
      const h = shape === "path" ? (params.height ?? 1.8) : 0;
      hit = false;
      if (!block.shapes) {
        hit = undefined;
        if (shape === "ray" && end) {
          firstUnknown = Math.min(
            firstUnknown,
            segmentEntry(origin, end, cursor, cursor.offset(1, 1, 1)) ?? Infinity,
          );
        }
      }
      for (const [x1, y1, z1, x2, y2, z2] of block.shapes ?? []) {
        const lower = cursor.offset(x1 - width, y1 - h, z1 - width);
        const upper = cursor.offset(x2 + width, y2, z2 + width);
        for (const [i, to] of ends.entries()) {
          const entry = segmentEntry(path[i]!, to, lower, upper);
          if (entry === null) continue;
          hit = true;
          if (shape === "ray" && (!firstHit || entry < firstHit.entry)) {
            firstHit = { ref: ref ?? "", entry };
          }
        }
      }
    }
    if (containers && isSignBlock(block.name)) {
      const decoded = readBlockSignText(block);
      if (decoded.hasText) {
        const props = block.getProperties?.();
        const front = decoded.front.map((l) => l.trim()).filter((l) => l.length > 0);
        const back = decoded.back.map((l) => l.trim()).filter((l) => l.length > 0);
        const lines = front.length > 0 ? front : back;
        if (lines.length > 0) {
          nearbySigns.push({
            pos: { x, y, z },
            block: block.name,
            ...(typeof props?.facing === "string" ? { facing: props.facing } : {}),
            lines,
            ...(front.length > 0 && back.length > 0 ? { back_lines: back } : {}),
            distance_m: Number(cursor.distanceTo(origin).toFixed(1)),
          });
        }
      }
      return true;
    }
    if (containers && !isContainerBlock(block.name) && !isFurnaceBlock(block.name)) return true;
    if (query && !containers && !block.name.includes(query)) return true;
    const category = classifyInteractableBlock(block.name);
    if (params.interactable_only && !category) return true;
    if (params.ref && ref !== params.ref) return true;
    const container = containers ? containerDetails(bot, block, cursor, store) : undefined;
    if (containers && container?.canonical_pos) {
      const cKey = `${container.canonical_pos.x},${container.canonical_pos.y},${container.canonical_pos.z}`;
      if (seenCanonicalContainers!.has(cKey)) return true;
      seenCanonicalContainers!.add(cKey);
    }
    if (
      containers &&
      query &&
      ![
        block.name,
        container?.custom_name ?? "",
        container?.label ?? "",
        ...(container?.sign_lines ?? []),
        ...(container?.framed_items ?? []),
        ...Object.keys(container?.known_items ?? {}),
      ]
        .join(" ")
        .toLowerCase()
        .includes(query)
    ) {
      return true;
    }
    const rel = describeRelativeOffset(origin, cursor);
    const row = {
      ref,
      name: block.name,
      pos: { x, y, z },
      distance_m: cursor.distanceTo(origin),
      ...(rel.bearing ? { bearing: rel.bearing } : {}),
      dy: rel.dy,
      category,
      properties: { ...block.getProperties?.() },
      ...container,
      ...(hit !== undefined ? { intersects_collision: hit } : {}),
      ...(params.detail || params.ref || shape === "point"
        ? blockDetails(bot, block, cursor, store)
        : {}),
      ...(shape === "point"
        ? { sight: readSight(bot, cursor.offset(0.5, 0.5, 0.5), true) }
        : {}),
    };
    const size = Buffer.byteLength(JSON.stringify(row));
    if (matchBytes + size > maxMatchBytes) {
      omitted = true;
      return true;
    }
    matchBytes += size;
    counts[block.name] = (counts[block.name] ?? 0) + 1;
    matches.push(row);
    return true;
  };

  if (shape === "ray" && end) {
    for (const cell of traverseRayVoxels(origin, end, maxScanCells)) {
      if (!visitCell(cell.x, cell.y, cell.z)) break;
    }
  } else {
    search: for (let x = start.x; x < stop.x; x++)
      for (let z = start.z; z < stop.z; z++)
        for (let y = start.y; y < stop.y; y++) {
          if (!visitCell(x, y, z)) break search;
        }
  }
  matches.sort((a, b) => a.distance_m - b.distance_m);
  nearbySigns.sort((a, b) => a.distance_m - b.distance_m);
  const exact = !clip && !next && !omitted && requested === scanned;
  const firstCollision =
    next || firstUnknown <= (firstHit?.entry ?? 1) ? "unknown" : (firstHit?.ref ?? null);
  const coverage = {
    shape,
    min,
    max_exclusive: max,
    requested_cells: next || clip ? null : requested,
    ...(clip ? { scanned_bounds: { min: start, max_exclusive: stop }, limited_by: "volume" } : {}),
    ...(next ? { limited_by: matchBytes > maxMatchBytes ? "result_size" : "volume" } : {}),
    known_cells: scanned,
    scanned_cells: scanned,
    complete: exact,
    unavailable_sections: [...unknown],
    ...(unknownStateCount
      ? {
          unrecognized_cells: unknownStateCount,
          unrecognized_states: unknownStates,
          omitted_states: unknownStateCount - unknownStates.length,
        }
      : {}),
    first_unscanned: next,
    exact_in_scanned_area: matches.length,
    exact_in_requested_area: exact ? matches.length : null,
    requested_area_lower_bound: matches.length,
    ...(shape === "ray" ? { first_collision: firstCollision } : {}),
  };
  return { matches, counts, coverage, nearbySigns };
}

/**
 * Forward-compatible client-chunk memory scanner (Substrate C ore/resource X-ray seam):
 * scans already-loaded chunks directly in client memory using numeric block ID pre-filtering
 * with zero server-side hacks.
 */
export function scanLoadedChunkBlocks(
  bot: Bot,
  blockNames: ReadonlySet<string>,
  options: { maxDistance?: number; maxResults?: number } = {},
): Array<{ name: string; pos: Vec3; distance_m: number }> {
  if (!bot.entity || blockNames.size === 0) return [];
  const fastHits = scanMatchingBlockNamesFast(bot, blockNames, options);
  if (fastHits !== null) return fastHits;

  const registry = getMinecraftRegistry(bot);
  const ids: number[] = [];
  for (const name of blockNames) {
    const def = registry.blocksByName[name];
    if (def) ids.push(def.id);
  }
  if (ids.length === 0) return [];
  const maxDistance = Math.max(4, Math.min(96, options.maxDistance ?? 48));
  const maxResults = Math.max(1, Math.min(256, options.maxResults ?? 64));
  const origin = bot.entity.position;
  const positions = bot.findBlocks({ matching: ids, maxDistance, count: maxResults });
  const results: Array<{ name: string; pos: Vec3; distance_m: number }> = [];
  for (const pos of positions) {
    const block = bot.blockAt(pos);
    if (!block || !blockNames.has(block.name)) continue;
    results.push({
      name: block.name,
      pos,
      distance_m: Number(pos.distanceTo(origin).toFixed(1)),
    });
  }
  results.sort((a, b) => a.distance_m - b.distance_m);
  return results;
}
