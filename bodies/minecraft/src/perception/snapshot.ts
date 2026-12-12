/**
 * Layer 1 (`perception/snapshot.ts`) — Pure read-only Minecraft world snapshot assembly.
 *
 * Collects a single structured `WorldSnapshot` from `sensors.ts`, `catalog.ts`, and `memory.ts`,
 * and formats it into the `om-body/0-alpha` `BodyPerceptionFrame` once Layer 3 (`control/options.ts`)
 * supplies System-1 dynamic options.
 *
 * Imports ONLY Layer 0 (`protocol/auth.ts`) and Layer 1 (`catalog.ts`, `memory.ts`, `sensors.ts`).
 * Never imports `motor/`, `control/`, or `runtime/`.
 */

import type {
  ActiveExecution,
  BodyPerceptionFrame,
  DiscreteOption,
  SensoryCue,
} from "@omachine/body-sdk";
import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

import { findBestSafeFood } from "../knowledge/items.js";
import { getMinecraftRegistry } from "../knowledge/registry.js";
import { extractItemRichInfo, type ItemRichInfo } from "../observation/decode/items.js";
import type { SecretRedactor } from "../shared/redaction.js";
import {
  type DynamicRecipeRegistry,
  scanDynamicSmeltables,
  scanSalientCraftables,
} from "./catalog.js";
import type { WorldMemory } from "./memory.js";
import {
  captureHudSnapshot,
  type ChatCueRecord,
  computeEffectiveLightLevel,
  computeEffectiveOxygen,
  detectBiomeName,
  extractRecentKeywords,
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
  type HudSnapshot,
  type NearbyInteractable,
  type NearbyPlayerInfo,
  type NearbyStructuresSummary,
  type NearbyWorldLabel,
  probeCompassHeadings,
  scanDynamicHarvestables,
  scanNearbyInteractables,
  scanNearbyStructuresSummary,
  scanNearbyWorldLabels,
  summarizeInventory,
} from "./sensors.js";

/**
 * Pure read-only blueprint progress snapshot shared downward from `perception/snapshot.ts`
 * so L1 perception never depends on L2 `motor/blueprint.ts`.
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
  memory: WorldMemory;
  blueprintProgress: BlueprintProgress | null;
  serverRecipes?: DynamicRecipeRegistry;
  activeExecution: ActiveExecution | null;
  currentDirectiveRevision?: number;
  recentCues: readonly ChatCueRecord[];
  lastActionBar?: { text: string; timestampMs: number } | null;
  lastGiftTossAtMs?: number;
  redactor: SecretRedactor;
}

export interface ConnectedWorldSnapshot {
  connected: true;
  sequence: number;
  nowMs: number;
  bot: Bot;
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
  recentKeywords: string[];
  hostiles: HostileInfo[];
  players: NearbyPlayerInfo[];
  drops: Array<{ id: number; distance_m: number; item_name: string | null; custom_name?: string }>;
  animals: Array<{ name: string; id: number; distance_m: number }>;
  interactables: NearbyInteractable[];
  worldLabels: NearbyWorldLabel[];
  harvestableResources: Array<{ name: string; distance_m: number; pos: Vec3 }>;
  structures: NearbyStructuresSummary;
  headings: Record<string, string>;
  craftableNow: Array<{ item: string; needsTable: boolean; haveCount: number }>;
  smeltableNow: Array<{ input: string; output: string; haveInput: number }>;
  blueprintProgress: BlueprintProgress | null;
  biome: string;
  matureCropsCount: number;
  hud: HudSnapshot;
  openWindowTitle: string | null;
  hasRangedBow: boolean;
  waterNearby: boolean;
  flowersNearby: boolean;
  skyMood: string;
  vantage: string;
  nearbyBedDistance: number | null;
  nearbyContainerDistance: number | null;
  nearbyTableDistance: number | null;
  nearbyFurnaceDistance: number | null;
  hazards: string[];
  memory: WorldMemory;
  recentCues: readonly ChatCueRecord[];
  activeExecution: ActiveExecution | null;
  currentDirectiveRevision?: number;
  lastGiftTossAtMs?: number;
  redactor: SecretRedactor;
}

export interface DisconnectedWorldSnapshot {
  connected: false;
  sequence: number;
  nowMs: number;
}

export type WorldSnapshot = ConnectedWorldSnapshot | DisconnectedWorldSnapshot;

/**
 * Senses the complete read-only live Minecraft world state once per tick.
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

  const recentKeywords = extractRecentKeywords(input.recentCues, nowMs);
  const hostiles = findNearestHostiles(bot, 24);
  const players = findNearbyPlayers(bot, hostiles, input.memory, timePhase, 64);
  const drops = findNearbyDrops(bot, 14);
  const animals = findNearbyAnimals(bot, 20);
  const interactables = scanNearbyInteractables(bot, input.memory, inventoryCounts, 18);
  const worldLabels = scanNearbyWorldLabels(bot, 18);
  const harvestableResources = scanDynamicHarvestables(bot, recentKeywords, 6);
  const structures = scanNearbyStructuresSummary(bot);
  const headings = probeCompassHeadings(bot, players);
  const craftableNow = scanSalientCraftables(
    bot,
    input.serverRecipes ?? null,
    recentKeywords,
    6,
  );
  const smeltableNow = scanDynamicSmeltables(bot, 3);
  const biome = detectBiomeName(bot, position);
  const matureCrops = findMatureCrops(bot, 18);
  const hud = captureHudSnapshot(bot, input.lastActionBar ?? null, nowMs);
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
  const skyMood =
    weather === "thunder"
      ? "stormy_thunder"
      : weather === "rain"
        ? "rainy_overcast"
        : timePhase === "dusk"
          ? "golden_sunset"
          : timePhase === "dawn"
            ? "soft_dawn"
            : timePhase === "night"
              ? "starry_night"
              : "clear_day";
  const vantage =
    depthBand !== "surface"
      ? "underground"
      : roundedPos.y >= 82
        ? "hilltop_vista"
        : waterNearby
          ? "waterside"
          : biome.includes("forest") || biome.includes("taiga") || biome.includes("jungle")
            ? "forest"
            : "open_terrain";

  const nearbyBedDistance =
    interactables.find((entry) => entry.category === "bed")?.distance_m ?? null;
  const nearbyContainerDistance =
    interactables.find((entry) => entry.category === "container")?.distance_m ?? null;
  const nearbyTableDistance =
    interactables.find((entry) => entry.target === "crafting_table")?.distance_m ?? null;
  const nearbyFurnaceDistance =
    interactables.find((entry) => entry.category === "furnace")?.distance_m ?? null;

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
    recentKeywords,
    hostiles,
    players,
    drops,
    animals,
    interactables,
    worldLabels,
    harvestableResources,
    structures,
    headings,
    craftableNow,
    smeltableNow,
    blueprintProgress: input.blueprintProgress,
    biome,
    matureCropsCount: matureCrops.length,
    hud,
    openWindowTitle,
    hasRangedBow,
    waterNearby,
    flowersNearby,
    skyMood,
    vantage,
    nearbyBedDistance,
    nearbyContainerDistance,
    nearbyTableDistance,
    nearbyFurnaceDistance,
    hazards,
    memory: input.memory,
    recentCues: input.recentCues,
    activeExecution: input.activeExecution,
    currentDirectiveRevision: input.currentDirectiveRevision,
    lastGiftTossAtMs: input.lastGiftTossAtMs,
    redactor: input.redactor,
  };
}

/**
 * Formats a sensed `WorldSnapshot` + Layer 3 `DiscreteOption[]` into an `om-body/0-alpha`
 * `BodyPerceptionFrame`.
 */
export function formatWorldSnapshotToFrame(
  snapshot: WorldSnapshot,
  options: DiscreteOption[],
): BodyPerceptionFrame {
  if (!snapshot.connected) {
    return {
      sequence: snapshot.sequence,
      timestamp_ms: snapshot.nowMs,
      summary_text: "Minecraft Lobby (not connected to any server; call join_server to connect).",
      state: {
        connected: false,
        lobby: true,
        server: null,
      },
      tensors: [],
      frames: [],
      cues: [],
      options: [],
    };
  }

  const cues: SensoryCue[] = snapshot.recentCues
    .filter((cue) => snapshot.nowMs - cue.timestampMs <= 30_000)
    .slice(-6)
    .map((cue) => ({
      source: "minecraft_world",
      text: snapshot.redactor.scrub(cue.text),
      age_ms: Math.max(0, snapshot.nowMs - cue.timestampMs),
    }));

  const playerBrief =
    snapshot.players.length > 0
      ? `players: ${snapshot.players
          .map(
            (player) =>
              `${player.username}@${player.distance_m}m(${player.relative_dir}${player.under_attack_by.length > 0 ? `, UNDER_ATTACK:${player.under_attack_by[0]}` : ""})`,
          )
          .join(", ")}`
      : "no players nearby";

  const hostileBrief =
    snapshot.hostiles.length > 0
      ? `HOSTILES: ${snapshot.hostiles
          .slice(0, 3)
          .map((hostile) => `${hostile.display_name ?? hostile.name}@${hostile.distance.toFixed(1)}m`)
          .join(", ")}`
      : "no hostiles";

  const topInventory = Object.entries(snapshot.inventoryCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([itemName, count]) => `${itemName}=${count}`)
    .join(", ");

  const hudBrief = snapshot.hud.action_bar
    ? ` | hud: ${snapshot.hud.action_bar.slice(0, 60)}`
    : "";

  const summaryText = snapshot.redactor.scrub(
    `MC ${snapshot.timePhase}(t=${snapshot.timeOfDay}) ${snapshot.depthBand} pos=(${snapshot.roundedPos.x},${snapshot.roundedPos.y},${snapshot.roundedPos.z}) hp=${snapshot.health}/20 food=${snapshot.food}/20 light=${snapshot.lightLevel} | ${playerBrief} | ${hostileBrief} | interactables=${snapshot.interactables.length} | inv: ${topInventory || "empty"}${hudBrief}`,
  );

  const landmarks = snapshot.memory
    .listLandmarks()
    .slice(0, 8)
    .map((landmark) => ({
      name: landmark.name,
      kind: landmark.kind,
      distance_m: Math.round(landmark.pos.distanceTo(snapshot.position)),
      pos: { x: landmark.pos.x, y: landmark.pos.y, z: landmark.pos.z },
      note: landmark.note ?? null,
    }));

  const knownContainers = snapshot.memory
    .listKnownContainers(snapshot.nowMs)
    .slice(0, 6)
    .map((container) => ({
      pos: { x: container.pos.x, y: container.pos.y, z: container.pos.z },
      distance_m: Math.round(container.pos.distanceTo(snapshot.position)),
      items: container.items,
    }));

  const recentOutcomes = snapshot.memory
    .getRecentOutcomes(6, snapshot.currentDirectiveRevision, 35_000, snapshot.nowMs)
    .map((outcome) => ({
      option: outcome.optionId,
      ok: outcome.ok,
      detail: outcome.detail,
    }));

  return {
    sequence: snapshot.sequence,
    timestamp_ms: snapshot.nowMs,
    summary_text: summaryText,
    state: {
      connected: true,
      server: snapshot.serverLabel,
      self: {
        username: snapshot.bot.username,
        pos: snapshot.roundedPos,
        facing: snapshot.facing,
        dimension: snapshot.dimension,
        depth_band: snapshot.depthBand,
        time_phase: snapshot.timePhase,
        time_of_day: snapshot.timeOfDay,
        weather: snapshot.weather,
        light_level: snapshot.lightLevel,
        health: snapshot.health,
        food: snapshot.food,
        saturation: snapshot.saturation,
        oxygen: snapshot.oxygen,
        is_sleeping: Boolean(snapshot.bot.isSleeping),
        mounted_vehicle: snapshot.mountedVehicle,
        open_window: snapshot.openWindowTitle,
        held_item: snapshot.heldItem,
        offhand_item: snapshot.offhandItem,
        armor: snapshot.armorEquipped,
        best_pickaxe: snapshot.bestPickaxe,
        best_weapon: snapshot.bestWeapon,
        has_ranged_bow: snapshot.hasRangedBow,
        torches: snapshot.torchesCount,
        free_slots: snapshot.freeSlots,
        inventory: snapshot.inventoryCounts,
        ...(snapshot.customItems.length > 0
          ? { custom_or_enchanted_items: snapshot.customItems }
          : {}),
      },
      players: snapshot.players,
      online_players: snapshot.onlinePlayers,
      threats: snapshot.hostiles.slice(0, 6).map((hostile) => ({
        name: hostile.name,
        ...(hostile.display_name ? { display_name: hostile.display_name } : {}),
        distance_m: Number(hostile.distance.toFixed(1)),
        relative_dir: hostile.relative_dir,
        is_ranged: hostile.is_ranged,
        is_neutral: hostile.is_neutral,
        near_player: hostile.near_player,
      })),
      drops: snapshot.drops.slice(0, 6),
      surroundings: {
        scenery: {
          biome: snapshot.biome,
          vantage: snapshot.vantage,
          sky_mood: snapshot.skyMood,
          golden_hour: snapshot.timePhase === "dawn" || snapshot.timePhase === "dusk",
          water_nearby: snapshot.waterNearby,
          flowers_nearby: snapshot.flowersNearby,
        },
        interactables: snapshot.interactables.slice(0, 12),
        ...(snapshot.worldLabels.length > 0 ? { world_labels: snapshot.worldLabels } : {}),
        natural_resources: snapshot.harvestableResources.map((resource) => ({
          name: resource.name,
          distance_m: resource.distance_m,
        })),
        mature_crops_nearby: snapshot.matureCropsCount,
        nearby_structures: snapshot.structures,
        known_containers: knownContainers,
        stations: {
          crafting_table_m:
            snapshot.nearbyTableDistance !== null ? Math.round(snapshot.nearbyTableDistance) : null,
          furnace_m:
            snapshot.nearbyFurnaceDistance !== null
              ? Math.round(snapshot.nearbyFurnaceDistance)
              : null,
          bed_m:
            snapshot.nearbyBedDistance !== null ? Math.round(snapshot.nearbyBedDistance) : null,
          chest_m:
            snapshot.nearbyContainerDistance !== null
              ? Math.round(snapshot.nearbyContainerDistance)
              : null,
        },
        hazards: snapshot.hazards,
        headings: snapshot.headings,
      },
      hud: snapshot.hud,
      craftable_now: snapshot.craftableNow.map((entry) => entry.item),
      smeltable_now: snapshot.smeltableNow.map((entry) => `${entry.input}->${entry.output}`),
      active_blueprint: snapshot.blueprintProgress,
      landmarks,
      recent_outcomes: recentOutcomes,
      active_option: snapshot.activeExecution?.action_id ?? null,
    },
    tensors: [],
    frames: [],
    cues,
    active_execution: snapshot.activeExecution ?? undefined,
    options,
  };
}
