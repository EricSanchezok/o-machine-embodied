import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import {
  classifyInteractableBlock,
  isContainerBlock,
  isFurnaceBlock,
} from "../../knowledge/blocks.js";
import { detectBiomeName, readLight } from "./sensors.js";
import { publicEvidence } from "../decode/evidence.js";
import type { ObservationStore } from "../record/store.js";
import { readSight } from "./sight.js";
import { searchRegion, segmentEntry, type Region } from "./spatial.js";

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
const containerTypes = new Set(["hopper", "dispenser", "dropper", "brewing_stand"]);
const airTypes = new Set(["air", "cave_air", "void_air"]);
const maxScanCells = 101 ** 3;
const maxMatchBytes = 20 * 1024 * 1024;

function containerDetails(block: Block, position: Vec3, store: ObservationStore) {
  const last = store.worldRecord.getContainerAt(position);
  const properties = block.getProperties?.();
  const half = String(properties?.type ?? "single");
  const facing = String(properties?.facing ?? "");
  const delta: Record<string, [number, number]> = {
    north: [1, 0],
    south: [-1, 0],
    west: [0, -1],
    east: [0, 1],
  };
  const offset = delta[facing],
    sign = half === "left" ? 1 : -1;
  const otherHalf =
    offset && (half === "left" || half === "right")
      ? position.offset(sign * offset[0], 0, sign * offset[1])
      : undefined;
  return {
    inspected: Boolean(last),
    known_items: last ? { ...last.items } : null,
    contents: last ? "last_observed" : "unknown",
    checked_at: last ? new Date(last.updatedAtMs).toISOString() : null,
    other_half: otherHalf,
    scope: block.name === "ender_chest" ? "player" : "block",
  };
}

function blockDetails(bot: Bot, block: Block, position: Vec3, store: ObservationStore) {
  const column = store.columns.get(Math.floor(position.x / 16) + "," + Math.floor(position.z / 16));
  const properties = block.getProperties?.();
  const { light, skyLight } = readLight(bot, store, position, block);
  const entity = (block as unknown as { entity?: unknown }).entity;
  return {
    state_id: block.stateId,
    biome: column?.biomes ? detectBiomeName(bot, position, store) : null,
    light,
    sky_light: skyLight,
    block_entity: entity ? publicEvidence(entity, store.redactor) : null,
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
  const queue = [start.floored()],
    seen = new Set<string>(),
    result = new Set<string>();
  for (let i = 0; i < queue.length; i++) {
    const p = queue[i]!;
    if (p.x < min.x || p.y < min.y || p.z < min.z || p.x >= max.x || p.y >= max.y || p.z >= max.z)
      continue;
    const key = p.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    const block = bot.blockAt(p);
    if (!block?.name || block.boundingBox !== "empty") continue;
    result.add(key);
    for (const [x, y, z] of directions) queue.push(p.offset(x, y, z));
  }
  return result;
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
    params = { ...params, shape: "point", center: [point[0]!, point[1]!, point[2]!] };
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
  const end = params.end ? new Vec3(...params.end) : undefined;
  const path = [origin, ...(params.path ?? []).map((p) => new Vec3(...p)), ...(end ? [end] : [])];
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
  search: for (let x = start.x; x < stop.x; x++)
    for (let z = start.z; z < stop.z; z++)
      for (let y = start.y; y < stop.y; y++) {
        cursor.set(x, y, z);
        if (examined++ >= maxScanCells) {
          next = cursor.clone();
          break search;
        }
        if (!region.contains(cursor)) continue;
        requested++;
        const block = y < minY || y >= minY + height ? null : bot.blockAt(cursor);
        if (!block?.name) {
          if (block) {
            unknownStateCount++;
            if (unknownStates.length < 12)
              unknownStates.push({ pos: cursor.clone(), state_id: block.stateId ?? null });
          }
          unknown.add([Math.floor(x / 16), Math.floor(y / 16), Math.floor(z / 16)].join(","));
          if (shape === "ray" && end)
            firstUnknown = Math.min(
              firstUnknown,
              segmentEntry(origin, end, cursor, cursor.offset(1, 1, 1)) ?? Infinity,
            );
          continue;
        }
        scanned++;
        if (connected && !connected.has(cursor.toString())) continue;
        if (!includeAir && airTypes.has(block.name)) continue;
        if (shape === "surface") {
          if (block.boundingBox === "empty") continue;
          const above = bot.blockAt(cursor.offset(0, 1, 0));
          if (!above?.name) {
            omitted = true;
            continue;
          }
          if (above.boundingBox !== "empty") continue;
        }
        const ref = store.blockRef(cursor);
        let hit: boolean | undefined;
        if (shape === "ray" || shape === "path") {
          const width = shape === "path" ? (params.width ?? 0.6) / 2 : 0;
          const h = shape === "path" ? (params.height ?? 1.8) : 0;
          hit = false;
          if (!block.shapes) {
            hit = undefined;
            if (shape === "ray" && end)
              firstUnknown = Math.min(
                firstUnknown,
                segmentEntry(origin, end, cursor, cursor.offset(1, 1, 1)) ?? Infinity,
              );
          }
          for (const [x1, y1, z1, x2, y2, z2] of block.shapes ?? []) {
            const lower = cursor.offset(x1 - width, y1 - h, z1 - width);
            const upper = cursor.offset(x2 + width, y2, z2 + width);
            for (const [i, to] of ends.entries()) {
              const entry = segmentEntry(path[i]!, to, lower, upper);
              if (entry === null) continue;
              hit = true;
              if (shape === "ray" && (!firstHit || entry < firstHit.entry))
                firstHit = { ref, entry };
            }
          }
        }
        if (
          containers &&
          !isContainerBlock(block.name) &&
          !isFurnaceBlock(block.name) &&
          !containerTypes.has(block.name)
        )
          continue;
        if (query && !containers && !block.name.includes(query)) continue;
        const category = classifyInteractableBlock(block.name);
        if (params.interactable_only && !category) continue;
        if (params.ref && ref !== params.ref) continue;
        const container = containers ? containerDetails(block, cursor, store) : undefined;
        if (
          containers &&
          query &&
          ![block.name, ...Object.keys(container?.known_items ?? {})].join(" ").includes(query)
        )
          continue;
        const row = {
          ref,
          name: block.name,
          pos: { x, y, z },
          distance_m: cursor.distanceTo(origin),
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
        matchBytes += Buffer.byteLength(JSON.stringify(row)) + 1;
        if (matchBytes > maxMatchBytes) {
          next = cursor.clone();
          scanned--;
          break search;
        }
        counts[block.name] = (counts[block.name] ?? 0) + 1;
        matches.push(row);
      }
  matches.sort((a, b) => a.distance_m - b.distance_m);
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
  return { matches, counts, coverage };
}
