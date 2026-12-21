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
import { remainingMeleeCooldownMs } from "../knowledge/combat.js";
import type { Vec3 } from "vec3";

import { exposedToAvatar } from "../observation/read/threats.js";
import { publicEvidence } from "../observation/decode/evidence.js";
import {
  type ConnectedWorldSnapshot,
  type DisconnectedWorldSnapshot,
  type WorldSnapshot,
} from "../observation/read/snapshot.js";
import {
  isSurvivalOptionId,
  type ActionOutcomeDisposition,
  type BlueprintProgress,
  type HandoffEvidence,
} from "../shared/actions.js";
import {
  followingPartner,
  inFollowRange,
  stationaryActivity,
  STATIONARY_TOLERANCE,
} from "../shared/activity.js";
import { formatHealthValue } from "../shared/mineflayer_ext.js";
import type { SecretRedactor } from "../shared/redaction.js";
import {
  buildDecisionMenu,
  type DecisionMenu,
  type ProjectedWorldView,
} from "./cerebellum_menu.js";
import { summarizeHostiles } from "./threat_summary.js";
import {
  deriveSkyMood,
  deriveVantage,
  describeCompassHeadings,
  describePlayers,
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
  disposition?: ActionOutcomeDisposition;
}

export interface ProjectionContext {
  activityProgress?: Record<string, unknown>;
  assignment?: import("@omachine/body-sdk").BodyProjectionContext;
  onMenu?: (menu: DecisionMenu, standby: boolean) => void;
  movement?: unknown;
  pendingEffects?: readonly {
    optionId: string;
    detail: string;
    submittedAtMs: number;
    reported?: boolean;
  }[];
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
  recentHandoffs?: readonly HandoffEvidence[];
  lastGiftTossAtMs?: number;
  redactor: SecretRedactor;
  /** Optional policy-layer candidate menu filter (e.g. Cerebellum failure tabu suppression). */
  filterOptions?: (
    candidates: DiscreteOption[],
    nowMs: number,
    actions: DecisionMenu["actions"],
  ) => DiscreteOption[];
  /** Optional reachability predicate supplied by adapter to hide confirmed-unreachable blocks/veins. */
  isUnreachableBlock?: (pos: Vec3) => boolean;
  /** Current local observation and eligibility for a separate escalation. */
  destinationPause?: string;
  stallNotice?: string;
  /** True while friendly greeting emotes (`wave`/`nod`) are in natural cooldown. */
  socialEmoteCoolingDown?: boolean;
  /** A step just settled against unchanged threats. Urgent evasion remains available. */
  repositionCoolingDown?: boolean;
}

export function buildProjectedWorldView(
  snapshot: ConnectedWorldSnapshot,
  blueprintProgress: BlueprintProgress | null,
  lastGiftTossAtMs?: number,
  isUnreachableBlock?: (pos: Vec3) => boolean,
  socialEmoteCoolingDown?: boolean,
  repositionCoolingDown?: boolean,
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
    socialEmoteCoolingDown,
    repositionCoolingDown,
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

  const playerBrief = view.players.length
    ? "players: " + view.players.map(player =>
        `${player.username}@${player.distance_m}m(${player.relative_dir})`,
      ).join(", ")
    : "no players nearby";
  const partner = metadata.assignment?.params.partner;
  const hostileBrief = summarizeHostiles(view.hostiles, typeof partner === "string" ? partner : undefined);
  const topInventory = Object.entries(view.inventoryCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([itemName, count]) => `${itemName}=${count}`)
    .join(", ");

  const activeSummaryHazards = view.hazards.filter((h) => h !== "dark_area_needs_torch");
  const hazardBrief =
    activeSummaryHazards.length > 0 ? ` | HAZARDS: ${activeSummaryHazards.join(",")}` : "";
  const minArmorPct = view.armorDetail.reduce(
    (min, piece) =>
      typeof piece.durability_pct === "number" ? Math.min(min, piece.durability_pct) : min,
    100,
  );
  const armorBrief =
    view.armorEquipped.length === 0
      ? " armor=none"
      : minArmorPct <= 40
        ? ` armor=low(${minArmorPct}%)`
        : "";
  const effectBrief =
    view.activeEffects.length > 0
      ? ` effects=${view.activeEffects.map((e) => e.name).join(",")}`
      : "";

  const foodBrief = view.foodRegen?.shortfall
    ? ` (food regen needs ${view.foodRegen.minimum_food})` : "";

  const summaryText = metadata.redactor.scrub(
    `MC ${view.timePhase}(t=${view.timeOfDay}) ${view.depthBand} pos=(${view.feetCell.x},${view.feetCell.y},${view.feetCell.z}) hp=${formatHealthValue(view.health)}/${formatHealthValue(view.maxHealth)} food=${view.food}/20${foodBrief} light=${view.lightLevel}${armorBrief}${effectBrief} | ${playerBrief} | ${hostileBrief}${hazardBrief} | interactables=${view.interactables.length} | inv: ${topInventory || "empty"}`,
  );

  const landmarks = view.landmarks.slice(0, 8).map((landmark) => ({
    name: landmark.name,
    kind: landmark.kind,
    last_observed_ms: landmark.updatedAtMs || null,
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

  const meleeCooldownMs = remainingMeleeCooldownMs(
    view.meleeEquipment.weapon?.name, view.lastSwingAt, view.nowMs,
  );
  const shieldBlock = view.recentDefense?.last_shield_block_at_ms;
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
      blocks_below_feet: view.blocksBelowFeet,
      facing: view.facing,
      dimension: view.dimension,
      depth_band: view.depthBand,
      time_phase: view.timePhase,
      time_of_day: view.timeOfDay,
      weather: view.weather,
      light_level: view.lightLevel,
      health: view.health,
      max_health: view.maxHealth,
      ...(view.absorption > 0 ? { absorption: view.absorption } : {}),
      food: view.food,
      saturation: view.saturation,
      ...(view.foodRegen && { food_regen: view.foodRegen }),
      xp_level: view.xpLevel,
      xp_progress: view.xpProgress,
      oxygen: view.oxygen,
      ...(view.onFire ? { on_fire: true } : {}),
      ...(view.freezing ? { freezing: true } : {}),
      ...(view.activeEffects.length > 0 ? { active_effects: view.activeEffects } : {}),
      ...(meleeCooldownMs > 0 ? { melee_cooldown_ms: meleeCooldownMs } : {}),
      ...(shieldBlock && view.nowMs - shieldBlock < 3000
        ? { shield_block_age_ms: view.nowMs - shieldBlock }
        : {}),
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
      ...(view.mobility.landing ||
      view.mobility.journey ||
      view.mobility.mounted ||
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
      best_weapon: view.meleeEquipment.weapon?.name ?? null,
      ...projectMeleeEquipment(view.meleeEquipment),
      has_ranged_bow: view.hasRangedBow,
      ...(view.combatConsumables.length > 0 ? { combat_consumables: view.combatConsumables } : {}),
      torches: view.torchesCount,
      free_slots: view.freeSlots,
      inventory: view.inventoryCounts,
      stacks: view.stacks,
      ...(view.customItems.length > 0 ? { custom_or_enchanted_items: view.customItems } : {}),
    },
    players: describePlayers(view.players),
    online_players: view.onlinePlayers,
    threats: projectThreats(view.hostiles, 6),
    ...(view.recentMeleeInterruption && { recent_melee_interruption: view.recentMeleeInterruption }),
    ...(view.recentDamageDealt?.length && { recent_damage_dealt: view.recentDamageDealt }),
    ...(view.recentDamageTaken?.length && { recent_damage_taken: view.recentDamageTaken }),
    ...(view.tacticalFooting
      ? { tactical_footing: projectTacticalFooting(view.tacticalFooting) }
      : {}),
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
          distance_m: resource.distance_m,
        })),
      ...(view.deepOreVeins && view.deepOreVeins.length > 0
        ? {
            deep_ore_veins: view.deepOreVeins.slice(0, 4).map((vein) => ({
              block: vein.block,
              count: vein.count,
              anchor: vein.anchor,
              distance_m: vein.distance_m,
              bearing: vein.bearing,
              dy: vein.dy,
              exposed: vein.exposed,
              has_lava_hazard: vein.has_lava_hazard,
            })),
          }
        : {}),
      mature_crops_nearby: view.matureCropsCount,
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
    // Omit oscillating action_bar from 2Hz Cerebellum state so periodic HUD bars never break
    // steady-state continuation; full action_bar lives in Brain observe, server_status & query(hud).
    hud: {
      boss_bars: view.hud.boss_bars,
      scoreboard: view.hud.scoreboard,
    },
    craftable_now: view.craftableNow.map((entry) => entry.item),
    smeltable_now: view.smeltableNow.map((entry) => `${entry.input}->${entry.output}`),
    active_blueprint: serializedBlueprint,
    landmarks,
    ...(view.portalLinks.length > 0 ? { portal_links: view.portalLinks } : {}),
    recent_outcomes: recentOutcomes,
    ...(metadata.destinationPause && { activity_stalled: metadata.destinationPause }),
    ...(metadata.recentHandoffs?.length && { recent_handoffs: metadata.recentHandoffs }),
    unconfirmed: metadata.pendingEffects?.map((effect) => effect.detail) ?? [],
    ...(metadata.activityProgress && { activity_progress: metadata.activityProgress }),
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

/** Holding is a decision while working, facing danger or interrupting a tactic.
 * Once settled, an empty discrete menu keeps sensing without another inference. */
function isStandby(context: ProjectionContext, menu: DecisionMenu) {
  const { assignment, activityProgress, activeExecution } = context;
  if (
    !assignment ||
    activityProgress?.revision !== assignment.directive_revision ||
    activityProgress.phase !== "complete" ||
    menu.hasDanger
  ) return false;
  const isHold = (id: string) => menu.actions.get(id)?.operation.kind === "hold";
  return (!activeExecution?.interruptible || isHold(activeExecution.action_id)) &&
    menu.options.every(option => isHold(option.id));
}

/** Only the final, permission- and effect-filtered menu can justify a fresh decision. */
function shouldResume(context: ProjectionContext, view: ConnectedWorldSnapshot, menu: DecisionMenu) {
  const { assignment } = context;
  if (
    !assignment ||
    (assignment.expires_at_ms ?? Infinity) <= view.nowMs ||
    context.activeExecution ||
    view.window ||
    view.usingItem
  ) return false;
  if (menu.hasDanger) {
    for (const choice of menu.actions.values()) {
      if (choice.urgent && (choice.protection || isSurvivalOptionId(choice.id))) return true;
    }
  }

  const { params } = assignment;
  const partner = followingPartner(params);
  const last = view.recentContact;
  if (
    !partner ||
    params.quiet ||
    stationaryActivity(params) ||
    view.isSleeping ||
    context.pendingEffects?.length ||
    !last ||
    last.atMs < assignment.created_at_ms
  ) return false;
  for (const { operation } of menu.actions.values()) {
    if (operation.kind !== "move" || operation.mode !== "follow") continue;
    const { target } = operation;
    if (target.player !== partner || target.ref !== last.ref) continue;
    // The partner left the previous pair and is still away. Walking away
    // ourselves or watching a player return cannot justify a handoff.
    return (
      target.pos.distanceTo(last.partner) > STATIONARY_TOLERANCE &&
      !inFollowRange(last.body, target.pos) &&
      !inFollowRange(view.position, target.pos)
    );
  }
  return false;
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
    context.socialEmoteCoolingDown,
    context.repositionCoolingDown,
  );
  const menu = buildDecisionMenu(projectedView, context.assignment);
  if (context.filterOptions)
    menu.options = context.filterOptions(menu.options, projectedView.nowMs, menu.actions);
  const standby = isStandby(context, menu);
  if (standby) {
    menu.options = [];
    menu.axes = [];
  }
  const permitted = new Set(menu.options.map((o) => o.id));
  for (const id of menu.actions.keys()) if (!permitted.has(id)) menu.actions.delete(id);
  context.onMenu?.(menu, standby);
  const frame = formatWorldSnapshotToFrame(projectedView, menu.options, context);
  if (!context.assignment?.params?.quiet) {
    const failure = context.recentOutcomes?.at(-1);
    if (
      failure &&
      !failure.ok &&
      (failure.disposition ?? "blocked") === "blocked" &&
      projectedView.nowMs - failure.timestampMs < NEW_TOPIC_WINDOW_MS
    ) {
      menu.topics.blocked = {
        summary: context.redactor.scrub(failure.detail),
        urgency: "normal",
        halt_cerebellum: false,
      };
    }
    if (context.stallNotice) {
      menu.topics.stalled = {
        summary: context.redactor.scrub(context.stallNotice),
        urgency: "normal",
        halt_cerebellum: false,
      };
    }
  }
  if (context.assignment) {
    frame.projection = {
      directive_revision: context.assignment.directive_revision,
      decision_axes: menu.axes,
      topics: menu.topics,
      suppress_confidence_escalation: true,
      ...(shouldResume(context, snapshot, menu) && { request_directive_resume: true }),
    };
  }
  return frame;
}

export function projectTacticalFooting(
  footing: NonNullable<ConnectedWorldSnapshot["tacticalFooting"]>,
) {
  return {
    exits: footing.walkableExits8Dir,
    adjacent_standing_cells: footing.adjacentStandingCells,
    pit_or_pocket: footing.isPitOrPocket,
    overhead: footing.overhead,
    elevation_vs_threats: footing.elevationVsThreats,
    ranged_los_threats: footing.rangedLosThreatCount,
    adjacent_drop_edges: footing.adjacentDropEdges,
    ...(footing.nearestOpenHighGround
      ? {
          nearby_open_high_ground: {
            pos: {
              x: footing.nearestOpenHighGround.pos.x,
              y: footing.nearestOpenHighGround.pos.y,
              z: footing.nearestOpenHighGround.pos.z,
            },
            dy: footing.nearestOpenHighGround.dy,
            distance_m: footing.nearestOpenHighGround.distance_m,
          },
        }
      : {}),
    ...(footing.nearestPhysicalDoorway
      ? {
          nearby_doorway: {
            pos: {
              x: footing.nearestPhysicalDoorway.pos.x,
              y: footing.nearestPhysicalDoorway.pos.y,
              z: footing.nearestPhysicalDoorway.pos.z,
            },
            dy: footing.nearestPhysicalDoorway.dy,
            distance_m: footing.nearestPhysicalDoorway.distance_m,
          },
        }
      : {}),
  };
}

export function projectNearbyDoors(
  interactables: ConnectedWorldSnapshot["interactables"],
  limit = 6,
) {
  const allDoors = interactables
    .filter((entry) => entry.category === "door")
    .sort((a, b) => a.distance_m - b.distance_m);
  const walkthrough = allDoors.filter((entry) => !entry.target.endsWith("_trapdoor"));
  const trapdoors = allDoors.filter((entry) => entry.target.endsWith("_trapdoor"));
  const selected = [
    ...walkthrough.slice(0, limit),
    ...trapdoors.slice(0, Math.min(2, Math.max(0, limit - walkthrough.length))),
  ];
  return selected.map((entry) => ({
    block: entry.target,
    pos: { x: entry.pos.x, y: entry.pos.y, z: entry.pos.z },
    distance_m: entry.distance_m,
    open: entry.open ?? null,
  }));
}

export function projectMeleeEquipment({ weapon, tool }: ConnectedWorldSnapshot["meleeEquipment"]) {
  return {
    ...(weapon?.durability_remaining !== undefined && {
      weapon_durability_remaining: weapon.durability_remaining,
      weapon_durability_max: weapon.durability_max,
    }),
    ...(tool && {
      melee_tool: {
        name: tool.name,
        durability_remaining: tool.durability_remaining,
        durability_max: tool.durability_max,
      },
    }),
  };
}

export function projectThreats(
  hostiles: ConnectedWorldSnapshot["hostiles"],
  limit = 6,
) {
  return hostiles.slice(0, limit).map((hostile) => {
    const isExposed = exposedToAvatar(hostile);
    const exposures = hostile.playerExposures;
    const lines = exposures?.filter((entry) => entry.rangedLine);
    const shieldSteps = lines?.flatMap(({ player, shieldStep }) =>
      shieldStep === undefined ? [] : [{ player, step_m: shieldStep }],
    );
    return {
      ref: hostile.ref,
      id: hostile.id,
      name: hostile.name,
      ...(hostile.display_name ? { display_name: hostile.display_name } : {}),
      pos: isExposed
        ? {
            x: Number(hostile.pos.x.toFixed(1)),
            y: Number(hostile.pos.y.toFixed(1)),
            z: Number(hostile.pos.z.toFixed(1)),
          }
        : {
            x: Math.round(hostile.pos.x),
            y: Math.round(hostile.pos.y),
            z: Math.round(hostile.pos.z),
          },
      distance_m: isExposed ? Number(hostile.distance.toFixed(1)) : Math.round(hostile.distance),
      dy: hostile.height_diff,
      relative_dir: hostile.relative_dir,
      has_los: hostile.has_los,
      access: hostile.access,
      is_ranged: hostile.is_ranged,
      ...(hostile.melee && { melee: hostile.melee }),
      ...(hostile.magic_splash ? { magic_splash: true } : {}),
      is_neutral: hostile.is_neutral,
      ...(hostile.is_provoked ? { is_provoked: true } : {}),
      ...(hostile.is_swelling ? { is_swelling: true, swell_elapsed_ms: hostile.swell_elapsed_ms } : {}),
      ...(hostile.is_charging_ranged ? { is_charging_ranged: true } : {}),
      ...(hostile.bow_release_in_ms !== undefined && { bow_release_in_ms: hostile.bow_release_in_ms }),
      ...(hostile.has_axe ? { has_axe: true } : {}),
      near_player: hostile.near_player,
      ...(exposures?.length && { exposed_players: exposures.map((entry) => entry.player) }),
      ...(lines?.length && { ranged_lines_to: lines.map((entry) => entry.player) }),
      ...(shieldSteps?.length && { shield_steps: shieldSteps }),
      ...(hostile.targeting_player ? { targeting_player: hostile.targeting_player } : {}),
    };
  });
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
    missing_items: lastDeath.missing_items,
    ...(lastDeath.cause ? { cause: lastDeath.cause } : {}),
    inventory: lastDeath.inventory,
  };
}
