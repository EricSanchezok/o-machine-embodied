/**
 * Observation Read (`observation/read/sensors.ts`) — Pure read-only spatial/environmental
 * sensors over Mineflayer's live world state with numeric-ID block pre-filters and scan caching.
 *
 * Responsibility: Read biome, light, nearby drops, unranked interactables, world text labels,
 * structures, harvestable blocks, mature crops, compass blocks, and local terrain.
 * Non-responsibility: Inventory/gear scoring lives in `observation/read/inventory.ts`, hostile &
 * player threat scans live in `observation/read/threats.ts`, and interpretive ranking lives in
 * `projection/salience.ts`.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  canHarvestBlockDynamic,
  classifyInteractableBlock,
  FLOWER_BLOCK_NAMES,
  isAirBlock,
  isBuiltBlockName,
  isBuiltNeighborBlockName,
  isContainerBlock,
  isDoorLikeBlock,
  isLogBlock,
  type InteractableCategory,
} from "../../knowledge/blocks.js";
import {
  CROP_SPECS,
  getBreedingItemsForAnimal,
  getCropSpec,
  isCropStateMature,
} from "../../knowledge/agriculture.js";
import { isVehicleOrMount } from "../../knowledge/entities.js";
import { getMinecraftRegistry, type MinecraftRegistry } from "../../knowledge/registry.js";
import { COMPASS_DIRECTIONS } from "../../shared/coords.js";
import { getBlockProperties } from "../../shared/mineflayer_ext.js";
import { extractEntityDisplayName } from "../decode/entities.js";
import { extractItemRichInfo, type ItemRichInfo } from "../decode/items.js";
import type { ObservationStore } from "../record/store.js";
import {
  extractNearbyPortalsFromHits,
  type NearbyPortalInfo,
  scanNeighborhoodSectionsFast,
} from "./chunk_scanner.js";
import { readSight } from "./sight.js";

export interface NearbyDropInfo {
  ref: string | null;
  id: number;
  distance_m: number;
  pos: Vec3;
  item_name: string | null;
  count: number | null;
  custom_name?: string;
  /** True when the drop sits behind solid rock (e.g. sealed cavity / lower stratum) and cannot simply be walked to. */
  behind_solid_wall?: boolean;
}

export interface NearbyInteractable {
  ref: string | null;
  target: string;
  entity_id?: number;
  kind: "block" | "entity";
  category: InteractableCategory | "vehicle" | "npc" | "animal";
  distance_m: number;
  pos: { x: number; y: number; z: number };
  open?: boolean;
  display_name?: string;
  known_items_count?: number;
}

export interface NearbyWorldLabel {
  ref: string | null;
  text: string;
  entity: string;
  distance_m: number;
  pos: { x: number; y: number; z: number };
}

export interface NearbyStructuresSummary {
  built_block_count: number;
  center: { x: number; y: number; z: number } | null;
  highlights: string[];
}

export interface HarvestableBlockFact {
  name: string;
  ref: string | null;
  distance_m: number;
  pos: Vec3;
  near_build: boolean;
}

export interface CachedNeighborhoodScan {
  blockInteractables: NearbyInteractable[];
  structures: NearbyStructuresSummary;
  matureCrops: Array<{ pos: Vec3; ref: string | null; name: string }>;
  harvestableBlocks: HarvestableBlockFact[];
  nearbyPortals: NearbyPortalInfo[];
  waterNearby: boolean;
  flowersNearby: boolean;
  lavaNearby: boolean;
}

interface RegistryBlockIdTables {
  interactableIds: number[];
  builtIds: number[];
  cropIds: number[];
  flowerIds: number[];
  waterIds: number[];
  lavaIds: number[];
  allSpecialHarvestMeta: Array<{ id: number; name: string }>;
  allGeneralHarvestMeta: Array<{ id: number; name: string }>;
}

const registryBlockTablesCache = new WeakMap<MinecraftRegistry, RegistryBlockIdTables>();

function getRegistryBlockIdTables(registry: MinecraftRegistry): RegistryBlockIdTables {
  let cached = registryBlockTablesCache.get(registry);
  if (cached) return cached;

  const interactableIds: number[] = [];
  const builtIds: number[] = [];
  const cropIds: number[] = [];
  const flowerIds: number[] = [];
  const waterIds: number[] = [];
  const lavaIds: number[] = [];
  const allSpecialHarvestMeta: Array<{ id: number; name: string }> = [];
  const allGeneralHarvestMeta: Array<{ id: number; name: string }> = [];

  for (const def of Object.values(
    registry.blocksByName as Record<
      string,
      { id: number; name: string; diggable?: boolean; hardness?: number | null }
    >,
  )) {
    if (!def || typeof def.id !== "number" || !def.name) continue;
    const { id, name } = def;
    if (classifyInteractableBlock(name) !== null) interactableIds.push(id);
    if (isBuiltBlockName(name)) builtIds.push(id);
    if (Object.prototype.hasOwnProperty.call(CROP_SPECS, name)) cropIds.push(id);
    if (FLOWER_BLOCK_NAMES.has(name)) flowerIds.push(id);
    if (name === "water") waterIds.push(id);
    if (name === "lava") lavaIds.push(id);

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
        allSpecialHarvestMeta.push({ id, name });
      }
      if (
        !name.endsWith("_leaves") &&
        name !== "short_grass" &&
        name !== "tall_grass" &&
        name !== "fern" &&
        !Object.prototype.hasOwnProperty.call(CROP_SPECS, name) &&
        classifyInteractableBlock(name) === null &&
        !isBuiltBlockName(name)
      ) {
        allGeneralHarvestMeta.push({ id, name });
      }
    }
  }

  cached = {
    interactableIds,
    builtIds,
    cropIds,
    flowerIds,
    waterIds,
    lavaIds,
    allSpecialHarvestMeta,
    allGeneralHarvestMeta,
  };
  registryBlockTablesCache.set(registry, cached);
  return cached;
}

/**
 * Checks whether a natural tree log is standalone (not directly adjacent to constructed planks,
 * doors, glass, beds, or chests) when autonomously selecting a tree candidate by block name.
 */
export function isWildTreeLog(bot: Bot, position: Vec3 | null | undefined): boolean {
  if (!position) return true;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        const neighbor = bot.blockAt(position.offset(dx, dy, dz));
        if (neighbor && isBuiltNeighborBlockName(neighbor.name)) {
          return false;
        }
      }
    }
  }
  return true;
}

export function detectBiomeName(bot: Bot, position: Vec3, store?: ObservationStore): string {
  const p = position.floored();
  if (!bot.blockAt(p)) return "unknown";
  const column = store?.columns.get(Math.floor(p.x / 16) + "," + Math.floor(p.z / 16));
  if (column?.biomes === false) return "unknown";
  let id: number | undefined;
  if (column?.biomeIds) {
    const minY = (bot.game as { minY?: number })?.minY;
    if (minY === undefined) return "unknown";
    const sampleY = Math.floor((p.y - minY) / 4);
    const index = sampleY * 16 + ((p.z & 15) >> 2) * 4 + ((p.x & 15) >> 2);
    id = column.biomeIds[index];
  } else id = bot.world?.getBiome?.(p);
  if (typeof id !== "number") return "unknown";
  const registry = store?.server.get("registry:minecraft:worldgen/biome") as
    | { entries?: { key: string }[] }
    | undefined;
  if (registry?.entries) return registry.entries[id]?.key?.replace(/^minecraft:/, "") ?? "unknown";
  return getMinecraftRegistry(bot).biomes[id]?.name ?? "unknown";
}

function findMatureCrops(bot: Bot, store: ObservationStore, maxDistance = 18) {
  if (!bot.entity) return [];
  try {
    const tables = getRegistryBlockIdTables(getMinecraftRegistry(bot));
    const candidatePositions = bot.findBlocks({
      matching: tables.cropIds,
      maxDistance,
      count: 64,
    });
    return decodeMatureCropPositions(bot, store, candidatePositions);
  } catch {
    return [];
  }
}

/** Lifts drops resting on sub-full-height blocks (`farmland`, `soul_sand`, `mud`, slabs) into their air cell. */
export function resolveDropAirCell(bot: Bot, entityPos: Vec3): Vec3 {
  const floored = entityPos.floored();
  const atFloored = bot.blockAt(floored);
  if (atFloored?.boundingBox === "block" && entityPos.y - floored.y >= 0.5) {
    return floored.offset(0, 1, 0);
  }
  return floored;
}

export function findNearbyDrops(
  bot: Bot,
  store?: Pick<ObservationStore, "entityRef" | "getServerItemRegistries"> | null,
  maxDistance = 14,
): NearbyDropInfo[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const registry = getMinecraftRegistry(bot);
  const serverRegistries = store?.getServerItemRegistries?.();
  const drops: NearbyDropInfo[] = [];

  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity === bot.entity || entity.isValid === false || entity.name !== "item") continue;
    const distance = entity.position.distanceTo(origin);
    if (distance > maxDistance) continue;
    let itemName: string | null = null;
    let count: number | null = null;
    let customName: string | undefined;
    try {
      const droppedItem = (
        entity as { getDroppedItem?: () => unknown }
      ).getDroppedItem?.();
      const richInfo = extractItemRichInfo(droppedItem, registry, 1, serverRegistries);
      if (richInfo) {
        itemName = richInfo.name;
        count = richInfo.count;
        customName = richInfo.custom_name;
      }
    } catch {
      // Ignore incompatible dropped-item metadata shape.
    }
    let behindSolidWall = false;
    if (distance > 2.5) {
      const sight = readSight(bot, entity.position.offset(0, 0.25, 0), false);
      if (sight.collision_blocked === true) {
        const dropCell = resolveDropAirCell(bot, entity.position);
        let openSides = 0;
        for (const [dx, dz] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ] as const) {
          const sFeet = bot.blockAt(dropCell.offset(dx, 0, dz));
          const sHead = bot.blockAt(dropCell.offset(dx, 1, dz));
          if (
            (!sFeet || sFeet.boundingBox !== "block" || isDoorLikeBlock(sFeet.name)) &&
            (!sHead || sHead.boundingBox !== "block" || isDoorLikeBlock(sHead.name))
          ) {
            openSides++;
          }
        }
        const ceil1 = bot.blockAt(dropCell.offset(0, 1, 0));
        const ceil2 = bot.blockAt(dropCell.offset(0, 2, 0));
        const ceilingBlocked = ceil1?.boundingBox === "block" || ceil2?.boundingBox === "block";
        if (openSides === 0 || (ceilingBlocked && openSides <= 1)) {
          behindSolidWall = true;
        }
      }
    }
    drops.push({
      ref: store?.entityRef(entity.id, entity.uuid) ?? null,
      count,
      id: entity.id,
      distance_m: Number(distance.toFixed(1)),
      pos: entity.position.clone(),
      item_name: itemName,
      ...(customName ? { custom_name: customName } : {}),
      ...(behindSolidWall ? { behind_solid_wall: true } : {}),
    });
  }
  drops.sort((a, b) => a.distance_m - b.distance_m);
  return drops;
}

function scanInteractableBlocks(
  bot: Bot,
  store: ObservationStore,
  tables: RegistryBlockIdTables,
  maxDistance = 18,
): NearbyInteractable[] {
  const blockPositions = bot.findBlocks({
    matching: tables.interactableIds,
    maxDistance,
    count: 384,
  });
  return decodeInteractablePositions(bot, store, blockPositions);
}

export function scanInteractableEntities(
  bot: Bot,
  store: ObservationStore,
  maxDistance = 14,
): NearbyInteractable[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const instances: NearbyInteractable[] = [];
  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity === bot.entity || !entity.name) continue;
    const distanceMeters = Number(entity.position.distanceTo(origin).toFixed(1));
    if (distanceMeters > maxDistance) continue;

    let category: NearbyInteractable["category"] | null = null;
    if (isVehicleOrMount(bot, entity.name)) {
      category = "vehicle";
    } else if (entity.name === "villager" || entity.name === "wandering_trader") {
      category = "npc";
    } else if (getBreedingItemsForAnimal(entity.name).length > 0) {
      category = "animal";
    }
    if (!category) continue;

    const displayName = extractEntityDisplayName(entity);
    instances.push({
      entity_id: entity.id,
      ref: store.entityRef(entity.id, entity.uuid),
      target: entity.name,
      kind: "entity",
      category,
      distance_m: distanceMeters,
      pos: {
        x: Math.round(entity.position.x),
        y: Math.round(entity.position.y),
        z: Math.round(entity.position.z),
      },
      ...(displayName ? { display_name: displayName } : {}),
    });
  }
  return instances;
}

/**
 * Scans nearby world text labels/holograms (named `armor_stand`, `text_display`, named NPCs/mobs)
 * so plugin markers are perceived uniformly.
 */
export function scanNearbyWorldLabels(
  bot: Bot,
  store: ObservationStore,
  maxDistance = 18,
): NearbyWorldLabel[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const labels: NearbyWorldLabel[] = [];
  const seenKeys = new Set<string>();

  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity === bot.entity || entity.type === "player") continue;
    const distance = entity.position.distanceTo(origin);
    if (distance > maxDistance) continue;
    const displayText = extractEntityDisplayName(entity);
    if (!displayText) continue;
    const dedupeKey = `${displayText}@${Math.round(entity.position.x)},${Math.round(entity.position.z)}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    labels.push({
      ref: store.entityRef(entity.id, entity.uuid),
      text: displayText.slice(0, 80),
      entity: entity.name ?? "entity",
      distance_m: Number(distance.toFixed(1)),
      pos: {
        x: Math.round(entity.position.x),
        y: Math.round(entity.position.y),
        z: Math.round(entity.position.z),
      },
    });
  }
  labels.sort((a, b) => a.distance_m - b.distance_m);
  return labels.slice(0, 8);
}

function scanNearbyStructuresSummary(bot: Bot): NearbyStructuresSummary {
  if (!bot.entity) return { built_block_count: 0, center: null, highlights: [] };
  const tables = getRegistryBlockIdTables(getMinecraftRegistry(bot));
  const positions = bot.findBlocks({
    matching: tables.builtIds,
    maxDistance: 22,
    count: 64,
  });
  return summarizeBuiltPositions(bot, positions);
}

function readHarvestableBlocks(
  bot: Bot,
  store: ObservationStore,
  carriedItems?: readonly { type?: number; name?: string }[],
): HarvestableBlockFact[] {
  const tables = getRegistryBlockIdTables(getMinecraftRegistry(bot));
  const specialIds = tables.allSpecialHarvestMeta
    .filter(({ name }) => canHarvestBlockDynamic(bot, name, carriedItems))
    .map(({ id }) => id);
  const generalIds = tables.allGeneralHarvestMeta
    .filter(({ name }) => canHarvestBlockDynamic(bot, name, carriedItems))
    .map(({ id }) => id);

  const special =
    specialIds.length > 0
      ? bot.findBlocks({ matching: specialIds, maxDistance: 24, count: 96 })
      : [];
  const positions =
    generalIds.length > 0
      ? bot.findBlocks({ matching: generalIds, maxDistance: 24, count: 140 })
      : [];
  return decodeHarvestablePositions(bot, store, special, positions);
}

const NEIGHBORHOOD_CACHE_MAX_MOVE_M = 3.0;
const NEIGHBORHOOD_CACHE_TTL_MS = 2_500;
const NEIGHBORHOOD_DIRTY_COALESCE_MS = 250;

function decodeInteractablePositions(
  bot: Bot,
  store: ObservationStore,
  positions: readonly Vec3[],
): NearbyInteractable[] {
  const origin = bot.entity.position;
  const instances: NearbyInteractable[] = [];
  for (const position of positions) {
    const block = bot.blockAt(position);
    if (!block) continue;
    const category = classifyInteractableBlock(block.name);
    if (!category) continue;
    const distanceMeters = Number(position.offset(0.5, 0.5, 0.5).distanceTo(origin).toFixed(1));

    const properties = getBlockProperties(block);
    // Deduplicate 2-tall Minecraft doors at source: canonical lower half (`y`) carries identical
    // `open` state and walkable coordinate, avoiding duplicate upper-half entries and bloat.
    if (block.name.endsWith("_door") && properties["half"] === "upper") {
      continue;
    }
    const record: NearbyInteractable = {
      ref: store.blockRef(position),
      target: block.name,
      kind: "block",
      category,
      distance_m: distanceMeters,
      pos: { x: position.x, y: position.y, z: position.z },
    };
    if (isDoorLikeBlock(block.name) && typeof properties["open"] === "boolean") {
      record.open = properties["open"];
    }
    if (isContainerBlock(block.name)) {
      const remembered = store.worldRecord.getContainerAt(position);
      if (remembered) {
        record.known_items_count = Object.values(remembered.items).reduce(
          (sum, count) => sum + count,
          0,
        );
      }
    }
    instances.push(record);
  }
  return instances;
}

function summarizeBuiltPositions(bot: Bot, positions: readonly Vec3[]): NearbyStructuresSummary {
  if (positions.length === 0) {
    return { built_block_count: 0, center: null, highlights: [] };
  }
  const countsByName = new Map<string, number>();
  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;
  for (const position of positions) {
    sumX += position.x;
    sumY += position.y;
    sumZ += position.z;
    const block = bot.blockAt(position);
    if (block) countsByName.set(block.name, (countsByName.get(block.name) ?? 0) + 1);
  }
  const highlights = [...countsByName.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([blockName, count]) => `${blockName}x${count}`);

  return {
    built_block_count: positions.length,
    center: {
      x: Math.round(sumX / positions.length),
      y: Math.round(sumY / positions.length),
      z: Math.round(sumZ / positions.length),
    },
    highlights,
  };
}

function decodeMatureCropPositions(
  bot: Bot,
  store: ObservationStore,
  candidatePositions: readonly Vec3[],
): Array<{ pos: Vec3; ref: string | null; name: string }> {
  const registry = getMinecraftRegistry(bot);
  const mature: Array<{ pos: Vec3; ref: string | null; name: string }> = [];
  for (const position of candidatePositions) {
    const block = bot.blockAt(position);
    if (!block) continue;
    const spec = getCropSpec(block.name);
    if (!spec) continue;
    if (spec.family === "stalk_preserve_base") {
      const anchorOff = spec.preserveAnchor === "top" ? 1 : -1;
      const anchor = bot.blockAt(position.offset(0, anchorOff, 0));
      if (!anchor || anchor.name !== block.name) continue;
      mature.push({ pos: position.clone(), ref: store.blockRef(position), name: block.name });
      continue;
    }
    if (isCropStateMature(block.name, getBlockProperties(block), registry, block.metadata)) {
      mature.push({ pos: position.clone(), ref: store.blockRef(position), name: block.name });
    }
  }
  return mature;
}

function decodeHarvestablePositions(
  bot: Bot,
  store: ObservationStore,
  special: readonly Vec3[],
  general: readonly Vec3[],
): HarvestableBlockFact[] {
  const origin = bot.entity.position;
  const resources: HarvestableBlockFact[] = [];
  const seen = new Set<string>();
  for (const position of [...special, ...general]) {
    const key = `${position.x},${position.y},${position.z}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const block = bot.blockAt(position);
    if (!block) continue;
    resources.push({
      name: block.name,
      ref: store.blockRef(position),
      distance_m: Number(position.offset(0.5, 0.5, 0.5).distanceTo(origin).toFixed(1)),
      pos: position.clone(),
      near_build: isLogBlock(block.name) && !isWildTreeLog(bot, position),
    });
  }
  return resources;
}

/** Immediate O(1) <=3m lava check so cached frames never lag when stepping beside lava. */
function hasImmediateLavaNearFeet(bot: Bot): boolean {
  if (!bot.entity) return false;
  const feet = bot.entity.position.floored();
  for (let dx = -3; dx <= 3; dx++) {
    for (let dz = -3; dz <= 3; dz++) {
      for (let dy = -1; dy <= 1; dy++) {
        const blk = bot.blockAt(feet.offset(dx, dy, dz));
        if (blk?.name === "lava") return true;
      }
    }
  }
  return false;
}

/** Fast (<0.05ms) live refresh of cached neighborhood hits: recomputes distances, prunes mined air cells, and checks immediate lava. */
function refreshCachedNeighborhood(
  bot: Bot,
  store: ObservationStore,
  cached: CachedNeighborhoodScan,
): CachedNeighborhoodScan {
  const origin = bot.entity.position;
  const blockInteractables: NearbyInteractable[] = [];
  for (const entry of cached.blockInteractables) {
    const pos = new Vec3(entry.pos.x, entry.pos.y, entry.pos.z);
    const live = bot.blockAt(pos);
    if (!live || live.name !== entry.target) continue;
    const updated: NearbyInteractable = {
      ...entry,
      ref: store.blockRef(pos),
      distance_m: Number(pos.offset(0.5, 0.5, 0.5).distanceTo(origin).toFixed(1)),
    };
    if (isDoorLikeBlock(live.name)) {
      const openProp = getBlockProperties(live)["open"];
      if (typeof openProp === "boolean") updated.open = openProp;
    }
    blockInteractables.push(updated);
  }

  const harvestableBlocks: HarvestableBlockFact[] = [];
  for (const h of cached.harvestableBlocks) {
    const live = bot.blockAt(h.pos);
    if (!live || live.name !== h.name) continue;
    harvestableBlocks.push({
      ...h,
      ref: store.blockRef(h.pos),
      distance_m: Number(h.pos.offset(0.5, 0.5, 0.5).distanceTo(origin).toFixed(1)),
    });
  }

  const matureCrops = cached.matureCrops.filter((c) => bot.blockAt(c.pos)?.name === c.name);
  const nearbyPortals = cached.nearbyPortals.map((p) => ({
    ...p,
    distance_m: Number(p.pos.distanceTo(origin).toFixed(1)),
  }));

  return {
    ...cached,
    blockInteractables,
    harvestableBlocks,
    matureCrops,
    nearbyPortals,
    lavaNearby: cached.lavaNearby || hasImmediateLavaNearFeet(bot),
  };
}

/**
 * Unified single-pass cached spatial neighborhood & portal scan with 3.0m spatial hysteresis,
 * 2.5s TTL, and 250ms local dirty-burst coalescing. Uses zero-allocation `prismarine-chunk`
 * section/palette bitmasks on real worlds and falls back cleanly to `bot.findBlocks` on mock bots.
 */
export function scanNeighborhoodCached(
  bot: Bot,
  store: ObservationStore,
  carriedItems: readonly ItemRichInfo[],
): CachedNeighborhoodScan {
  const here = bot.entity.position;
  const toolSig = carriedItems
    .filter(
      (i) =>
        i.name.endsWith("_pickaxe") ||
        i.name.endsWith("_axe") ||
        i.name.endsWith("_shovel") ||
        i.name.endsWith("_hoe") ||
        i.name === "shears" ||
        i.name.endsWith("_sword"),
    )
    .map((i) => i.name)
    .sort()
    .join(",");
  const nowMs = Date.now();
  const useCache = store.connection > 0;
  const prev = store.neighborhoodCache;
  if (
    useCache &&
    prev &&
    prev.connection === store.connection &&
    prev.world === store.world &&
    prev.toolSig === toolSig &&
    prev.origin.distanceTo(here) < NEIGHBORHOOD_CACHE_MAX_MOVE_M &&
    nowMs - prev.atMs <= NEIGHBORHOOD_CACHE_TTL_MS &&
    (prev.localBlockVersion === store.localBlockVersion ||
      nowMs - prev.atMs < NEIGHBORHOOD_DIRTY_COALESCE_MS)
  ) {
    return refreshCachedNeighborhood(bot, store, prev.data as CachedNeighborhoodScan);
  }

  const fastHits = scanNeighborhoodSectionsFast(bot, toolSig, carriedItems);
  let data: CachedNeighborhoodScan;
  if (fastHits) {
    const portalActiveHits = fastHits.portalPositions
      .map((pos) => {
        const blk = bot.blockAt(pos);
        return blk ? { name: blk.name, pos } : null;
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    data = {
      blockInteractables: decodeInteractablePositions(bot, store, fastHits.interactablePositions),
      structures: summarizeBuiltPositions(bot, fastHits.builtPositions),
      matureCrops: decodeMatureCropPositions(bot, store, fastHits.cropPositions),
      harvestableBlocks: decodeHarvestablePositions(
        bot,
        store,
        fastHits.specialHarvestPositions,
        fastHits.generalHarvestPositions,
      ),
      nearbyPortals: extractNearbyPortalsFromHits(
        bot,
        portalActiveHits,
        fastHits.obsidianPositions,
        here,
      ),
      waterNearby: fastHits.waterNearby,
      flowersNearby: fastHits.flowersNearby,
      lavaNearby: fastHits.lavaNearby || hasImmediateLavaNearFeet(bot),
    };
  } else {
    // Lightweight unit-test mock fallback when `bot.world.getColumn` sections do not exist.
    const registry = getMinecraftRegistry(bot);
    const tables = getRegistryBlockIdTables(registry);
    const blockInteractables = scanInteractableBlocks(bot, store, tables, 18);
    const structures = scanNearbyStructuresSummary(bot);
    const matureCrops = findMatureCrops(bot, store, 18);
    const harvestableBlocks = readHarvestableBlocks(bot, store, carriedItems);
    const waterNearby =
      tables.waterIds.length > 0 &&
      Boolean(bot.findBlock({ matching: tables.waterIds, maxDistance: 16 }));
    const flowersNearby =
      tables.flowerIds.length > 0 &&
      Boolean(bot.findBlock({ matching: tables.flowerIds, maxDistance: 14 }));
    const lavaNearby =
      (tables.lavaIds.length > 0 &&
        Boolean(bot.findBlock({ matching: tables.lavaIds, maxDistance: 8 }))) ||
      hasImmediateLavaNearFeet(bot);
    const portalIds = ["nether_portal", "end_portal", "end_gateway"]
      .map((n) => registry.blocksByName[n]?.id)
      .filter((id): id is number => typeof id === "number");
    const obsidianId = registry.blocksByName["obsidian"]?.id;
    const portalRaw =
      portalIds.length > 0 ? bot.findBlocks({ matching: portalIds, maxDistance: 22, count: 24 }) : [];
    const portalActiveHits = portalRaw
      .map((pos) => {
        const blk = bot.blockAt(pos);
        return blk ? { name: blk.name, pos } : null;
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    const obsidianRaw =
      typeof obsidianId === "number"
        ? bot.findBlocks({ matching: [obsidianId], maxDistance: 20, count: 80 })
        : [];
    const nearbyPortals = extractNearbyPortalsFromHits(bot, portalActiveHits, obsidianRaw, here);
    data = {
      blockInteractables,
      structures,
      matureCrops,
      harvestableBlocks,
      nearbyPortals,
      waterNearby,
      flowersNearby,
      lavaNearby,
    };
  }

  if (useCache) {
    store.neighborhoodCache = {
      connection: store.connection,
      world: store.world,
      toolSig,
      localBlockVersion: store.localBlockVersion,
      origin: here.clone(),
      atMs: nowMs,
      data,
    };
  }
  return data;
}

function readCellLight(
  bot: Bot,
  store: ObservationStore,
  position: Vec3,
  block: { light?: number; skyLight?: number } | null,
): { light: number | null; skyLight: number | null } {
  const column = store.columns.get(Math.floor(position.x / 16) + "," + Math.floor(position.z / 16));
  const minY = (bot.game as { minY?: number })?.minY;
  if (!column || minY === undefined) return { light: null, skyLight: null };
  const section = Math.floor((position.y - minY) / 16) + 1;
  if (section < 0 || section > 4096) return { light: null, skyLight: null };
  const mask = 1n << BigInt(section);
  return {
    light: column.blockLight & mask ? (block?.light ?? null) : null,
    skyLight: column.skyLight & mask ? (block?.skyLight ?? null) : null,
  };
}

function maxNullableLight(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/**
 * Reads avatar light cleanly, checking both feet and head (+1y) when the avatar stands inside a
 * non-air partial block (stairs, slabs, `dirt_path`, farmland, carpets, beds, hoppers) whose
 * block cell stores `0/0` light in Minecraft's lighting engine.
 */
export function readLight(
  bot: Bot,
  store: ObservationStore,
  position: Vec3,
  block: { name?: string; light?: number; skyLight?: number } | null,
): { light: number | null; skyLight: number | null } {
  const feetLight = readCellLight(bot, store, position, block);
  const feetIsNonAir = Boolean(block && typeof block.name === "string" && !isAirBlock(block.name));
  if (!feetIsNonAir) return feetLight;
  const headPos = position.offset(0, 1, 0);
  const headBlock = typeof bot.blockAt === "function" ? bot.blockAt(headPos.floored()) : null;
  const headLight = readCellLight(bot, store, headPos, headBlock);
  return {
    light: maxNullableLight(feetLight.light, headLight.light),
    skyLight: maxNullableLight(feetLight.skyLight, headLight.skyLight),
  };
}

/**
 * Samples the avatar's live local `blockLight` (0..15) for atmosphere rendering without requiring
 * `ObservationStore`. Falls back to the eye cell when standing inside non-air partial blocks.
 */
export function sampleAvatarBlockLight(bot: Bot): number | null {
  if (!bot.entity || typeof bot.blockAt !== "function") return null;
  const feetCell = bot.entity.position.floored();
  const feet = bot.blockAt(feetCell);
  const feetLight = typeof feet?.light === "number" ? feet.light : null;
  if (!feet || isAirBlock(feet.name)) return feetLight;
  const head = bot.blockAt(feetCell.offset(0, 1, 0));
  const headLight = typeof head?.light === "number" ? head.light : null;
  return maxNullableLight(feetLight, headLight);
}

/**
 * Computes effective ambient light combining block light (torches/lava) and
 * time/weather-adjusted sky light so sunlit surface terrain is never misreported as pitch dark.
 */
export function computeEffectiveLightLevel(
  feetBlock: { light?: number | null; skyLight?: number | null } | null | undefined,
  timeOfDay: number,
  weather: string,
  dimension: string,
): number | null {
  if (typeof feetBlock?.light !== "number") return null;
  const blockLight = feetBlock.light;
  const skyLight = feetBlock?.skyLight;
  if (typeof skyLight !== "number") {
    return blockLight;
  }
  const isOverworld = !dimension || dimension.includes("overworld");
  if (!isOverworld) {
    return blockLight;
  }
  const wrappedTick = ((timeOfDay % 24_000) + 24_000) % 24_000;
  let effectiveSkyLight = 0;
  if (wrappedTick >= 1_000 && wrappedTick < 12_000) {
    effectiveSkyLight =
      weather === "thunder"
        ? Math.max(0, skyLight - 5)
        : weather === "rain"
          ? Math.max(0, skyLight - 3)
          : skyLight;
  } else if (wrappedTick < 1_000 || wrappedTick < 13_500 || wrappedTick >= 23_000) {
    effectiveSkyLight = Math.max(0, skyLight - 4);
  }
  return Math.max(blockLight, effectiveSkyLight);
}

export function readCompassBlocks(bot: Bot) {
  const { x, y, z } = bot.entity.position.floored();
  const samples: Record<string, (string | null)[]> = {};
  for (const { name, dx, dz } of COMPASS_DIRECTIONS) {
    const blocks: (string | null)[] = [];
    for (const distance of [8, 15, 22]) {
      const probeX = Math.round(x + dx * distance);
      const probeZ = Math.round(z + dz * distance);
      for (let offset = -3; offset <= 4; offset++) {
        const point = new Vec3(probeX, y + offset, probeZ);
        blocks.push(bot.blockAt(point)?.name ?? null);
      }
    }
    samples[name] = blocks;
  }
  return samples;
}

export function readLocalTerrain(bot: Bot) {
  const origin = bot.entity.position.floored();
  return Object.fromEntries(
    COMPASS_DIRECTIONS.map(({ name, dx, dz }) => [
      name,
      [1, 2, 4, 7].map((range) => {
        const pos = origin.offset(Math.round(dx * range), 0, Math.round(dz * range));
        const ground = bot.blockAt(pos.offset(0, -1, 0));
        const feet = bot.blockAt(pos);
        const head = bot.blockAt(pos.offset(0, 1, 0));
        if (!ground || !feet || !head) return null;
        const top = [head, feet, ground].find((b) => !isAirBlock(b.name));
        if (!top) return "drop";
        if (top.name === "water") {
          const bottom = bot.blockAt(top.position.offset(0, -1, 0));
          return bottom?.boundingBox === "block" ? "shallow water" : "water, depth unknown";
        }
        return top === ground ? top.name : "obstacle " + top.name;
      }),
    ]),
  );
}

/**
 * Fast (< 0.02 ms) 8-direction solid-rock wall pre-check: marks a compass heading blocked only when
 * BOTH range 1 and range 2 lack any 2-block-high passable space across `dy in {-1, 0, +1}`.
 * Preserves surface navigation around 1-block pillars/trees while hiding dead-end cave walls.
 */
export function readBlockedCompassDirections(bot: Bot): string[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position.floored();
  const isPassable = (pos: Vec3): boolean => {
    const feet = bot.blockAt(pos);
    const head = bot.blockAt(pos.offset(0, 1, 0));
    if (!feet || !head) return true; // Do not assume unloaded/mock cells are solid walls.
    if (feet.name === "lava" || head.name === "lava") return false;
    const feetOpen = feet.boundingBox !== "block" || isDoorLikeBlock(feet.name);
    const headOpen = head.boundingBox !== "block" || isDoorLikeBlock(head.name);
    return feetOpen && headOpen;
  };
  const blocked: string[] = [];
  for (const { name, dx, dz } of COMPASS_DIRECTIONS) {
    const sx = Math.sign(dx);
    const sz = Math.sign(dz);
    let anyPassableAtR1 = false;
    let anyPassableAtR2 = false;
    for (const dy of [-1, 0, 1]) {
      if (!anyPassableAtR1 && isPassable(origin.offset(sx, dy, sz))) anyPassableAtR1 = true;
      if (!anyPassableAtR2 && isPassable(origin.offset(sx * 2, dy, sz * 2))) anyPassableAtR2 = true;
      if (anyPassableAtR1 || anyPassableAtR2) break;
    }
    if (!anyPassableAtR1 && !anyPassableAtR2) {
      blocked.push(name);
    }
  }
  return blocked;
}
