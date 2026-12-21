import { randomUUID } from "node:crypto";
import type { Bot } from "mineflayer";
import {
  invalidActionInput,
  type ActionEffect,
  type AtomicActionParams,
  type AtomicActionName,
} from "../shared/actions.js";
import { PROJECTILE_WEAPONS } from "../knowledge/items.js";
import {
  parseNumericInventorySlot,
  resolveCarriedItem,
  selectedUseItem,
} from "../observation/read/carried_item.js";
import { aidPackets } from "../observation/read/aid.js";
import { readHuntMethod } from "../observation/read/resources.js";
import { unavailablePacket } from "../shared/packet_encoding.js";
import type { AtomicActionOutcome, ReadProgress } from "./space_types.js";
import { writesResources } from "./resources.js";

export type SettleAttempt = ((
  confirmed: boolean,
  summary: string,
  effect?: ActionEffect,
  data?: AtomicActionOutcome["data"],
) => void) & { attemptId?: string };

/** Only evidence for the requested result allows a dependent operation to run. */
export function actionEffect(
  params: AtomicActionParams,
  outcome: AtomicActionOutcome,
  submitted: boolean,
): ActionEffect {
  const data = outcome.data;
  if (outcome.effect) return outcome.effect;
  if (data?.unconfirmed) return "unknown";
  if (params.action === "chest" && data) {
    const short = data.shortages ?? data.still_short;
    const moved = data.transferred ?? data.withdrawn;
    if (short && Object.keys(short).length && moved && Object.keys(moved).length) return "partial";
  }
  // Walking can recover part of a drop without submitting an excavation.
  if (data?.recovered === false && Number(data.items_gained) > 0) return "partial";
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
  if (
    (params.action === "give" || params.action === "aid_heal") &&
    outcome.deliveryStatus !== "confirmed_received"
  ) {
    if (Number(data?.tossed) > 0 || outcome.deliveryStatus === "tossed_uncollected") return "partial";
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
      Number(data?.mined) > 0 ||
      data?.arrived === false ||
      data?.yielded_for_dialogue
      ? "partial"
      : "unknown";
  }
  if (outcome.ok) return "confirmed";
  return submitted ? "unknown" : "not_submitted";
}

/** After revocation, only conclusive pickup evidence can refine an interrupted handoff. */
export function hasMatchedReceipt(
  effect: ActionEffect | undefined,
  data?: AtomicActionOutcome["data"],
) {
  if (!data || data.unconfirmed) return false;
  if (effect === "confirmed") return data.receipt_confirmed === true;
  return (
    effect === "no_effect" &&
    Number(data.returned) > 0 &&
    data.returned === data.tossed &&
    data.received === 0
  );
}

/** One lease on one physical attempt, even when a multi-step skill calls submit repeatedly. */
export class ActionAttempt {
  readonly id = randomUUID().slice(0, 12);
  private receipt?: SettleAttempt;
  private closed = false;
  private observed?: { outcome: AtomicActionOutcome; effect: ActionEffect };
  private started = false;
  private readProgress?: ReadProgress;

  constructor(
    private readonly params: AtomicActionParams,
    private readonly record: (operation: AtomicActionParams, id: string) => SettleAttempt | undefined,
    private readonly scrub: (summary: string) => string = (summary) => summary,
  ) {}

  /** A safe yield may revoke control after the last confirmed sub-operation. */
  get observation() {
    return this.observed;
  }

  interrupt() {
    if (this.closed) return;
    let progress: ReturnType<ReadProgress>;
    try {
      progress = this.readProgress?.();
    } catch {
      // Losing a sensor must never prevent the arbiter from releasing the controls.
    }
    const effect = progress ? "partial" : this.started ? "unknown" : "not_submitted";
    const summary = progress?.summary ?? "Verify the effect before retrying.";
    if (this.readProgress) {
      this.observed = { effect, outcome: { ok: false, effect, summary, data: progress?.data } };
    }
    this.close(effect, "Interrupted. " + summary, progress?.data);
  }

  get submitted() {
    return this.started;
  }
  get attemptId() {
    return this.receipt?.attemptId;
  }

  submit(isCancelled: () => boolean, resolved = this.params, readProgress?: ReadProgress): void {
    if (this.closed || isCancelled()) throw new Error("Action cancelled before submission.");
    if (this.started) return;
    this.receipt = this.record(resolved, this.id);
    // Resource changes have independent receipts. A posture cannot settle a transfer.
    if (readProgress && !writesResources(this.params) && !writesResources(resolved))
      this.readProgress = readProgress;
    this.started = true;
  }

  private close(
    effect: ActionEffect,
    summary: string,
    data?: AtomicActionOutcome["data"],
  ): ActionEffect {
    if (!this.closed || hasMatchedReceipt(effect, data)) {
      this.closed = true;
      this.receipt?.(effect === "confirmed", this.scrub(summary), effect, data);
    }
    return effect;
  }

  async run(execute: () => Promise<AtomicActionOutcome>, signal?: AbortSignal) {
    const cancel = () => this.interrupt();
    try {
      signal?.throwIfAborted();
      signal?.addEventListener("abort", cancel, { once: true });
      const outcome = await execute();
      // Once control passes, the next owner's observations belong to a different attempt.
      if (this.observed) return this.observed;
      const effect = this.close(
        actionEffect(this.params, outcome, this.started),
        outcome.summary,
        outcome.data,
      );
      this.observed = { outcome, effect };
      return this.observed;
    } catch (error) {
      this.close(
        this.started ? "unknown" : "not_submitted",
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }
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
  melee: ["attack"],
  shield: ["position", "look", "use_item", "block_dig"],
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

export const ATTACK_EXCLUDED = "This task excludes attacks. You can move or assist without striking.";

/** A right click aimed at a block can land in air and fire the selected hand. */
function activationItem(bot: Bot, params: AtomicActionParams) {
  if (params.action === "use") return selectedUseItem(bot, params);
  if (params.action !== "interact" || params.mode?.trim().toLowerCase() !== "raycast_right" || !params.pos)
    return;
  const target = params.held_item?.trim();
  const slot = parseNumericInventorySlot(params.slot);
  return target || slot !== undefined ? resolveCarriedItem(bot, undefined, { target, slot }) : bot.heldItem;
}

/** Check known impossibilities before control takeover can close the current window. */
export function rejectAction(
  bot: Bot,
  params: AtomicActionParams,
  allowAttacks = true,
): string | undefined {
  const invalid = invalidActionInput(params);
  if (invalid) return invalid;
  const { action } = params;
  const mode = params.mode?.toLowerCase().trim();
  const needs = new Set(action === "aid_heal" ? aidPackets(params.target) : actionPackets[action]);
  if (action === "hunt") {
    const method = readHuntMethod(bot, params.target ?? "");
    if (method.missingTool) return `Obtaining ${params.target} requires ${method.missingTool}.`;
    needs.add(method.tool ? "use_entity" : "attack");
  }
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
  if (!allowAttacks) {
    // Check the resolved hunt method. Using a renewable resource tool is
    // still possible, but losing the tool cannot silently enable a kill.
    const item = activationItem(bot, params);
    if (needs.has("attack") || action === "shoot" || (item && PROJECTILE_WEAPONS.has(item.name)))
      return ATTACK_EXCLUDED;
  }
  if (!needs.size) return;
  const blocked = unavailablePacket(bot, needs);
  if (blocked)
    return `Cannot run ${action} on this connection. ${blocked} is unavailable. Reconnect with a verified protocol or choose a different action.`;
}
