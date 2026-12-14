/**
 * Projection (`projection/perception_frame.ts`) — Assembles the `om-body/0-beta`
 * `BodyPerceptionFrame` from a factual `WorldSnapshot`, salience projections, and candidate
 * Cerebellum options.
 *
 * Responsibility: Project factual world observations into summary text, interpretive scenery
 * fields (`sky_mood`, `vantage`), scrubbed structured `state` (zero embedded prompt prose, zero
 * unserializable `Set` fields), recent scrubbed cues, and System-1 options.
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
import type { Vec3 } from "vec3";

import { publicEvidence } from "../observation/decode/evidence.js";
import {
  type ConnectedWorldSnapshot,
  type DisconnectedWorldSnapshot,
  type WorldSnapshot,
} from "../observation/read/snapshot.js";
import type { BlueprintProgress } from "../shared/actions.js";
import type { SecretRedactor } from "../shared/redaction.js";
import {
  buildDecisionMenu,
  type DecisionMenu,
  type ProjectedWorldView,
} from "./cerebellum_menu.js";
import {
  deriveSkyMood,
  deriveVantage,
  describeCompassHeadings,
  enrichPlayersWithGaze,
  extractRecentKeywords,
  rankCraftables,
  rankHarvestables,
  rankNearbyInteractables,
  rankSmeltables,
} from "./salience.js";

const NEW_TOPIC_WINDOW_MS = 5_000;

export interface ProjectedOutcomeRecord {
  optionId: string;
  timestampMs: number;
  ok: boolean;
  detail: string;
}

export interface ProjectionContext {
  assignment?: import("@omachine/body-sdk").BodyProjectionContext;
  onMenu?: (menu: DecisionMenu) => void;
  movement?: unknown;
  pendingEffects?: readonly { optionId: string; detail: string; submittedAtMs: number }[];
  controlRevision: number;
  interruption?: {
    control_revision: number;
    reason: string;
    interrupted_action: string | null;
    effects: string;
    outcome: string;
  };
  snapshot: WorldSnapshot;
  blueprintProgress: BlueprintProgress | null;
  activeExecution: ActiveExecution | null;
  recentOutcomes?: readonly ProjectedOutcomeRecord[];
  lastGiftTossAtMs?: number;
  redactor: SecretRedactor;
  /** Optional policy-layer candidate menu filter (e.g. Cerebellum failure tabu suppression). */
  filterOptions?: (candidates: DiscreteOption[], nowMs: number) => DiscreteOption[];
  /** Optional reachability predicate supplied by adapter to hide confirmed-unreachable blocks/veins. */
  isUnreachableBlock?: (pos: Vec3) => boolean;
}

export function buildProjectedWorldView(
  snapshot: ConnectedWorldSnapshot,
  blueprintProgress: BlueprintProgress | null,
  lastGiftTossAtMs?: number,
  isUnreachableBlock?: (pos: Vec3) => boolean,
): ProjectedWorldView {
  const recentKeywords = extractRecentKeywords(snapshot.events, snapshot.nowMs);
  const players = enrichPlayersWithGaze(snapshot.players, snapshot.position, snapshot.timePhase);
  const interactables = rankNearbyInteractables(snapshot.interactables);
  const reachableHarvestables = isUnreachableBlock
    ? snapshot.harvestableBlocks.filter((b) => !isUnreachableBlock(b.pos))
    : snapshot.harvestableBlocks;
  const harvestableResources = rankHarvestables(
    reachableHarvestables,
    recentKeywords,
    Infinity,
  );
  const headings = describeCompassHeadings(snapshot.compassBlocks, players);
  const craftableNow = rankCraftables(
    snapshot.craftableRecipes,
    snapshot.nearbyCraftingTable,
    recentKeywords,
    Infinity,
  );
  const smeltableNow = rankSmeltables(
    snapshot.inventoryCounts,
    snapshot.hasFurnaceAndFuel,
    Infinity,
  );
  const skyMood = deriveSkyMood(snapshot.weather, snapshot.timePhase);
  const vantage = deriveVantage(
    snapshot.depthBand,
    snapshot.feetCell.y,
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
    isUnreachableBlock,
  };
}

function formatWorldSnapshotToFrame(
  view: ProjectedWorldView | DisconnectedWorldSnapshot,
  options: DiscreteOption[],
  metadata: ProjectionContext,
): BodyPerceptionFrame {
  if (!view.connected) {
    return {
      control_revision: metadata.controlRevision,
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

  const cues: SensoryCue[] = [
    ...view.events
      .filter((cue) => view.nowMs - cue.timestampMs <= 30_000)
      .slice(-6)
      .map((cue) => ({
        source: cue.isPlayerChat ? "minecraft_player" : "minecraft_world",
        text: metadata.redactor.scrub(cue.text),
        age_ms: Math.max(0, view.nowMs - cue.timestampMs),
      })),
    ...view.recentStimuli
      .filter((s) => s.kind !== "player_speech")
      .slice(-4)
      .map((s) => ({
        source: s.kind === "sound" || s.kind === "explosion" ? "minecraft_audio" : "minecraft_social",
        text: metadata.redactor.scrub(
          `${s.label}${s.distance_m !== null ? ` ${s.distance_m}m` : ""}${s.bearing ? ` ${s.bearing}` : ""}`,
        ),
        age_ms: s.age_ms,
      })),
  ];

  const playerBrief =
    view.players.length > 0
      ? `players: ${view.players
          .map(
            (player) =>
              `${player.username}@${player.distance_m}m(${player.relative_dir}${player.nearby_threats.length > 0 ? `, NEARBY:${player.nearby_threats[0]}` : ""})`,
          )
          .join(", ")}`
      : "no players nearby";

  const hostileBrief =
    view.hostiles.length > 0
      ? `HOSTILES: ${view.hostiles
          .slice(0, 3)
          .map(
            (hostile) => `${hostile.display_name ?? hostile.name}@${hostile.distance.toFixed(1)}m`,
          )
          .join(", ")}`
      : "no hostiles";

  const topInventory = Object.entries(view.inventoryCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([itemName, count]) => `${itemName}=${count}`)
    .join(", ");

  const hudBrief = view.hud.action_bar ? ` | hud: ${view.hud.action_bar.slice(0, 60)}` : "";
  const activeSummaryHazards = view.hazards.filter((h) => h !== "dark_area_needs_torch");
  const hazardBrief =
    activeSummaryHazards.length > 0 ? ` | HAZARDS: ${activeSummaryHazards.join(",")}` : "";

  const summaryText = metadata.redactor.scrub(
    `MC ${view.timePhase}(t=${view.timeOfDay}) ${view.depthBand} pos=(${view.feetCell.x},${view.feetCell.y},${view.feetCell.z}) hp=${view.health}/20 food=${view.food}/20 light=${view.lightLevel} | ${playerBrief} | ${hostileBrief}${hazardBrief} | interactables=${view.interactables.length} | inv: ${topInventory || "empty"}${hudBrief}`,
  );

  const landmarks = view.landmarks.slice(0, 8).map((landmark) => ({
    name: landmark.name,
    kind: landmark.kind,
    distance_m: Math.round(landmark.pos.distanceTo(view.position)),
    pos: { x: landmark.pos.x, y: landmark.pos.y, z: landmark.pos.z },
    note: landmark.note ?? null,
  }));

  const knownContainers = view.containers.slice(0, 6).map((container) => ({
    pos: { x: container.pos.x, y: container.pos.y, z: container.pos.z },
    distance_m: Math.round(container.pos.distanceTo(view.position)),
    items: container.items,
  }));

  const recentOutcomes = (metadata.recentOutcomes ?? []).map((outcome) => ({
    option: outcome.optionId,
    ok: outcome.ok,
    detail: outcome.detail,
  }));

  const serializedBlueprint = view.blueprintProgress
    ? (() => {
        const {
          footprint: _omitFootprint,
          solidFootprint: _omitSolidFootprint,
          ...blueprintRest
        } = view.blueprintProgress;
        return {
          ...blueprintRest,
          cells: view.blueprintProgress.cells.slice(0, 24),
          material_gap: Object.fromEntries(
            Object.entries(view.blueprintProgress.missing).map(([item, count]) => [
              item,
              Math.max(
                0,
                count -
                  Math.max(
                    0,
                    (view.inventoryCounts[item] ?? 0) -
                      ((metadata.assignment?.params.reserve as Record<string, number> | undefined)?.[
                        item
                      ] ?? 0),
                  ),
              ),
            ]),
          ),
        };
      })()
    : null;

  const rawState: Record<string, unknown> = {
    connected: true,
    revision: view.revision,
    connection: view.connection,
    world: view.world,
    server: view.serverLabel,
    self: {
      username: view.username,
      pos: { x: view.position.x, y: view.position.y, z: view.position.z },
      feet_cell: view.feetCell,
      facing: view.facing,
      dimension: view.dimension,
      depth_band: view.depthBand,
      time_phase: view.timePhase,
      time_of_day: view.timeOfDay,
      weather: view.weather,
      light_level: view.lightLevel,
      health: view.health,
      ...(view.absorption > 0 ? { absorption: view.absorption } : {}),
      food: view.food,
      saturation: view.saturation,
      xp_level: view.xpLevel,
      xp_progress: view.xpProgress,
      oxygen: view.oxygen,
      ...(view.onFire ? { on_fire: true } : {}),
      ...(view.freezing ? { freezing: true } : {}),
      ...(view.activeEffects.length > 0 ? { active_effects: view.activeEffects } : {}),
      ...(view.shieldCooldownMs > 0 ? { shield_cooldown_ms: view.shieldCooldownMs } : {}),
      breathing: view.breathing,
      velocity: view.velocity,
      movement: metadata.movement,
      controls: view.controls,
      posture: view.posture,
      ...(view.serverCrouching ? { server_crouching: true } : {}),
      look_angles_radians: view.viewAngles,
      window: view.window,
      is_sleeping: Boolean(view.isSleeping),
      mounted_vehicle: view.mountedVehicle,
      ...(view.mobility.mounted ||
      view.mobility.elytra.equipped ||
      view.mobility.elytra.in_inventory ||
      view.mobility.ender_pearls_count > 0 ||
      view.mobility.carried_boats.length > 0 ||
      view.mobility.suffocating_or_trapped.blocked
        ? { mobility: view.mobility }
        : {}),
      open_window: view.openWindowTitle,
      held_item: view.heldItem,
      offhand_item: view.offhandItem,
      armor: view.armorEquipped,
      best_pickaxe: view.bestPickaxe,
      best_weapon: view.bestWeapon,
      has_ranged_bow: view.hasRangedBow,
      ...(view.combatConsumables.length > 0 ? { combat_consumables: view.combatConsumables } : {}),
      torches: view.torchesCount,
      free_slots: view.freeSlots,
      inventory: view.inventoryCounts,
      stacks: view.stacks,
      ...(view.customItems.length > 0 ? { custom_or_enchanted_items: view.customItems } : {}),
    },
    players: view.players,
    online_players: view.onlinePlayers,
    threats: projectThreats(view.hostiles, 6),
    ...(view.incomingProjectiles.length > 0
      ? {
          incoming_projectiles: view.incomingProjectiles.slice(0, 4).map((p) => ({
            name: p.name,
            target: p.target,
            eta_ms: p.eta_ms,
            distance_m: p.distance_m,
          })),
        }
      : {}),
    ...(view.companionUnderAttack ? { companion_under_attack: view.companionUnderAttack } : {}),
    ...(view.lastDeath ? { last_death: projectLastDeathSummary(view.lastDeath) } : {}),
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
      interactables:
        view.interactables.length <= 24
          ? view.interactables
          : view.interactables.map((i) => [
              i.target,
              i.pos.x,
              i.pos.y,
              i.pos.z,
              i.entity_id ?? i.open ?? i.known_items_count ?? null,
            ]),
      ...(view.interactables.length > 24 && {
        instance_columns: ["type", "x", "y", "z", "entity_id or open or remembered count"],
      }),
      ...(view.worldLabels.length > 0 ? { world_labels: view.worldLabels } : {}),
      natural_resources: view.harvestableResources
        .filter((resource, i, a) => a.findIndex((b) => b.name === resource.name) === i)
        .map((resource) => ({
          name: resource.name,
          pos: resource.pos,
          near_build: resource.near_build,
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
      ...(view.recentStimuli.length > 0
        ? {
            recent_stimuli: view.recentStimuli.map((s) => ({
              kind: s.kind,
              urgency: s.urgency,
              label: s.label,
              distance_m: s.distance_m,
              bearing: s.bearing,
              ...(s.speaker ? { speaker: s.speaker } : {}),
              age_ms: s.age_ms,
            })),
          }
        : {}),
      ...(view.nearbyPortals.length > 0 ? { nearby_portals: view.nearbyPortals } : {}),
      terrain_at_1_2_4_7_blocks: view.terrain,
      headings: view.headings,
    },
    hud: view.hud,
    craftable_now: view.craftableNow.map((entry) => entry.item),
    smeltable_now: view.smeltableNow.map((entry) => `${entry.input}->${entry.output}`),
    active_blueprint: serializedBlueprint,
    landmarks,
    ...(view.portalLinks.length > 0 ? { portal_links: view.portalLinks } : {}),
    recent_outcomes: recentOutcomes,
    unconfirmed: metadata.pendingEffects?.map((effect) => effect.detail) ?? [],
    active_option: metadata.activeExecution?.action_id ?? null,
    ...(metadata.interruption && { last_interruption: metadata.interruption }),
  };

  return {
    control_revision: metadata.controlRevision,
    sequence: view.sequence,
    timestamp_ms: view.nowMs,
    summary_text: summaryText,
    state: publicEvidence(rawState, metadata.redactor) as Record<string, unknown>,
    tensors: [],
    frames: [],
    cues,
    active_execution: metadata.activeExecution ?? undefined,
    options,
  };
}

/** Compose the frame exclusively from the captured facts and caller-supplied metadata. */
export function projectPerceptionFrame(context: ProjectionContext): BodyPerceptionFrame {
  const { snapshot } = context;
  if (!snapshot.connected) {
    return formatWorldSnapshotToFrame(snapshot, [], context);
  }

  const projectedView = buildProjectedWorldView(
    snapshot,
    context.blueprintProgress,
    context.lastGiftTossAtMs,
    context.isUnreachableBlock,
  );
  const menu = buildDecisionMenu(projectedView, context.assignment);
  if (context.filterOptions)
    menu.options = context.filterOptions(menu.options, projectedView.nowMs);
  const permitted = new Set(menu.options.map((o) => o.id));
  for (const id of menu.actions.keys()) if (!permitted.has(id)) menu.actions.delete(id);
  context.onMenu?.(menu);
  const frame = formatWorldSnapshotToFrame(projectedView, menu.options, context);
  if (!context.assignment?.params?.quiet) {
    const failure = context.recentOutcomes?.at(-1);
    if (
      failure &&
      !failure.ok &&
      projectedView.nowMs - failure.timestampMs < NEW_TOPIC_WINDOW_MS
    ) {
      menu.topics.blocked = {
        summary: context.redactor.scrub(failure.detail),
        urgency: "normal",
        halt_cerebellum: false,
      };
    }
    const uncertain = context.pendingEffects?.filter(
      (effect) =>
        effect.optionId !== context.activeExecution?.action_id &&
        projectedView.nowMs - effect.submittedAtMs < NEW_TOPIC_WINDOW_MS,
    );
    if (uncertain?.length) {
      menu.topics.check = {
        summary: context.redactor.scrub(
          uncertain
            .map((effect) => effect.detail)
            .join(" ")
            .slice(0, 360),
        ),
        urgency: "normal",
        halt_cerebellum: false,
      };
    }
  }
  if (context.assignment)
    frame.projection = {
      directive_revision: context.assignment.directive_revision,
      decision_axes: menu.axes,
      topics: menu.topics,
      suppress_confidence_escalation: true,
    };
  return frame;
}

export function projectThreats(
  hostiles: ConnectedWorldSnapshot["hostiles"],
  limit = 6,
) {
  return hostiles.slice(0, limit).map((hostile) => ({
    ref: hostile.ref,
    id: hostile.id,
    name: hostile.name,
    ...(hostile.display_name ? { display_name: hostile.display_name } : {}),
    distance_m: Number(hostile.distance.toFixed(1)),
    relative_dir: hostile.relative_dir,
    has_los: hostile.has_los,
    is_ranged: hostile.is_ranged,
    is_neutral: hostile.is_neutral,
    ...(hostile.is_provoked ? { is_provoked: true } : {}),
    ...(hostile.is_swelling ? { is_swelling: true, swell_elapsed_ms: hostile.swell_elapsed_ms } : {}),
    ...(hostile.is_charging_ranged ? { is_charging_ranged: true } : {}),
    ...(hostile.has_axe ? { has_axe: true } : {}),
    near_player: hostile.near_player,
    ...(hostile.targeting_player ? { targeting_player: hostile.targeting_player } : {}),
  }));
}

export function projectLastDeathSummary(
  lastDeath: ConnectedWorldSnapshot["lastDeath"],
) {
  if (!lastDeath) return null;
  return {
    dimension: lastDeath.dimension,
    pos: { x: lastDeath.pos.x, y: lastDeath.pos.y, z: lastDeath.pos.z },
    distance_m: lastDeath.distance_m,
    despawn_eta_s: lastDeath.despawn_eta_s,
    missing_items_count: lastDeath.missing_items_count,
    ...(lastDeath.cause ? { cause: lastDeath.cause } : {}),
    inventory: lastDeath.inventory,
  };
}
