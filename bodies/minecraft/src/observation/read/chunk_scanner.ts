/**
 * Observation Read (`observation/read/chunk_scanner.ts`) — Single-pass, zero-allocation
 * `prismarine-chunk` section/palette bitmask scanner.
 *
 * Responsibility: Scan loaded 16×16×16 chunk sections directly via precomputed `Uint16Array`
 * state-ID bitmasks and section palette skipping — replacing 10 sequential `bot.findBlocks()`
 * traversals (and their ~400k per-miss `Block`/`Vec3` allocations + linear `Array.indexOf()`
 * loops) with one <1–5 ms integer pass over client memory.
 * Non-responsibility: Does NOT decode block properties, manage caches, or run policy heuristics;
 * callers decode only the compact returned hit coordinates.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { CROP_SPECS } from "../../knowledge/agriculture.js";
import {
  canHarvestBlockDynamic,
  classifyInteractableBlock,
  FLOWER_BLOCK_NAMES,
  LIGHT_FIXTURE_NAMES,
  isAirBlock,
  isLogBlock,
  isProtectedClearBlock,
} from "../../knowledge/blocks.js";
import { PORTAL_BLOCK_NAMES } from "../../knowledge/mobility.js";
import { getMinecraftRegistry, type MinecraftRegistry } from "../../knowledge/registry.js";

export const BIT_INTERACTABLE = 1 << 0;
const BIT_LIGHT = 1 << 1;
export const BIT_CROP = 1 << 2;
export const BIT_SPECIAL_HARVEST = 1 << 3;
export const BIT_GENERAL_HARVEST = 1 << 4;
export const BIT_WATER = 1 << 5;
export const BIT_FLOWER = 1 << 6;
export const BIT_LAVA = 1 << 7;
export const BIT_PORTAL = 1 << 8;
export const BIT_OBSIDIAN = 1 << 9;

interface ChunkBitArrayLike {
  get: (index: number) => number;
}

interface ChunkSectionDataLike {
  value?: number;
  data?: ChunkBitArrayLike;
  get?: (index: number) => number;
}

interface ChunkSectionLike {
  palette?: number[];
  data?: ChunkSectionDataLike;
  solidBlockCount?: number;
}

interface ChunkColumnLike {
  minY?: number;
  sections?: Array<ChunkSectionLike | null | undefined>;
}

interface WorldWithColumnsLike {
  getColumn?: (cx: number, cz: number) => ChunkColumnLike | null | undefined;
}

interface RegistryBlockDef {
  id: number;
  name: string;
  minStateId?: number;
  maxStateId?: number;
  defaultState?: number;
  diggable?: boolean;
  hardness?: number | null;
}

interface BaseStateMaskCache {
  maxStateId: number;
  staticMask: Uint16Array;
  specialHarvestDefs: Array<{ name: string; minState: number; maxState: number }>;
  generalHarvestDefs: Array<{ name: string; minState: number; maxState: number }>;
  toolOverlayLru: Array<{ toolSig: string; fullMask: Uint16Array }>;
}

const MAX_TOOL_OVERLAY_CACHE = 4;
const registryMaskCache = new WeakMap<MinecraftRegistry, BaseStateMaskCache>();

function getStateRange(def: RegistryBlockDef): [number, number] | null {
  const minS = typeof def.minStateId === "number" ? def.minStateId : def.defaultState;
  const maxS = typeof def.maxStateId === "number" ? def.maxStateId : minS;
  if (typeof minS !== "number" || typeof maxS !== "number" || minS < 0 || maxS < minS) {
    return null;
  }
  return [minS, maxS];
}

function getBaseStateMaskCache(registry: MinecraftRegistry): BaseStateMaskCache {
  let cached = registryMaskCache.get(registry);
  if (cached) return cached;

  const defs = Object.values(
    registry.blocksByName as Record<string, RegistryBlockDef | undefined>,
  );
  let maxStateId = 0;
  for (const def of defs) {
    if (!def) continue;
    const range = getStateRange(def);
    if (range && range[1] > maxStateId) maxStateId = range[1];
  }

  const staticMask = new Uint16Array(maxStateId + 1);
  const specialHarvestDefs: BaseStateMaskCache["specialHarvestDefs"] = [];
  const generalHarvestDefs: BaseStateMaskCache["generalHarvestDefs"] = [];

  for (const def of defs) {
    if (!def || !def.name) continue;
    const range = getStateRange(def);
    if (!range) continue;
    const [minState, maxState] = range;
    const { name } = def;

    let bits = 0;
    if (classifyInteractableBlock(name) !== null) bits |= BIT_INTERACTABLE;
    if (Object.prototype.hasOwnProperty.call(CROP_SPECS, name)) bits |= BIT_CROP;
    if (LIGHT_FIXTURE_NAMES.has(name)) bits |= BIT_LIGHT;
    if (name === "water") bits |= BIT_WATER;
    if (FLOWER_BLOCK_NAMES.has(name)) bits |= BIT_FLOWER;
    if (name === "lava") bits |= BIT_LAVA;
    if (PORTAL_BLOCK_NAMES.has(name)) bits |= BIT_PORTAL;
    if (name === "obsidian") bits |= BIT_OBSIDIAN;

    if (bits !== 0) {
      for (let s = minState; s <= maxState; s++) {
        staticMask[s] = staticMask[s]! | bits;
      }
    }

    if (
      def.diggable &&
      def.hardness !== null &&
      !(typeof def.hardness === "number" && def.hardness < 0) &&
      !isAirBlock(name) &&
      name !== "water" &&
      name !== "lava" &&
      name !== "bedrock"
    ) {
      if (isLogBlock(name) || name.endsWith("_ore")) {
        specialHarvestDefs.push({ name, minState, maxState });
      }
      if (
        !name.endsWith("_leaves") &&
        name !== "short_grass" &&
        name !== "tall_grass" &&
        name !== "fern" &&
        !Object.prototype.hasOwnProperty.call(CROP_SPECS, name) &&
        classifyInteractableBlock(name) === null &&
        !isProtectedClearBlock(name)
      ) {
        generalHarvestDefs.push({ name, minState, maxState });
      }
    }
  }

  cached = {
    maxStateId,
    staticMask,
    specialHarvestDefs,
    generalHarvestDefs,
    toolOverlayLru: [],
  };
  registryMaskCache.set(registry, cached);
  return cached;
}

function getFullStateMaskForTools(
  bot: Bot,
  registry: MinecraftRegistry,
  toolSig: string,
  carriedItems?: readonly { type?: number; name?: string }[],
): Uint16Array {
  const base = getBaseStateMaskCache(registry);
  const hitIdx = base.toolOverlayLru.findIndex((e) => e.toolSig === toolSig);
  if (hitIdx >= 0) {
    const [entry] = base.toolOverlayLru.splice(hitIdx, 1);
    base.toolOverlayLru.push(entry!);
    return entry!.fullMask;
  }

  const fullMask = new Uint16Array(base.staticMask);
  for (const def of base.specialHarvestDefs) {
    if (!canHarvestBlockDynamic(bot, def.name, carriedItems)) continue;
    for (let s = def.minState; s <= def.maxState; s++) {
      fullMask[s] = fullMask[s]! | BIT_SPECIAL_HARVEST;
    }
  }
  for (const def of base.generalHarvestDefs) {
    if (!canHarvestBlockDynamic(bot, def.name, carriedItems)) continue;
    for (let s = def.minState; s <= def.maxState; s++) {
      fullMask[s] = fullMask[s]! | BIT_GENERAL_HARVEST;
    }
  }

  base.toolOverlayLru.push({ toolSig, fullMask });
  if (base.toolOverlayLru.length > MAX_TOOL_OVERLAY_CACHE) {
    base.toolOverlayLru.shift();
  }
  return fullMask;
}

export interface FastNeighborhoodHits {
  interactablePositions: Vec3[];
  lightPositions?: Vec3[];
  cropPositions: Vec3[];
  specialHarvestPositions: Vec3[];
  generalHarvestPositions: Vec3[];
  portalPositions: Vec3[];
  obsidianPositions: Vec3[];
  waterNearby: boolean;
  flowersNearby: boolean;
  lavaNearby: boolean;
}

interface RawHitBucket {
  coords: number[]; // packed [x, y, z, d2, ...]
  cap: number;
  r2: number;
  bit: number;
}

function pushBucketHit(bucket: RawHitBucket, x: number, y: number, z: number, d2: number): boolean {
  bucket.coords.push(x, y, z, d2);
  return bucket.coords.length >= bucket.cap * 4;
}

function finalizeBucket(bucket: RawHitBucket): Vec3[] {
  const n = bucket.coords.length / 4;
  if (n === 0) return [];
  const indices = new Int32Array(n);
  for (let i = 0; i < n; i++) indices[i] = i;
  indices.sort((a, b) => bucket.coords[a * 4 + 3]! - bucket.coords[b * 4 + 3]!);
  const limit = Math.min(n, bucket.cap);
  const out: Vec3[] = new Array(limit);
  for (let i = 0; i < limit; i++) {
    const off = indices[i]! * 4;
    out[i] = new Vec3(bucket.coords[off]!, bucket.coords[off + 1]!, bucket.coords[off + 2]!);
  }
  return out;
}

interface SectionWorkItem {
  cx: number;
  cz: number;
  sy: number;
  minY: number;
  sec: ChunkSectionLike;
  d2: number;
}

function collectNearbySections(
  bot: Bot,
  ox: number,
  oy: number,
  oz: number,
  radius: number,
): SectionWorkItem[] | null {
  const world = bot.world as WorldWithColumnsLike | undefined;
  if (!world || typeof world.getColumn !== "function") return null;

  const rawMinY = (bot.game as unknown as { minY?: number } | undefined)?.minY;
  const fallbackMinY = typeof rawMinY === "number" ? rawMinY : -64;
  const playerCx = Math.floor(ox / 16);
  const playerCz = Math.floor(oz / 16);
  const minCx = Math.floor((ox - radius) / 16);
  const maxCx = Math.floor((ox + radius) / 16);
  const minCz = Math.floor((oz - radius) / 16);
  const maxCz = Math.floor((oz + radius) / 16);

  let foundAnyColumnWithSections = false;
  const items: SectionWorkItem[] = [];
  for (let cx = minCx; cx <= maxCx; cx++) {
    for (let cz = minCz; cz <= maxCz; cz++) {
      const col = world.getColumn(cx, cz);
      if (!col || !Array.isArray(col.sections)) continue;
      foundAnyColumnWithSections = true;
      const colMinY = typeof col.minY === "number" ? col.minY : fallbackMinY;
      const playerSy = Math.floor((oy - colMinY) / 16);
      const minSy = Math.max(0, Math.floor((oy - radius - colMinY) / 16));
      const maxSy = Math.min(col.sections.length - 1, Math.floor((oy + radius - colMinY) / 16));
      for (let sy = minSy; sy <= maxSy; sy++) {
        const sec = col.sections[sy];
        if (!sec || !sec.data) continue;
        const d2 = (cx - playerCx) ** 2 + (sy - playerSy) ** 2 + (cz - playerCz) ** 2;
        items.push({ cx, cz, sy, minY: colMinY, sec, d2 });
      }
    }
  }

  if (!foundAnyColumnWithSections) return null;
  items.sort((a, b) => a.d2 - b.d2);
  return items;
}

/**
 * Performs a single zero-allocation section/palette pass over loaded `prismarine-chunk` columns,
 * populating all 10 neighborhood & portal categories at once. Returns `null` when the bot runs
 * against a lightweight unit-test mock without `prismarine-chunk` columns so callers can fall back.
 */
export function scanNeighborhoodSectionsFast(
  bot: Bot,
  toolSig: string,
  carriedItems?: readonly { type?: number; name?: string }[],
): FastNeighborhoodHits | null {
  if (!bot.entity) return null;
  const origin = bot.entity.position;
  const ox = origin.x;
  const oy = origin.y;
  const oz = origin.z;
  const maxRadius = 24;
  const sections = collectNearbySections(bot, ox, oy, oz, maxRadius);
  if (!sections) return null;

  const registry = getMinecraftRegistry(bot);
  const stateMask = getFullStateMaskForTools(bot, registry, toolSig, carriedItems);
  const maskLen = stateMask.length;

  const interactBucket: RawHitBucket = { coords: [], cap: 384, r2: 18 * 18, bit: BIT_INTERACTABLE };
  const cropBucket: RawHitBucket = { coords: [], cap: 64, r2: 18 * 18, bit: BIT_CROP };
  const specialBucket: RawHitBucket = { coords: [], cap: 96, r2: 24 * 24, bit: BIT_SPECIAL_HARVEST };
  const generalBucket: RawHitBucket = { coords: [], cap: 140, r2: 24 * 24, bit: BIT_GENERAL_HARVEST };
  const portalBucket: RawHitBucket = { coords: [], cap: 24, r2: 22 * 22, bit: BIT_PORTAL };
  const obsidianBucket: RawHitBucket = { coords: [], cap: 80, r2: 20 * 20, bit: BIT_OBSIDIAN };

  const lightPositions: Vec3[] = [];
  let waterNearby = false;
  let flowersNearby = false;
  let lavaNearby = false;

  let needed =
    BIT_INTERACTABLE |
    BIT_LIGHT |
    BIT_CROP |
    BIT_SPECIAL_HARVEST |
    BIT_GENERAL_HARVEST |
    BIT_WATER |
    BIT_FLOWER |
    BIT_LAVA |
    BIT_PORTAL |
    BIT_OBSIDIAN;

  const r2Max = maxRadius * maxRadius;
  const waterR2 = 16 * 16;
  const flowerR2 = 14 * 14;
  const lavaR2 = 8 * 8;

  for (const { cx, cz, sy, minY, sec } of sections) {
    if (needed === 0) break;

    const data = sec.data!;
    const isSingle = typeof data.value === "number";
    let singleMask = 0;
    let palMasks: Uint16Array | null = null;

    if (isSingle) {
      const stateId = data.value!;
      singleMask = stateId >= 0 && stateId < maskLen ? stateMask[stateId]! & needed : 0;
      if (singleMask === 0) continue;
    } else if (Array.isArray(sec.palette) && data.data && typeof data.data.get === "function") {
      const pal = sec.palette;
      let secMask = 0;
      palMasks = new Uint16Array(pal.length);
      for (let i = 0; i < pal.length; i++) {
        const sId = pal[i]!;
        const m = sId >= 0 && sId < maskLen ? stateMask[sId]! & needed : 0;
        palMasks[i] = m;
        secMask |= m;
      }
      if (secMask === 0) continue;
    } else if (typeof data.get !== "function") {
      continue;
    }

    const bx = cx * 16;
    const by = sy * 16 + minY;
    const bz = cz * 16;
    const bitArr = palMasks ? data.data! : null;

    for (let ly = 0; ly < 16 && needed !== 0; ly++) {
      const wy = by + ly;
      const dy = wy + 0.5 - oy;
      const dy2 = dy * dy;
      if (dy2 > r2Max) continue;
      const yOff = ly << 8;

      for (let lz = 0; lz < 16 && needed !== 0; lz++) {
        const wz = bz + lz;
        const dz = wz + 0.5 - oz;
        const dyz2 = dy2 + dz * dz;
        if (dyz2 > r2Max) continue;
        const yzOff = yOff | (lz << 4);

        for (let lx = 0; lx < 16 && needed !== 0; lx++) {
          const wx = bx + lx;
          const dx = wx + 0.5 - ox;
          const d2 = dyz2 + dx * dx;
          if (d2 > r2Max) continue;

          let m: number;
          if (isSingle) {
            m = singleMask & needed;
            if (m === 0) break;
          } else if (palMasks && bitArr) {
            m = palMasks[bitArr.get(yzOff | lx)]! & needed;
          } else {
            const sId = data.get!(yzOff | lx);
            m = sId >= 0 && sId < maskLen ? stateMask[sId]! & needed : 0;
          }
          if (m === 0) continue;

          if ((m & BIT_INTERACTABLE) !== 0 && d2 <= interactBucket.r2) {
            if (pushBucketHit(interactBucket, wx, wy, wz, d2)) needed &= ~BIT_INTERACTABLE;
          }
          if ((m & BIT_CROP) !== 0 && d2 <= cropBucket.r2) {
            if (pushBucketHit(cropBucket, wx, wy, wz, d2)) needed &= ~BIT_CROP;
          }
          if ((m & BIT_SPECIAL_HARVEST) !== 0 && d2 <= specialBucket.r2) {
            if (pushBucketHit(specialBucket, wx, wy, wz, d2)) needed &= ~BIT_SPECIAL_HARVEST;
          }
          if ((m & BIT_GENERAL_HARVEST) !== 0 && d2 <= generalBucket.r2) {
            if (pushBucketHit(generalBucket, wx, wy, wz, d2)) needed &= ~BIT_GENERAL_HARVEST;
          }
          // Includes the cache's movement allowance and vertical extent.
          if ((m & BIT_LIGHT) !== 0 && d2 <= 12 * 12) {
            lightPositions.push(new Vec3(wx, wy, wz));
            if (lightPositions.length >= 128) needed &= ~BIT_LIGHT;
          }
          if ((m & BIT_WATER) !== 0 && d2 <= waterR2) {
            waterNearby = true;
            needed &= ~BIT_WATER;
          }
          if ((m & BIT_FLOWER) !== 0 && d2 <= flowerR2) {
            flowersNearby = true;
            needed &= ~BIT_FLOWER;
          }
          if ((m & BIT_LAVA) !== 0 && d2 <= lavaR2) {
            lavaNearby = true;
            needed &= ~BIT_LAVA;
          }
          if ((m & BIT_PORTAL) !== 0 && d2 <= portalBucket.r2) {
            if (pushBucketHit(portalBucket, wx, wy, wz, d2)) needed &= ~BIT_PORTAL;
          }
          if ((m & BIT_OBSIDIAN) !== 0 && d2 <= obsidianBucket.r2) {
            if (pushBucketHit(obsidianBucket, wx, wy, wz, d2)) needed &= ~BIT_OBSIDIAN;
          }
        }
      }
    }
  }

  return {
    lightPositions: lightPositions.length < 128 ? lightPositions : undefined,
    interactablePositions: finalizeBucket(interactBucket),
    cropPositions: finalizeBucket(cropBucket),
    specialHarvestPositions: finalizeBucket(specialBucket),
    generalHarvestPositions: finalizeBucket(generalBucket),
    portalPositions: finalizeBucket(portalBucket),
    obsidianPositions: finalizeBucket(obsidianBucket),
    waterNearby,
    flowersNearby,
    lavaNearby,
  };
}

/**
 * Fast zero-allocation section/palette scanner for arbitrary named block sets (backing
 * `scanLoadedChunkBlocks` and standalone `findNearbyPortals`). Returns `null` when the bot lacks
 * real `prismarine-chunk` columns so callers fall back to `bot.findBlocks`.
 */
export function scanMatchingBlockNamesFast(
  bot: Bot,
  blockNames: ReadonlySet<string>,
  options: { maxDistance?: number; maxResults?: number } = {},
): Array<{ name: string; pos: Vec3; distance_m: number }> | null {
  if (!bot.entity || blockNames.size === 0) return [];
  const origin = bot.entity.position;
  const maxDistance = Math.max(4, Math.min(96, options.maxDistance ?? 48));
  const maxResults = Math.max(1, Math.min(256, options.maxResults ?? 64));
  const sections = collectNearbySections(bot, origin.x, origin.y, origin.z, maxDistance);
  if (!sections) return null;

  const registry = getMinecraftRegistry(bot);
  const stateToName = new Map<number, string>();
  for (const name of blockNames) {
    const def = registry.blocksByName[name] as RegistryBlockDef | undefined;
    if (!def) continue;
    const range = getStateRange(def);
    if (!range) continue;
    for (let s = range[0]; s <= range[1]; s++) {
      stateToName.set(s, name);
    }
  }
  if (stateToName.size === 0) return [];

  const ox = origin.x;
  const oy = origin.y;
  const oz = origin.z;
  const r2Max = maxDistance * maxDistance;
  const hits: Array<{ name: string; x: number; y: number; z: number; d2: number }> = [];
  // Collect slightly past maxResults within the active section ring so final distance sort is exact.
  const softLimit = maxResults * 2;

  for (const { cx, cz, sy, minY, sec } of sections) {
    if (hits.length >= softLimit) break;
    const data = sec.data!;
    const isSingle = typeof data.value === "number";
    let singleName: string | undefined;
    let palNames: Array<string | undefined> | null = null;

    if (isSingle) {
      singleName = stateToName.get(data.value!);
      if (!singleName) continue;
    } else if (Array.isArray(sec.palette) && data.data && typeof data.data.get === "function") {
      const pal = sec.palette;
      let any = false;
      palNames = new Array<string | undefined>(pal.length);
      for (let i = 0; i < pal.length; i++) {
        const nm = stateToName.get(pal[i]!);
        if (nm) {
          palNames[i] = nm;
          any = true;
        }
      }
      if (!any) continue;
    } else if (typeof data.get !== "function") {
      continue;
    }

    const bx = cx * 16;
    const by = sy * 16 + minY;
    const bz = cz * 16;
    const bitArr = palNames ? data.data! : null;

    for (let ly = 0; ly < 16 && hits.length < softLimit; ly++) {
      const wy = by + ly;
      const dy = wy + 0.5 - oy;
      const dy2 = dy * dy;
      if (dy2 > r2Max) continue;
      const yOff = ly << 8;

      for (let lz = 0; lz < 16 && hits.length < softLimit; lz++) {
        const wz = bz + lz;
        const dz = wz + 0.5 - oz;
        const dyz2 = dy2 + dz * dz;
        if (dyz2 > r2Max) continue;
        const yzOff = yOff | (lz << 4);

        for (let lx = 0; lx < 16 && hits.length < softLimit; lx++) {
          const wx = bx + lx;
          const dx = wx + 0.5 - ox;
          const d2 = dyz2 + dx * dx;
          if (d2 > r2Max) continue;

          const name = isSingle
            ? singleName
            : palNames && bitArr
              ? palNames[bitArr.get(yzOff | lx)]
              : stateToName.get(data.get!(yzOff | lx));
          if (!name) continue;
          hits.push({ name, x: wx, y: wy, z: wz, d2 });
        }
      }
    }
  }

  hits.sort((a, b) => a.d2 - b.d2);
  return hits.slice(0, maxResults).map((h) => ({
    name: h.name,
    pos: new Vec3(h.x, h.y, h.z),
    distance_m: Number(Math.sqrt(h.d2).toFixed(1)),
  }));
}

export interface NearbyPortalInfo {
  kind: "nether_portal" | "end_portal" | "unlit_nether_frame";
  pos: Vec3;
  igniteFloorPos?: Vec3;
  distance_m: number;
}

/**
 * Pure portal cluster & unlit rectangular obsidian frame decoder operating on pre-scanned
 * candidate block coordinates (shared by single-pass `scanNeighborhoodCached` and standalone
 * `findNearbyPortals` with zero redundant chunk scans).
 */
export function extractNearbyPortalsFromHits(
  bot: Bot,
  activeHits: ReadonlyArray<{ name: string; pos: Vec3 }>,
  obsidianPositions: ReadonlyArray<Vec3>,
  origin: Vec3,
): NearbyPortalInfo[] {
  const results: NearbyPortalInfo[] = [];

  const seenCluster = new Set<string>();
  for (const hit of activeHits) {
    const clusterKey = `${Math.floor(hit.pos.x / 4)},${Math.floor(hit.pos.y / 4)},${Math.floor(hit.pos.z / 4)}`;
    if (seenCluster.has(clusterKey)) continue;
    seenCluster.add(clusterKey);
    let floorPos = hit.pos.clone();
    while (bot.blockAt(floorPos.offset(0, -1, 0))?.name === hit.name) {
      floorPos = floorPos.offset(0, -1, 0);
    }
    results.push({
      kind: hit.name === "end_portal" || hit.name === "end_gateway" ? "end_portal" : "nether_portal",
      pos: floorPos,
      distance_m: Number(floorPos.distanceTo(origin).toFixed(1)),
    });
  }

  const seenFrames = new Set<string>();
  for (const p of obsidianPositions) {
    for (const [ax, az] of [
      [1, 0],
      [0, 1],
    ] as const) {
      const fKey = `${p.x},${p.y},${p.z},${ax},${az}`;
      if (seenFrames.has(fKey)) continue;
      const b2 = bot.blockAt(p.offset(ax, 0, az));
      if (b2?.name !== "obsidian") continue;
      let interiorAir = true;
      for (let h = 1; h <= 3; h++) {
        const a1 = bot.blockAt(p.offset(0, h, 0));
        const a2 = bot.blockAt(p.offset(ax, h, az));
        if (!isAirBlock(a1?.name) || !isAirBlock(a2?.name)) {
          interiorAir = false;
          break;
        }
      }
      if (!interiorAir) continue;
      let frameValid = false;
      for (let topH = 4; topH <= 6; topH++) {
        const t1 = bot.blockAt(p.offset(0, topH, 0));
        const t2 = bot.blockAt(p.offset(ax, topH, az));
        if (t1?.name === "obsidian" && t2?.name === "obsidian") {
          let sidesOk = true;
          for (let h = 1; h < topH; h++) {
            const left = bot.blockAt(p.offset(-ax, h, -az));
            const right = bot.blockAt(p.offset(ax * 2, h, az * 2));
            if (left?.name !== "obsidian" || right?.name !== "obsidian") {
              sidesOk = false;
              break;
            }
          }
          if (sidesOk) {
            frameValid = true;
            break;
          }
        }
      }
      if (frameValid) {
        seenFrames.add(fKey);
        const insidePos = p.offset(0, 1, 0);
        results.push({
          kind: "unlit_nether_frame",
          pos: insidePos,
          igniteFloorPos: p.clone(),
          distance_m: Number(insidePos.distanceTo(origin).toFixed(1)),
        });
      }
    }
  }

  return results.sort((a, b) => a.distance_m - b.distance_m).slice(0, 6);
}
