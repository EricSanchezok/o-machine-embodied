import { getMinecraftRegistry } from "../../knowledge/registry.js";
import {
  extractItemRichInfo,
  type ItemRichInfo,
  type ServerItemRegistries,
} from "../decode/items.js";
import type { InventoryRecord } from "../record/inventory.js";
import type { Bot } from "mineflayer";

/** A container's last 36 player slots map to inventory slots 9–44. Do not count both copies. */
export function readPlayerSlots(bot: Bot) {
  const rawSlots = bot.inventory?.slots;
  const slots = Array.isArray(rawSlots) ? rawSlots.slice() : new Array(46).fill(null);
  if (!Array.isArray(rawSlots) && typeof bot.inventory?.items === "function") {
    const items = bot.inventory.items();
    for (let i = 0; i < items.length && 9 + i < 45; i++) {
      slots[9 + i] = items[i];
    }
  }
  const window = bot.currentWindow;
  if (
    window &&
    typeof window.inventoryStart === "number" &&
    window.inventoryStart >= 0 &&
    Array.isArray(window.slots) &&
    window.slots.length >= window.inventoryStart + 36
  ) {
    for (let offset = 0; offset < 36; offset++) {
      slots[9 + offset] = window.slots[window.inventoryStart + offset] ?? null;
    }
  }
  return slots;
}

export function readCarriedItems(bot: Bot) {
  const window = bot.currentWindow;
  if (
    !window ||
    typeof window.inventoryStart !== "number" ||
    window.inventoryStart < 0 ||
    !Array.isArray(window.slots) ||
    window.slots.length < window.inventoryStart + 36
  ) {
    return bot.inventory?.items?.() ?? [];
  }
  return readPlayerSlots(bot)
    .slice(9, 45)
    .filter((item): item is NonNullable<typeof item> => item != null);
}

/** An accepted slot update takes precedence over predictions in Mineflayer's open window. */
export function readInventory(
  bot: Bot,
  record?: InventoryRecord,
  serverRegistries?: ServerItemRegistries,
) {
  const registry = getMinecraftRegistry(bot);
  const slots = Array.from(readPlayerSlots(bot), (raw, slot) => {
    const known = record?.player.get(slot);
    if (known !== undefined) return structuredClone(known);
    const item = extractItemRichInfo(raw, registry, Infinity, serverRegistries);
    if (item) item.slot = slot;
    return item;
  });
  const occupied = (item: ItemRichInfo | null): item is ItemRichInfo => item !== null;
  const carried = slots.slice(9, 45).filter(occupied);
  const totals: Record<string, number> = {};
  for (const item of carried) totals[item.name] = (totals[item.name] ?? 0) + item.count;
  const held = Number.isInteger(bot.quickBarSlot)
    ? (slots[36 + bot.quickBarSlot] ?? null)
    : extractItemRichInfo(bot.heldItem, registry, Infinity, serverRegistries);
  return {
    slots,
    carried,
    totals,
    held,
    armor: slots.slice(5, 9).filter(occupied),
    offhand: slots[45] ?? null,
  };
}
