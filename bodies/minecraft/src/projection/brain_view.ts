import type { BodyPerceptionFrame } from "@omachine/body-sdk";
import { summarizeRecentContact } from "./contact_review.js";
import { publicEvidence } from "../observation/decode/evidence.js";
import type { ObservationStore } from "../observation/record/store.js";
import {
  projectLastDeathSummary,
  projectMeleeEquipment,
  projectNearbyDoors,
  projectTacticalFooting,
  projectThreats,
  type ProjectionContext,
} from "./perception_frame.js";
import { describePlayers, enrichPlayersWithGaze, rankNearbyInteractables } from "./salience.js";

/**
 * Deliberate Brain observation view (`body.sense` / `observe` tool).
 * Uses clean projected summaries (never leaking raw `gazeSamples`) and symmetric keys matching
 * `perception_frame.ts` and `server_status`.
 */
export function projectBrainView(
  context: ProjectionContext,
  death: ObservationStore["lastDeath"],
): BodyPerceptionFrame {
  const { snapshot: s, blueprintProgress: plan, assignment } = context;
  const nearbyDoors = s.connected ? projectNearbyDoors(s.interactables, 6) : [];
  const directiveTtlRemainingS =
    s.connected && assignment?.expires_at_ms !== undefined
      ? Math.max(0, Math.round((assignment.expires_at_ms - s.nowMs) / 1_000))
      : null;
  const state: Record<string, unknown> = s.connected
    ? {
        connected: true,
        server: s.serverLabel,
        dimension: s.dimension,
        depth_band: s.depthBand,
        light_level: s.lightLevel,
        sky_light: s.skyLight,
        pos: { x: s.position.x, y: s.position.y, z: s.position.z },
        feet_cell: s.feetCell,
        blocks_below_feet: s.blocksBelowFeet,
        facing: s.facing,
        posture: s.posture,
        ...(s.serverCrouching ? { server_crouching: true } : {}),
        health: s.health,
        max_health: s.maxHealth,
        ...(s.absorption > 0 ? { absorption: s.absorption } : {}),
        food: s.food,
        saturation: s.saturation,
        ...(s.foodRegen && { food_regen: s.foodRegen }),
        oxygen: s.oxygen,
        ...(s.onFire ? { on_fire: true } : {}),
        ...(s.freezing ? { freezing: true } : {}),
        ...(s.activeEffects.length > 0 ? { active_effects: s.activeEffects } : {}),
        ...(s.shieldCooldownMs > 0 ? { shield_cooldown_ms: s.shieldCooldownMs } : {}),
        ...(s.mobility.landing ||
        s.mobility.journey ||
        s.mobility.mounted ||
        s.mobility.elytra.equipped ||
        s.mobility.elytra.in_inventory ||
        s.mobility.ender_pearls_count > 0 ||
        s.mobility.carried_boats.length > 0 ||
        s.mobility.suffocating_or_trapped.blocked
          ? { mobility: s.mobility }
          : {}),
        breathing: s.breathing,
        hazards: s.hazards,
        ...(s.recentStimuli.length > 0
          ? {
              recent_stimuli: s.recentStimuli.slice(-5).map((st) => ({
                kind: st.kind,
                label: st.label,
                distance_m: st.distance_m,
                bearing: st.bearing,
                age_ms: st.age_ms,
              })),
            }
          : {}),
        time_phase: s.timePhase,
        time_of_day: s.timeOfDay,
        weather: s.weather,
        biome: s.biome,
        hud: s.hud,
        ...(s.recentSystemMessages.length > 0
          ? { recent_system_messages: s.recentSystemMessages }
          : {}),
        threats: projectThreats(s.hostiles, 8),
        ...(s.recentMeleeInterruption && { recent_melee_interruption: s.recentMeleeInterruption }),
        ...(s.recentDamageDealt?.length && { recent_damage_dealt: s.recentDamageDealt }),
        ...(s.recentDamageTaken?.length && { recent_damage_taken: s.recentDamageTaken }),
        ...(s.recentDefense && { recent_defense: s.recentDefense }),
        ...(s.recentSpacing && { recent_spacing: s.recentSpacing }),
        ...(s.tacticalFooting
          ? { tactical_footing: projectTacticalFooting(s.tacticalFooting) }
          : {}),
        ...(nearbyDoors.length > 0 ? { nearby_doors: nearbyDoors } : {}),
        ...(s.incomingProjectiles.length > 0
          ? {
              incoming_projectiles: s.incomingProjectiles.slice(0, 4).map((p) => ({
                name: p.name,
                target: p.target,
                eta_ms: p.eta_ms,
                distance_m: p.distance_m,
              })),
            }
          : {}),
        ...(s.companionUnderAttack ? { companion_under_attack: s.companionUnderAttack } : {}),
        drops: s.drops.slice(0, 6),
        players: describePlayers(enrichPlayersWithGaze(s.players.slice(0, 8), s.position, s.timePhase)),
        online_players: s.onlinePlayers,
        held_item: s.heldItem,
        offhand_item: s.offhandItem,
        armor: s.armorEquipped,
        ...(s.armorDetail.length > 0 ? { armor_detail: s.armorDetail } : {}),
        weapon: s.meleeEquipment.weapon?.name ?? null,
        ...projectMeleeEquipment(s.meleeEquipment),
        ...(s.combatConsumables.length > 0 ? { combat_consumables: s.combatConsumables } : {}),
        best_pickaxe: s.bestPickaxe,
        inventory: s.inventoryCounts,
        free_slots: s.freeSlots,
        open_window: s.openWindowTitle,
        interactables: rankNearbyInteractables(s.interactables).slice(0, 8),
        stations: {
          crafting_table_m: s.nearbyTableDistance !== null ? Math.round(s.nearbyTableDistance) : null,
          furnace_m: s.nearbyFurnaceDistance !== null ? Math.round(s.nearbyFurnaceDistance) : null,
          bed_m: s.nearbyBedDistance !== null ? Math.round(s.nearbyBedDistance) : null,
          chest_m: s.nearbyContainerDistance !== null ? Math.round(s.nearbyContainerDistance) : null,
        },
        ...(s.nearbyPortals.length > 0 ? { nearby_portals: s.nearbyPortals } : {}),
        ...(s.portalLinks.length > 0 ? { portal_links: s.portalLinks } : {}),
        landmarks: s.landmarks.slice(0, 8).map((landmark) => ({
          name: landmark.name,
          kind: landmark.kind,
          last_observed_ms: landmark.updatedAtMs || null,
          distance_m: Math.round(landmark.pos.distanceTo(s.position)),
          pos: { x: landmark.pos.x, y: landmark.pos.y, z: landmark.pos.z },
          note: landmark.note ?? null,
        })),
        activity: assignment?.intent,
        ...(context.activityProgress && { activity_progress: context.activityProgress }),
        ...(context.stallNotice ? { activity_stalled: context.stallNotice } : {}),
        ...(directiveTtlRemainingS !== null
          ? { directive_ttl_remaining_s: directiveTtlRemainingS }
          : {}),
        settings: assignment?.params,
        constraints: assignment?.rules,
        last_interruption: context.interruption,
        pending: context.pendingEffects?.slice(-4),
        recent_outcomes: context.recentOutcomes?.slice(-4),
        ...(context.recentHandoffs?.length && { recent_handoffs: context.recentHandoffs }),
        last_death: s.lastDeath ? projectLastDeathSummary(s.lastDeath) : death,
        active_blueprint: plan && {
          name: plan.name,
          revision: plan.revision,
          assigned: assignment?.params?.build_revision === plan.revision,
          origin: { x: plan.origin.x, y: plan.origin.y, z: plan.origin.z },
          placed: plan.placed,
          total: plan.total,
          unknown: plan.unknown,
          conflicts: plan.conflicts,
          temporary_supports: plan.scaffoldCount,
          standing_on_scaffold: plan.standingOnScaffold,
          missing: plan.missing,
        },
      }
    : { connected: false };

  // Drop lower-priority sections whole so JSON is never mid-truncated and threats/vitals always survive.
  let summary = s.connected ? "Current surroundings. Nearby lists are samples." : "Disconnected.";
  for (const key of [
    "interactables",
    "landmarks",
    "hud",
    "drops",
    "recent_outcomes",
    "inventory",
    "last_death",
    "active_blueprint",
    "recent_handoffs",
    "pending",
    "constraints",
    "settings",
    "activity",
    "online_players",
    "players",
  ]) {
    if (Buffer.byteLength(JSON.stringify(state)) < 11_000) break;
    delete state[key];
    summary = "Partial view. Inspect specific objects for details.";
  }

  return {
    sequence: s.sequence,
    timestamp_ms: s.nowMs,
    control_revision: context.controlRevision,
    summary_text: s.connected
      ? context.redactor.scrub([summary, summarizeRecentContact(s)].filter(Boolean).join(" "))
      : summary,
    state: publicEvidence(state, context.redactor) as Record<string, unknown>,
    options: [],
    cues: [],
    tensors: [],
    frames: [],
    active_execution: context.activeExecution ?? undefined,
  };
}
