import type { Bot } from "mineflayer";
import {
  invalidActionInput,
  type AtomicActionParams,
  type AtomicActionName,
} from "../shared/actions.js";
import { unavailablePacket } from "../shared/packet_encoding.js";
import type { AtomicActionOutcome } from "./space_types.js";

export type ActionEffect = "not_submitted" | "no_effect" | "unknown" | "partial" | "confirmed";
export type SettleAttempt = ((
  confirmed: boolean,
  summary: string,
  effect?: ActionEffect,
) => void) & { attemptId?: string };

/** Only evidence for the requested result allows a dependent operation to run. */
export function actionEffect(
  params: AtomicActionParams,
  outcome: AtomicActionOutcome,
  submitted: boolean,
): ActionEffect {
  const data = outcome.data;
  if (outcome.effect) return outcome.effect;
  if (!outcome.ok && !submitted) return "not_submitted";
  if (typeof data?.batches === "number" && data.batches < Number(data.requested_batches)) {
    return data.batches > 0 ? "partial" : "unknown";
  }
  if (params.action === "craft" && params.items && data?.crafted) {
    const actual = data.crafted as Record<string, number>;
    if (Object.entries(params.items).some(([name, count]) => (actual[name] ?? 0) < count))
      return Object.keys(actual).length ||
        (Array.isArray(data.steps_executed) && data.steps_executed.length)
        ? "partial"
        : "unknown";
  }
  if (
    params.action === "smelt" &&
    typeof data?.loaded === "number" &&
    params.count &&
    data.loaded < params.count
  )
    return data.loaded > 0 ? "partial" : "unknown";
  if (
    !outcome.ok &&
    (data?.incompatible === true ||
      data?.too_expensive === true ||
      (data?.required_levels !== undefined && data.preview))
  )
    return "no_effect";
  if (params.action === "give" && outcome.deliveryStatus !== "confirmed_received") {
    if (Number(data?.tossed) > 0 || outcome.deliveryStatus === "tossed_uncollected")
      return "partial";
    return submitted ? "unknown" : "not_submitted";
  }
  if (
    data?.recovered === false ||
    data?.arrived === false ||
    data?.yielded_for_dialogue ||
    data?.partial === true ||
    data?.reached === false
  ) {
    return Number(data?.items_gained) > 0 ||
      Number(data?.blocks_dug) > 0 ||
      data?.arrived === false ||
      data?.yielded_for_dialogue
      ? "partial"
      : "unknown";
  }
  if (outcome.ok) return "confirmed";
  return submitted ? "unknown" : "not_submitted";
}

// Dynamic actions add their target-specific packets after the common requirements.
const actionPackets: Partial<Record<AtomicActionName, readonly string[]>> = {
  chest: ["window_click", "block_place"],
  craft: ["window_click"],
  give: ["window_click"],
  drop: ["window_click"],
  smelt: ["window_click", "block_place"],
  place: ["block_place"],
  recover_corpse: ["window_click", "use_entity"],
  trade: ["window_click", "use_entity"],
  mount: ["use_entity", "player_input"],
  dismount: ["player_input"],
  glide: ["entity_action"],
  hunt: ["attack"],
  melee: ["attack"],
  mine: ["block_dig"],
  look: ["look"],
  consume: ["use_item"],
  use: ["use_item"],
  pearl: ["use_item"],
  shoot: ["use_item", "block_dig"],
};
const stationPackets: Readonly<Record<string, string>> = {
  book: "edit_book",
  beacon: "set_beacon_effect",
  stonecutter: "enchant_item",
  enchant: "enchant_item",
  enchanting: "enchant_item",
  enchanting_table: "enchant_item",
};

/** Check known impossibilities before control takeover can close the current window. */
export function rejectAction(bot: Bot, params: AtomicActionParams): string | undefined {
  const invalid = invalidActionInput(params);
  if (invalid) return invalid;
  const { action } = params;
  const mode = params.mode?.toLowerCase().trim();
  const needs = new Set(actionPackets[action]);
  if (action === "interact") {
    const attack = mode === "raycast_left";
    if (params.entity_id !== undefined) needs.add(attack ? "attack" : "use_entity");
    else if (params.pos) needs.add(attack ? "block_dig" : "block_place");
    if (mode?.startsWith("raycast_")) {
      needs.add("position");
      needs.add("look");
    }
  }
  if (action === "window" && mode !== "inspect")
    needs.add(mode === "close" ? "close_window" : "window_click");
  if (action === "trade" && mode !== "inspect") needs.add("select_trade");
  if (params.sign_text) needs.add("update_sign");
  if (action === "station") {
    const station = (mode || String(params.properties?.station ?? "")).split(":")[0]!;
    if (station !== "book") {
      needs.add("window_click");
      needs.add("block_place");
    }
    const packet = stationPackets[station];
    if (packet) needs.add(packet);
    if (station === "anvil" && (params.properties?.name || params.properties?.new_name))
      needs.add("name_item");
  }
  const blocked = unavailablePacket(bot, needs);
  if (blocked)
    return `Cannot run ${action} on this connection. ${blocked} is unavailable. Reconnect with a verified protocol or choose a different action.`;
}
