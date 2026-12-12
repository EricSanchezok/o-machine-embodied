/**
 * Observation Read (`observation/read/snapshot.ts`) — Pure factual world snapshot assembly.
 *
 * Responsibility: Collect a single factual `WorldSnapshot` from Mineflayer sensors and
 * `ObservationStore`. All last-seen timestamps come from ingestion.
 * Non-responsibility: Does NOT compute S1 salience heuristics (`craftableNow`, `smeltableNow`,
 * `harvestableResources`, `headings`), interpretive labels (`skyMood`, `vantage`, gaze strings),
 * S1 options, or `BodyPerceptionFrame` formatting — all of those belong in `projection/*`.
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

import { isFurnaceBlock } from "../../knowledge/blocks.js";
import { searchAllRecipes, type RecipeSearchEntry } from "../../knowledge/recipes.js";
import type { ObservedEvent } from "../record/event_log.js";
import type { LandmarkRecord, ContainerRecord } from "../record/world_record.js";
import { findBestSafeFood, isValidFuel } from "../../knowledge/items.js";
import { extractComponentPlainText } from "../decode/text.js";
import type { ItemRichInfo } from "../decode/items.js";
import type { ObservationStore } from "../record/store.js";
import { listedPlayerNames } from "./entities.js";
import { readBreathing } from "./self.js";
import { readInventory } from "./inventory.js";
import { captureHudSnapshot, type HudSnapshot } from "./scans.js";
import {
  computeEffectiveLightLevel,
  readLight,
  readCompassBlocks,
  readHarvestableBlocks,
  hasUnequippedBetterGear,
  detectBiomeName,
  findBestPickaxeInfo,
  findBestWeaponName,
  findMatureCrops,
  findNearbyAnimals,
  findNearbyDrops,
  findNearbyPlayers,
  findNearestHostiles,
  FLOWER_BLOCK_NAMES,
  getCompassDirectionFromDelta,
  type HostileInfo,
  type NearbyAnimalInfo,
  type NearbyDropInfo,
  type NearbyInteractable,
  type NearbyPlayerFact,
  type NearbyStructuresSummary,
  type NearbyWorldLabel,
  scanNearbyInteractables,
  scanNearbyStructuresSummary,
  scanNearbyWorldLabels,
} from "./sensors.js";

/**
 * Pure read-only blueprint progress snapshot shared across observation/projection/action
 * without coupling `observation/` or `projection/` to `action/skills/building.ts`.
 */
export interface BlueprintProgress {
  name: string;
  kind:
    | "starter_house"
    | "watchtower"
    | "shelter_box"
    | "bridge"
    | "fence_enclosure"
    | "crafting_station"
    | "custom";
  origin: { x: number; y: number; z: number };
  placed: number;
  total: number;
  remaining: number;
  pctDone: number;
  readyToBuildNow: boolean;
  material: string | null;
  complete: boolean;
}

export interface WorldSnapshotInput {
  sequence: number;
  bot: Bot | null;
  serverLabel: string | null;
  store: ObservationStore;
}

export interface ConnectedWorldSnapshot {
  connected: true;
  sequence: number;
  nowMs: number;
  revision: number;
  connection: number;
  world: number;
  username: string;
  isSleeping: boolean;
  betterGearAvailable: boolean;
  landmarks: LandmarkRecord[];
  containers: ContainerRecord[];
  events: ObservedEvent[];
  compassBlocks: ReturnType<typeof readCompassBlocks>;
  harvestableBlocks: ReturnType<typeof readHarvestableBlocks>;
  craftableRecipes: RecipeSearchEntry[];
  nearbyCraftingTable: boolean;
  hasFurnaceAndFuel: boolean;
  serverLabel: string | null;
  position: Vec3;
  roundedPos: { x: number; y: number; z: number };
  health: number | null;
  food: number | null;
  saturation: number | null;
  oxygen: number | null;
  isSubmerged: boolean | null;
  timeOfDay: number | null;
  timePhase: "unknown" | "dawn" | "day" | "dusk" | "night";
  isNightOrDusk: boolean;
  weather: "unknown" | "clear" | "rain" | "thunder";
  dimension: string;
  lightLevel: number | null;
  depthBand: "deep_slate" | "shallow_cave" | "surface";
  facing: string;
  onlinePlayers: string[];
  inventoryCounts: Record<string, number>;
  customItems: ItemRichInfo[];
  freeSlots: number;
  bestPickaxe: { name: string; durabilityPct: number | null } | null;
  bestWeapon: string | null;
  bestSafeFood: string | null;
  torchesCount: number;
  armorEquipped: string[];
  offhandItem: string | null;
  heldItem: string | null;
  mountedVehicle: string | null;
  hostiles: HostileInfo[];
  players: NearbyPlayerFact[];
  drops: NearbyDropInfo[];
  animals: NearbyAnimalInfo[];
  /** Unranked factual nearby interactables; salience ranking happens in `projection/salience.ts`. */
  interactables: NearbyInteractable[];
  worldLabels: NearbyWorldLabel[];
  structures: NearbyStructuresSummary;
  biome: string;
  matureCropsCount: number;
  hud: HudSnapshot;
  openWindowTitle: string | null;
  hasRangedBow: boolean;
  waterNearby: boolean;
  flowersNearby: boolean;
  nearbyBedDistance: number | null;
  nearbyContainerDistance: number | null;
  nearbyTableDistance: number | null;
  nearbyFurnaceDistance: number | null;
  hazards: string[];
}

export interface DisconnectedWorldSnapshot {
  connected: false;
  sequence: number;
  nowMs: number;
}

export type WorldSnapshot = ConnectedWorldSnapshot | DisconnectedWorldSnapshot;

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
  const roundedPos = {
    x: Math.round(position.x),
    y: Math.round(position.y),
    z: Math.round(position.z),
  };

  const health = bot.health ?? null;
  const food = bot.food ?? null;
  const saturation = bot.foodSaturation ?? null;
  const { oxygen, isSubmerged } = readBreathing(bot, input.store);
  const timeOfDay = bot.time?.timeOfDay ?? null;
  const timePhase: ConnectedWorldSnapshot["timePhase"] =
    timeOfDay === null
      ? "unknown"
      : timeOfDay < 1_000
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
  const feetBlock = bot.blockAt(position.floored());
  const light = readLight(bot, input.store, position, feetBlock);
  const lightLevel =
    timeOfDay === null ||
    dimension === "unknown" ||
    (dimension.includes("overworld") && (light.skyLight === null || weather === "unknown"))
      ? null
      : computeEffectiveLightLevel(light, timeOfDay, weather, dimension);
  const depthBand: ConnectedWorldSnapshot["depthBand"] =
    roundedPos.y <= 0 ? "deep_slate" : roundedPos.y <= 52 ? "shallow_cave" : "surface";
  const facing = getCompassDirectionFromDelta(-Math.sin(bot.entity.yaw), -Math.cos(bot.entity.yaw));
  const onlinePlayers = listedPlayerNames(bot);
  const {
    carried,
    slots,
    totals: inventoryCounts,
    armor,
    held,
    offhand,
  } = readInventory(bot, input.store.inventory);
  const customItems = carried
    .filter((item) => item.is_custom || item.enchants?.length)
    .slice(0, 8)
    .map((item) => (item.lore ? { ...item, lore: item.lore.slice(0, 2) } : item));
  const freeSlots = Math.max(0, 36 - carried.length);
  const bestPickaxe = findBestPickaxeInfo(carried);
  const bestWeapon = findBestWeaponName(bot, carried);
  const bestSafeFood = findBestSafeFood(bot, carried);
  const torchesCount = inventoryCounts["torch"] ?? 0;
  const armorEquipped = armor.map((item) => item.name);
  const offhandItem = offhand?.name ?? null;
  const heldItem = held?.name ?? null;
  const rawVehicle = (bot as unknown as { vehicle?: { name?: string } | null }).vehicle;
  const mountedVehicle = rawVehicle ? (rawVehicle.name ?? "mount") : null;

  const hostiles = findNearestHostiles(bot, 24);
  for (const hostile of hostiles)
    hostile.ref = input.store.entityRef(hostile.id, bot.entities[hostile.id]?.uuid);
  const players = findNearbyPlayers(bot, input.store, hostiles, 64);
  const drops = findNearbyDrops(bot, input.store, 14);
  const animals = findNearbyAnimals(bot, 20);
  const interactables = scanNearbyInteractables(bot, input.store, inventoryCounts, 18);
  const worldLabels = scanNearbyWorldLabels(bot, input.store, 18);
  const structures = scanNearbyStructuresSummary(bot);
  const biome = detectBiomeName(bot, position, input.store);
  const matureCrops = findMatureCrops(bot, 18);
  const hud = captureHudSnapshot(bot, input.store, nowMs);
  const openWindowTitle = bot.currentWindow
    ? extractComponentPlainText(bot.currentWindow.title) || String(bot.currentWindow.type)
    : null;

  const hasRangedBow = (inventoryCounts["bow"] ?? 0) > 0 && (inventoryCounts["arrow"] ?? 0) > 0;
  const waterNearby = Boolean(
    bot.findBlock({ matching: (block) => block.name === "water", maxDistance: 16 }),
  );
  const flowersNearby = Boolean(
    bot.findBlock({ matching: (block) => FLOWER_BLOCK_NAMES.has(block.name), maxDistance: 14 }),
  );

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
    (entry) => entry.target === "crafting_table",
  );
  const nearbyFurnaceDistance = closestInteractableDistance(
    interactables,
    (entry) => entry.category === "furnace",
  );

  const hazards: string[] = [];
  if ((bot.entity as unknown as { isInLava?: boolean }).isInLava || bot.blockAt(position.floored())?.name === "lava") hazards.push("in_lava");
  if ((bot.entity as unknown as { isInWater?: boolean }).isInWater) hazards.push("in_water");
  if (isSubmerged && oxygen !== null && oxygen < 14) hazards.push("low_oxygen");
  if (lightLevel !== null && lightLevel <= 7) hazards.push("dark_area_needs_torch");
  if (bot.findBlock({ matching: (block) => block.name === "lava", maxDistance: 8 })) {
    hazards.push("lava_nearby");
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
    betterGearAvailable: hasUnequippedBetterGear(slots, carried),
    landmarks: input.store.worldRecord
      .listLandmarks()
      .map((row) => ({ ...row, pos: row.pos.clone() })),
    containers: input.store.worldRecord
      .listKnownContainers()
      .map((row) => ({ ...row, pos: row.pos.clone(), items: { ...row.items } })),
    events: input.store.eventLog.list().map((event) => ({ ...event })),
    compassBlocks: readCompassBlocks(bot),
    harvestableBlocks: readHarvestableBlocks(bot),
    craftableRecipes: searchAllRecipes(bot, input.store.serverRecipes.list(), {
      craftableOnly: true,
      limit: 150,
      inventoryCounts,
    }).results,
    nearbyCraftingTable: Boolean(
      bot.findBlock({ matching: (block) => block.name === "crafting_table", maxDistance: 20 }),
    ),
    hasFurnaceAndFuel:
      carried.some((item) => isValidFuel(item.name)) &&
      (carried.some((item) => isFurnaceBlock(item.name)) ||
        Boolean(
          bot.findBlock({ matching: (block) => isFurnaceBlock(block.name), maxDistance: 20 }),
        )),
    serverLabel: input.serverLabel,
    position,
    roundedPos,
    health,
    food,
    saturation,
    oxygen,
    isSubmerged,
    timeOfDay,
    timePhase,
    isNightOrDusk,
    weather,
    dimension,
    lightLevel,
    depthBand,
    facing,
    onlinePlayers,
    inventoryCounts,
    customItems,
    freeSlots,
    bestPickaxe,
    bestWeapon,
    bestSafeFood,
    torchesCount,
    armorEquipped,
    offhandItem,
    heldItem,
    mountedVehicle,
    hostiles,
    players,
    drops,
    animals,
    interactables,
    worldLabels,
    structures,
    biome,
    matureCropsCount: matureCrops.length,
    hud,
    openWindowTitle,
    hasRangedBow,
    waterNearby,
    flowersNearby,
    nearbyBedDistance,
    nearbyContainerDistance,
    nearbyTableDistance,
    nearbyFurnaceDistance,
    hazards,
  };
}
