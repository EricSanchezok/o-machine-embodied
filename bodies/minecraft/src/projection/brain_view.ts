import type { BodyPerceptionFrame } from "@omachine/body-sdk";
import type { ProjectionContext } from "./perception_frame.js";
import type { ObservationStore } from "../observation/record/store.js";

/** A deliberate observation does not generate decisions or displace a pending menu. */
export function projectBrainView(
  context: ProjectionContext,
  death: ObservationStore["lastDeath"],
): BodyPerceptionFrame {
  const { snapshot: s, blueprintProgress: plan, assignment } = context;
  const state: Record<string, unknown> = s.connected
    ? {
        connected: true,
        dimension: s.dimension,
        pos: s.position,
        feet_cell: s.feetCell,
        facing: s.facing,
        health: s.health,
        food: s.food,
        oxygen: s.oxygen,
        hazards: s.hazards,
        time: s.timePhase,
        weather: s.weather,
        biome: s.biome,
        activity: assignment?.intent,
        settings: assignment?.params,
        constraints: assignment?.rules,
        interrupted: context.interruption,
        pending: context.pendingEffects?.slice(-4),
        recent: context.recentOutcomes?.slice(-4),
        last_death: death,
        construction: plan && {
          name: plan.name,
          revision: plan.revision,
          assigned: assignment?.params?.build_revision === plan.revision,
          origin: plan.origin,
          matched: plan.placed,
          total: plan.total,
          unknown: plan.unknown,
          conflicts: plan.conflicts,
          needed: plan.missing,
        },
        nearby: s.players.slice(0, 8),
        landmarks: s.landmarks.slice(0, 8),
        held: s.heldItem,
        inventory: s.inventoryCounts,
        free_slots: s.freeSlots,
        window: s.openWindowTitle,
        places: s.interactables.slice(0, 8),
      }
    : { connected: false };
  // Keep whole fields so clipped JSON never implies a complete list.
  let summary = s.connected ? "Current surroundings. Nearby lists are samples." : "Disconnected.";
  for (const key of [
    "places",
    "landmarks",
    "nearby",
    "recent",
    "inventory",
    "last_death",
    "construction",
    "pending",
    "constraints",
    "activity",
  ]) {
    if (Buffer.byteLength(JSON.stringify(state)) < 11000) break;
    delete state[key];
    summary = "Partial view. Inspect specific objects for details.";
  }
  return {
    sequence: s.sequence,
    timestamp_ms: s.nowMs,
    control_revision: context.controlRevision,
    summary_text: summary,
    state: JSON.parse(
      JSON.stringify(state, (_key, value) =>
        typeof value === "string" ? context.redactor.scrub(value) : value,
      ),
    ),
    options: [],
    cues: [],
    tensors: [],
    frames: [],
    active_execution: context.activeExecution ?? undefined,
  };
}
