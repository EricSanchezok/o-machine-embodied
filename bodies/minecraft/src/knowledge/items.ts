/**
 * `knowledge/items.ts` — Static Minecraft item rules: safe food selection, edibility,
 * placeability, vanilla smelting table, and furnace fuel classification/ranking.
 *
 * Boundary: static game knowledge only (`knowledge/registry.ts`). Never mutates world state.
 */

import type { Bot } from "mineflayer";

import { getMinecraftRegistry } from "./registry.js";

/**
 * Foods that cause poison/hunger/random teleportation and should be skipped by autonomous
 * eating (still usable if Brain explicitly requests `act(action="use", target=...)`).
 */
const UNSAFE_AUTONOMOUS_FOODS = new Set([
  "spider_eye",
  "pufferfish",
  "poisonous_potato",
  "rotten_flesh",
  "chorus_fruit",
  "suspicious_stew",
  "ominous_bottle",
]);

const NON_BLOCK_PLACEABLE_ITEMS = new Set([
  "redstone",
  "string",
  "wheat_seeds",
  "carrot",
  "potato",
  "beetroot_seeds",
  "pumpkin_seeds",
  "melon_seeds",
  "torchflower_seeds",
  "pitcher_pod",
  "sweet_berries",
  "glow_berries",
  "sugar_cane",
  "bamboo",
  "kelp",
  "nether_wart",
  "cocoa_beans",
  "flower_pot",
  "cauldron",
  "brewing_stand",
  "bell",
  "chain",
  "armor_stand",
  "item_frame",
  "glow_item_frame",
  "painting",
  "campfire",
  "soul_campfire",
  "lantern",
  "soul_lantern",
  "repeater",
  "comparator",
]);

export const RAW_MEAT_TO_COOKED: Record<string, string> = {
  beef: "cooked_beef",
  porkchop: "cooked_porkchop",
  mutton: "cooked_mutton",
  chicken: "cooked_chicken",
  rabbit: "cooked_rabbit",
  cod: "cooked_cod",
  salmon: "cooked_salmon",
  potato: "baked_potato",
  kelp: "dried_kelp",
};

const DIRECT_SMELT_OUTPUTS: Record<string, string> = {
  ...RAW_MEAT_TO_COOKED,
  raw_iron: "iron_ingot",
  iron_ore: "iron_ingot",
  deepslate_iron_ore: "iron_ingot",
  raw_gold: "gold_ingot",
  gold_ore: "gold_ingot",
  deepslate_gold_ore: "gold_ingot",
  nether_gold_ore: "gold_ingot",
  raw_copper: "copper_ingot",
  copper_ore: "copper_ingot",
  deepslate_copper_ore: "copper_ingot",
  ancient_debris: "netherite_scrap",
  sand: "glass",
  red_sand: "glass",
  cobblestone: "stone",
  stone: "smooth_stone",
  cobbled_deepslate: "deepslate",
  stone_bricks: "cracked_stone_bricks",
  deepslate_bricks: "cracked_deepslate_bricks",
  deepslate_tiles: "cracked_deepslate_tiles",
  nether_bricks: "cracked_nether_bricks",
  polished_blackstone_bricks: "cracked_polished_blackstone_bricks",
  clay_ball: "brick",
  clay: "terracotta",
  netherrack: "nether_brick",
  cactus: "green_dye",
  wet_sponge: "sponge",
  chorus_fruit: "popped_chorus_fruit",
  quartz_block: "smooth_quartz",
  sandstone: "smooth_sandstone",
  red_sandstone: "smooth_red_sandstone",
  basalt: "smooth_basalt",
  sea_pickle: "lime_dye",
  coal_ore: "coal",
  deepslate_coal_ore: "coal",
  diamond_ore: "diamond",
  deepslate_diamond_ore: "diamond",
  emerald_ore: "emerald",
  deepslate_emerald_ore: "emerald",
  lapis_ore: "lapis_lazuli",
  deepslate_lapis_ore: "lapis_lazuli",
  redstone_ore: "redstone",
  deepslate_redstone_ore: "redstone",
  nether_quartz_ore: "quartz",
};

/**
 * Returns the highest-effective-quality safe food item carried in inventory, using
 * `minecraft-data`'s complete food table dynamically.
 */
export function findBestSafeFood(
  bot: Bot,
  items: readonly { name: string }[] = bot.inventory.items(),
): string | null {
  const registry = getMinecraftRegistry(bot);
  const foodsByName = registry.foodsByName as Record<
    string,
    { name: string; effectiveQuality?: number } | undefined
  >;
  let bestFood: { name: string; score: number } | null = null;
  for (const item of items) {
    if (UNSAFE_AUTONOMOUS_FOODS.has(item.name)) continue;
    const definition = foodsByName[item.name];
    if (!definition) continue;
    const score = definition.effectiveQuality ?? 1;
    if (!bestFood || score > bestFood.score) {
      bestFood = { name: item.name, score };
    }
  }
  return bestFood?.name ?? null;
}

export function isEdibleItem(bot: Bot, itemName: string): boolean {
  const registry = getMinecraftRegistry(bot);
  return Boolean((registry.foodsByName as Record<string, unknown>)[itemName]);
}

export function isPlaceableItem(bot: Bot, itemName: string): boolean {
  if (!itemName) return false;
  const registry = getMinecraftRegistry(bot);
  if (registry.blocksByName[itemName]) return true;
  if (
    itemName.endsWith("_bed") ||
    itemName.endsWith("_door") ||
    itemName.endsWith("_sign") ||
    itemName.endsWith("_hanging_sign") ||
    itemName.endsWith("_banner") ||
    itemName.endsWith("_candle")
  ) {
    return true;
  }
  return NON_BLOCK_PLACEABLE_ITEMS.has(itemName);
}

/**
 * Returns the smelted/cooked output for ANY vanilla smeltable item.
 */
export function getSmeltOutput(inputName: string): string | null {
  if (!inputName) return null;
  if (DIRECT_SMELT_OUTPUTS[inputName]) return DIRECT_SMELT_OUTPUTS[inputName]!;
  if (inputName.endsWith("_log") || inputName.endsWith("_wood")) {
    if (!inputName.includes("crimson") && !inputName.includes("warped")) {
      return "charcoal";
    }
  }
  if (inputName.endsWith("_terracotta") && !inputName.endsWith("_glazed_terracotta")) {
    return inputName.replace(/_terracotta$/, "_glazed_terracotta");
  }
  return null;
}

export function isValidFuel(itemName: string): boolean {
  if (!itemName) return false;
  if (
    itemName === "coal" ||
    itemName === "charcoal" ||
    itemName === "coal_block" ||
    itemName === "blaze_rod" ||
    itemName === "dried_kelp_block" ||
    itemName === "lava_bucket" ||
    itemName === "stick" ||
    itemName === "bamboo" ||
    itemName === "scaffolding" ||
    itemName === "crafting_table" ||
    itemName === "chest" ||
    itemName === "barrel"
  ) {
    return true;
  }
  if (itemName.includes("crimson") || itemName.includes("warped")) return false;
  return (
    itemName.endsWith("_planks") ||
    itemName.endsWith("_log") ||
    itemName.endsWith("_wood") ||
    itemName.endsWith("_slab") ||
    itemName.endsWith("_stairs") ||
    itemName.endsWith("_fence") ||
    itemName.endsWith("_fence_gate") ||
    itemName.endsWith("_boat") ||
    itemName.endsWith("_sapling")
  );
}

/**
 * Selects the best fuel item in inventory (prefers dedicated fuels coal/charcoal before
 * spending wood planks/sticks/logs).
 */
export function pickBestFuelInInventory(bot: Bot, preferredFuel?: string): string | null {
  const inventoryItems = bot.inventory.items();
  if (
    preferredFuel &&
    inventoryItems.some((item) => item.name === preferredFuel) &&
    isValidFuel(preferredFuel)
  ) {
    return preferredFuel;
  }
  const fuelPriority = (name: string): number => {
    if (name === "coal") return 100;
    if (name === "charcoal") return 95;
    if (name === "blaze_rod") return 90;
    if (name === "coal_block") return 85;
    if (name === "dried_kelp_block") return 80;
    if (name.endsWith("_planks")) return 50;
    if (name === "stick") return 45;
    if (name === "bamboo") return 40;
    if (name.endsWith("_log")) return 30;
    if (isValidFuel(name)) return 20;
    return 0;
  };
  let bestFuel: { name: string; score: number } | null = null;
  for (const item of inventoryItems) {
    const score = fuelPriority(item.name);
    if (score > 0 && (!bestFuel || score > bestFuel.score)) {
      bestFuel = { name: item.name, score };
    }
  }
  return bestFuel?.name ?? null;
}
