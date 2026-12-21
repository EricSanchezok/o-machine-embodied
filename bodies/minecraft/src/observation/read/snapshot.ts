/**
 * Observation Read (`observation/read/snapshot.ts`) — Pure factual world snapshot assembly.
 *
 * Responsibility: Collect a single factual `WorldSnapshot` from Mineflayer sensors and
 * `ObservationStore` using the unified cached numeric-ID spatial scan.
 * Non-responsibility: Does NOT compute S1 salience heuristics, interpretive labels, S1 options,
 * or `BodyPerceptionFrame` formatting — all of those belong in `projection/*`.
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { HAZARD_BLOCK_NAMES, isAirBlock } from "../../knowledge/blocks.js";
import { isRawNaturalTerrainBlock } from "../../knowledge/mobility.js";
import { readShieldLine } from "./shield.js";
import { NEGATIVE_STATUS_EFFECTS } from "../../knowledge/combat.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { searchAllRecipes, type RecipeSearchEntry } from "../../knowledge/recipes.js";
import { extractRequestedOreBlocks } from "../../knowledge/resources.js";
import type { ObservedEvent } from "../record/event_log.js";
import type {
  ActiveBrewingStandRecord,
  ContainerRecord,
  LandmarkRecord,
  PortalLinkRecord,
} from "../record/world_record.js";
import {
  ALWAYS_CONSUMABLE_ITEMS,
  ARROW_ITEM_NAMES,
  findBestSafeFood,
  foodRegenConditions,
  isPlaceableItem,
  isValidFuel,
} from "../../knowledge/items.js";
import { restorativeEffect, type ItemRichInfo } from "../decode/items.js";
import type {
  LastDeathRecord,
  ObservationStore,
  SalientStimulusKind,
  SalientUrgency,
} from "../record/store.js";
import { listedPlayerNames } from "./entities.js";
import {
  readBreathing,
  readSelfCombatVitals,
  readSelfMobilityState,
  type DecodedStatusEffect,
  type SelfMobilityState,
} from "./self.js";
import { readCompanionDamage, readCompanionSpacing, type CompanionDamage } from "./companion.js";
import { clearSplash, readAidSupplies } from "./aid.js";
import { DELIVERY_APPROACH_M, readDeliveryToss } from "./delivery_geometry.js";
import type { NearbyPortalInfo } from "./chunk_scanner.js";
import {
  loadoutDeficit,
  loadoutTotals,
  findBestPickaxeInfo,
  selectMeleeEquipment,
  readInventory,
} from "./inventory.js";
import { captureHudSnapshot, summarizeOpenWindow, type HudSnapshot } from "./scans.js";
import {
  computeEffectiveLightLevel,
  detectBiomeName,
  findNearbyDrops,
  readBlockedCompassDirections,
  readCompassBlocks,
  readLight,
  readLocalTerrain,
  scanInteractableEntities,
  scanNearbyWorldLabels,
  scanNeighborhoodCached,
  type HarvestableBlockFact,
  type NearbyDropInfo,
  type NearbyInteractable,
  type NearbyWorldLabel,
} from "./sensors.js";
import { scanOreVeinsCached, type OreVeinCluster } from "./resources.js";
import { assessCurrentFooting, type TacticalFootingAssessment } from "./tactical_terrain.js";
import { readGroundDestination } from "./destination.js";
import { detectForwardWaterCrossing } from "./terrain_graph.js";
import {
  findIncomingProjectiles,
  findNearbyPlayers,
  findNearestHostiles,
  readMeleeOpening,
  type HostileInfo,
  type IncomingProjectileInfo,
  type NearbyPlayerFact,
} from "./threats.js";
import {
  destinationRadius,
  getCompassDirectionFromDelta,
  type DestinationReading,
} from "../../shared/coords.js";
import {
  type AvatarPosture,
  decodeSelfPosture,
  getEntityMaxHealth,
  getEntityPhysicsFlags,
} from "../../shared/mineflayer_ext.js";

import { LIGHT_FIXTURE_NAMES } from "../../knowledge/blocks.js";
import { readBuildingSupplies } from "./building_supplies.js";

export interface WorldSnapshotInput {
  sequence: number;
  bot: Bot | null;
  serverLabel: string | null;
  store: ObservationStore;
  assignmentParams?: Record<string, unknown> | null;
  blueprintMissing?: Record<string, number> | null;
  /** Always compute `tacticalFooting` (used by on-demand Brain `observe` / `server_status`). */
  includeTacticalFooting?: boolean;
}

export interface ConnectedWorldSnapshot extends DestinationReading, CompanionDamage {
  connected: true;
  sequence: number;
  nowMs: number;
  revision: number;
  connection: number;
  world: number;
  username: string;
  isSleeping: boolean;
  landmarks: LandmarkRecord[];
  containers: ContainerRecord[];
  activeBrewingStands: ActiveBrewingStandRecord[];
  events: ObservedEvent[];
  compassBlocks: ReturnType<typeof readCompassBlocks>;
  terrain: ReturnType<typeof readLocalTerrain>;
  blockedCompassDirs?: string[];
  deepOreVeins?: OreVeinCluster[];
  tacticalFooting?: TacticalFootingAssessment | null;
  /** True when a torch/lantern already sits within 6 blocks so S1 avoids spamming redundant torches. */
  nearbyLightFixture?: boolean;
  /** True while the server has placed the avatar in flight (`abilities` flags & 0x02). */
  isFlying?: boolean;
  controls: { walk: boolean; sprint: boolean; sneak: boolean; jumping: boolean; grounded: boolean };
  posture: AvatarPosture;
  serverCrouching: boolean;
  viewAngles: { yaw: number; pitch: number };
  steadyViewMs: number | null;
  harvestableBlocks: HarvestableBlockFact[];
  craftableRecipes: RecipeSearchEntry[];
  buildingSupplies?: ReturnType<typeof readBuildingSupplies>;
  nearbyCraftingTable: boolean;
  hasFurnaceAndFuel: boolean;
  serverLabel: string | null;
  position: Vec3;
  feetCell: { x: number; y: number; z: number };
  blocksBelowFeet: (string | null)[];
  health: number | null;
  maxHealth: number;
  absorption: number;
  food: number | null;
  saturation: number | null;
  foodRegen?: ReturnType<typeof foodRegenConditions>;
  xpLevel: number;
  xpProgress: number;
  oxygen: number | null;
  isSubmerged: boolean | null;
  onFire: boolean;
  freezing: boolean;
  usingItem: boolean;
  activeEffects: DecodedStatusEffect[];
  hasFireResistance: boolean;
  hasNegativeEffect: boolean;
  shieldCooldownMs: number;
  lastSwingAt: number;
  recentMeleeInterruption?: ReturnType<ObservationStore["combat"]["recentMeleeInterruption"]>;
  hitSequence: number;
  recentDamageDealt: ReturnType<ObservationStore["combat"]["recentDamageDealt"]>;
  recentDamageTaken: ReturnType<ObservationStore["combat"]["recentDamageTaken"]>;
  recentDefense?: ReturnType<ObservationStore["combat"]["recentDefense"]>;
  recentSpacing?: ReturnType<typeof readCompanionSpacing>;
  recentContact?: ReturnType<ObservationStore["mobility"]["companion"]["recentContact"]>;
  breathing: ReturnType<typeof readBreathing>;
  velocity: Vec3 | null;
  placeable: string[];
  airSpaces: Array<{ pos: Vec3; ref: string | null; ground: string }>;
  matureCrops: Array<{ pos: Vec3; ref: string | null; name: string }>;
  window: { id: number; slots: { slot: number; item: string; count: number }[] } | null;
  timeOfDay: number | null;
  timePhase: "unknown" | "dawn" | "day" | "dusk" | "night";
  isNightOrDusk: boolean;
  weather: "unknown" | "clear" | "rain" | "thunder";
  dimension: string;
  lightLevel: number | null;
  skyLight?: number | null;
  depthBand: "deep_slate" | "shallow_cave" | "surface";
  facing: string;
  onlinePlayers: string[];
  inventoryCounts: Record<string, number>;
  stacks: Array<{ name: string; count: number; room: number | null; durability?: number }>;
  customItems: ItemRichInfo[];
  freeSlots: number;
  bestPickaxe: { name: string; durabilityPct: number | null } | null;
  meleeEquipment: ReturnType<typeof selectMeleeEquipment>;
  bestSafeFood: string | null;
  torchesCount: number;
  armorEquipped: string[];
  armorDetail: Array<{
    slot: string;
    name: string;
    durability_pct: number | null;
    enchants?: Array<{ name: string; level: number }>;
  }>;
  offhandItem: string | null;
  offhandDetail: {
    name: string;
    count: number;
    durability_pct: number | null;
    enchants?: Array<{ name: string; level: number }>;
  } | null;
  heldItem: string | null;
  combatConsumables: string[];
  remedies?: Array<{ slot: number; potion: string }>;
  hasShieldInInventory: boolean;
  immediateAid?: ReturnType<typeof readAidSupplies>;
  hasTotemInInventory: boolean;
  hasWaterBucket: boolean;
  mountedVehicle: string | null;
  mobility: SelfMobilityState;
  nearbyPortals: NearbyPortalInfo[];
  portalLinks: PortalLinkRecord[];
  hostiles: HostileInfo[];
  incomingProjectiles: IncomingProjectileInfo[];
  lastDeath:
    | (LastDeathRecord & {
        distance_m: number | null;
        despawn_eta_s: number | null;
        missing_items_count: number;
        missing_items?: Record<string, number>;
      })
    | null;
  players: NearbyPlayerFact[];
  drops: NearbyDropInfo[];
  /** Unranked factual nearby interactables; salience ranking happens in `projection/salience.ts`. */
  interactables: NearbyInteractable[];
  worldLabels: NearbyWorldLabel[];
  biome: string;
  matureCropsCount: number;
  hud: HudSnapshot;
  recentSystemMessages: Array<{ kind: string; text: string; age_ms: number }>;
  openWindowTitle: string | null;
  hasRangedBow: boolean;
  waterNearby: boolean;
  flowersNearby: boolean;
  nearbyBedDistance: number | null;
  nearbyContainerDistance: number | null;
  nearbyTableDistance: number | null;
  nearbyFurnaceDistance: number | null;
  hazards: string[];
  recentStimuli: Array<{
    id: number;
    kind: SalientStimulusKind;
    urgency: SalientUrgency;
    label: string;
    pos: Vec3 | null;
    entityId?: number;
    entityRef?: string | null;
    distance_m: number | null;
    bearing: string | null;
    speaker?: string;
    age_ms: number;
  }>;
}

export interface DisconnectedWorldSnapshot {
  connected: false;
  sequence: number;
  nowMs: number;
}

export type WorldSnapshot = ConnectedWorldSnapshot | DisconnectedWorldSnapshot;

function countNaturalTerrainOverhead(bot: Bot, feetCell: Vec3): number {
  let naturalSolidCount = 0;
  for (let dy = 2; dy <= 16; dy++) {
    const blk = bot.blockAt(feetCell.offset(0, dy, 0));
    if (!blk) break;
    if (blk.boundingBox !== "block" || isAirBlock(blk.name)) continue;
    if (!isRawNaturalTerrainBlock(blk.name) || blk.name.endsWith("_leaves")) {
      continue;
    }
    naturalSolidCount++;
    if (naturalSolidCount >= 4) return naturalSolidCount;
  }
  return naturalSolidCount;
}

function hasNearbyLightFixture(bot: Bot, origin: Vec3, fixtures?: readonly Vec3[]): boolean {
  const radius = 6;
  if (typeof bot.blockAt !== "function") return false;
  const base = origin.floored();
  const isLit = (cell: Vec3) => LIGHT_FIXTURE_NAMES.has(bot.blockAt(cell)?.name ?? "");
  if (fixtures)
    return fixtures.some((cell) => {
      const { x, y, z } = cell.minus(base);
      return y >= -2 && y <= 3 && x * x + z * z <= radius * radius && isLit(cell);
    });
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      if (dx * dx + dz * dz > radius * radius) continue;
      for (let dy = -2; dy <= 3; dy++) {
        if (isLit(base.offset(dx, dy, dz))) return true;
      }
    }
  }
  return false;
}

function closestInteractableDistance(
  interactables: readonly NearbyInteractable[],
  predicate: (entry: NearbyInteractable) => boolean,
): number | null {
  let best: number | null = null;
  for (const entry of interactables) {
    if (predicate(entry) && (best === null || entry.distance_m < best)) {
      best = entry.distance_m;
    }
  }
  return best;
}

/**
 * Read the current world without changing last observation timestamps.
 */
export function readWorldSnapshot(input: WorldSnapshotInput): WorldSnapshot {
  const nowMs = unixNowMs();
  if (!input.bot || !input.bot.entity) {
    return {
      connected: false,
      sequence: input.sequence,
      nowMs,
    };
  }

  const bot = input.bot;
  const position = bot.entity.position.clone();
  const feetCell = position.floored();

  const health = bot.health ?? null;
  const maxHealth = getEntityMaxHealth(bot);
  const food = bot.food ?? null;
  const saturation = bot.foodSaturation ?? null;
  const breathing = readBreathing(bot, input.store);
  const { oxygen, isSubmerged } = breathing;
  const combatVitals = readSelfCombatVitals(bot, input.store.effectClock);
  const shieldCooldownMs = input.store.combat.getItemCooldownRemainingMs("shield", nowMs);
  const hasFireResistance = combatVitals.active_effects.some((e) => e.name === "fire_resistance");
  const hasNegativeEffect = combatVitals.active_effects.some((e) => NEGATIVE_STATUS_EFFECTS.has(e.name));

  const rawTime = bot.time?.timeOfDay ?? null;
  const timeOfDay = rawTime === null ? null : ((rawTime % 24_000) + 24_000) % 24_000;
  const timePhase: ConnectedWorldSnapshot["timePhase"] =
    timeOfDay === null
      ? "unknown"
      : timeOfDay < 1_000 || timeOfDay >= 23_000
        ? "dawn"
        : timeOfDay < 12_000
          ? "day"
          : timeOfDay < 13_500
            ? "dusk"
            : "night";
  const isNightOrDusk = timePhase === "dusk" || timePhase === "night";

  const weather: ConnectedWorldSnapshot["weather"] =
    bot.thunderState > 0
      ? "thunder"
      : bot.isRaining
        ? "rain"
        : bot.isRaining === false
          ? "clear"
          : "unknown";
  const dimension = String(bot.game?.dimension ?? "unknown");
  const feetBlock = bot.blockAt(feetCell);
  const light = readLight(bot, input.store, position, feetBlock);
  const lightLevel =
    timeOfDay === null ||
    dimension === "unknown" ||
    (dimension.includes("overworld") && (light.skyLight === null || weather === "unknown"))
      ? null
      : computeEffectiveLightLevel(light, timeOfDay, weather, dimension);
  const overheadRockBlocks = countNaturalTerrainOverhead(bot, feetCell);
  const depthBand: ConnectedWorldSnapshot["depthBand"] =
    feetCell.y <= 0
      ? "deep_slate"
      : feetCell.y <= 52 ||
          (light.skyLight !== null
            ? light.skyLight <= 4 && overheadRockBlocks >= 2
            : overheadRockBlocks >= 4)
        ? "shallow_cave"
        : "surface";
  const facing = getCompassDirectionFromDelta(-Math.sin(bot.entity.yaw), -Math.cos(bot.entity.yaw));
  const onlinePlayers = listedPlayerNames(bot);

  const {
    carried,
    totals: inventoryCounts,
    armor,
    held,
    offhand,
  } = readInventory(bot, input.store.inventory, input.store.getServerItemRegistries());
  const customItems = carried
    .filter((item) => item.is_custom || item.enchants?.length)
    .slice(0, 8)
    .map((item) => (item.lore ? { ...item, lore: item.lore.slice(0, 2) } : item));
  const freeSlots = Math.max(0, 36 - carried.length);
  const bestPickaxe = findBestPickaxeInfo(carried);
  const meleeEquipment = selectMeleeEquipment(carried);
  const bestSafeFood = findBestSafeFood(bot, carried);
  const torchesCount = inventoryCounts["torch"] ?? 0;
  const armorEquipped = armor.map((item) => item.name);
  const armorDetail = armor.map((item) => ({
    slot: String(item.slot ?? "armor"),
    name: item.name,
    durability_pct: item.durability_pct ?? null,
    ...(item.enchants?.length ? { enchants: item.enchants } : {}),
  }));
  const offhandItem = offhand?.name ?? null;
  const offhandDetail = offhand
    ? {
        name: offhand.name,
        count: offhand.count,
        durability_pct: offhand.durability_pct ?? null,
        ...(offhand.enchants?.length ? { enchants: offhand.enchants } : {}),
      }
    : null;
  const heldItem = held?.name ?? null;
  const remedies = carried.flatMap((item) => {
    const effect = item.name === "potion" && restorativeEffect(item);
    return effect && item.slot !== undefined ? [{ slot: item.slot, potion: effect }] : [];
  });
  const combatConsumables = [
    ...new Set(
      carried
        .map((item) => item.name)
        .filter((name) => name === "potion" ? remedies.length > 0 : ALWAYS_CONSUMABLE_ITEMS.has(name)),
    ),
  ];
  const hasShieldInInventory = (inventoryCounts["shield"] ?? 0) > 0 || offhandItem === "shield";
  const hasTotemInInventory =
    (inventoryCounts["totem_of_undying"] ?? 0) > 0 || offhandItem === "totem_of_undying";
  const hasWaterBucket = (inventoryCounts["water_bucket"] ?? 0) > 0 || offhandItem === "water_bucket";
  const mobility = readSelfMobilityState(bot, input.store);
  const mountedVehicle = mobility.mounted?.name ?? null;

  const companion = input.assignmentParams?.partner;
  const recipient = typeof companion === "string" ? bot.players[companion]?.entity : undefined;
  const hostiles = findNearestHostiles(bot, 24, input.store);
  for (const hostile of hostiles) {
    hostile.melee = readMeleeOpening(bot, hostile);
    if (!recipient || offhandItem !== "shield" || shieldCooldownMs > 0) continue;
    const exposure = hostile.playerExposures?.find(e => e.player === companion && e.rangedLine);
    const shooter = bot.entities[hostile.id];
    if (exposure && shooter) {
      const line = readShieldLine(bot, shooter, recipient);
      if (line) exposure.shieldStep = line.aligned ? 0 : Math.ceil(line.distance * 10) / 10;
    }
  }
  const incomingProjectiles = findIncomingProjectiles(bot, input.store, 32);
  const { companionUnderAttack, recentPartnerDamage } = readCompanionDamage(
    bot, input.store, typeof companion === "string" ? companion : undefined, nowMs,
  );
  const players = findNearbyPlayers(bot, input.store, hostiles, 64);
  const partner = players.find((p) => p.username === input.assignmentParams?.partner);
  const allowed = input.assignmentParams?.allowed;
  let immediateAid: ConnectedWorldSnapshot["immediateAid"];
  if (partner && recipient) {
    // Use one point for both measurements. A companion moving on their own
    // cannot establish that the struck target moved, or why.
    for (const hostile of hostiles) {
      const before = input.store.combat.recentDirectHitPosition(hostile.ref, nowMs);
      if (!before) continue;
      const change = hostile.pos.distanceTo(partner.pos) - before.distanceTo(partner.pos);
      hostile.separationSinceHit = { player: partner.username, change };
    }
    const needsAid = companionUnderAttack && !companionUnderAttack.aidSubmitted;
    const nearby = recipient.position.distanceTo(bot.entity.position) <= DELIVERY_APPROACH_M;
    if (nearby && (needsAid || (Array.isArray(allowed) && allowed.includes("give"))))
      partner.tossBlocked = !readDeliveryToss(bot, recipient);
    if (needsAid) {
      const { food, splash } = readAidSupplies(
        bot,
        { carried, totals: inventoryCounts },
        input.assignmentParams?.reserve as Record<string, number> | undefined,
      );
      immediateAid = {
        food: partner.tossBlocked === false ? food : undefined,
        splash: splash && clearSplash(bot, recipient, recipient.position.offset(0, 0.3, 0), hostiles)
          ? splash
          : undefined,
      };
    }
  }
  const drops = findNearbyDrops(bot, input.store, 14);

  const rawDeath = input.store.lastDeath;
  let lastDeath: ConnectedWorldSnapshot["lastDeath"] = null;
  if (rawDeath && !rawDeath.recovered) {
    const sameDim = !rawDeath.dimension || rawDeath.dimension === dimension;
    const despawnEtaS =
      typeof rawDeath.despawnAtMs === "number"
        ? Math.max(0, Math.round((rawDeath.despawnAtMs - nowMs) / 1_000))
        : null;
    const current = loadoutTotals({ totals: inventoryCounts, armor, offhand });
    const { total: missingItemsCount, missing } = loadoutDeficit(rawDeath.inventory, current);
    lastDeath = {
      ...rawDeath,
      pos: rawDeath.pos.clone(),
      distance_m: sameDim ? Number(rawDeath.pos.distanceTo(position).toFixed(1)) : null,
      despawn_eta_s: despawnEtaS,
      missing_items_count: missingItemsCount,
      missing_items: Object.fromEntries(missing),
    };
  }

  // Single-pass zero-alloc cached spatial scan shared across interactables, structures, crops, resources, portals, and hazards.
  const neighborhood = scanNeighborhoodCached(bot, input.store, carried);
  const nearbyPortals = neighborhood.nearbyPortals;
  const interactables: NearbyInteractable[] = [
    ...neighborhood.blockInteractables,
    ...scanInteractableEntities(bot, input.store, 14),
  ];
  const worldLabels = scanNearbyWorldLabels(bot, input.store, 18);
  const biome = detectBiomeName(bot, position, input.store);
  const hud = captureHudSnapshot(bot, input.store, nowMs);

  // Unified window summary backed by `store.inventory.window` single source of truth.
  const openSummary = summarizeOpenWindow(bot, { inventory: input.store.inventory, limit: 90 });
  const openWindowTitle = openSummary?.title ?? null;
  const windowSnapshot = openSummary
    ? {
        id: openSummary.window_id,
        ...(openSummary.predicted_slots ? { predicted_slots: openSummary.predicted_slots } : {}),
        slots: openSummary.slots.map((entry) => ({
          slot: entry.slot,
          item: entry.item.name,
          count: entry.item.count,
        })),
      }
    : null;

  const hasAnyArrows = [...ARROW_ITEM_NAMES].some((name) => (inventoryCounts[name] ?? 0) > 0);
  const hasRangedBow =
    ((inventoryCounts["bow"] ?? 0) > 0 || (inventoryCounts["crossbow"] ?? 0) > 0) && hasAnyArrows;

  const nearbyBedDistance = closestInteractableDistance(
    interactables,
    (entry) => entry.category === "bed",
  );
  const nearbyContainerDistance = closestInteractableDistance(
    interactables,
    (entry) => entry.category === "container",
  );
  const nearbyTableDistance = closestInteractableDistance(
    interactables,
    (entry) =>
      entry.target === "crafting_table" &&
      entry.distance_m <= 10 &&
      Math.abs(entry.pos.y - feetCell.y) <= 4,
  );
  const nearbyFurnaceDistance = closestInteractableDistance(
    interactables,
    (entry) => entry.category === "furnace",
  );

  const hazards: string[] = [];
  const physicsFlags = getEntityPhysicsFlags(bot.entity);
  if (physicsFlags.isInLava || feetBlock?.name === "lava") {
    hazards.push("in_lava");
  }
  if (combatVitals.on_fire && !hasFireResistance) hazards.push("on_fire");
  if (combatVitals.freezing) hazards.push("freezing");
  const standingOnBlock = bot.blockAt(feetCell.offset(0, -1, 0));
  if (
    (feetBlock && feetBlock.name !== "lava" && HAZARD_BLOCK_NAMES.has(feetBlock.name)) ||
    (standingOnBlock && standingOnBlock.name !== "lava" && HAZARD_BLOCK_NAMES.has(standingOnBlock.name))
  ) {
    hazards.push("hazard_block_contact");
  }
  if (physicsFlags.isInWater) hazards.push("in_water");
  if (isSubmerged && oxygen !== null && oxygen < 14) hazards.push("low_oxygen");
  if (
    lightLevel !== null &&
    lightLevel <= 7 &&
    !(timePhase === "day" && light.skyLight !== null && light.skyLight >= 10)
  ) {
    hazards.push("dark_area_needs_torch");
  }
  if (neighborhood.lavaNearby) hazards.push("lava_nearby");

  const registry = getMinecraftRegistry(bot);
  const craftableRecipes = searchAllRecipes(bot, input.store.serverRecipes.list(), {
    craftableOnly: true,
    limit: 150,
    inventoryCounts,
    hasNearbyCraftingTable: nearbyTableDistance !== null,
    serverRecipesVersion: input.store.serverRecipes.version,
    itemTags: input.store.getItemTags(registry),
  }).results;

  const requestedOreBlocks = extractRequestedOreBlocks(
    input.assignmentParams,
    input.blueprintMissing,
  );
  const deepOreVeins =
    requestedOreBlocks.length > 0
      ? scanOreVeinsCached(bot, input.store, requestedOreBlocks, { maxDistance: 44, maxVeins: 6 })
      : [];
  const blockedCompassDirs = readBlockedCompassDirections(bot);
  const hasRelevantTacticalThreat =
    incomingProjectiles.length > 0 ||
    hostiles.some(
      (h) =>
        (!h.is_neutral || h.is_provoked) &&
        (h.access !== "blocked_by_barrier" ||
          h.targeting_player !== null ||
          h.playerExposures?.length) &&
        (h.has_los || h.distance <= 16),
    );
  if (mobility.landing) {
    const partner = input.assignmentParams?.partner;
    mobility.site = {
      danger:
        hasRelevantTacticalThreat || hazards.some(isActiveHazard)
          ? "observed"
          : mobility.landing.phase === "stable" && mobility.landing.chunk_loaded
            ? "none_seen"
            : "unknown",
      companion: partner
        ? players.some((p) => p.username === partner)
          ? "observed"
          : "unknown"
        : undefined,
    };
  }
  const tacticalFooting =
    input.includeTacticalFooting || hasRelevantTacticalThreat
      ? assessCurrentFooting(bot, position, hostiles, interactables)
      : null;

  const selfPosture = decodeSelfPosture(bot);
  const rawDest = input.assignmentParams?.destination as
    | { x?: number; y?: number; z?: number }
    | undefined;
  let destination: DestinationReading = {};
  if (
    rawDest &&
    typeof rawDest.x === "number" &&
    typeof rawDest.y === "number" &&
    typeof rawDest.z === "number" &&
    Number.isFinite(rawDest.x) &&
    Number.isFinite(rawDest.y) &&
    Number.isFinite(rawDest.z)
  ) {
    const destVec = new Vec3(rawDest.x, rawDest.y, rawDest.z);
    if (mobility.carried_boats.length && !mobility.mounted)
      mobility.crossing = detectForwardWaterCrossing(bot, position, destVec) ?? undefined;
    if (mobility.mounted || input.store.serverFlying || mobility.elytra.flying) {
      // The seat may be on rails, afloat, or moving above the terrain.
      // The requested position must be loaded, with no snap to a nearby floor.
      if (!bot.blockAt(destVec.floored())) destination.destinationUnverified = true;
    } else {
      destination = readGroundDestination(
        bot,
        position,
        destVec,
        destinationRadius(input.assignmentParams!),
      );
    }
  }
  return {
    connected: true,
    sequence: input.sequence,
    nowMs,
    revision: input.store.revision,
    connection: input.store.connection,
    world: input.store.world,
    username: bot.username,
    isSleeping: Boolean(bot.isSleeping),
    landmarks: input.store.worldRecord
      .listLandmarks()
      .map((row) => ({ ...row, pos: row.pos.clone() })),
    containers: input.store.worldRecord
      .listKnownContainers()
      .map((row) => ({ ...row, pos: row.pos.clone(), items: { ...row.items } })),
    activeBrewingStands: input.store.worldRecord
      .listActiveBrewingStands()
      .map((row) => ({ ...row, pos: row.pos.clone(), remainingSteps: [...row.remainingSteps] })),
    events: input.store.eventLog.list().map((event) => ({ ...event })),
    compassBlocks: readCompassBlocks(bot),
    terrain: readLocalTerrain(bot),
    blockedCompassDirs,
    deepOreVeins,
    tacticalFooting,
    ...destination,
    nearbyLightFixture: hasNearbyLightFixture(bot, position, neighborhood.lightPositions),
    isFlying: input.store.serverFlying,
    controls: {
      walk: !!bot.controlState?.forward,
      sprint: !!bot.controlState?.sprint,
      sneak: !!bot.controlState?.sneak,
      jumping: !!bot.controlState?.jump,
      grounded: bot.entity.onGround,
    },
    posture: selfPosture.posture,
    serverCrouching: selfPosture.serverCrouching,
    steadyViewMs: input.store.viewAnchor
      ? Math.max(0, nowMs - input.store.viewAnchor.sinceMs)
      : null,
    viewAngles: {
      yaw: Number(bot.entity.yaw?.toFixed(2)),
      pitch: Number(bot.entity.pitch?.toFixed(2)),
    },
    harvestableBlocks: neighborhood.harvestableBlocks,
    craftableRecipes,
    buildingSupplies: input.blueprintMissing && input.assignmentParams?.build_revision !== undefined
      ? readBuildingSupplies(bot, input.store, inventoryCounts, input.blueprintMissing,
          input.assignmentParams.reserve as Record<string,number> | undefined,
          input.assignmentParams.allow_chest_restock !== false)
      : undefined,
    nearbyCraftingTable: nearbyTableDistance !== null,
    hasFurnaceAndFuel:
      carried.some((item) => isValidFuel(item.name)) && nearbyFurnaceDistance !== null,
    serverLabel: input.serverLabel,
    position,
    feetCell,
    // Report actual observations in descending order. A missing chunk is not an air pocket.
    blocksBelowFeet: [1, 2, 3, 4].map((depth) =>
      (depth === 1 ? standingOnBlock : bot.blockAt(feetCell.offset(0, -depth, 0)))?.name ?? null
    ),
    health,
    maxHealth,
    absorption: combatVitals.absorption,
    food,
    saturation,
    foodRegen: foodRegenConditions(health, maxHealth, food, saturation),
    xpLevel: bot.experience?.level ?? 0,
    xpProgress: Number((bot.experience?.progress ?? 0).toFixed(2)),
    oxygen,
    isSubmerged,
    onFire: combatVitals.on_fire,
    freezing: combatVitals.freezing,
    usingItem: combatVitals.using_item,
    activeEffects: combatVitals.active_effects,
    hasFireResistance,
    hasNegativeEffect,
    shieldCooldownMs,
    recentMeleeInterruption: input.store.combat.recentMeleeInterruption(nowMs),
    hitSequence: input.store.combat.hitSequence,
    recentDamageDealt: input.store.combat.recentDamageDealt(nowMs),
    recentDamageTaken: input.store.combat.recentDamageTaken(nowMs),
    lastSwingAt: input.store.combat.lastSwingAt,
    recentDefense: input.store.combat.recentDefense(nowMs),
    recentSpacing: readCompanionSpacing(bot, input.store, nowMs),
    recentContact: input.store.mobility.companion.recentContact(nowMs),
    breathing,
    velocity: bot.entity.velocity?.clone() ?? null,
    placeable: Object.keys(inventoryCounts).filter((name) => isPlaceableItem(bot, name)),
    airSpaces: readAirSpaces(bot, input.store),
    matureCrops: neighborhood.matureCrops,
    window: windowSnapshot,
    timeOfDay,
    timePhase,
    isNightOrDusk,
    weather,
    dimension,
    lightLevel,
    skyLight: light.skyLight,
    depthBand,
    facing,
    onlinePlayers,
    inventoryCounts,
    stacks: carried.map((item) => ({
      name: item.name,
      count: item.count,
      room: item.max_stack !== undefined ? Math.max(0, item.max_stack - item.count) : null,
      durability: item.durability_pct,
    })),
    customItems,
    freeSlots,
    bestPickaxe,
    meleeEquipment,
    bestSafeFood,
    torchesCount,
    armorEquipped,
    armorDetail,
    offhandItem,
    offhandDetail,
    heldItem,
    combatConsumables,
    ...(remedies.length && { remedies }),
    hasShieldInInventory,
    immediateAid,
    recentPartnerDamage,
    hasTotemInInventory,
    hasWaterBucket,
    mountedVehicle,
    mobility,
    nearbyPortals,
    portalLinks: input.store.worldRecord.listPortalLinks(),
    hostiles,
    incomingProjectiles,
    companionUnderAttack,
    lastDeath,
    players,
    drops,
    interactables,
    worldLabels,
    biome,
    matureCropsCount: neighborhood.matureCrops.length,
    hud,
    recentSystemMessages: input.store
      .getRecentSystemMessages({ maxAgeMs: 60_000, limit: 6, nowMs })
      .map((entry) => ({
        kind: entry.kind,
        text: input.store.redactor ? input.store.redactor.scrub(entry.text) : entry.text,
        age_ms: Math.max(0, nowMs - entry.timestampMs),
      })),
    openWindowTitle,
    hasRangedBow,
    waterNearby: neighborhood.waterNearby,
    flowersNearby: neighborhood.flowersNearby,
    nearbyBedDistance,
    nearbyContainerDistance,
    nearbyTableDistance,
    nearbyFurnaceDistance,
    hazards,
    recentStimuli: input.store
      .getRecentStimuli(nowMs, 6_000)
      .slice(-8)
      .map((stimulus) => {
        const dist = stimulus.pos ? Number(stimulus.pos.distanceTo(position).toFixed(1)) : null;
        const bearing = stimulus.pos
          ? getCompassDirectionFromDelta(stimulus.pos.x - position.x, stimulus.pos.z - position.z)
          : null;
        return {
          id: stimulus.id,
          kind: stimulus.kind,
          urgency: stimulus.urgency,
          label: stimulus.label,
          pos: stimulus.pos,
          ...(stimulus.entityId !== undefined ? { entityId: stimulus.entityId } : {}),
          ...(stimulus.entityRef !== undefined ? { entityRef: stimulus.entityRef } : {}),
          distance_m: dist,
          bearing,
          ...(stimulus.speaker ? { speaker: stimulus.speaker } : {}),
          age_ms: Math.max(0, nowMs - stimulus.atMs),
        };
      }),
  };
}

export interface ActiveDangerAssessment {
  hasDanger: boolean;
  hasCombatRisk: boolean;
  immediateThreats: HostileInfo[];
  occludedThreats: HostileInfo[];
  activeHazards: string[];
  companionUnderAttack: ConnectedWorldSnapshot["companionUnderAttack"];
}

export function isActiveHazard(hazard: string) {
  return (
    hazard === "in_lava" ||
    hazard === "on_fire" ||
    hazard === "freezing" ||
    hazard === "hazard_block_contact" ||
    hazard === "low_oxygen"
  );
}

/**
 * Single-source danger predicate shared across `adapter.ts`, `cerebellum_menu.ts`,
 * `perception_frame.ts`, and `brain_view.ts` (eliminates legacy 14m vs 24m split).
 */
export function evaluateActiveDanger(
  view: Pick<
    ConnectedWorldSnapshot,
    "hostiles" | "hazards" | "incomingProjectiles" | "companionUnderAttack"
  >,
): ActiveDangerAssessment {
  const immediateThreats: HostileInfo[] = [];
  const occludedThreats: HostileInfo[] = [];
  for (const h of view.hostiles) {
    if (h.is_neutral && !h.is_provoked) continue;
    // Physical barrier separation: a mob behind a solid wall, glass window, closed door, or
    // sealed ceiling/floor with no open walk path stays in `occludedThreats` instead of raising
    // a false immediate-danger alarm — zero house/base hardcoding, pure voxel connectivity.
    const physicallyAccessible =
      h.access === "direct_los" ||
      h.access === "open_path" ||
      (h.access === undefined && h.has_los);
    const isImmediate =
      physicallyAccessible ||
      Boolean(h.playerExposures?.length) ||
      h.targeting_player !== null ||
      (h.is_swelling && h.has_los);
    if (isImmediate && h.distance <= 20) {
      immediateThreats.push(h);
    } else {
      occludedThreats.push(h);
    }
  }
  const activeHazards = view.hazards.filter(isActiveHazard);
  const hasCombatRisk =
    immediateThreats.some((h) => h.distance <= 16 || h.targeting_player !== null || h.is_swelling) ||
    view.incomingProjectiles.length > 0;
  return {
    hasDanger: activeHazards.length > 0 || hasCombatRisk,
    hasCombatRisk,
    immediateThreats,
    occludedThreats,
    activeHazards,
    companionUnderAttack: view.companionUnderAttack,
  };
}

// Adjacent two-block air columns (supports air & cave_air). Do not infer passability in unloaded cells.
function readAirSpaces(bot: Bot, store: ObservationStore) {
  const result = [];
  const feet = bot.entity.position.floored();
  const wet = Boolean((bot.entity as { isInWater?: boolean }).isInWater);
  const radius = wet ? 5 : 2;
  for (let x = -radius; x <= radius; x++) {
    for (let z = -radius; z <= radius; z++) {
      const underfoot = x === 0 && z === 0;
      if (
        underfoot &&
        (wet || !bot.entity.onGround || !isAirBlock(bot.blockAt(feet.offset(0, 2, 0))?.name))
      ) {
        continue;
      }
      for (const y of underfoot ? [0] : wet ? [0, 1, 2, 3, 4, -1] : [0, 1, -1]) {
        const pos = feet.offset(x, y, z);
        const ground = bot.blockAt(pos.offset(0, -1, 0));
        if (
          ground?.boundingBox !== "block" ||
          !isAirBlock(bot.blockAt(pos)?.name) ||
          !isAirBlock(bot.blockAt(pos.offset(0, 1, 0))?.name)
        ) {
          continue;
        }
        result.push({ pos, ref: store.blockRef(pos), ground: ground.name });
        break;
      }
    }
  }
  return result;
}
