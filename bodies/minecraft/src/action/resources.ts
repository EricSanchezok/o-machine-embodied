import type { Bot } from "mineflayer";
import { parseNumericInventorySlot, selectedUseItem } from "../observation/read/carried_item.js";
import { resolveDoubleChestPair } from "../observation/read/warehouse.js";
import { formatBlockKey } from "../shared/coords.js";
import type { AtomicActionParams } from "../shared/actions.js";
import { floorPos } from "./space_types.js";

/** Commands that only steer an ongoing controller have no persistent write to replay. */
const inputs = new Set(["look", "move_to", "reposition", "retreat", "shield", "melee", "shoot", "glide"]);
const transfers = new Set(["chest", "give", "drop", "trade", "smelt", "craft", "station"]);

export function writesResources({ action, mode }: AtomicActionParams): boolean {
  if (action === "chest") return !!mode && mode !== "inspect" && mode !== "audit";
  if (action === "trade") return !!mode && mode !== "inspect";
  if (action === "window") return !!mode && mode !== "inspect" && mode !== "close";
  return !inputs.has(action);
}

function normalized(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/^minecraft:/, "");
}

/** A target may have several names. Quantities, headings and menu ids are never identities. */
export function affectedResources(operation: AtomicActionParams, bot?: Bot, deathAt?: number): string[] {
  const { action, entity_id, player, pos, target, items, mode, slot } = operation;
  const keys = new Set<string>();
  if (action === "recover_corpse" && deathAt !== undefined) {
    // A position is a search hint, not authority to open a block there.
    keys.add("death:" + deathAt);
  } else if (pos) {
    keys.add("block:" + formatBlockKey(pos));
    if (bot && action === "chest") {
      const { canonicalPos, otherHalfPos } = resolveDoubleChestPair(bot, floorPos(pos));
      keys.add("block:" + formatBlockKey(canonicalPos));
      if (otherHalfPos) keys.add("block:" + formatBlockKey(otherHalfPos));
    }
  }
  const entity = entity_id === undefined ? undefined : bot?.entities[entity_id];
  if (entity?.uuid) keys.add("entity:" + entity.uuid);
  else if (entity_id !== undefined) keys.add("id:" + entity_id);
  if (player) keys.add("player:" + normalized(player));
  if (entity?.username) keys.add("player:" + normalized(entity.username));
  if (transfers.has(action)) {
    const names = new Set(Object.keys(items ?? {}));
    if (target) names.add(target);
    for (const name of names) keys.add("inventory:" + normalized(name));
  }
  if (action === "use" || action === "consume") {
    // The resolved name survives a hotbar swap. Before dispatch the selection
    // may still be a slot or the current hand.
    const name = (bot && selectedUseItem(bot, operation)?.name) ?? target;
    if (name) keys.add("inventory:" + normalized(name));
  }
  if (slot !== undefined) keys.add("slot:" + slot);
  if (action === "equip") {
    if (slot === undefined || slot === "both" || parseNumericInventorySlot(slot) !== undefined) keys.add("slot:hand");
    if (slot === "both" || slot === "off-hand") keys.add("slot:45");
    if (operation.source_slot !== undefined) keys.add("slot:" + operation.source_slot);
  }
  if (!keys.size) keys.add([action, normalized(target ?? ""), mode].join(":"));
  return [...keys];
}
