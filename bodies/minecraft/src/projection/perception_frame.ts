/**
 * Projection (`projection/perception_frame.ts`) — Assembles the `om-body/0-alpha`
 * `BodyPerceptionFrame` from a factual `WorldSnapshot`, salience projections, and candidate
 * Cerebellum options.
 *
 * Responsibility: Project factual world observations into summary text, interpretive scenery
 * fields (`sky_mood`, `vantage`), structured `state`, recent scrubbed cues, and System-1 options.
 * Non-responsibility: Does NOT own blueprint state, Cerebellum tabu state, or action execution —
 * `blueprintProgress`, `recentOutcomes`, `activeExecution`, and optional policy `filterOptions`
 * are passed explicitly as plain inputs.
 */

import type {
  ActiveExecution,
  BodyPerceptionFrame,
  DiscreteOption,
  SensoryCue,
} from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import {
  type BlueprintProgress,
  type ConnectedWorldSnapshot,
  type DisconnectedWorldSnapshot,
  senseWorldSnapshot,
} from "../observation/read/snapshot.js";
import type { ObservationStore } from "../observation/record/store.js";
import type { SecretRedactor } from "../shared/redaction.js";
import { buildDynamicOptions, type ProjectedWorldView } from "./cerebellum_menu.js";
import {
  deriveSkyMood,
  deriveVantage,
  enrichPlayersWithGaze,
  extractRecentKeywords,
  probeCompassHeadings,
  rankNearbyInteractables,
  scanDynamicHarvestables,
  scanDynamicSmeltables,
  scanSalientCraftables,
} from "./salience.js";

export interface ProjectedOutcomeRecord {
  optionId: string;
  ok: boolean;
  detail: string;
}

export interface ProjectionContext {
  sequence: number;
  bot: Bot | null;
  serverLabel: string | null;
  store: ObservationStore;
  blueprintProgress: BlueprintProgress | null;
  activeExecution: ActiveExecution | null;
  recentOutcomes?: readonly ProjectedOutcomeRecord[];
  lastGiftTossAtMs?: number;
  redactor: SecretRedactor;
  /** Optional policy-layer candidate menu filter (e.g. Cerebellum failure tabu suppression). */
  filterOptions?: (candidates: DiscreteOption[], nowMs: number) => DiscreteOption[];
}

export function buildProjectedWorldView(
  snapshot: ConnectedWorldSnapshot,
  blueprintProgress: BlueprintProgress | null,
  lastGiftTossAtMs?: number,
): ProjectedWorldView {
  const recentKeywords = extractRecentKeywords(snapshot.store.eventLog.list(), snapshot.nowMs);
  const players = enrichPlayersWithGaze(
    snapshot.bot,
    snapshot.players,
    snapshot.position,
    snapshot.timePhase,
  );
  const interactables = rankNearbyInteractables(snapshot.interactables);
  const harvestableResources = scanDynamicHarvestables(snapshot.bot, recentKeywords, 6);
  const headings = probeCompassHeadings(snapshot.bot, players);
  const craftableNow = scanSalientCraftables(
    snapshot.bot,
    snapshot.store.serverRecipes,
    recentKeywords,
    6,
  );
  const smeltableNow = scanDynamicSmeltables(snapshot.bot, 3);
  const skyMood = deriveSkyMood(snapshot.weather, snapshot.timePhase);
  const vantage = deriveVantage(
    snapshot.depthBand,
    snapshot.roundedPos.y,
    snapshot.waterNearby,
    snapshot.biome,
  );

  return {
    ...snapshot,
    players,
    interactables,
    recentKeywords,
    harvestableResources,
    headings,
    craftableNow,
    smeltableNow,
    blueprintProgress,
    skyMood,
    vantage,
    lastGiftTossAtMs,
  };
}

export function formatWorldSnapshotToFrame(
  view: ProjectedWorldView | DisconnectedWorldSnapshot,
  options: DiscreteOption[],
  metadata: {
    activeExecution: ActiveExecution | null;
    recentOutcomes?: readonly ProjectedOutcomeRecord[];
    redactor: SecretRedactor;
  },
): BodyPerceptionFrame {
  if (!view.connected) {
    return {
      sequence: view.sequence,
      timestamp_ms: view.nowMs,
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

  const cues: SensoryCue[] = view.store.eventLog
    .list()
    .filter((cue) => view.nowMs - cue.timestampMs <= 30_000)
    .slice(-6)
    .map((cue) => ({
      source: "minecraft_world",
      text: metadata.redactor.scrub(cue.text),
      age_ms: Math.max(0, view.nowMs - cue.timestampMs),
    }));

  const playerBrief =
    view.players.length > 0
      ? `players: ${view.players
          .map(
            (player) =>
              `${player.username}@${player.distance_m}m(${player.relative_dir}${player.under_attack_by.length > 0 ? `, UNDER_ATTACK:${player.under_attack_by[0]}` : ""})`,
          )
          .join(", ")}`
      : "no players nearby";

  const hostileBrief =
    view.hostiles.length > 0
      ? `HOSTILES: ${view.hostiles
          .slice(0, 3)
          .map((hostile) => `${hostile.display_name ?? hostile.name}@${hostile.distance.toFixed(1)}m`)
          .join(", ")}`
      : "no hostiles";

  const topInventory = Object.entries(view.inventoryCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([itemName, count]) => `${itemName}=${count}`)
    .join(", ");

  const hudBrief = view.hud.action_bar ? ` | hud: ${view.hud.action_bar.slice(0, 60)}` : "";

  const summaryText = metadata.redactor.scrub(
    `MC ${view.timePhase}(t=${view.timeOfDay}) ${view.depthBand} pos=(${view.roundedPos.x},${view.roundedPos.y},${view.roundedPos.z}) hp=${view.health}/20 food=${view.food}/20 light=${view.lightLevel} | ${playerBrief} | ${hostileBrief} | interactables=${view.interactables.length} | inv: ${topInventory || "empty"}${hudBrief}`,
  );

  const landmarks = view.store.worldRecord
    .listLandmarks()
    .slice(0, 8)
    .map((landmark) => ({
      name: landmark.name,
      kind: landmark.kind,
      distance_m: Math.round(landmark.pos.distanceTo(view.position)),
      pos: { x: landmark.pos.x, y: landmark.pos.y, z: landmark.pos.z },
      note: landmark.note ?? null,
    }));

  const knownContainers = view.store.worldRecord
    .listKnownContainers(view.nowMs)
    .slice(0, 6)
    .map((container) => ({
      pos: { x: container.pos.x, y: container.pos.y, z: container.pos.z },
      distance_m: Math.round(container.pos.distanceTo(view.position)),
      items: container.items,
    }));

  const recentOutcomes = (metadata.recentOutcomes ?? []).map((outcome) => ({
    option: outcome.optionId,
    ok: outcome.ok,
    detail: outcome.detail,
  }));

  return {
    sequence: view.sequence,
    timestamp_ms: view.nowMs,
    summary_text: summaryText,
    state: {
      connected: true,
      server: view.serverLabel,
      self: {
        username: view.bot.username,
        pos: view.roundedPos,
        facing: view.facing,
        dimension: view.dimension,
        depth_band: view.depthBand,
        time_phase: view.timePhase,
        time_of_day: view.timeOfDay,
        weather: view.weather,
        light_level: view.lightLevel,
        health: view.health,
        food: view.food,
        saturation: view.saturation,
        oxygen: view.oxygen,
        is_sleeping: Boolean(view.bot.isSleeping),
        mounted_vehicle: view.mountedVehicle,
        open_window: view.openWindowTitle,
        held_item: view.heldItem,
        offhand_item: view.offhandItem,
        armor: view.armorEquipped,
        best_pickaxe: view.bestPickaxe,
        best_weapon: view.bestWeapon,
        has_ranged_bow: view.hasRangedBow,
        torches: view.torchesCount,
        free_slots: view.freeSlots,
        inventory: view.inventoryCounts,
        ...(view.customItems.length > 0
          ? { custom_or_enchanted_items: view.customItems }
          : {}),
      },
      players: view.players,
      online_players: view.onlinePlayers,
      threats: view.hostiles.slice(0, 6).map((hostile) => ({
        name: hostile.name,
        ...(hostile.display_name ? { display_name: hostile.display_name } : {}),
        distance_m: Number(hostile.distance.toFixed(1)),
        relative_dir: hostile.relative_dir,
        is_ranged: hostile.is_ranged,
        is_neutral: hostile.is_neutral,
        near_player: hostile.near_player,
      })),
      drops: view.drops.slice(0, 6),
      surroundings: {
        scenery: {
          biome: view.biome,
          vantage: view.vantage,
          sky_mood: view.skyMood,
          golden_hour: view.timePhase === "dawn" || view.timePhase === "dusk",
          water_nearby: view.waterNearby,
          flowers_nearby: view.flowersNearby,
        },
        interactables: view.interactables.slice(0, 12),
        ...(view.worldLabels.length > 0 ? { world_labels: view.worldLabels } : {}),
        natural_resources: view.harvestableResources.map((resource) => ({
          name: resource.name,
          distance_m: resource.distance_m,
        })),
        mature_crops_nearby: view.matureCropsCount,
        nearby_structures: view.structures,
        known_containers: knownContainers,
        stations: {
          crafting_table_m:
            view.nearbyTableDistance !== null ? Math.round(view.nearbyTableDistance) : null,
          furnace_m:
            view.nearbyFurnaceDistance !== null ? Math.round(view.nearbyFurnaceDistance) : null,
          bed_m: view.nearbyBedDistance !== null ? Math.round(view.nearbyBedDistance) : null,
          chest_m:
            view.nearbyContainerDistance !== null ? Math.round(view.nearbyContainerDistance) : null,
        },
        hazards: view.hazards,
        headings: view.headings,
      },
      hud: view.hud,
      craftable_now: view.craftableNow.map((entry) => entry.item),
      smeltable_now: view.smeltableNow.map((entry) => `${entry.input}->${entry.output}`),
      active_blueprint: view.blueprintProgress,
      landmarks,
      recent_outcomes: recentOutcomes,
      active_option: metadata.activeExecution?.action_id ?? null,
    },
    tensors: [],
    frames: [],
    cues,
    active_execution: metadata.activeExecution ?? undefined,
    options,
  };
}

/**
 * Senses the live world via `observation/read/snapshot.ts`, enriches it with salience projections,
 * builds the System-1 candidate menu, optionally applies policy-layer option filtering, and
 * formats the `om-body/0-alpha` `BodyPerceptionFrame`.
 */
export function projectPerceptionFrame(context: ProjectionContext): BodyPerceptionFrame {
  const snapshot = senseWorldSnapshot({
    sequence: context.sequence,
    bot: context.bot,
    serverLabel: context.serverLabel,
    store: context.store,
  });

  if (!snapshot.connected) {
    return formatWorldSnapshotToFrame(snapshot, [], {
      activeExecution: context.activeExecution,
      recentOutcomes: context.recentOutcomes,
      redactor: context.redactor,
    });
  }

  const projectedView = buildProjectedWorldView(
    snapshot,
    context.blueprintProgress,
    context.lastGiftTossAtMs,
  );
  const candidates = buildDynamicOptions(projectedView);
  const options = context.filterOptions
    ? context.filterOptions(candidates, projectedView.nowMs)
    : candidates;

  return formatWorldSnapshotToFrame(projectedView, options, {
    activeExecution: context.activeExecution,
    recentOutcomes: context.recentOutcomes,
    redactor: context.redactor,
  });
}
