/**
 * Layer 1 (`perception/sensors.ts`) — Single-source live Minecraft world sensors.
 *
 * Every read-only sensor for the live world — inventory/gear, oxygen/light/biome, players & gaze,
 * hostiles, drops, animals, interactables, plugin text displays/holograms, structures, dynamic
 * harvestables, mature crops, radius block/entity/container scanners, HUD, and open GUI windows —
 * lives here and is shared by `snapshot.ts`, `control/options.ts`, `control/query.ts`,
 * `control/reflex.ts`, and `motor/*`.
 *
 * Imports ONLY Layer 0 (`protocol/text.ts`) and Layer 1 (`catalog.ts`, `memory.ts`).
 * Never imports `motor/`, `control/`, or `runtime/`.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  canHarvestBlockDynamic,
  classifyInteractableBlock,
  type InteractableCategory,
  isContainerBlock,
  isDoorLikeBlock,
  isFurnaceBlock,
  isLogBlock,
  MATURE_CROP_MAX_AGE,
} from "../knowledge/blocks.js";
import {
  getBreedingItemsForAnimal,
  isHostileMob,
  isPassiveFoodAnimal,
  isVehicleOrMount,
  NEUTRAL_MOB_NAMES,
  RANGED_HOSTILE_NAMES,
} from "../knowledge/entities.js";
import { getMinecraftRegistry } from "../knowledge/registry.js";
import { extractEntityDisplayName } from "../observation/decode/entities.js";
import { extractItemRichInfo, type ItemRichInfo } from "../observation/decode/items.js";
import { extractComponentPlainText } from "../observation/decode/text.js";
import type { WorldMemory } from "./memory.js";

const ARMOR_TIER_RANKS: Record<string, number> = {
  leather: 1,
  golden: 2,
  chainmail: 3,
  iron: 4,
  diamond: 5,
  netherite: 6,
};

const COMPASS_DIRECTIONS: Array<{ name: string; dx: number; dz: number }> = [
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

export interface ChatCueRecord {
  text: string;
  timestampMs: number;
  isPlayerChat?: boolean;
}

export interface NearbyPlayerInfo {
  username: string;
  distance_m: number;
  relative_dir: string;
  compass: string;
  pos: { x: number; y: number; z: number };
  height_diff: number;
  yaw: number;
  pitch: number;
  is_sneaking: boolean;
  looking_at: string;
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

export interface HudSnapshot {
  action_bar: string | null;
  action_bar_age_ms: number | null;
  boss_bars: Array<{ title: string; health: number }>;
  scoreboard: { title: string; lines: string[] } | null;
}

export interface OpenWindowSummary {
  window_id: number;
  type: string;
  title: string;
  total_slots: number;
  slots: Array<{ slot: number; item: ItemRichInfo }>;
}

export interface ScannedBlockRecord {
  name: string;
  pos: { x: number; y: number; z: number };
  distance_m: number;
  category: InteractableCategory | null;
  properties?: Record<string, unknown>;
}

export interface ScannedEntityRecord {
  id: number;
  name: string;
  type: string;
  display_name?: string;
  category: string;
  pos: { x: number; y: number; z: number };
  distance_m: number;
  dropped_item?: Record<string, unknown>;
}

export interface ScannedContainerRecord {
  name: string;
  pos: { x: number; y: number; z: number };
  distance_m: number;
  inspected: boolean;
  known_items: Record<string, number> | null;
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

export function describePlayerGaze(
  bot: Bot,
  playerPosition: Vec3,
  playerYaw: number,
  playerPitch: number,
  botPosition: Vec3,
  timePhase: string,
): string {
  const forwardX = -Math.sin(playerYaw) * Math.cos(playerPitch);
  const forwardY = Math.sin(playerPitch);
  const forwardZ = -Math.cos(playerYaw) * Math.cos(playerPitch);
  const compass = getCompassDirectionFromDelta(forwardX, forwardZ);

  const vectorToBot = botPosition.offset(0, 1.4, 0).minus(playerPosition.offset(0, 1.62, 0));
  const distanceToBot = vectorToBot.norm();
  if (distanceToBot > 0.3 && distanceToBot <= 12) {
    const alignmentDot =
      (vectorToBot.x * forwardX + vectorToBot.y * forwardY + vectorToBot.z * forwardZ) /
      distanceToBot;
    if (alignmentDot >= 0.88) {
      return `looking at you (${distanceToBot.toFixed(1)}m)`;
    }
  }

  let sawWater = false;
  let sawTrees = false;
  for (const stepDistance of [3, 6, 9, 13]) {
    const probePos = playerPosition
      .offset(forwardX * stepDistance, 1.62 + forwardY * stepDistance, forwardZ * stepDistance)
      .floored();
    const block = bot.blockAt(probePos);
    if (!block || block.name === "air" || block.name === "cave_air") continue;
    if (isBuiltBlockName(block.name)) {
      return `facing ${compass}, looking at ${block.name} structure (${stepDistance}m)`;
    }
    if (block.name === "water") sawWater = true;
    else if (isLogBlock(block.name) || block.name.endsWith("_leaves")) sawTrees = true;
  }

  if (playerPitch > 0.35) {
    const skyLabel =
      timePhase === "dusk" ? "sunset sky" : timePhase === "night" ? "night sky" : "sky";
    return `looking up at ${skyLabel} (${compass})`;
  }
  const features: string[] = [];
  if (sawWater) features.push("water");
  if (sawTrees) features.push("trees");
  if (timePhase === "dusk" || timePhase === "dawn") features.push(`${timePhase} horizon`);
  return features.length > 0
    ? `facing ${compass} toward ${features.join(" & ")}`
    : `facing ${compass}`;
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

export function findNearbyPlayers(
  bot: Bot,
  hostiles: readonly HostileInfo[],
  memory: WorldMemory,
  timePhase = "day",
  maxDistance = 64,
): NearbyPlayerInfo[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const players: NearbyPlayerInfo[] = [];

  for (const [username, player] of Object.entries(bot.players)) {
    if (username === bot.username || !player.entity) continue;
    const playerEntity = player.entity;
    const playerPosition = playerEntity.position;
    const distance = playerPosition.distanceTo(origin);
    if (distance > maxDistance) continue;

    memory.recordPlayerSeen(username, playerPosition);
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
      height_diff: Math.round(playerPosition.y - origin.y),
      yaw: Number(playerYaw.toFixed(2)),
      pitch: Number(playerPitch.toFixed(2)),
      is_sneaking: isSneaking,
      looking_at: describePlayerGaze(bot, playerPosition, playerYaw, playerPitch, origin, timePhase),
      held_item: heldItem,
      under_attack_by: nearbyThreats,
    });
  }

  players.sort((a, b) => a.distance_m - b.distance_m);
  return players;
}

export function findNearbyDrops(
  bot: Bot,
  maxDistance = 14,
): Array<{ id: number; distance_m: number; item_name: string | null; custom_name?: string }> {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const registry = getMinecraftRegistry(bot);
  const drops: Array<{
    id: number;
    distance_m: number;
    item_name: string | null;
    custom_name?: string;
  }> = [];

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

export function findNearbyAnimals(
  bot: Bot,
  maxDistance = 20,
): Array<{ name: string; id: number; distance_m: number }> {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const animals: Array<{ name: string; id: number; distance_m: number }> = [];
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
 * Dynamically scans nearby interactable blocks (beds, containers, doors, switches, stations,
 * plugin blocks) and interactable entities (vehicles, mounts, villagers, breedable animals)
 * deduplicated by target name so `interact:<target>` emerges naturally from the live world.
 */
export function scanNearbyInteractables(
  bot: Bot,
  memory: WorldMemory,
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
      const remembered = memory.getContainerAt(position);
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

  const categoryPriority: Record<string, number> = {
    container: 100,
    bed: 95,
    door: 80,
    switch: 75,
    vehicle: 70,
    npc: 68,
    animal: 62,
    furnace: 55,
    station: 50,
    generic: 45,
  };
  const rankInteractable = (entry: NearbyInteractable): number => {
    if (entry.category === "door" && entry.target.endsWith("_trapdoor")) return 40;
    return categoryPriority[entry.category] ?? 0;
  };

  return [...closestByTarget.values()].sort(
    (a, b) => rankInteractable(b) - rankInteractable(a) || a.distance_m - b.distance_m,
  );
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
 * Dynamically discovers harvestable nearby blocks using `minecraft-data` `harvestTools`
 * (zero hardcoded block whitelist). Prioritizes ores, wild tree logs, stone, clay, sand/dirt,
 * and any block mentioned in recent chat cues.
 */
export function scanDynamicHarvestables(
  bot: Bot,
  recentKeywords: readonly string[],
  limit = 6,
): Array<{ name: string; distance_m: number; pos: Vec3 }> {
  if (!bot.entity) return [];
  const origin = bot.entity.position;

  const positions = bot.findBlocks({
    matching: (block) => {
      if (!block?.name) return false;
      if (
        block.name === "air" ||
        block.name === "cave_air" ||
        block.name === "void_air" ||
        block.name === "water" ||
        block.name === "lava" ||
        block.name === "bedrock"
      ) {
        return false;
      }
      if (
        block.name.endsWith("_leaves") ||
        block.name === "short_grass" ||
        block.name === "tall_grass" ||
        block.name === "fern"
      ) {
        return false;
      }
      // Don't offer interactable built fixtures as passive `mine:*` options (Brain can still `act(action="mine")` explicitly).
      if (classifyInteractableBlock(block.name) !== null || isBuiltBlockName(block.name)) {
        return false;
      }
      return canHarvestBlockDynamic(bot, block.name);
    },
    maxDistance: 24,
    count: 140,
  });

  const closestByName = new Map<string, { name: string; distance_m: number; pos: Vec3 }>();
  for (const position of positions) {
    const block = bot.blockAt(position);
    if (!block) continue;
    if (isLogBlock(block.name) && !isWildTreeLog(bot, position)) continue;
    const distance = Math.round(position.distanceTo(origin));
    const existing = closestByName.get(block.name);
    if (!existing || distance < existing.distance_m) {
      closestByName.set(block.name, { name: block.name, distance_m: distance, pos: position.clone() });
    }
  }

  const scoreHarvestable = (blockName: string, distance: number): number => {
    let score = 20 - Math.min(18, distance * 0.6);
    for (const keyword of recentKeywords) {
      if (keyword.length >= 3 && blockName.includes(keyword)) score += 90;
    }
    if (
      blockName.includes("diamond_ore") ||
      blockName.includes("emerald_ore") ||
      blockName.includes("ancient_debris")
    ) {
      score += 85;
    } else if (blockName.includes("iron_ore") || blockName.includes("gold_ore")) {
      score += 70;
    } else if (
      blockName.includes("coal_ore") ||
      blockName.includes("copper_ore") ||
      blockName.includes("redstone_ore") ||
      blockName.includes("lapis_ore")
    ) {
      score += 55;
    } else if (isLogBlock(blockName)) {
      score += 65;
    } else if (blockName === "stone" || blockName === "deepslate" || blockName === "cobblestone") {
      score += 45;
    } else if (
      blockName === "clay" ||
      blockName === "sand" ||
      blockName === "gravel" ||
      blockName === "sugar_cane" ||
      blockName === "pumpkin" ||
      blockName === "melon"
    ) {
      score += 30;
    } else if (blockName === "grass_block" || blockName === "dirt") {
      score += 5;
    }
    return score;
  };

  return [...closestByName.values()]
    .sort((a, b) => scoreHarvestable(b.name, b.distance_m) - scoreHarvestable(a.name, a.distance_m))
    .slice(0, limit);
}

export function probeCompassHeadings(
  bot: Bot,
  players: readonly NearbyPlayerInfo[],
): Record<string, string> {
  const headings: Record<string, string> = {};
  if (!bot.entity) return headings;
  const origin = bot.entity.position.floored();

  for (const direction of COMPASS_DIRECTIONS) {
    const tags = new Set<string>();
    let sawWater = false;
    let sawTrees = false;
    let sawStone = false;
    let sawBuilt = false;

    for (const probeDistance of [8, 15, 22]) {
      const probeX = Math.round(origin.x + direction.dx * probeDistance);
      const probeZ = Math.round(origin.z + direction.dz * probeDistance);
      for (let deltaY = -3; deltaY <= 4; deltaY++) {
        const block = bot.blockAt(new Vec3(probeX, origin.y + deltaY, probeZ));
        if (!block || block.name === "air" || block.name === "cave_air") continue;
        if (block.name === "water") sawWater = true;
        else if (isLogBlock(block.name) || block.name.endsWith("_leaves")) sawTrees = true;
        else if (
          block.name === "stone" ||
          block.name === "deepslate" ||
          block.name.endsWith("_ore")
        ) {
          sawStone = true;
        } else if (isBuiltBlockName(block.name)) sawBuilt = true;
      }
    }

    for (const player of players) {
      if (player.compass === direction.name) tags.add(`player:${player.username}`);
    }
    if (sawBuilt) tags.add("built_structure");
    if (sawTrees) tags.add("trees");
    if (sawStone) tags.add("stone_or_cave");
    if (sawWater) tags.add("water");
    if (tags.size === 0) tags.add("open_terrain");

    headings[direction.name] = [...tags].join(", ");
  }
  return headings;
}

/**
 * Dynamically picks salient shareable items from ALL items in inventory (zero whitelist).
 */
export function pickDynamicShareableItems(
  inventoryCounts: Record<string, number>,
  recentKeywords: readonly string[],
  limit = 4,
): Array<{ name: string; count: number }> {
  const entries = Object.entries(inventoryCounts).filter(([, count]) => count > 0);
  const scoreItem = (itemName: string, count: number): number => {
    let score = Math.min(30, count);
    for (const keyword of recentKeywords) {
      if (keyword.length >= 3 && itemName.includes(keyword)) score += 120;
    }
    if (itemName.endsWith("_ingot") || itemName === "diamond" || itemName === "emerald") {
      score += 50;
    }
    if (
      itemName.startsWith("cooked_") ||
      itemName === "bread" ||
      itemName === "golden_carrot" ||
      itemName === "apple"
    ) {
      score += 45;
    }
    if (
      isLogBlock(itemName) ||
      itemName.endsWith("_planks") ||
      itemName === "cobblestone" ||
      itemName === "torch" ||
      itemName === "coal"
    ) {
      score += 38;
    }
    if (
      itemName.endsWith("_pickaxe") ||
      itemName.endsWith("_sword") ||
      itemName.endsWith("_axe") ||
      itemName === "shield"
    ) {
      score += 32;
    }
    return score;
  };
  return entries
    .sort((a, b) => scoreItem(b[0], b[1]) - scoreItem(a[0], a[1]))
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));
}

export function extractRecentKeywords(
  cues: readonly ChatCueRecord[],
  nowMs: number,
): string[] {
  const keywords = new Set<string>();
  for (const cue of cues) {
    if (nowMs - cue.timestampMs > 25_000) continue;
    const tokens = cue.text.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? [];
    for (const token of tokens) keywords.add(token);
  }
  return [...keywords];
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

/**
 * Picks up to `limit` spatially spread, feature-rich compass directions.
 */
export function selectExploreDirections(
  headings: Record<string, string>,
  limit = 4,
): Array<[string, string]> {
  const directionOrder = COMPASS_DIRECTIONS.map((entry) => entry.name);
  const scoreHeading = (description: string): number => {
    let score = 5;
    if (description.includes("player:")) score += 50;
    if (description.includes("built_structure")) score += 30;
    if (description.includes("trees")) score += 20;
    if (description.includes("stone_or_cave")) score += 15;
    return score;
  };

  const candidates = Object.entries(headings)
    .filter(([, description]) => !description.includes("water"))
    .map(([direction, description]) => ({
      direction,
      description,
      orderIndex: Math.max(0, directionOrder.indexOf(direction)),
      score: scoreHeading(description),
    }))
    .sort((a, b) => b.score - a.score || a.orderIndex - b.orderIndex);

  const selected: typeof candidates = [];
  const compassGap = (indexA: number, indexB: number) => {
    const diff = Math.abs(indexA - indexB);
    return Math.min(diff, 8 - diff);
  };

  for (const candidate of candidates) {
    if (selected.length >= limit) break;
    if (selected.every((existing) => compassGap(existing.orderIndex, candidate.orderIndex) >= 2)) {
      selected.push(candidate);
    }
  }
  for (const candidate of candidates) {
    if (selected.length >= limit) break;
    if (!selected.some((existing) => existing.direction === candidate.direction)) {
      selected.push(candidate);
    }
  }

  return selected.map((entry) => [entry.direction, entry.description]);
}

/**
 * Builds a clean, non-spammy live HUD snapshot (ActionBar + BossBars + Scoreboard sidebar)
 * so plugins like AuraSkills, LevelledMobs, Jobs, or custom event timers are visible to
 * both Brain and Cerebellum.
 */
export function captureHudSnapshot(
  bot: Bot | null,
  lastActionBar: { text: string; timestampMs: number } | null,
  nowMs: number,
): HudSnapshot {
  const activeActionBar =
    lastActionBar && nowMs - lastActionBar.timestampMs <= 15_000
      ? { text: lastActionBar.text, ageMs: Math.max(0, nowMs - lastActionBar.timestampMs) }
      : null;

  const bossBars: Array<{ title: string; health: number }> = [];
  if (bot) {
    const rawBossBars = (
      bot as unknown as { bossBars?: Record<string, { title?: unknown; health?: number }> }
    ).bossBars;
    if (rawBossBars && typeof rawBossBars === "object") {
      for (const bar of Object.values(rawBossBars)) {
        if (!bar) continue;
        const title = extractComponentPlainText(bar.title);
        if (title) {
          bossBars.push({
            title: title.slice(0, 100),
            health: typeof bar.health === "number" ? Number(bar.health.toFixed(2)) : 1,
          });
        }
        if (bossBars.length >= 4) break;
      }
    }
  }

  let scoreboard: { title: string; lines: string[] } | null = null;
  if (bot) {
    const rawScoreboard = (
      bot as unknown as {
        scoreboard?: {
          sidebar?: {
            title?: string;
            items?: Array<{ displayName?: unknown; name?: string; value?: number }>;
          };
        };
      }
    ).scoreboard;
    const sidebar = rawScoreboard?.sidebar;
    if (sidebar) {
      const title = extractComponentPlainText(sidebar.title) || "Sidebar";
      const lines: string[] = [];
      if (Array.isArray(sidebar.items)) {
        const sortedItems = [...sidebar.items].sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
        for (const item of sortedItems.slice(0, 12)) {
          const lineText = extractComponentPlainText(item.displayName ?? item.name);
          if (lineText) lines.push(lineText.slice(0, 100));
        }
      }
      if (lines.length > 0 || title !== "Sidebar") {
        scoreboard = { title: title.slice(0, 80), lines };
      }
    }
  }

  return {
    action_bar: activeActionBar?.text ?? null,
    action_bar_age_ms: activeActionBar?.ageMs ?? null,
    boss_bars: bossBars,
    scoreboard,
  };
}

/**
 * Single-source reader for the currently open Minecraft server/plugin/container GUI window.
 */
export function summarizeOpenWindow(
  bot: Bot,
  options: { query?: string; maxLoreLines?: number; limit?: number } = {},
): OpenWindowSummary | null {
  const openWindow = bot.currentWindow;
  if (!openWindow) return null;
  const registry = getMinecraftRegistry(bot);
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";
  const maxLoreLines = options.maxLoreLines ?? 6;
  const limit = options.limit ?? 54;
  const title =
    extractComponentPlainText((openWindow as unknown as { title?: unknown }).title) ||
    String(openWindow.type ?? "window");
  const containerSlotCount = openWindow.inventoryStart ?? openWindow.slots.length;
  const slots: Array<{ slot: number; item: ItemRichInfo }> = [];

  for (let slotIndex = 0; slotIndex < containerSlotCount; slotIndex++) {
    const richInfo = extractItemRichInfo(openWindow.slots[slotIndex], registry, maxLoreLines);
    if (!richInfo) continue;
    if (normalizedQuery) {
      const searchable =
        `${richInfo.name} ${richInfo.custom_name ?? ""} ${(richInfo.lore ?? []).join(" ")}`.toLowerCase();
      if (!searchable.includes(normalizedQuery)) continue;
    }
    slots.push({ slot: slotIndex, item: richInfo });
  }

  return {
    window_id: openWindow.id,
    type: String(openWindow.type),
    title,
    total_slots: containerSlotCount,
    slots: slots.slice(0, limit),
  };
}

/**
 * Single-source radius block scanner shared by System-2 `query(kind="blocks")` and diagnostics.
 */
export function scanBlocksInRadius(
  bot: Bot,
  options: { radius: number; query?: string; interactableOnly?: boolean; maxScan?: number },
): { blocks: ScannedBlockRecord[]; countsByType: Record<string, number> } {
  if (!bot.entity) return { blocks: [], countsByType: {} };
  const origin = bot.entity.position;
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";
  const interactableOnly = Boolean(options.interactableOnly);
  const maxScan = options.maxScan ?? 128;

  const positions = bot.findBlocks({
    matching: (block) => {
      if (
        !block?.name ||
        block.name === "air" ||
        block.name === "cave_air" ||
        block.name === "void_air"
      ) {
        return false;
      }
      if (interactableOnly && classifyInteractableBlock(block.name) === null) {
        return false;
      }
      if (normalizedQuery && !block.name.toLowerCase().includes(normalizedQuery)) {
        return false;
      }
      return true;
    },
    maxDistance: options.radius,
    count: maxScan,
  });

  const blocks: ScannedBlockRecord[] = [];
  const countsByType: Record<string, number> = {};
  const trackedPropertyKeys = [
    "open",
    "half",
    "facing",
    "age",
    "lit",
    "powered",
    "type",
    "part",
    "level",
    "occupied",
  ];

  for (const position of positions) {
    const block = bot.blockAt(position);
    if (!block) continue;
    countsByType[block.name] = (countsByType[block.name] ?? 0) + 1;
    const rawProperties = (
      block as unknown as { getProperties?: () => Record<string, unknown> }
    ).getProperties?.();
    const compactProperties: Record<string, unknown> = {};
    if (rawProperties) {
      for (const propertyKey of trackedPropertyKeys) {
        if (rawProperties[propertyKey] !== undefined) {
          compactProperties[propertyKey] = rawProperties[propertyKey];
        }
      }
    }
    blocks.push({
      name: block.name,
      pos: { x: position.x, y: position.y, z: position.z },
      distance_m: Number(position.distanceTo(origin).toFixed(1)),
      category: classifyInteractableBlock(block.name),
      ...(Object.keys(compactProperties).length > 0 ? { properties: compactProperties } : {}),
    });
  }

  blocks.sort((a, b) => a.distance_m - b.distance_m);
  return { blocks, countsByType };
}

/**
 * Single-source radius entity scanner (including custom names, dropped items, and plugin holograms).
 */
export function scanEntitiesInRadius(
  bot: Bot,
  options: { radius: number; query?: string },
): ScannedEntityRecord[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const registry = getMinecraftRegistry(bot);
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";
  const entities: ScannedEntityRecord[] = [];

  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity === bot.entity) continue;
    const entityName = entity.name ?? entity.username ?? "unknown";
    const displayName = extractEntityDisplayName(entity);
    const distance = entity.position.distanceTo(origin);
    if (distance > options.radius) continue;

    let droppedItem: Record<string, unknown> | undefined;
    if (entityName === "item") {
      try {
        const rawDrop = (entity as unknown as { getDroppedItem?: () => unknown }).getDroppedItem?.();
        const richInfo = extractItemRichInfo(rawDrop, registry, 3);
        if (richInfo) droppedItem = richInfo as unknown as Record<string, unknown>;
      } catch {
        // Ignore incompatible dropped-item metadata.
      }
    }

    if (normalizedQuery) {
      const searchable = `${entityName} ${entity.username ?? ""} ${displayName ?? ""} ${String(droppedItem?.["name"] ?? "")} ${String(droppedItem?.["custom_name"] ?? "")}`.toLowerCase();
      if (!searchable.includes(normalizedQuery)) continue;
    }

    const category =
      entity.type === "player"
        ? "player"
        : entityName === "item"
          ? "dropped_item"
          : entityName === "armor_stand" || entityName === "text_display"
            ? "label_or_display"
            : isHostileMob(bot, entityName)
              ? "hostile"
              : isVehicleOrMount(bot, entityName)
                ? "vehicle_or_mount"
                : (entity.type ?? "entity");

    entities.push({
      id: entity.id,
      name: entity.type === "player" && entity.username ? entity.username : entityName,
      type: String(entity.type ?? "unknown"),
      ...(displayName ? { display_name: displayName } : {}),
      category,
      pos: {
        x: Number(entity.position.x.toFixed(1)),
        y: Number(entity.position.y.toFixed(1)),
        z: Number(entity.position.z.toFixed(1)),
      },
      distance_m: Number(distance.toFixed(1)),
      ...(droppedItem ? { dropped_item: droppedItem } : {}),
    });
  }

  entities.sort((a, b) => a.distance_m - b.distance_m);
  return entities;
}

/**
 * Single-source container scanner combining live nearby blocks with remembered `WorldMemory` contents.
 */
export function scanNearbyContainers(
  bot: Bot,
  memory: WorldMemory,
  options: { radius: number; query?: string },
): ScannedContainerRecord[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";

  const positions = bot.findBlocks({
    matching: (block) =>
      Boolean(block?.name) &&
      (isContainerBlock(block.name) ||
        isFurnaceBlock(block.name) ||
        block.name === "hopper" ||
        block.name === "dispenser" ||
        block.name === "dropper" ||
        block.name === "brewing_stand"),
    maxDistance: options.radius,
    count: 64,
  });

  return positions
    .map((position) => {
      const block = bot.blockAt(position);
      const blockName = block?.name ?? "container";
      const remembered = memory.getContainerAt(position);
      return {
        name: blockName,
        pos: { x: position.x, y: position.y, z: position.z },
        distance_m: Number(position.distanceTo(origin).toFixed(1)),
        inspected: Boolean(remembered),
        known_items: remembered ? remembered.items : null,
      };
    })
    .filter((container) => {
      if (!normalizedQuery) return true;
      const itemKeys = container.known_items ? Object.keys(container.known_items).join(" ") : "";
      return `${container.name} ${itemKeys}`.toLowerCase().includes(normalizedQuery);
    })
    .sort((a, b) => a.distance_m - b.distance_m);
}
