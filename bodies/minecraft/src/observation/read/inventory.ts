import type { Bot } from "mineflayer";

import { getArmorSlotKind, scoreMeleeWeapon } from "../../knowledge/combat.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { extractItemRichInfo, type ItemRichInfo, type ServerItemRegistries } from "../decode/items.js";
import type { LoadoutSnapshot } from "../record/combat_telemetry.js";
import type { InventoryRecord } from "../record/inventory.js";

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

function itemTotals(items: readonly { name: string; count: number }[]) {
  const totals: Record<string, number> = Object.create(null);
  for (const item of items) totals[item.name] = (totals[item.name] ?? 0) + item.count;
  return totals;
}

/** Compare like-for-like carried totals. A change alone cannot identify a source. */
export function trackInventory(bot: Bot, record?: InventoryRecord, names?: ReadonlySet<string>) {
  const self = bot.entity;
  const totals = () => (record ? readInventory(bot, record).totals : itemTotals(readCarriedItems(bot)));
  const before = totals();
  return () => {
    const delta: Record<string, number> = Object.create(null);
    if (!self || bot.entity !== self) return delta;
    const after = totals();
    for (const name of names ?? new Set([...Object.keys(before), ...Object.keys(after)])) {
      const change = (after[name] ?? 0) - (before[name] ?? 0);
      if (change) delta[name] = change;
    }
    return delta;
  };
}

/** Counts carried items of `itemName` cleanly whether a container window is open or closed. */
export function countInventoryItem(bot: Bot, itemName: string): number {
  return readCarriedItems(bot)
    .filter((item) => item.name === itemName)
    .reduce((total, item) => total + item.count, 0);
}

export function findBestWeaponName(
  bot: Bot,
  inventoryItems: readonly {
    name: string;
    enchants?: ReadonlyArray<{ name: string; lvl?: number; level?: number } | string>;
  }[] = readCarriedItems(bot),
  targetMobName?: string,
): string | null {
  let best: { name: string; score: number } | null = null;
  for (const item of inventoryItems) {
    const score = scoreMeleeWeapon(item, targetMobName);
    if (score > 0 && (!best || score > best.score)) {
      best = { name: item.name, score };
    }
  }
  return best?.name ?? null;
}

export function findBestPickaxeInfo(
  inventoryItems: readonly ItemRichInfo[],
): { name: string; durabilityPct: number | null } | null {
  const materialTiers = ["netherite", "diamond", "iron", "stone", "golden", "wooden"];
  for (const tier of materialTiers) {
    const pickaxe = inventoryItems.find((item) => item.name === `${tier}_pickaxe`);
    if (pickaxe) {
      return { name: pickaxe.name, durabilityPct: pickaxe.durability_pct ?? null };
    }
  }
  return null;
}

/** An accepted slot update takes precedence over predictions in Mineflayer's open window. */
export function readInventory(
  bot: Bot,
  record?: InventoryRecord,
  serverRegistries?: ServerItemRegistries,
  mode: "confirmed" | "preview" = "confirmed",
) {
  const window = record?.window;
  const preview = mode === "preview" && window && bot.currentWindow?.id === window.id ? window : null;
  const predictedSlots: number[] = [];
  const registry = getMinecraftRegistry(bot);
  const slots = Array.from(readPlayerSlots(bot), (raw, slot) => {
    const known = record?.player.get(slot);
    if (
      preview &&
      slot >= 9 &&
      slot <= 44 &&
      preview.predictedSlots.has(slot - 9 + preview.inventoryStart)
    ) {
      predictedSlots.push(slot);
    } else if (known !== undefined) return structuredClone(known);
    const item = extractItemRichInfo(raw, registry, Infinity, serverRegistries);
    if (item) item.slot = slot;
    return item;
  });
  const occupied = (item: ItemRichInfo | null): item is ItemRichInfo => item !== null;
  const carried = slots.slice(9, 45).filter(occupied);
  const totals = itemTotals(carried);
  const held = Number.isInteger(bot.quickBarSlot)
    ? (slots[36 + bot.quickBarSlot] ?? null)
    : extractItemRichInfo(bot.heldItem, registry, Infinity, serverRegistries);
  return {
    slots,
    predictedSlots,
    carried,
    totals,
    held,
    armor: slots.slice(5, 9).filter(occupied),
    offhand: slots[45] ?? null,
  };
}

/** Death snapshots include equipment even though carried inventory excludes it. */
export function loadoutTotals(
  inventory: Pick<ReturnType<typeof readInventory>, "totals" | "armor" | "offhand">,
) {
  const result = { ...inventory.totals };
  for (const item of [...inventory.armor, inventory.offhand]) {
    if (item) result[item.name] = (result[item.name] ?? 0) + (item.count ?? 1);
  }
  return result;
}

export function readLoadout(bot: Bot, record: InventoryRecord): LoadoutSnapshot {
  const items = readInventory(bot, record);
  const inventory = loadoutTotals(items);
  const armor: LoadoutSnapshot["armor"] = {};
  for (const piece of items.armor) {
    const slotKey = getArmorSlotKind(piece.name) ?? String(piece.slot ?? piece.name);
    armor[slotKey] = {
      name: piece.name,
      enchants: piece.enchants,
      durability_pct: piece.durability_pct,
    };
  }
  const offhand = items.offhand
    ? {
        name: items.offhand.name,
        count: items.offhand.count,
        enchants: items.offhand.enchants,
        durability_pct: items.offhand.durability_pct,
      }
    : null;
  return {
    inventory,
    armor,
    offhand,
    total: Object.values(inventory).reduce((sum, count) => sum + count, 0),
  };
}

export function loadoutDeficit(expected: Record<string, number>, actual: Record<string, number>) {
  const missing = new Map<string, number>();
  let total = 0;
  for (const [name, quantity] of Object.entries(expected)) {
    const short = quantity - (actual[name] ?? 0);
    if (short <= 0) continue;
    missing.set(name, short);
    total += short;
  }
  return { missing, total };
}
