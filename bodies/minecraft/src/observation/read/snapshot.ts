/**
 * Observation Read (`observation/read/snapshot.ts`) — Pure factual world snapshot assembly.
 *
 * Responsibility: Collect a single factual `WorldSnapshot` from Mineflayer sensors and
 * `ObservationStore`, and explicitly update `store.worldRecord.recordPlayersSeen(...)` after
 * sensing nearby players (replacing the old hidden side effect inside `findNearbyPlayers`).
 * Non-responsibility: Does NOT compute S1 salience heuristics (`craftableNow`, `smeltableNow`,
 * `harvestableResources`, `headings`), interpretive labels (`skyMood`, `vantage`, gaze strings),
 * S1 options, or `BodyPerceptionFrame` formatting — all of those belong in `projection/*`.
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

import { findBestSafeFood } from "../../knowledge/items.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { extractItemRichInfo, type ItemRichInfo } from "../decode/items.js";
import type { ObservationStore } from "../record/store.js";
import { captureHudSnapshot, type HudSnapshot } from "./scans.js";
import {
  computeEffectiveLightLevel,
  computeEffectiveOxygen,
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
  summarizeInventory,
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
  bot: Bot;
  store: ObservationStore;
  serverLabel: string | null;
  position: Vec3;
  roundedPos: { x: number; y: number; z: number };
  health: number;
  food: number;
  saturation: number;
  oxygen: number;
  isSubmerged: boolean;
  timeOfDay: number;
  timePhase: "dawn" | "day" | "dusk" | "night";
  isNightOrDusk: boolean;
  weather: "clear" | "rain" | "thunder";
  dimension: string;
  lightLevel: number;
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
 * Senses the factual live Minecraft world state once per tick and records observed player
 * positions explicitly into `store.worldRecord`.
 */
export function senseWorldSnapshot(input: WorldSnapshotInput): WorldSnapshot {
  const nowMs = unixNowMs();
  if (!input.bot || !input.bot.entity) {
    return {
      connected: false,
      sequence: input.sequence,
      nowMs,
    };
  }

  const bot = input.bot;
  const registry = getMinecraftRegistry(bot);
  const position = bot.entity.position;
  const roundedPos = {
    x: Math.round(position.x),
    y: Math.round(position.y),
    z: Math.round(position.z),
  };

  const health = Math.round(bot.health ?? 20);
  const food = Math.round(bot.food ?? 20);
  const saturation = Math.round(bot.foodSaturation ?? 0);
  const { oxygen, isSubmerged } = computeEffectiveOxygen(bot, position);
  const timeOfDay = bot.time?.timeOfDay ?? 0;
  const timePhase: ConnectedWorldSnapshot["timePhase"] =
    timeOfDay < 1_000
      ? "dawn"
      : timeOfDay < 12_000
        ? "day"
        : timeOfDay < 13_500
          ? "dusk"
          : "night";
  const isNightOrDusk = timePhase === "dusk" || timePhase === "night";
  const weather: ConnectedWorldSnapshot["weather"] =
    bot.thunderState > 0 ? "thunder" : bot.isRaining ? "rain" : "clear";
  const dimension = String(bot.game?.dimension ?? "overworld");
  const feetBlock = bot.blockAt(position.floored());
  const lightLevel = computeEffectiveLightLevel(feetBlock, timeOfDay, weather, dimension);
  const depthBand: ConnectedWorldSnapshot["depthBand"] =
    roundedPos.y <= 0 ? "deep_slate" : roundedPos.y <= 52 ? "shallow_cave" : "surface";
  const facing = getCompassDirectionFromDelta(
    -Math.sin(bot.entity.yaw),
    -Math.cos(bot.entity.yaw),
  );
  const onlinePlayers = Object.keys(bot.players ?? {})
    .filter((name) => Boolean(name && name.trim()))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 24);

  const inventoryCounts = summarizeInventory(bot);
  const customItems = bot.inventory
    .items()
    .map((item) => extractItemRichInfo(item, registry, 2))
    .filter(
      (rich): rich is NonNullable<typeof rich> =>
        Boolean(rich && (rich.is_custom || (rich.enchants && rich.enchants.length > 0))),
    )
    .slice(0, 8);
  const freeSlots = Math.max(0, 36 - bot.inventory.items().length);
  const bestPickaxe = findBestPickaxeInfo(bot);
  const bestWeapon = findBestWeaponName(bot);
  const bestSafeFood = findBestSafeFood(bot);
  const torchesCount = inventoryCounts["torch"] ?? 0;
  const armorEquipped = bot.inventory.slots
    .slice(5, 9)
    .filter((slot): slot is NonNullable<typeof slot> => Boolean(slot))
    .map((slot) => slot.name);
  const offhandItem = bot.inventory.slots[45]?.name ?? null;
  const heldItem = bot.heldItem?.name ?? null;
  const rawVehicle = (bot as unknown as { vehicle?: { name?: string } | null }).vehicle;
  const mountedVehicle = rawVehicle ? (rawVehicle.name ?? "mount") : null;

  const hostiles = findNearestHostiles(bot, 24);
  const players = findNearbyPlayers(bot, hostiles, 64);
  input.store.worldRecord.recordPlayersSeen(
    players.map((player) => ({ username: player.username, position: player.rawPosition })),
  );

  const drops = findNearbyDrops(bot, 14);
  const animals = findNearbyAnimals(bot, 20);
  const interactables = scanNearbyInteractables(
    bot,
    input.store.worldRecord,
    inventoryCounts,
    18,
  );
  const worldLabels = scanNearbyWorldLabels(bot, 18);
  const structures = scanNearbyStructuresSummary(bot);
  const biome = detectBiomeName(bot, position);
  const matureCrops = findMatureCrops(bot, 18);
  const hud = captureHudSnapshot(bot, input.store.getLastActionBar(), nowMs);
  const openWindowTitle = bot.currentWindow
    ? String(
        (bot.currentWindow as unknown as { title?: unknown }).title ??
          bot.currentWindow.type ??
          "window",
      )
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
  if ((bot.entity as unknown as { isInLava?: boolean }).isInLava) hazards.push("in_lava");
  if ((bot.entity as unknown as { isInWater?: boolean }).isInWater) hazards.push("in_water");
  if (isSubmerged && oxygen < 14) hazards.push("low_oxygen");
  if (lightLevel <= 7) hazards.push("dark_area_needs_torch");
  if (bot.findBlock({ matching: (block) => block.name === "lava", maxDistance: 8 })) {
    hazards.push("lava_nearby");
  }

  return {
    connected: true,
    sequence: input.sequence,
    nowMs,
    bot,
    store: input.store,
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
