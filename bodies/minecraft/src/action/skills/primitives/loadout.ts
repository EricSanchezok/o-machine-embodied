/**
 * Tier-0 Shared Action Skill (`action/skills/loadout.ts`) — Single owner of combat equipment,
 * totem-safe offhand hierarchy, enchantment-aware weapon/armor selection, and hotbar hygiene.
 *
 * Reused across Substrate A (combat/recovery), Building, and future Substrates B/C/D.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";

import {
  getFallCushionPriority,
  scoreArmorPiece,
  scoreMeleeWeapon,
  scoreRangedWeapon,
  type ArmorSlotKind,
} from "../../../knowledge/combat.js";
import { ARROW_ITEM_NAMES } from "../../../knowledge/items.js";
import { readCarriedItems } from "../../../observation/read/inventory.js";

const ARMOR_SLOTS: ReadonlyArray<{ slotIndex: number; kind: ArmorSlotKind }> = [
  { slotIndex: 5, kind: "head" },
  { slotIndex: 6, kind: "torso" },
  { slotIndex: 7, kind: "legs" },
  { slotIndex: 8, kind: "feet" },
];

function checkActive(isCancelled: () => boolean): void {
  if (isCancelled()) throw new Error("Action interrupted. Check equipment before retrying.");
}

export function hasAnyArrows(bot: Bot): boolean {
  return readCarriedItems(bot).some((item) => ARROW_ITEM_NAMES.has(item.name));
}

/**
 * Equips the highest enchantment-weighted armor pieces across all 4 slots (including `turtle_helmet`)
 * and enforces a strict **totem-safe offhand hierarchy**:
 * - Never overwrites an equipped `totem_of_undying` with a shield.
 * - Swaps `totem_of_undying` into offhand when HP <= 10 (or `preferTotem: true`).
 * - Otherwise equips `shield` in offhand when available.
 */
export async function syncCombatEquipment(
  bot: Bot,
  isCancelled: () => boolean,
  options: { preferTotem?: boolean; preserveElytra?: boolean } = {},
): Promise<string[]> {
  const newlyEquipped: string[] = [];
  const inventoryItems = readCarriedItems(bot);

  for (const { slotIndex, kind } of ARMOR_SLOTS) {
    const equippedItem = bot.inventory.slots[slotIndex];
    if (options.preserveElytra && kind === "torso" && equippedItem?.name === "elytra") {
      continue;
    }
    const equippedScore = equippedItem ? (scoreArmorPiece(equippedItem)?.score ?? 0) : 0;
    let bestUpgrade: { item: (typeof inventoryItems)[number]; score: number } | null = null;
    for (const item of inventoryItems) {
      const scored = scoreArmorPiece(item);
      if (!scored || scored.slot !== kind || scored.score <= equippedScore) continue;
      if (!bestUpgrade || scored.score > bestUpgrade.score) {
        bestUpgrade = { item, score: scored.score };
      }
    }
    if (bestUpgrade) {
      checkActive(isCancelled);
      try {
        await bot.equip(bestUpgrade.item, kind);
        newlyEquipped.push(bestUpgrade.item.name);
      } catch {
        // Never falsely claim an armor piece was equipped when server rejected it.
      }
    }
  }

  const offhandItem = bot.inventory.slots[45];
  const hp = bot.health ?? 20;
  const wantTotem = options.preferTotem === true || hp <= 10;

  if (wantTotem) {
    if (offhandItem?.name !== "totem_of_undying") {
      const totem = inventoryItems.find((item) => item.name === "totem_of_undying");
      if (totem) {
        checkActive(isCancelled);
        try {
          await bot.equip(totem, "off-hand");
          newlyEquipped.push("totem_of_undying");
          return newlyEquipped;
        } catch {
          // Fall through to shield if totem equip failed.
        }
      }
    } else {
      return newlyEquipped;
    }
  }

  // Never clobber an active Totem of Undying with a shield!
  if (offhandItem?.name === "totem_of_undying") {
    return newlyEquipped;
  }
  if (!offhandItem || offhandItem.name !== "shield") {
    const shield = inventoryItems.find((item) => item.name === "shield");
    if (shield) {
      checkActive(isCancelled);
      try {
        await bot.equip(shield, "off-hand");
        newlyEquipped.push("shield");
      } catch {
        // Ignore failed shield equip.
      }
    }
  }

  return newlyEquipped;
}

/** Equips the highest-scoring melee weapon for `targetMobName` (respecting Sharpness/Smite/BoA). */
export async function equipBestMeleeWeapon(
  bot: Bot,
  isCancelled: () => boolean,
  targetMobName?: string,
): Promise<string | null> {
  const items = readCarriedItems(bot);
  let best: { item: (typeof items)[number]; score: number } | null = null;
  for (const item of items) {
    const score = scoreMeleeWeapon(item, targetMobName);
    if (score > 0 && (!best || score > best.score)) {
      best = { item, score };
    }
  }
  if (!best) return null;
  if (bot.heldItem?.name === best.item.name && bot.heldItem?.slot === best.item.slot) {
    return best.item.name;
  }
  checkActive(isCancelled);
  await bot.equip(best.item, "hand").catch(() => {});
  return bot.heldItem?.name ?? best.item.name;
}

/** Finds and equips the best ranged weapon (`bow`, `crossbow`, `trident`) when ammo permits. */
export async function equipBestRangedWeapon(
  bot: Bot,
  isCancelled: () => boolean,
): Promise<{ name: "bow" | "crossbow" | "trident" } | null> {
  const items = readCarriedItems(bot);
  const arrows = hasAnyArrows(bot);
  let best: { item: (typeof items)[number]; name: "bow" | "crossbow" | "trident"; score: number } | null =
    null;
  for (const item of items) {
    if (item.name !== "bow" && item.name !== "crossbow" && item.name !== "trident") continue;
    if ((item.name === "bow" || item.name === "crossbow") && !arrows) continue;
    const score = scoreRangedWeapon(item);
    if (score > 0 && (!best || score > best.score)) {
      best = { item, name: item.name, score };
    }
  }
  if (!best) return null;
  if (bot.heldItem?.name !== best.item.name) {
    checkActive(isCancelled);
    await bot.equip(best.item, "hand").catch(() => {});
  }
  return bot.heldItem?.name === best.name ? { name: best.name } : null;
}

/** Equips the highest-priority dimension-safe fall-cushion item (water_bucket / hay / slime / powder_snow). */
export async function equipFallCushionItem(
  bot: Bot,
  dimension: string | null | undefined,
): Promise<string | null> {
  const priorities = getFallCushionPriority(dimension);
  const items = readCarriedItems(bot);
  for (const name of priorities) {
    if (bot.heldItem?.name === name) return name;
    const found = items.find((item) => item.name === name);
    if (found) {
      try {
        await bot.equip(found, "hand");
        return name;
      } catch {
        // Try next cushion candidate.
      }
    }
  }
  return null;
}
