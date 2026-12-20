/**
 * Tier-0 Shared Action Skill (`action/skills/loadout.ts`) — Single owner of combat equipment,
 * totem-safe offhand hierarchy, enchantment-aware weapon/armor selection, and hotbar hygiene.
 *
 * Reused across Substrate A (combat/recovery), Building, and future Substrates B/C/D.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";

import {
  getFallCushionPriority,
  scoreArmorPiece,
  scoreMeleeWeapon,
  scoreRangedWeapon,
  type ArmorSlotKind,
} from "../../../knowledge/combat.js";
import { ARROW_ITEM_NAMES, isPlaceableItem } from "../../../knowledge/items.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import {
  isCheapBulkDigBlock,
  parseToolTier,
  prefersFortuneForBlock,
  prefersShearsForBlock,
  prefersSilkTouchForBlock,
  TOOL_TIER_RANK,
  type ToolTier,
} from "../../../knowledge/resources.js";
import type { CarriedToolCapabilities } from "../../../knowledge/materials.js";
import {
  extractItemEnchantments,
  type ServerItemRegistries,
} from "../../../observation/decode/items.js";
import { readCarriedItems } from "../../../observation/read/inventory.js";

/** Opening a UI does not authorize use of a carried block on the clicked face. */
export function prepareStationHand(bot: Bot): void {
  if (!bot.heldItem || !isPlaceableItem(bot, bot.heldItem.name)) return;
  const hotbar = bot.inventory.slots.slice(36, 45);
  const empty = hotbar.findIndex((item) => !item);
  const slot = empty >= 0 ? empty : hotbar.findIndex((item) => item && !isPlaceableItem(bot, item.name));
  if (slot >= 0) bot.setQuickBarSlot(slot);
  if (bot.heldItem && isPlaceableItem(bot, bot.heldItem.name)) {
    throw new Error("Holding a placeable item. Free a hotbar slot or equip a non-block before opening the station.");
  }
}

/**
 * Valuable tools (diamond, netherite, or any enchanted tool) are never auto-equipped once
 * remaining durability drops at or below this floor so enchanted/high-tier gear never shatters.
 */
export const VALUABLE_TOOL_DURABILITY_FLOOR = 12;

export interface ItemDurabilityInfo {
  max: number;
  used: number;
  remaining: number;
  pct: number;
}

/**
 * Reads exact Java 1.21.4 item durability from `componentMap.get('damage')` or `durabilityUsed`.
 */
export function getItemDurabilityInfo(
  item: {
    name: string;
    maxDurability?: number;
    durabilityUsed?: number;
    componentMap?: Map<string, { data?: unknown }>;
  },
  registry?: ReturnType<typeof getMinecraftRegistry>,
): ItemDurabilityInfo | null {
  const max =
    typeof item.maxDurability === "number" && item.maxDurability > 0
      ? item.maxDurability
      : ((registry?.itemsByName[item.name] as { maxDurability?: number } | undefined)
          ?.maxDurability ?? 0);
  if (!max || max <= 0) return null;

  let used = 0;
  const dmgComp = item.componentMap?.get("damage")?.data;
  if (typeof dmgComp === "number" && Number.isFinite(dmgComp)) {
    used = dmgComp;
  } else if (typeof item.durabilityUsed === "number" && Number.isFinite(item.durabilityUsed)) {
    used = item.durabilityUsed;
  }
  const remaining = Math.max(0, max - used);
  return {
    max,
    used,
    remaining,
    pct: Math.round((remaining / max) * 100),
  };
}

/**
 * Returns true if breaking this tool would be a painful loss (diamond/netherite or enchanted).
 */
export function isValuableProtectedTool(
  itemName: string,
  enchants: ReadonlyArray<{ name: string; level: number }>,
): boolean {
  const tier = parseToolTier(itemName);
  if (tier === "diamond" || tier === "netherite") return true;
  if (enchants.length > 0) return true;
  return false;
}

export interface SmartToolSelection {
  ok: boolean;
  item: ReturnType<typeof readCarriedItems>[number] | null;
  itemName: string | null;
  enchants: Array<{ name: string; level: number }>;
  durability: ItemDurabilityInfo | null;
  /** Set when a required/matching valuable tool exists but was held back by shatter-guard. */
  blockedValuableTool?: { name: string; remaining: number };
  reason: string;
}

function getToolSpeedBaseline(itemName: string): number {
  if (itemName.startsWith("golden_")) return 12;
  if (itemName.startsWith("netherite_")) return 9;
  if (itemName.startsWith("diamond_")) return 8;
  if (itemName.startsWith("iron_")) return 6;
  if (itemName.startsWith("stone_")) return 4;
  if (itemName.startsWith("wooden_")) return 2;
  if (itemName === "shears") return 5;
  return 1;
}

function getPreferredToolFamilyForBlock(material: string | undefined, blockName: string): string | null {
  if (prefersShearsForBlock(blockName)) return "shears";
  if (material?.includes("mineable/pickaxe")) return "_pickaxe";
  if (material?.includes("mineable/axe")) return "_axe";
  if (material?.includes("mineable/shovel")) return "_shovel";
  if (material?.includes("mineable/hoe")) return "_hoe";
  if (blockName.endsWith("_wool")) return "shears";
  if (blockName.endsWith("_log") || blockName.endsWith("_planks")) return "_axe";
  if (blockName === "dirt" || blockName === "sand" || blockName === "gravel" || blockName === "clay") {
    return "_shovel";
  }
  return null;
}

interface ToolPreferences {
  serverRegistries?: ServerItemRegistries;
  preferSilkTouch?: boolean;
  preferFortune?: boolean;
  allowFragileValuable?: boolean;
}

/**
 * Java 1.21.4 component-enchantment-aware smart tool selector with shatter-guard.
 * Replaces `mineflayer-tool` (which reads legacy `item.nbt.Enchantments` and is blind on 1.21.4).
 */
export function selectSmartToolForBlock(
  bot: Bot,
  block: { name: string; material?: string | null; harvestTools?: Record<string, boolean> },
  options: ToolPreferences = {},
): SmartToolSelection {
  const registry = getMinecraftRegistry(bot);
  const items = readCarriedItems(bot);
  const blockDef = registry.blocksByName[block.name] as
    | { material?: string; harvestTools?: Record<string, boolean> }
    | undefined;
  const harvestTools = block.harvestTools ?? blockDef?.harvestTools;
  const hasHarvestRequirement = Boolean(harvestTools && Object.keys(harvestTools).length > 0);
  const wantSilk = options.preferSilkTouch ?? prefersSilkTouchForBlock(block.name);
  const wantShears = prefersShearsForBlock(block.name);
  const wantFortune = options.preferFortune ?? (!wantSilk && prefersFortuneForBlock(block.name));
  const cheapBulk = isCheapBulkDigBlock(block.name) && !wantSilk && !wantFortune && !wantShears;
  const preferredFamily = getPreferredToolFamilyForBlock(
    block.material ?? blockDef?.material ?? undefined,
    block.name,
  );

  let blockedValuable: { name: string; remaining: number } | undefined;
  const scored: Array<{
    item: (typeof items)[number];
    enchants: Array<{ name: string; level: number }>;
    durability: ItemDurabilityInfo | null;
    score: number;
  }> = [];

  for (const item of items) {
    const canHarvest = !hasHarvestRequirement || Boolean(harvestTools?.[String(item.type)]);
    if (hasHarvestRequirement && !canHarvest) continue;

    const isMatchingFamily =
      preferredFamily === "shears"
        ? item.name === "shears"
        : preferredFamily !== null
          ? item.name.endsWith(preferredFamily)
          : false;
    const isAnyTool =
      item.name === "shears" ||
      item.name.endsWith("_pickaxe") ||
      item.name.endsWith("_axe") ||
      item.name.endsWith("_shovel") ||
      item.name.endsWith("_hoe");

    if (!hasHarvestRequirement && !isMatchingFamily && !wantSilk && !wantShears) {
      continue;
    }
    if (!isAnyTool && !canHarvest) continue;

    const enchants = extractItemEnchantments(item, registry, options.serverRegistries);
    const durability = getItemDurabilityInfo(item, registry);
    const valuable = isValuableProtectedTool(item.name, enchants);

    if (
      valuable &&
      !options.allowFragileValuable &&
      durability &&
      durability.remaining <= VALUABLE_TOOL_DURABILITY_FLOOR
    ) {
      if (!blockedValuable || durability.remaining < blockedValuable.remaining) {
        blockedValuable = { name: item.name, remaining: durability.remaining };
      }
      continue;
    }

    const silkLevel = enchants.find((e) => e.name === "silk_touch")?.level ?? 0;
    const fortuneLevel = enchants.find((e) => e.name === "fortune")?.level ?? 0;
    const effLevel = enchants.find((e) => e.name === "efficiency")?.level ?? 0;

    let score = 0;
    if (wantShears && item.name === "shears") score += 200;
    if (wantSilk && silkLevel > 0) score += 180;
    if (!wantSilk && silkLevel > 0 && wantFortune) score -= 90; // Don't silk-touch ore when Fortune is wanted.
    if (wantFortune && fortuneLevel > 0) score += 60 + fortuneLevel * 35;
    if (isMatchingFamily) score += 45;
    if (canHarvest && hasHarvestRequirement) score += 40;

    if (cheapBulk) {
      // Preserve enchanted/diamond/netherite tools on bulk stone/dirt when stone/iron exists!
      if (valuable) {
        score -= 70;
      } else {
        score += 35;
      }
      score += getToolSpeedBaseline(item.name) * 1.5;
    } else {
      score += getToolSpeedBaseline(item.name) * 4 + effLevel * 12;
    }

    // Prefer healthier tool among equal ties.
    if (durability) {
      score += durability.pct * 0.05;
    }

    if (score > 0) {
      scored.push({ item, enchants, durability, score });
    }
  }

  if (scored.length === 0) {
    if (blockedValuable) {
      return {
        ok: false,
        item: null,
        itemName: null,
        enchants: [],
        durability: null,
        blockedValuableTool: blockedValuable,
        reason: `Protected ${blockedValuable.name} (${blockedValuable.remaining} durability left <= ${VALUABLE_TOOL_DURABILITY_FLOOR}) from shattering.`,
      };
    }
    if (hasHarvestRequirement) {
      return {
        ok: false,
        item: null,
        itemName: null,
        enchants: [],
        durability: null,
        reason: `No valid harvest tool carried for ${block.name}.`,
      };
    }
    return {
      ok: true,
      item: null,
      itemName: null,
      enchants: [],
      durability: null,
      reason: "Hand/bare harvest is sufficient.",
    };
  }

  scored.sort((a, b) => b.score - a.score);
  const chosen = scored[0]!;
  return {
    ok: true,
    item: chosen.item,
    itemName: chosen.item.name,
    enchants: chosen.enchants,
    durability: chosen.durability,
    ...(blockedValuable ? { blockedValuableTool: blockedValuable } : {}),
    reason: `Selected ${chosen.item.name} for ${block.name}.`,
  };
}

/** Summarizes carried tool capabilities (tier, Silk Touch, Fortune, shears, buckets) for supply-chain planning. */
export function summarizeCarriedToolCapabilities(
  bot: Bot,
  serverRegistries?: ServerItemRegistries,
): CarriedToolCapabilities {
  const registry = getMinecraftRegistry(bot);
  const items = readCarriedItems(bot);
  let bestPickaxeTier: ToolTier = "none";
  let hasSilkTouch = false;
  let hasFortune = false;
  let hasShears = false;
  let hasBucket = false;
  let hasGlassBottle = false;

  for (const item of items) {
    const enchants = extractItemEnchantments(item, registry, serverRegistries);
    const dur = getItemDurabilityInfo(item, registry);
    const protectedOut =
      isValuableProtectedTool(item.name, enchants) &&
      dur !== null &&
      dur.remaining <= VALUABLE_TOOL_DURABILITY_FLOOR;
    if (protectedOut) continue;

    if (item.name.endsWith("_pickaxe")) {
      const tier = parseToolTier(item.name);
      if (TOOL_TIER_RANK[tier] > TOOL_TIER_RANK[bestPickaxeTier]) {
        bestPickaxeTier = tier;
      }
    }
    if (enchants.some((e) => e.name === "silk_touch")) hasSilkTouch = true;
    if (enchants.some((e) => e.name === "fortune")) hasFortune = true;
    if (item.name === "shears") hasShears = true;
    if (item.name === "bucket") hasBucket = true;
    if (item.name === "glass_bottle") hasGlassBottle = true;
  }

  return {
    bestPickaxeTier,
    hasSilkTouch,
    hasFortune,
    hasShears,
    hasBucket,
    hasGlassBottle,
  };
}

/**
 * Installs a Java 1.21.4-compatible `bot.digTime` implementation directly on `bot` fixing TWO
 * major upstream Mineflayer / `minecraft-data` 1.21.4 bugs:
 * 1. `prismarine-item` 1.18.0 returns `{ enchantments: [...] }` from `item.enchants`, crashing
 *    `bot.dig()` with `TypeError: enchantments is not iterable` for ANY enchanted tool.
 * 2. `minecraft-data` 1.21.4 mislabels 93 core blocks (`obsidian`, `iron_ore`, `diamond_ore`,
 *    `gold_ore`, `redstone_ore`, `deepslate_*_ore`, `ancient_debris`, etc.) as
 *    `material: "incorrect_for_wooden_tool"`, causing `prismarine-block` to compute bare-hand
 *    break time (75,000ms for obsidian even with Efficiency V diamond pickaxe instead of 2,250ms!).
 */
export function ensureJava1214DigTimeCompat(
  bot: Bot,
  serverRegistries?: ServerItemRegistries,
): void {
  const registry = getMinecraftRegistry(bot);
  const patchedBot = bot as Bot & {
    digTime: (block: NonNullable<ReturnType<Bot["blockAt"]>>) => number;
  };
  patchedBot.digTime = (block) => {
    const held = bot.heldItem;
    const heldType = held ? held.type : null;
    const decodedEnchants: Array<{ name: string; lvl: number }> = [];
    if (held) {
      for (const e of extractItemEnchantments(held, registry, serverRegistries)) {
        decodedEnchants.push({ name: e.name, lvl: e.level });
      }
    }
    const helmet = bot.inventory?.slots?.[5];
    if (helmet) {
      for (const e of extractItemEnchantments(helmet, registry, serverRegistries)) {
        decodedEnchants.push({ name: e.name, lvl: e.level });
      }
    }
    const creative = bot.game?.gameMode === "creative";
    if (creative) return 0;

    const headPos = bot.entity?.position?.offset(0, 1.62, 0).floored();
    const headName = headPos ? bot.blockAt(headPos)?.name : undefined;
    const inWater = headName === "water" || headName === "flowing_water";
    const notOnGround = bot.entity ? !bot.entity.onGround : false;
    const blockDef = registry.blocksByName[block.name] as
      | { hardness?: number | null; material?: string; harvestTools?: Record<string, boolean> }
      | undefined;
    const material = block.material ?? blockDef?.material ?? "";
    const hardness =
      typeof block.hardness === "number"
        ? block.hardness
        : typeof blockDef?.hardness === "number"
          ? blockDef.hardness
          : null;

    if (
      material.startsWith("incorrect_for_") &&
      hardness !== null &&
      hardness > 0 &&
      held &&
      held.name.endsWith("_pickaxe")
    ) {
      const harvestTools = block.harvestTools ?? blockDef?.harvestTools;
      const canHarvest = !harvestTools || Boolean(harvestTools[String(held.type)]);
      let speed = getToolSpeedBaseline(held.name);
      const effLevel = decodedEnchants.find((e) => e.name === "efficiency")?.lvl ?? 0;
      if (effLevel > 0 && speed > 1) {
        speed += effLevel * effLevel + 1;
      }
      const hasAquaAffinity = decodedEnchants.some((e) => e.name === "aqua_affinity");
      if (inWater && !hasAquaAffinity) speed /= 5;
      if (notOnGround) speed /= 5;
      const damagePerTick = speed / hardness / (canHarvest ? 30 : 100);
      if (damagePerTick >= 1) return 0;
      const exactMs = Math.ceil(1 / damagePerTick) * 50;
      return exactMs >= 450 ? Math.ceil(exactMs * 1.15) + 180 : exactMs;
    }

    const effects = (bot.entity?.effects ?? {}) as unknown as Record<string, unknown>;
    const rawBlock = block as unknown as {
      digTime?: (
        heldItemType: number | null,
        creative: boolean,
        inWater: boolean,
        notOnGround: boolean,
        enchantments: Array<{ name: string; lvl: number }>,
        effects: Record<string, unknown>,
      ) => number;
    };
    if (typeof rawBlock.digTime === "function") {
      const baseMs = rawBlock.digTime(
        heldType,
        creative,
        inWater,
        notOnGround,
        decodedEnchants,
        effects,
      );
      if (!Number.isFinite(baseMs) || baseMs < 450) return baseMs;
      return Math.ceil(baseMs * 1.18) + 180;
    }
    return 2_000;
  };
}

/**
 * Computes an accurate Java 1.21.4 dig duration in milliseconds accounting for real 1.21.4
 * component enchantments (`efficiency`, `aqua_affinity`), underwater 5x penalty, and airborne 5x
 * penalty.
 */
export function estimateAccurateDigTimeMs(
  bot: Bot,
  block: NonNullable<ReturnType<Bot["blockAt"]>>,
  serverRegistries?: ServerItemRegistries,
): number {
  const registry = getMinecraftRegistry(bot);
  let rawBase = 2_000;
  try {
    if (typeof bot.digTime === "function") rawBase = bot.digTime(block);
  } catch {
    ensureJava1214DigTimeCompat(bot, serverRegistries);
    rawBase = typeof bot.digTime === "function" ? bot.digTime(block) : 2_000;
  }
  let estimatedMs = Number.isFinite(rawBase) && rawBase > 0 ? rawBase : 2_000;

  const rawBlockHasDigTime = typeof (block as unknown as { digTime?: unknown }).digTime === "function";
  if (!rawBlockHasDigTime) {
    const held = bot.heldItem;
    if (held) {
      const enchants = extractItemEnchantments(held, registry, serverRegistries);
      const eff = enchants.find((e) => e.name === "efficiency")?.level ?? 0;
      if (eff > 0) {
        estimatedMs = Math.max(100, estimatedMs / (1 + eff * 0.45));
      }
    }
    const headPos = bot.entity?.position?.offset(0, 1.6, 0).floored();
    const inWater = Boolean(headPos && bot.blockAt(headPos)?.name === "water");
    if (inWater) {
      const helmet = bot.inventory?.slots?.[5];
      const helmetEnchants = helmet
        ? extractItemEnchantments(helmet, registry, serverRegistries)
        : [];
      const hasAquaAffinity = helmetEnchants.some((e) => e.name === "aqua_affinity");
      if (!hasAquaAffinity) {
        estimatedMs *= 5;
      }
    }
    if (bot.entity && bot.entity.onGround === false && !inWater) {
      estimatedMs *= 5;
    }
  }
  return Math.round(estimatedMs);
}

const ARMOR_SLOTS: ReadonlyArray<{ slotIndex: number; kind: ArmorSlotKind }> = [
  { slotIndex: 5, kind: "head" },
  { slotIndex: 6, kind: "torso" },
  { slotIndex: 7, kind: "legs" },
  { slotIndex: 8, kind: "feet" },
];

function checkActive(isCancelled: () => boolean): void {
  if (isCancelled()) throw new Error("Action interrupted. Check equipment before retrying.");
}

/** Re-select after a failed swap. Only use a tool that still passes harvest
 * and durability checks, even when a slot moved during resynchronization. */
export async function equipBestToolForBlock(
  bot: Bot,
  block: NonNullable<ReturnType<Bot["blockAt"]>>,
  isCancelled: () => boolean,
  options: ToolPreferences = {},
): Promise<SmartToolSelection> {
  checkActive(isCancelled);
  if (typeof block.digTime === "function") ensureJava1214DigTimeCompat(bot, options.serverRegistries);

  async function attempt(retry: boolean): Promise<SmartToolSelection> {
    const selection = selectSmartToolForBlock(bot, block, options);
    const { item } = selection;
    if (!item || !selection.ok) return selection;
    const inHotbar = item.slot >= 36 && item.slot <= 44;
    const equipped = () => {
      const held = bot.heldItem;
      return held && held.name === item.name && (!inHotbar || held.slot === item.slot);
    };
    if (equipped()) return selection;
    checkActive(isCancelled);
    try {
      if (retry && inHotbar && typeof bot.setQuickBarSlot === "function") {
        bot.setQuickBarSlot(item.slot - 36);
        await delay(60);
      } else {
        await bot.equip(item, "hand");
      }
    } catch {
      // The server may have accepted the swap despite a late acknowledgement.
    }
    checkActive(isCancelled);
    if (equipped()) return selection;
    if (retry)
      return {
        ...selection,
        ok: false,
        reason: `Failed to equip ${item.name} for ${block.name}. Holding ${bot.heldItem?.name ?? "nothing"}.`,
      };
    await syncInventoryWithServer(bot, 220);
    checkActive(isCancelled);
    return attempt(true);
  }
  return attempt(false);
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
