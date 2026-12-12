/**
 * Observation Read (`observation/read/sensors.ts`) — Pure read-only factual sensors over
 * Mineflayer's live world state.
 *
 * Responsibility: Read inventory, gear, oxygen, light, biome, compass/relative bearings,
 * nearby hostiles, players (raw pose/yaw/pitch only), drops, animals, unranked interactables,
 * world text labels, structures, and mature crops.
 * Non-responsibility: Zero write side effects (never mutates `WorldRecord`) and zero interpretive
 * scoring/ranking/gaze narration (those belong in `projection/salience.ts`).
 */

import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

import {
  classifyInteractableBlock,
  type InteractableCategory,
  isContainerBlock,
  isDoorLikeBlock,
  isFurnaceBlock,
  MATURE_CROP_MAX_AGE,
} from "../../knowledge/blocks.js";
import {
  getBreedingItemsForAnimal,
  isHostileMob,
  isPassiveFoodAnimal,
  isVehicleOrMount,
  NEUTRAL_MOB_NAMES,
  RANGED_HOSTILE_NAMES,
} from "../../knowledge/entities.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { extractEntityDisplayName } from "../decode/entities.js";
import { extractItemRichInfo } from "../decode/items.js";
import type { WorldRecord } from "../record/world_record.js";

const ARMOR_TIER_RANKS: Record<string, number> = {
  leather: 1,
  golden: 2,
  chainmail: 3,
  iron: 4,
  diamond: 5,
  netherite: 6,
};

export const COMPASS_DIRECTIONS: ReadonlyArray<{ name: string; dx: number; dz: number }> = [
  { name: "N", dx: 0, dz: -1 },
  { name: "NE", dx: 0.707, dz: -0.707 },
  { name: "E", dx: 1, dz: 0 },
  { name: "SE", dx: 0.707, dz: 0.707 },
  { name: "S", dx: 0, dz: 1 },
  { name: "SW", dx: -0.707, dz: 0.707 },
  { name: "W", dx: -1, dz: 0 },
  { name: "NW", dx: -0.707, dz: -0.707 },
];

export const FLOWER_BLOCK_NAMES = new Set([
  "dandelion",
  "poppy",
  "blue_orchid",
  "allium",
  "azure_bluet",
  "red_tulip",
  "orange_tulip",
  "white_tulip",
  "pink_tulip",
  "oxeye_daisy",
  "cornflower",
  "lily_of_the_valley",
  "sunflower",
  "lilac",
  "rose_bush",
  "peony",
  "pink_petals",
]);

/**
 * Pure factual observation of a nearby player (raw yaw/pitch/position; no interpretive narration).
 */
export interface NearbyPlayerFact {
  username: string;
  distance_m: number;
  relative_dir: string;
  compass: string;
  pos: { x: number; y: number; z: number };
  /** Unrounded entity position used by `observation/read/snapshot.ts` to update `WorldRecord` and by `projection/` for gaze rays. */
  rawPosition: Vec3;
  height_diff: number;
  yaw: number;
  pitch: number;
  rawYaw: number;
  rawPitch: number;
  is_sneaking: boolean;
  held_item: string | null;
  under_attack_by: string[];
}

export interface HostileInfo {
  name: string;
  display_name?: string;
  id: number;
  distance: number;
  pos: Vec3;
  relative_dir: string;
  is_ranged: boolean;
  is_neutral: boolean;
  near_player: string | null;
}

export interface NearbyDropInfo {
  id: number;
  distance_m: number;
  item_name: string | null;
  custom_name?: string;
}

export interface NearbyAnimalInfo {
  name: string;
  id: number;
  distance_m: number;
}

export interface NearbyInteractable {
  target: string;
  kind: "block" | "entity";
  category: InteractableCategory | "vehicle" | "npc" | "animal";
  distance_m: number;
  pos: { x: number; y: number; z: number };
  open?: boolean;
  display_name?: string;
  known_items_count?: number;
}

export interface NearbyWorldLabel {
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

export function summarizeInventory(bot: Bot): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of bot.inventory.items()) {
    counts[item.name] = (counts[item.name] ?? 0) + item.count;
  }
  return counts;
}

export function countInventoryItem(bot: Bot, itemName: string): number {
  return bot.inventory
    .items()
    .filter((item) => item.name === itemName)
    .reduce((total, item) => total + item.count, 0);
}

export function getPickaxeTier(inventoryCounts: Record<string, number>): number {
  if (inventoryCounts["netherite_pickaxe"]) return 5;
  if (inventoryCounts["diamond_pickaxe"]) return 4;
  if (inventoryCounts["iron_pickaxe"]) return 3;
  if (inventoryCounts["stone_pickaxe"]) return 2;
  if (inventoryCounts["wooden_pickaxe"] || inventoryCounts["golden_pickaxe"]) return 1;
  return 0;
}

export function findBestWeaponName(bot: Bot): string | null {
  const materialTiers = ["netherite", "diamond", "iron", "stone", "golden", "wooden"];
  const inventoryItems = bot.inventory.items();
  for (const tier of materialTiers) {
    const sword = inventoryItems.find((item) => item.name === `${tier}_sword`);
    if (sword) return sword.name;
  }
  for (const tier of materialTiers) {
    const axe = inventoryItems.find((item) => item.name === `${tier}_axe`);
    if (axe) return axe.name;
  }
  const specialWeapon = inventoryItems.find(
    (item) => item.name === "trident" || item.name === "mace",
  );
  return specialWeapon?.name ?? null;
}

export function findBestPickaxeInfo(
  bot: Bot,
): { name: string; durabilityPct: number | null } | null {
  const materialTiers = ["netherite", "diamond", "iron", "stone", "golden", "wooden"];
  const inventoryItems = bot.inventory.items();
  for (const tier of materialTiers) {
    const pickaxe = inventoryItems.find((item) => item.name === `${tier}_pickaxe`);
    if (pickaxe) {
      const maxDurability = (pickaxe as unknown as { maxDurability?: number }).maxDurability;
      const durabilityUsed = (pickaxe as unknown as { durabilityUsed?: number }).durabilityUsed;
      const durabilityPct =
        typeof maxDurability === "number" &&
        maxDurability > 0 &&
        typeof durabilityUsed === "number"
          ? Math.max(0, Math.round(((maxDurability - durabilityUsed) / maxDurability) * 100))
          : null;
      return { name: pickaxe.name, durabilityPct };
    }
  }
  return null;
}

export function getArmorTierRank(itemName: string): number {
  const materialPrefix = itemName.split("_")[0] ?? "";
  return ARMOR_TIER_RANKS[materialPrefix] ?? 0;
}

export function hasUnequippedBetterGear(bot: Bot): boolean {
  const slots = bot.inventory.slots;
  const offhandItem = slots[45];
  if (
    (!offhandItem || offhandItem.name !== "shield") &&
    bot.inventory.items().some((item) => item.name === "shield")
  ) {
    return true;
  }
  const armorChecks: Array<{ slotIndex: number; suffix: string }> = [
    { slotIndex: 5, suffix: "_helmet" },
    { slotIndex: 6, suffix: "_chestplate" },
    { slotIndex: 7, suffix: "_leggings" },
    { slotIndex: 8, suffix: "_boots" },
  ];
  for (const { slotIndex, suffix } of armorChecks) {
    const equippedItem = slots[slotIndex];
    const equippedRank = equippedItem ? getArmorTierRank(equippedItem.name) : 0;
    for (const item of bot.inventory.items()) {
      if (item.name.endsWith(suffix) && getArmorTierRank(item.name) > equippedRank) {
        return true;
      }
    }
  }
  return false;
}

export function getCompassDirectionFromDelta(deltaX: number, deltaZ: number): string {
  const angleRadians = Math.atan2(deltaX, -deltaZ);
  const degrees = ((angleRadians * 180) / Math.PI + 360) % 360;
  const directionIndex = Math.round(degrees / 45) % 8;
  return COMPASS_DIRECTIONS[directionIndex]!.name;
}

export function getRelativeDirection(bot: Bot, targetPosition: Vec3): string {
  const botPosition = bot.entity.position;
  const deltaX = targetPosition.x - botPosition.x;
  const deltaZ = targetPosition.z - botPosition.z;
  const yaw = bot.entity.yaw;
  const forwardX = -Math.sin(yaw);
  const forwardZ = -Math.cos(yaw);
  const rightX = Math.cos(yaw);
  const rightZ = -Math.sin(yaw);
  const forwardProjection = deltaX * forwardX + deltaZ * forwardZ;
  const rightProjection = deltaX * rightX + deltaZ * rightZ;
  const degrees = (Math.atan2(rightProjection, forwardProjection) * 180) / Math.PI;
  if (Math.abs(degrees) <= 35) return "ahead";
  if (Math.abs(degrees) >= 145) return "behind";
  if (degrees > 35 && degrees < 115) return "right";
  if (degrees >= 115) return "behind-right";
  if (degrees < -35 && degrees > -115) return "left";
  return "behind-left";
}

export function isBuiltBlockName(blockName: string): boolean {
  return (
    blockName.endsWith("_planks") ||
    blockName.endsWith("_door") ||
    blockName.endsWith("_glass") ||
    blockName.endsWith("_glass_pane") ||
    blockName.endsWith("_stairs") ||
    blockName.endsWith("_slab") ||
    blockName.endsWith("_fence") ||
    blockName.endsWith("_bed") ||
    blockName === "glass" ||
    isContainerBlock(blockName) ||
    isFurnaceBlock(blockName) ||
    blockName === "crafting_table" ||
    blockName === "torch" ||
    blockName === "wall_torch" ||
    blockName === "lantern" ||
    blockName.includes("bricks")
  );
}

/**
 * Checks whether a natural tree log is standalone (not directly adjacent to constructed planks,
 * doors, glass, beds, or chests) when autonomously selecting a tree candidate by block name
 * (never restricts an explicit coordinate).
 */
export function isWildTreeLog(bot: Bot, position: Vec3 | null | undefined): boolean {
  if (!position) return true;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        const neighbor = bot.blockAt(position.offset(dx, dy, dz));
        if (
          neighbor &&
          (neighbor.name.endsWith("_planks") ||
            neighbor.name.endsWith("_door") ||
            neighbor.name.endsWith("_glass") ||
            neighbor.name === "glass" ||
            neighbor.name === "chest" ||
            neighbor.name.endsWith("_bed"))
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

export function findNearestHostiles(bot: Bot, maxDistance = 24): HostileInfo[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const otherPlayerPositions: Array<{ username: string; pos: Vec3 }> = [];
  for (const [username, player] of Object.entries(bot.players)) {
    if (username === bot.username || !player.entity) continue;
    otherPlayerPositions.push({ username, pos: player.entity.position });
  }

  const hostiles: HostileInfo[] = [];
  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity === bot.entity || !entity.name) continue;
    if (!isHostileMob(bot, entity.name)) continue;
    const distance = entity.position.distanceTo(origin);
    if (distance > maxDistance) continue;

    let nearPlayer: string | null = null;
    for (const playerEntry of otherPlayerPositions) {
      if (entity.position.distanceTo(playerEntry.pos) <= 7.5) {
        nearPlayer = playerEntry.username;
        break;
      }
    }
    const displayName = extractEntityDisplayName(entity);
    hostiles.push({
      name: entity.name,
      ...(displayName ? { display_name: displayName } : {}),
      id: entity.id,
      distance,
      pos: entity.position.clone(),
      relative_dir: getRelativeDirection(bot, entity.position),
      is_ranged: RANGED_HOSTILE_NAMES.has(entity.name),
      is_neutral: NEUTRAL_MOB_NAMES.has(entity.name),
      near_player: nearPlayer,
    });
  }
  hostiles.sort((a, b) => a.distance - b.distance);
  return hostiles;
}

export function detectBiomeName(bot: Bot, position: Vec3): string {
  try {
    const world = bot.world as unknown as { getBiome?: (pos: Vec3) => number } | undefined;
    const biomeId = world?.getBiome?.(position.floored());
    if (typeof biomeId === "number") {
      const registry = getMinecraftRegistry(bot);
      const biomeEntry = (registry.biomes as Record<number, { name?: string }> | undefined)?.[
        biomeId
      ];
      if (biomeEntry?.name) return biomeEntry.name;
    }
  } catch {
    // Ignore in minimal mock bots.
  }
  return "overworld";
}

export function findMatureCrops(bot: Bot, maxDistance = 18): Vec3[] {
  if (!bot.entity) return [];
  try {
    const candidatePositions = bot.findBlocks({
      matching: (block) => Object.prototype.hasOwnProperty.call(MATURE_CROP_MAX_AGE, block.name),
      maxDistance,
      count: 16,
    });
    const maturePositions: Vec3[] = [];
    for (const position of candidatePositions) {
      const block = bot.blockAt(position);
      if (!block) continue;
      const maxAge = MATURE_CROP_MAX_AGE[block.name];
      if (maxAge !== undefined && (block.metadata ?? 0) >= maxAge) {
        maturePositions.push(position.clone());
      }
    }
    return maturePositions;
  } catch {
    return [];
  }
}

/**
 * Pure read-only scan of nearby players (returns raw pose/yaw/pitch without mutating `WorldRecord`).
 */
export function findNearbyPlayers(
  bot: Bot,
  hostiles: readonly HostileInfo[],
  maxDistance = 64,
): NearbyPlayerFact[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const players: NearbyPlayerFact[] = [];

  for (const [username, player] of Object.entries(bot.players)) {
    if (username === bot.username || !player.entity) continue;
    const playerEntity = player.entity;
    const playerPosition = playerEntity.position;
    const distance = playerPosition.distanceTo(origin);
    if (distance > maxDistance) continue;

    const heldItem =
      (playerEntity as unknown as { heldItem?: { name?: string } | null }).heldItem?.name ?? null;
    const playerYaw = typeof playerEntity.yaw === "number" ? playerEntity.yaw : 0;
    const playerPitch = typeof playerEntity.pitch === "number" ? playerEntity.pitch : 0;
    const entityFlags = (playerEntity as unknown as { metadata?: unknown[] }).metadata?.[0];
    const isSneaking = typeof entityFlags === "number" && (entityFlags & 0x02) !== 0;
    const nearbyThreats = hostiles
      .filter((hostile) => !hostile.is_neutral && hostile.pos.distanceTo(playerPosition) <= 8.0)
      .slice(0, 3)
      .map((hostile) => `${hostile.name}@${hostile.pos.distanceTo(playerPosition).toFixed(1)}m`);

    players.push({
      username,
      distance_m: Number(distance.toFixed(1)),
      relative_dir: getRelativeDirection(bot, playerPosition),
      compass: getCompassDirectionFromDelta(
        playerPosition.x - origin.x,
        playerPosition.z - origin.z,
      ),
      pos: {
        x: Math.round(playerPosition.x),
        y: Math.round(playerPosition.y),
        z: Math.round(playerPosition.z),
      },
      rawPosition: playerPosition.clone(),
      height_diff: Math.round(playerPosition.y - origin.y),
      yaw: Number(playerYaw.toFixed(2)),
      pitch: Number(playerPitch.toFixed(2)),
      rawYaw: playerYaw,
      rawPitch: playerPitch,
      is_sneaking: isSneaking,
      held_item: heldItem,
      under_attack_by: nearbyThreats,
    });
  }

  players.sort((a, b) => a.distance_m - b.distance_m);
  return players;
}

export function findNearbyDrops(bot: Bot, maxDistance = 14): NearbyDropInfo[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const registry = getMinecraftRegistry(bot);
  const drops: NearbyDropInfo[] = [];

  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity === bot.entity || entity.name !== "item") continue;
    const distance = entity.position.distanceTo(origin);
    if (distance > maxDistance) continue;
    let itemName: string | null = null;
    let customName: string | undefined;
    try {
      const droppedItem = (entity as unknown as { getDroppedItem?: () => unknown }).getDroppedItem?.();
      const richInfo = extractItemRichInfo(droppedItem, registry, 1);
      if (richInfo) {
        itemName = richInfo.name;
        customName = richInfo.custom_name;
      }
    } catch {
      // Ignore incompatible dropped-item metadata shape.
    }
    drops.push({
      id: entity.id,
      distance_m: Number(distance.toFixed(1)),
      item_name: itemName,
      ...(customName ? { custom_name: customName } : {}),
    });
  }
  drops.sort((a, b) => a.distance_m - b.distance_m);
  return drops;
}

export function findNearbyAnimals(bot: Bot, maxDistance = 20): NearbyAnimalInfo[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const animals: NearbyAnimalInfo[] = [];
  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity === bot.entity || !entity.name || !isPassiveFoodAnimal(bot, entity.name)) {
      continue;
    }
    const distance = entity.position.distanceTo(origin);
    if (distance <= maxDistance) {
      animals.push({ name: entity.name, id: entity.id, distance_m: Number(distance.toFixed(1)) });
    }
  }
  animals.sort((a, b) => a.distance_m - b.distance_m);
  return animals;
}

/**
 * Pure factual scan of nearby interactable blocks (beds, containers, doors, switches, stations,
 * plugin blocks) and interactable entities (vehicles, mounts, villagers, breedable animals),
 * deduplicated by closest target without heuristic priority ranking (ranking happens in `projection/`).
 */
export function scanNearbyInteractables(
  bot: Bot,
  worldRecord: WorldRecord,
  inventoryCounts: Record<string, number>,
  maxDistance = 18,
): NearbyInteractable[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const closestByTarget = new Map<string, NearbyInteractable>();

  const blockPositions = bot.findBlocks({
    matching: (block) => Boolean(block?.name) && classifyInteractableBlock(block.name) !== null,
    maxDistance,
    count: 64,
  });

  for (const position of blockPositions) {
    const block = bot.blockAt(position);
    if (!block) continue;
    const category = classifyInteractableBlock(block.name);
    if (!category) continue;
    const distanceMeters = Number(position.distanceTo(origin).toFixed(1));
    const existing = closestByTarget.get(block.name);
    if (existing && existing.distance_m <= distanceMeters) continue;

    const properties = (
      block as unknown as { getProperties?: () => Record<string, unknown> }
    ).getProperties?.();
    const record: NearbyInteractable = {
      target: block.name,
      kind: "block",
      category,
      distance_m: distanceMeters,
      pos: { x: position.x, y: position.y, z: position.z },
    };
    if (isDoorLikeBlock(block.name) && properties && typeof properties["open"] === "boolean") {
      record.open = properties["open"];
    }
    if (isContainerBlock(block.name)) {
      const remembered = worldRecord.getContainerAt(position);
      if (remembered) {
        record.known_items_count = Object.values(remembered.items).reduce(
          (sum, count) => sum + count,
          0,
        );
      }
    }
    closestByTarget.set(block.name, record);
  }

  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity === bot.entity || !entity.name) continue;
    const distanceMeters = Number(entity.position.distanceTo(origin).toFixed(1));
    if (distanceMeters > 14) continue;

    let category: NearbyInteractable["category"] | null = null;
    if (isVehicleOrMount(bot, entity.name)) {
      category = "vehicle";
    } else if (entity.name === "villager" || entity.name === "wandering_trader") {
      category = "npc";
    } else {
      const breedingItems = getBreedingItemsForAnimal(entity.name);
      if (breedingItems.some((itemName) => (inventoryCounts[itemName] ?? 0) > 0)) {
        category = "animal";
      }
    }
    if (!category) continue;

    const existing = closestByTarget.get(entity.name);
    if (existing && existing.distance_m <= distanceMeters) continue;
    const displayName = extractEntityDisplayName(entity);
    closestByTarget.set(entity.name, {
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

  return [...closestByTarget.values()];
}

/**
 * Scans nearby world text labels/holograms (named `armor_stand`, `text_display`, named NPCs/mobs)
 * so plugin markers (Waystones, AxGraves, Brewery, LevelledMobs) are perceived uniformly.
 */
export function scanNearbyWorldLabels(bot: Bot, maxDistance = 18): NearbyWorldLabel[] {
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

export function scanNearbyStructuresSummary(bot: Bot): NearbyStructuresSummary {
  if (!bot.entity) return { built_block_count: 0, center: null, highlights: [] };
  const positions = bot.findBlocks({
    matching: (block) => isBuiltBlockName(block.name),
    maxDistance: 22,
    count: 64,
  });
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

/**
 * Computes accurate oxygen level while guarding against Paper 1.21.4 / plugin
 * entity-metadata glitches that emit spurious `oxygenLevel` readings on dry land.
 */
export function computeEffectiveOxygen(
  bot: Bot,
  position: Vec3,
): { oxygen: number; isSubmerged: boolean } {
  const headBlock = bot.blockAt(position.offset(0, 1.62, 0));
  const inWater = Boolean(
    (bot.entity as unknown as { isInWater?: boolean } | undefined)?.isInWater,
  );
  const isSubmerged = headBlock?.name === "water" || inWater;
  if (!isSubmerged) {
    return { oxygen: 20, isSubmerged: false };
  }
  const rawOxygen = Math.round(bot.oxygenLevel ?? 20);
  return { oxygen: Math.max(0, Math.min(20, rawOxygen)), isSubmerged: true };
}

/**
 * Computes effective ambient light combining block light (torches/lava) and
 * time/weather-adjusted sky light so sunlit surface terrain is never misreported as pitch dark.
 */
export function computeEffectiveLightLevel(
  feetBlock: { light?: number; skyLight?: number } | null | undefined,
  timeOfDay: number,
  weather: string,
  dimension: string,
): number {
  const blockLight = typeof feetBlock?.light === "number" ? feetBlock.light : 15;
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
