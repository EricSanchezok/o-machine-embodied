/**
 * Observation Read (`observation/read/sensors.ts`) — Pure read-only factual sensors over
 * Mineflayer's live world state with numeric-ID block pre-filters and spatial scan caching.
 *
 * Responsibility: Read inventory, gear, oxygen, light, biome, compass/relative bearings,
 * nearby hostiles, players (raw pose/yaw/pitch only), drops, animals, unranked interactables,
 * world text labels, structures, harvestable blocks, and mature crops.
 * Non-responsibility: Zero write side effects (never mutates `WorldRecord`) and zero interpretive
 * scoring/ranking/gaze narration (those belong in `projection/salience.ts`).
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
  isCropBlockMature,
  isDoorLikeBlock,
  isLogBlock,
  MATURE_CROP_MAX_AGE,
  type InteractableCategory,
} from "../../knowledge/blocks.js";
import {
  getMobCombatProfile,
  predictProjectileImpact,
  scoreArmorPiece,
  scoreMeleeWeapon,
} from "../../knowledge/combat.js";
import {
  getBreedingItemsForAnimal,
  isHostileMob,
  isVehicleOrMount,
  NEUTRAL_MOB_NAMES,
  PROJECTILE_ENTITY_NAMES,
  PROVOKABLE_NEUTRAL_MOBS,
  RANGED_HOSTILE_NAMES,
} from "../../knowledge/entities.js";
import { getMinecraftRegistry, type MinecraftRegistry } from "../../knowledge/registry.js";
import { extractEntityDisplayName } from "../decode/entities.js";
import { extractItemRichInfo } from "../decode/items.js";
import { readCarriedItems } from "./inventory.js";
import { readSight } from "./sight.js";
import type { ObservationStore } from "../record/store.js";
import type { ItemRichInfo } from "../decode/items.js";

export { FLOWER_BLOCK_NAMES, isBuiltBlockName };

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

export interface NearbyPlayerFact {
  ref: string | null;
  username: string;
  distance_m: number;
  relative_dir: string;
  compass: string;
  pos: { x: number; y: number; z: number };
  /** Unrounded entity position for deriving player gaze geometry. */
  rawPosition: Vec3;
  gazeSamples: Array<{ distance: number; name: string | null }>;
  height_diff: number;
  yaw: number;
  pitch: number;
  rawYaw: number;
  rawPitch: number;
  velocity?: Vec3;
  is_sprinting?: boolean;
  is_sneaking: boolean;
  held_item: string | null;
  nearby_threats: string[];
}

export interface HostileInfo {
  ref?: string | null;
  name: string;
  display_name?: string;
  id: number;
  distance: number;
  pos: Vec3;
  velocity: { x: number; y: number; z: number };
  relative_dir: string;
  is_ranged: boolean;
  is_neutral: boolean;
  is_provoked: boolean;
  has_los: boolean;
  is_swelling: boolean;
  swell_elapsed_ms: number | null;
  is_charging_ranged: boolean;
  has_axe: boolean;
  near_player: string | null;
  targeting_player: string | null;
  threat_score: number;
}

export interface IncomingProjectileInfo {
  id: number;
  ref: string | null;
  name: string;
  pos: Vec3;
  vel: Vec3;
  target: "self" | string;
  eta_ms: number;
  distance_m: number;
}

export interface NearbyDropInfo {
  ref: string | null;
  id: number;
  distance_m: number;
  pos: Vec3;
  item_name: string | null;
  count: number | null;
  custom_name?: string;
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
    if (Object.prototype.hasOwnProperty.call(MATURE_CROP_MAX_AGE, name)) cropIds.push(id);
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
        !Object.prototype.hasOwnProperty.call(MATURE_CROP_MAX_AGE, name) &&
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

export function countInventoryItem(bot: Bot, itemName: string): number {
  return readCarriedItems(bot)
    .filter((item) => item.name === itemName)
    .reduce((total, item) => total + item.count, 0);
}

export function findBestWeaponName(
  bot: Bot,
  inventoryItems: readonly {
    name: string;
    enchants?: ReadonlyArray<{ name: string; lvl?: number; level?: number } | string>;
  }[] = readCarriedItems(bot),
  targetMobName?: string,
): string | null {
  let best: { name: string; score: number } | null = null;
  for (const item of inventoryItems) {
    const score = scoreMeleeWeapon(item, targetMobName);
    if (score > 0 && (!best || score > best.score)) {
      best = { name: item.name, score };
    }
  }
  return best?.name ?? null;
}

export function findBestPickaxeInfo(
  inventoryItems: readonly ItemRichInfo[],
): { name: string; durabilityPct: number | null } | null {
  const materialTiers = ["netherite", "diamond", "iron", "stone", "golden", "wooden"];

  for (const tier of materialTiers) {
    const pickaxe = inventoryItems.find((item) => item.name === `${tier}_pickaxe`);
    if (pickaxe) {
      return { name: pickaxe.name, durabilityPct: pickaxe.durability_pct ?? null };
    }
  }
  return null;
}

export function getArmorTierRank(itemName: string): number {
  return scoreArmorPiece({ name: itemName })?.score ?? 0;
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

function entityHoldsAxe(entity: {
  name?: string;
  heldItem?: { name?: string } | null;
  equipment?: ReadonlyArray<{ name?: string } | null>;
}): boolean {
  if (entity.name === "vindicator" || entity.name === "piglin_brute") return true;
  if (entity.heldItem?.name?.endsWith("_axe")) return true;
  const eq = entity.equipment;
  if (Array.isArray(eq)) {
    return eq.some((slot) => Boolean(slot?.name?.endsWith("_axe")));
  }
  return false;
}

function entityHoldsRangedWeapon(entity: {
  name?: string;
  heldItem?: { name?: string } | null;
  equipment?: ReadonlyArray<{ name?: string } | null>;
}): boolean {
  if (entity.name === "drowned") {
    const eq = entity.equipment;
    return (
      entity.heldItem?.name === "trident" ||
      (Array.isArray(eq) && eq.some((slot) => slot?.name === "trident"))
    );
  }
  return Boolean(entity.name && RANGED_HOSTILE_NAMES.has(entity.name));
}

export function findNearestHostiles(
  bot: Bot,
  maxDistance = 24,
  store?: ObservationStore,
): HostileInfo[] {
  if (!bot.entity) return [];
  const nowMs = Date.now();
  const origin = bot.entity.position;
  const otherPlayerPositions: Array<{ username: string; pos: Vec3 }> = [];
  for (const [username, player] of Object.entries(bot.players)) {
    if (username === bot.username || !player.entity) continue;
    otherPlayerPositions.push({ username, pos: player.entity.position });
  }

  const companionAttackers = new Map<number, string>();
  for (const rec of store?.getActiveCompanionAttacks(nowMs) ?? []) {
    if (rec.attackerEntityId !== null) {
      companionAttackers.set(rec.attackerEntityId, rec.playerUsername);
    }
  }

  const hostiles: HostileInfo[] = [];
  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity === bot.entity || !entity.name) continue;
    const isProvoked = Boolean(store?.isNeutralProvoked(entity.id, nowMs));
    const isStandardHostile = isHostileMob(bot, entity.name);
    const isProvokable = PROVOKABLE_NEUTRAL_MOBS.has(entity.name);
    if (!isStandardHostile && !(isProvokable && isProvoked)) continue;

    const distance = entity.position.distanceTo(origin);
    if (distance > maxDistance) continue;

    let nearPlayer: string | null = null;
    for (const playerEntry of otherPlayerPositions) {
      if (entity.position.distanceTo(playerEntry.pos) <= 7.5) {
        nearPlayer = playerEntry.username;
        break;
      }
    }
    const confirmedAttackingPlayer = companionAttackers.get(entity.id) ?? null;
    const meta = store?.getEntityCombatMeta(entity.id);
    const isSwelling = Boolean(
      entity.name === "creeper" && ((meta?.creeperSwellDir ?? 0) > 0 || meta?.creeperIgnited),
    );
    const swellElapsedMs =
      isSwelling && meta?.creeperSwellSinceMs ? Math.max(0, nowMs - meta.creeperSwellSinceMs) : null;
    const isChargingRanged = Boolean(
      meta?.pillagerCharging ||
        meta?.ghastCharging ||
        (meta?.handActive && entityHoldsRangedWeapon(entity)),
    );
    const hasAxe = entityHoldsAxe(entity);
    const isNeutralUnprovoked =
      NEUTRAL_MOB_NAMES.has(entity.name) && !isProvoked && !meta?.endermanAggro;
    const targetingPlayer =
      confirmedAttackingPlayer ?? (!isNeutralUnprovoked && nearPlayer ? nearPlayer : null);

    // 360° protocol omniscience: keep occluded / behind-wall mobs visible with `has_los: false`
    // so the bot has full corner/ambush awareness while ranking direct-LOS threats highest.
    const sightTarget = entity.position.offset(0, (entity.height ?? 1.8) * 0.65, 0);
    const hasLos = readSight(bot, sightTarget, false).collision_blocked !== true;
    const profile = getMobCombatProfile(entity.name, hasAxe);
    let threatScore = (28 - Math.min(28, distance)) * profile.dangerWeight;
    if (hasLos) threatScore += 14;
    if (confirmedAttackingPlayer) threatScore += 28;
    else if (targetingPlayer) threatScore += 10;
    if (isSwelling) threatScore += 40;
    if (isChargingRanged && hasLos) threatScore += 14;
    if (isProvoked || meta?.endermanAggro) threatScore += 12;
    if (isNeutralUnprovoked) threatScore *= 0.15;

    const displayName = extractEntityDisplayName(entity);
    const vel = entity.velocity;
    hostiles.push({
      name: entity.name,
      ...(displayName ? { display_name: displayName } : {}),
      id: entity.id,
      distance,
      pos: entity.position.clone(),
      velocity: {
        x: Number((vel?.x ?? 0).toFixed(3)),
        y: Number((vel?.y ?? 0).toFixed(3)),
        z: Number((vel?.z ?? 0).toFixed(3)),
      },
      relative_dir: getRelativeDirection(bot, entity.position),
      is_ranged: entityHoldsRangedWeapon(entity),
      is_neutral: isNeutralUnprovoked,
      is_provoked: isProvoked || Boolean(meta?.endermanAggro),
      has_los: hasLos,
      is_swelling: isSwelling,
      swell_elapsed_ms: swellElapsedMs,
      is_charging_ranged: isChargingRanged,
      has_axe: hasAxe,
      near_player: nearPlayer,
      targeting_player: targetingPlayer,
      threat_score: Number(threatScore.toFixed(1)),
    });
  }
  hostiles.sort((a, b) => b.threat_score - a.threat_score || a.distance - b.distance);
  return hostiles;
}

/**
 * Scans all airborne combat projectiles (arrows, fireballs, tridents, wind charges) in 360°
 * client memory and predicts imminent impacts against the bot or nearby companion players.
 */
export function findIncomingProjectiles(
  bot: Bot,
  store?: ObservationStore,
  maxDistance = 32,
): IncomingProjectileInfo[] {
  if (!bot.entity) return [];
  const selfPos = bot.entity.position;
  const companions: Array<{ username: string; pos: Vec3 }> = [];
  for (const [username, player] of Object.entries(bot.players)) {
    if (username === bot.username || !player.entity) continue;
    if (player.entity.position.distanceTo(selfPos) <= 24) {
      companions.push({ username, pos: player.entity.position });
    }
  }

  const incoming: IncomingProjectileInfo[] = [];
  for (const entity of Object.values(bot.entities)) {
    if (!entity || !entity.name || !PROJECTILE_ENTITY_NAMES.has(entity.name)) continue;
    if (store?.getEntityCombatMeta(entity.id)?.arrowInGround) continue;
    const dist = entity.position.distanceTo(selfPos);
    if (dist > maxDistance) continue;
    const vel = entity.velocity;
    if (!vel || Math.hypot(vel.x, vel.y, vel.z) < 0.08) continue;

    const selfPred = predictProjectileImpact({
      projectileName: entity.name,
      pos: entity.position,
      vel,
      targetPos: selfPos,
      targetHeight: bot.entity.height ?? 1.8,
      targetRadius: 1.05,
    });
    if (selfPred.willHit && selfPred.etaMs <= 1_200) {
      incoming.push({
        id: entity.id,
        ref: store?.entityRef(entity.id, entity.uuid) ?? null,
        name: entity.name,
        pos: entity.position.clone(),
        vel: vel.clone(),
        target: "self",
        eta_ms: selfPred.etaMs,
        distance_m: Number(dist.toFixed(1)),
      });
      continue;
    }

    for (const mate of companions) {
      const matePred = predictProjectileImpact({
        projectileName: entity.name,
        pos: entity.position,
        vel,
        targetPos: mate.pos,
        targetHeight: 1.8,
        targetRadius: 1.05,
      });
      if (matePred.willHit && matePred.etaMs <= 1_200) {
        incoming.push({
          id: entity.id,
          ref: store?.entityRef(entity.id, entity.uuid) ?? null,
          name: entity.name,
          pos: entity.position.clone(),
          vel: vel.clone(),
          target: mate.username,
          eta_ms: matePred.etaMs,
          distance_m: Number(dist.toFixed(1)),
        });
        break;
      }
    }
  }
  incoming.sort((a, b) => a.eta_ms - b.eta_ms);
  return incoming;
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

export function findMatureCrops(bot: Bot, maxDistance = 18): Vec3[] {
  if (!bot.entity) return [];
  try {
    const registry = getMinecraftRegistry(bot);
    const tables = getRegistryBlockIdTables(registry);
    const candidatePositions = bot.findBlocks({
      matching: tables.cropIds,
      maxDistance,
      count: 24,
    });
    const maturePositions: Vec3[] = [];
    for (const position of candidatePositions) {
      const block = bot.blockAt(position);
      if (!block) continue;
      if (isCropBlockMature(registry, block)) {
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
  store: ObservationStore,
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
      ref: store.entityRef(playerEntity.id, playerEntity.uuid),
      username: player.username || username,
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
      gazeSamples: [3, 6, 9, 13].map((sampleDist) => {
        const horizontal = sampleDist * Math.cos(playerPitch);
        const point = playerPosition.offset(
          -Math.sin(playerYaw) * horizontal,
          1.62 + Math.sin(playerPitch) * sampleDist,
          -Math.cos(playerYaw) * horizontal,
        );
        return { distance: sampleDist, name: bot.blockAt(point.floored())?.name ?? null };
      }),
      height_diff: Math.round(playerPosition.y - origin.y),
      yaw: Number(playerYaw.toFixed(2)),
      pitch: Number(playerPitch.toFixed(2)),
      rawYaw: playerYaw,
      rawPitch: playerPitch,
      is_sneaking: isSneaking,
      velocity: playerEntity.velocity?.clone(),
      is_sprinting: typeof entityFlags === "number" ? (entityFlags & 8) !== 0 : undefined,
      held_item: heldItem,
      nearby_threats: nearbyThreats,
    });
  }

  players.sort((a, b) => a.distance_m - b.distance_m);
  return players;
}

export function findNearbyDrops(
  bot: Bot,
  store: ObservationStore,
  maxDistance = 14,
): NearbyDropInfo[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const registry = getMinecraftRegistry(bot);
  const serverRegistries = store.getServerItemRegistries();
  const drops: NearbyDropInfo[] = [];

  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity === bot.entity || entity.name !== "item") continue;
    const distance = entity.position.distanceTo(origin);
    if (distance > maxDistance) continue;
    let itemName: string | null = null;
    let count: number | null = null;
    let customName: string | undefined;
    try {
      const droppedItem = (
        entity as unknown as { getDroppedItem?: () => unknown }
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
    drops.push({
      ref: store.entityRef(entity.id, entity.uuid),
      count,
      id: entity.id,
      distance_m: Number(distance.toFixed(1)),
      pos: entity.position.clone(),
      item_name: itemName,
      ...(customName ? { custom_name: customName } : {}),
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
  const origin = bot.entity.position;
  const instances: NearbyInteractable[] = [];
  const blockPositions = bot.findBlocks({
    matching: tables.interactableIds,
    maxDistance,
    count: 384,
  });

  for (const position of blockPositions) {
    const block = bot.blockAt(position);
    if (!block) continue;
    const category = classifyInteractableBlock(block.name);
    if (!category) continue;
    const distanceMeters = Number(position.offset(0.5, 0.5, 0.5).distanceTo(origin).toFixed(1));

    const properties = (
      block as unknown as { getProperties?: () => Record<string, unknown> }
    ).getProperties?.();
    const record: NearbyInteractable = {
      ref: store.blockRef(position),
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

export function scanNearbyStructuresSummary(bot: Bot): NearbyStructuresSummary {
  if (!bot.entity) return { built_block_count: 0, center: null, highlights: [] };
  const tables = getRegistryBlockIdTables(getMinecraftRegistry(bot));
  const positions = bot.findBlocks({
    matching: tables.builtIds,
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

export function readHarvestableBlocks(
  bot: Bot,
  store: ObservationStore,
  carriedItems?: readonly { type?: number; name?: string }[],
): HarvestableBlockFact[] {
  const origin = bot.entity.position;
  const registry = getMinecraftRegistry(bot);
  const tables = getRegistryBlockIdTables(registry);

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

  const resources: HarvestableBlockFact[] = [];
  const seen = new Set<string>();
  for (const position of [...special, ...positions]) {
    const key = position.toString();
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

/**
 * Unified cached spatial block scan keyed by `(feetCell, blockVersion, harvestToolSignature)`.
 * Uses numeric block ID arrays for O(1) chunk-section palette skipping and reuses results
 * across ticks whenever the bot has not moved >=1 block and no chunk/block/tool changed.
 */
export function scanNeighborhoodCached(
  bot: Bot,
  store: ObservationStore,
  carriedItems: readonly ItemRichInfo[],
): CachedNeighborhoodScan {
  const feet = bot.entity.position.floored();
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
  const cacheKey = `${store.connection}:${store.world}:${feet.x},${feet.y},${feet.z}:${store.blockVersion}:${toolSig}`;
  const nowMs = Date.now();
  const useCache = store.connection > 0;
  if (
    useCache &&
    store.neighborhoodCache &&
    store.neighborhoodCache.key === cacheKey &&
    nowMs - store.neighborhoodCache.atMs <= 1_000
  ) {
    return store.neighborhoodCache.data as CachedNeighborhoodScan;
  }

  const registry = getMinecraftRegistry(bot);
  const tables = getRegistryBlockIdTables(registry);
  const blockInteractables = scanInteractableBlocks(bot, store, tables, 18);
  const structures = scanNearbyStructuresSummary(bot);
  const cropPositions = findMatureCrops(bot, 18);
  const matureCrops = cropPositions
    .map((pos) => {
      const blk = bot.blockAt(pos);
      if (!blk) return null;
      return { pos, ref: store.blockRef(pos), name: blk.name };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  const harvestableBlocks = readHarvestableBlocks(bot, store, carriedItems);
  const waterNearby =
    tables.waterIds.length > 0 &&
    Boolean(bot.findBlock({ matching: tables.waterIds, maxDistance: 16 }));
  const flowersNearby =
    tables.flowerIds.length > 0 &&
    Boolean(bot.findBlock({ matching: tables.flowerIds, maxDistance: 14 }));
  const lavaNearby =
    tables.lavaIds.length > 0 &&
    Boolean(bot.findBlock({ matching: tables.lavaIds, maxDistance: 8 }));

  const data: CachedNeighborhoodScan = {
    blockInteractables,
    structures,
    matureCrops,
    harvestableBlocks,
    waterNearby,
    flowersNearby,
    lavaNearby,
  };
  if (useCache) {
    store.neighborhoodCache = { key: cacheKey, atMs: nowMs, data };
  }
  return data;
}

export function readLight(
  bot: Bot,
  store: ObservationStore,
  position: Vec3,
  block: { light?: number; skyLight?: number } | null,
) {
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
