/**
 * Observation Read (`observation/read/villagers.ts`) — Pure read helpers for:
 *  - `query(kind="villagers")`: fuses live tracked `villager` & `wandering_trader` entities
 *    (all 15 professions, biome, career level, baby flag) with cached `WorldRecord` trade tables
 *    searchable by profession, sold item name, AND enchantment name (e.g. `"mending"`).
 *  - `inspectBookshelfRing(bot, tablePos)`: exact Java 1.21.4 5x5x2 bookshelf & inner air-ring
 *    obstruction diagnostic for Enchanting Tables.
 *  - `measureBeaconPyramidTier(bot, beaconPos)`: exact 4-layer metal/gem pyramid tier & sky-access
 *    check for Beacons.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { isAirBlock } from "../../knowledge/blocks.js";
import {
  BEACON_BASE_BLOCKS,
  ENCHANTING_BOOKSHELF_OFFSETS,
  maxEnchantLevelForBookshelves,
  PROFESSION_TO_WORKSTATION,
} from "../../knowledge/economy.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { describeRelativeOffset } from "../../shared/coords.js";
import { decodeVillagerMetadata } from "../decode/entities.js";
import type { ObservationStore } from "../record/store.js";
import type { VillagerTradeOffer } from "../record/world_record.js";

export interface BookshelfRingReport {
  pos: { x: number; y: number; z: number };
  valid_bookshelves: number;
  total_bookshelves_in_ring: number;
  max_enchant_level: number;
  obstructions: Array<{
    pos: { x: number; y: number; z: number };
    block: string;
    blocked_shelf: { x: number; y: number; z: number };
  }>;
}

/**
 * Inspects the exact Java 1.21.4 5x5x2 bookshelf ring around an `enchanting_table` and identifies
 * every inner air-ring obstruction (torch, carpet, slab, grass, etc.) blocking bookshelf power!
 */
export function inspectBookshelfRing(bot: Bot, tablePos: Vec3): BookshelfRingReport {
  const base = tablePos.floored();
  let valid = 0;
  let totalShelves = 0;
  const obstructions: BookshelfRingReport["obstructions"] = [];
  const seenObstructions = new Set<string>();

  for (const { shelf, airCheck } of ENCHANTING_BOOKSHELF_OFFSETS) {
    const shelfPos = base.offset(shelf[0], shelf[1], shelf[2]);
    const shelfBlk = bot.blockAt(shelfPos);
    if (!shelfBlk || shelfBlk.name !== "bookshelf") continue;
    totalShelves++;

    const airPos = base.offset(airCheck[0], airCheck[1], airCheck[2]);
    const airBlk = bot.blockAt(airPos);
    const airBasePos = base.offset(airCheck[0], 0, airCheck[2]);
    const airBaseBlk = shelf[1] === 1 ? bot.blockAt(airBasePos) : airBlk;

    const blockedPrimary = airBlk && !isAirBlock(airBlk.name);
    const blockedLower = shelf[1] === 1 && airBaseBlk && !isAirBlock(airBaseBlk.name);

    if (!blockedPrimary && !blockedLower) {
      valid++;
    } else {
      const culpritPos = blockedPrimary ? airPos : airBasePos;
      const culpritBlk = blockedPrimary ? airBlk : airBaseBlk;
      const key = `${culpritPos.x},${culpritPos.y},${culpritPos.z}`;
      if (!seenObstructions.has(key)) {
        seenObstructions.add(key);
        obstructions.push({
          pos: { x: culpritPos.x, y: culpritPos.y, z: culpritPos.z },
          block: culpritBlk?.name ?? "unknown",
          blocked_shelf: { x: shelfPos.x, y: shelfPos.y, z: shelfPos.z },
        });
      }
    }
  }

  return {
    pos: { x: base.x, y: base.y, z: base.z },
    valid_bookshelves: Math.min(15, valid),
    total_bookshelves_in_ring: totalShelves,
    max_enchant_level: maxEnchantLevelForBookshelves(valid),
    obstructions,
  };
}

export interface BeaconPyramidReport {
  pos: { x: number; y: number; z: number };
  tier: number;
  sky_clear: boolean;
  blocked_sky_at?: { x: number; y: number; z: number; block: string };
}

/** Measures the exact active Beacon pyramid tier (`0..4`) and vertical sky-beam unobstructedness. */
export function measureBeaconPyramidTier(bot: Bot, beaconPos: Vec3): BeaconPyramidReport {
  const base = beaconPos.floored();
  let tier = 0;
  for (let layer = 1; layer <= 4; layer++) {
    let complete = true;
    const y = base.y - layer;
    for (let dx = -layer; dx <= layer && complete; dx++) {
      for (let dz = -layer; dz <= layer && complete; dz++) {
        const blk = bot.blockAt(new Vec3(base.x + dx, y, base.z + dz));
        if (!blk || !BEACON_BASE_BLOCKS.has(blk.name)) {
          complete = false;
        }
      }
    }
    if (!complete) break;
    tier = layer;
  }

  // Beacon beams pass through air, glass, tinted? (tinted_glass blocks), bedrock, water.
  let skyClear = true;
  let blockedSkyAt: BeaconPyramidReport["blocked_sky_at"];
  for (let y = base.y + 1; y <= Math.min(319, base.y + 64); y++) {
    const blk = bot.blockAt(new Vec3(base.x, y, base.z));
    if (!blk || isAirBlock(blk.name)) continue;
    const n = blk.name;
    if (
      n === "bedrock" ||
      n === "water" ||
      n === "glass" ||
      n.endsWith("_stained_glass") ||
      n.endsWith("_glass_pane") ||
      n === "glass_pane"
    ) {
      continue;
    }
    skyClear = false;
    blockedSkyAt = { x: base.x, y, z: base.z, block: n };
    break;
  }

  return {
    pos: { x: base.x, y: base.y, z: base.z },
    tier,
    sky_clear: skyClear,
    ...(blockedSkyAt ? { blocked_sky_at: blockedSkyAt } : {}),
  };
}

export interface VillagerQueryRow {
  entity_id: number;
  uuid: string;
  ref: string | null;
  kind: "villager" | "wandering_trader";
  profession: string;
  workstation: string | null;
  biome: string;
  level: number;
  career: string;
  is_baby: boolean;
  live: boolean;
  pos: { x: number; y: number; z: number };
  distance_m: number;
  bearing: string | null;
  dy: number;
  inspected: boolean;
  experience: number | null;
  can_restock: boolean | null;
  offers: VillagerTradeOffer[];
}

function offerMatchesFilter(row: VillagerQueryRow, filterLower: string): boolean {
  if (row.profession.toLowerCase().includes(filterLower)) return true;
  if (row.kind.toLowerCase().includes(filterLower)) return true;
  if (row.biome.toLowerCase().includes(filterLower)) return true;
  if (row.workstation && row.workstation.toLowerCase().includes(filterLower)) return true;
  for (const offer of row.offers) {
    if (offer.input1.name.toLowerCase().includes(filterLower)) return true;
    if (offer.input2?.name.toLowerCase().includes(filterLower)) return true;
    if (offer.output.name.toLowerCase().includes(filterLower)) return true;
    if (offer.output.custom_name?.toLowerCase().includes(filterLower)) return true;
    if (offer.output.potion?.toLowerCase().includes(filterLower)) return true;
    if (offer.output.enchants?.some((e) => e.name.toLowerCase().includes(filterLower))) return true;
  }
  return false;
}

/**
 * Combines live tracked `villager` & `wandering_trader` entities with archived `WorldRecord` trade
 * offers, supporting deep filtering by profession, item name, OR enchantment name (e.g. `"mending"`).
 */
export function readVillagers(
  bot: Bot,
  store: ObservationStore,
  options: {
    center?: Vec3;
    radius?: number;
    query?: string;
  } = {},
): VillagerQueryRow[] {
  const registry = getMinecraftRegistry(bot);
  const origin = options.center ?? bot.entity?.position ?? new Vec3(0, 64, 0);
  const radius = Math.max(4, Math.min(96, options.radius ?? 48));
  const filterLower = options.query?.trim().toLowerCase() || "";
  const seenUuids = new Set<string>();
  const rows: VillagerQueryRow[] = [];

  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity || !entity.isValid) continue;
    if (entity.name !== "villager" && entity.name !== "wandering_trader") continue;
    const dist = entity.position.distanceTo(origin);
    if (dist > radius) continue;

    const meta = decodeVillagerMetadata(entity, registry);
    if (!meta) continue;
    const uuid = entity.uuid ?? `entity-${entity.id}`;
    seenUuids.add(uuid);
    const archived = store.worldRecord.getVillagerRecord(uuid);
    const profession =
      entity.name === "wandering_trader" ? "wandering_trader" : meta.profession_name;

    const rel = describeRelativeOffset(origin, entity.position);
    const row: VillagerQueryRow = {
      entity_id: entity.id,
      uuid,
      ref: store.entityRef(entity.id, entity.uuid),
      kind: entity.name,
      profession,
      workstation: PROFESSION_TO_WORKSTATION[profession] ?? null,
      biome: meta.type_name,
      level: archived?.level ?? meta.level,
      career: meta.level_name,
      is_baby: meta.is_baby,
      live: true,
      pos: {
        x: Math.round(entity.position.x),
        y: Math.round(entity.position.y),
        z: Math.round(entity.position.z),
      },
      distance_m: Number(dist.toFixed(1)),
      bearing: rel.bearing,
      dy: rel.dy,
      inspected: Boolean(archived && archived.offers.length > 0),
      experience: archived?.experience ?? null,
      can_restock: archived?.canRestock ?? null,
      offers: archived?.offers ?? [],
    };
    if (!filterLower || offerMatchesFilter(row, filterLower)) {
      rows.push(row);
    }
  }

  // Also include archived villagers outside live tracking range if they match (e.g. village trading hall).
  for (const archived of store.worldRecord.listVillagerRecords()) {
    if (seenUuids.has(archived.uuid)) continue;
    const dist = archived.lastPos.distanceTo(origin);
    if (dist > Math.max(radius, 96)) continue;
    const rel = describeRelativeOffset(origin, archived.lastPos);
    const row: VillagerQueryRow = {
      entity_id: archived.entityId,
      uuid: archived.uuid,
      ref: null,
      kind: archived.isWanderingTrader ? "wandering_trader" : "villager",
      profession: archived.profession,
      workstation: PROFESSION_TO_WORKSTATION[archived.profession] ?? null,
      biome: archived.biome,
      level: archived.level,
      career: archived.isWanderingTrader ? "wandering_trader" : String(archived.level),
      is_baby: false,
      live: false,
      pos: { x: archived.lastPos.x, y: archived.lastPos.y, z: archived.lastPos.z },
      distance_m: Number(dist.toFixed(1)),
      bearing: rel.bearing,
      dy: rel.dy,
      inspected: archived.offers.length > 0,
      experience: archived.experience,
      can_restock: archived.canRestock,
      offers: archived.offers,
    };
    if (!filterLower || offerMatchesFilter(row, filterLower)) {
      rows.push(row);
    }
  }

  rows.sort((a, b) => a.distance_m - b.distance_m);
  return rows;
}
