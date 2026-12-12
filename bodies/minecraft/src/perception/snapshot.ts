/**
 * Transitional Stage-2 remainder of `perception/snapshot.ts`.
 *
 * Bridges pure factual `observation/read/snapshot.ts` (`senseWorldSnapshot`) with salience
 * enrichment and `formatWorldSnapshotToFrame`, moving cleanly into `projection/perception_frame.ts`
 * in Stage 3 (after which this file is deleted).
 */

import type {
  ActiveExecution,
  BodyPerceptionFrame,
  DiscreteOption,
  SensoryCue,
} from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

import type { NearbyInteractable } from "../observation/read/sensors.js";
import {
  type BlueprintProgress,
  type ConnectedWorldSnapshot as FactualConnectedWorldSnapshot,
  type DisconnectedWorldSnapshot,
  senseWorldSnapshot as senseFactualWorldSnapshot,
} from "../observation/read/snapshot.js";
import type { ObservedEvent } from "../observation/record/event_log.js";
import type { DynamicRecipeRegistry } from "../observation/record/server_recipes.js";
import { ObservationStore } from "../observation/record/store.js";
import type { SecretRedactor } from "../shared/redaction.js";
import { scanDynamicSmeltables, scanSalientCraftables } from "./catalog.js";
import type { WorldMemory } from "./memory.js";
import {
  enrichPlayersWithGaze,
  extractRecentKeywords,
  type NearbyPlayerInfo,
  probeCompassHeadings,
  rankNearbyInteractables,
  scanDynamicHarvestables,
} from "./sensors.js";

export interface EnrichedWorldSnapshotInput {
  sequence: number;
  bot: Bot | null;
  serverLabel: string | null;
  memory: WorldMemory;
  blueprintProgress: BlueprintProgress | null;
  serverRecipes?: DynamicRecipeRegistry;
  activeExecution: ActiveExecution | null;
  currentDirectiveRevision?: number;
  recentCues: readonly ObservedEvent[];
  lastActionBar?: { text: string; timestampMs: number } | null;
  lastGiftTossAtMs?: number;
  redactor: SecretRedactor;
}

export interface ProjectedWorldSnapshot
  extends Omit<FactualConnectedWorldSnapshot, "players" | "interactables" | "store"> {
  players: NearbyPlayerInfo[];
  interactables: NearbyInteractable[];
  recentKeywords: string[];
  harvestableResources: Array<{ name: string; distance_m: number; pos: Vec3 }>;
  headings: Record<string, string>;
  craftableNow: Array<{ item: string; needsTable: boolean; haveCount: number }>;
  smeltableNow: Array<{ input: string; output: string; haveInput: number }>;
  blueprintProgress: BlueprintProgress | null;
  skyMood: string;
  vantage: string;
  memory: WorldMemory;
  recentCues: readonly ObservedEvent[];
  activeExecution: ActiveExecution | null;
  currentDirectiveRevision?: number;
  lastGiftTossAtMs?: number;
  redactor: SecretRedactor;
}

export type TransitionalWorldSnapshot = ProjectedWorldSnapshot | DisconnectedWorldSnapshot;

export function senseProjectedSnapshot(input: EnrichedWorldSnapshotInput): TransitionalWorldSnapshot {
  const store = new ObservationStore({
    redactor: input.redactor,
    worldRecord: input.memory,
    serverRecipes: input.serverRecipes,
  });
  if (input.lastActionBar) {
    store.setActionBar(input.lastActionBar.text, input.lastActionBar.timestampMs);
  }
  const factual = senseFactualWorldSnapshot({
    sequence: input.sequence,
    bot: input.bot,
    serverLabel: input.serverLabel,
    store,
  });
  if (!factual.connected) {
    return factual;
  }

  const recentKeywords = extractRecentKeywords(input.recentCues, factual.nowMs);
  const players = enrichPlayersWithGaze(
    factual.bot,
    factual.players,
    factual.position,
    factual.timePhase,
  );
  const interactables = rankNearbyInteractables(factual.interactables);
  const harvestableResources = scanDynamicHarvestables(factual.bot, recentKeywords, 6);
  const headings = probeCompassHeadings(factual.bot, players);
  const craftableNow = scanSalientCraftables(
    factual.bot,
    input.serverRecipes ?? null,
    recentKeywords,
    6,
  );
  const smeltableNow = scanDynamicSmeltables(factual.bot, 3);

  const skyMood =
    factual.weather === "thunder"
      ? "stormy_thunder"
      : factual.weather === "rain"
        ? "rainy_overcast"
        : factual.timePhase === "dusk"
          ? "golden_sunset"
          : factual.timePhase === "dawn"
            ? "soft_dawn"
            : factual.timePhase === "night"
              ? "starry_night"
              : "clear_day";
  const vantage =
    factual.depthBand !== "surface"
      ? "underground"
      : factual.roundedPos.y >= 82
        ? "hilltop_vista"
        : factual.waterNearby
          ? "waterside"
          : factual.biome.includes("forest") ||
              factual.biome.includes("taiga") ||
              factual.biome.includes("jungle")
            ? "forest"
            : "open_terrain";

  return {
    ...factual,
    players,
    interactables,
    recentKeywords,
    harvestableResources,
    headings,
    craftableNow,
    smeltableNow,
    blueprintProgress: input.blueprintProgress,
    skyMood,
    vantage,
    memory: input.memory,
    recentCues: input.recentCues,
    activeExecution: input.activeExecution,
    currentDirectiveRevision: input.currentDirectiveRevision,
    lastGiftTossAtMs: input.lastGiftTossAtMs,
    redactor: input.redactor,
  };
}

export function formatWorldSnapshotToFrame(
  snapshot: TransitionalWorldSnapshot,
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
