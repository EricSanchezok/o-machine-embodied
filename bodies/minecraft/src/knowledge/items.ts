/**
 * `knowledge/items.ts` — Single-source static Minecraft item rules: safe food selection,
 * edibility, placeability, vanilla + server smelting tables, and exact furnace fuel burn values.
 *
 * Boundary: static game knowledge only (`knowledge/registry.ts`). Never mutates world state.
 */

import type { Bot } from "mineflayer";

import { getMinecraftRegistry } from "./registry.js";
import type { ServerRecipeRecord } from "./recipes.js";

export const FOOD_REGEN_MINIMUM = 18;

/** Default food requirements. Effects and server rules can change actual healing. */
export function foodRegenConditions(
  health: number | null,
  maxHealth: number,
  food: number | null,
  saturation: number | null,
) {
  if (health == null || health <= 0 || health >= maxHealth) return;
  const full = food == null ? null : food >= 20;
  const saturated = saturation == null ? null : saturation > 0;
  return {
    minimum_food: FOOD_REGEN_MINIMUM,
    shortfall: food == null ? null : Math.max(0, FOOD_REGEN_MINIMUM - food),
    fast_requirements_met: full === false || saturated === false ? false : full && saturated,
  };
}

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
  resin_clump: "resin_brick",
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

const BLAST_FURNACE_SMELTABLES = new Set([
  "raw_iron",
  "iron_ore",
  "deepslate_iron_ore",
  "raw_gold",
  "gold_ore",
  "deepslate_gold_ore",
  "nether_gold_ore",
  "raw_copper",
  "copper_ore",
  "deepslate_copper_ore",
  "ancient_debris",
  "coal_ore",
  "deepslate_coal_ore",
  "diamond_ore",
  "deepslate_diamond_ore",
  "emerald_ore",
  "deepslate_emerald_ore",
  "lapis_ore",
  "deepslate_lapis_ore",
  "redstone_ore",
  "deepslate_redstone_ore",
  "nether_quartz_ore",
]);

/** Checks whether a furnace block (`furnace` / `blast_furnace` / `smoker`) accepts `inputName`. */
export function isSmeltableInFurnaceType(furnaceBlockName: string, inputName: string): boolean {
  if (furnaceBlockName === "smoker") {
    return Object.prototype.hasOwnProperty.call(RAW_MEAT_TO_COOKED, inputName);
  }
  if (furnaceBlockName === "blast_furnace") {
    return (
      BLAST_FURNACE_SMELTABLES.has(inputName) ||
      inputName.endsWith("_ore") ||
      inputName.startsWith("raw_")
    );
  }
  return getSmeltOutput(inputName) !== null;
}

/** Weapons which fire a projectile a shield can potentially intercept.
 * Piercing, height and spread can still defeat a block. */
export const PROJECTILE_WEAPONS: ReadonlySet<string> = new Set(["bow", "crossbow", "trident"]);

/** Single-source arrow ammunition item names for bows and crossbows. */
export const ARROW_ITEM_NAMES: ReadonlySet<string> = new Set([
  "arrow",
  "spectral_arrow",
  "tipped_arrow",
]);

function selectBestSafeFoodName(
  candidateNames: Iterable<string>,
  bot: Bot | null,
  exclude?: ReadonlySet<string>,
): string | null {
  const registry = getMinecraftRegistry(bot);
  const foodsByName = registry.foodsByName as Record<
    string,
    { name: string; effectiveQuality?: number } | undefined
  >;
  let bestFood: { name: string; score: number } | null = null;
  for (const name of candidateNames) {
    if (UNSAFE_AUTONOMOUS_FOODS.has(name)) continue;
    if (exclude?.has(name)) continue;
    const definition = foodsByName[name];
    if (!definition) continue;
    const score = definition.effectiveQuality ?? 1;
    if (!bestFood || score > bestFood.score) {
      bestFood = { name, score };
    }
  }
  return bestFood?.name ?? null;
}

/**
 * Returns the highest-effective-quality safe food item carried in inventory, using
 * `minecraft-data`'s complete food table dynamically. Optional `exclude` allows skipping
 * reserved food items so survival eating always falls back to the next-best food.
 */
export function findBestSafeFood(
  bot: Bot,
  items: readonly { name: string }[] = bot.inventory.items(),
  exclude?: ReadonlySet<string>,
): string | null {
  return selectBestSafeFoodName(
    items.map((item) => item.name),
    bot,
    exclude,
  );
}

/**
 * Pure inventory-counts safe food picker that respects `reserve` quotas so autonomous eating
 * falls back to the next-best unreserved safe food instead of starving when the top food is
 * reserved for a companion or quest.
 */
export function pickBestSafeFoodFromCounts(
  counts: Readonly<Record<string, number>>,
  reserve?: Readonly<Record<string, number>>,
): string | null {
  const availableNames: string[] = [];
  for (const [name, total] of Object.entries(counts)) {
    if (total - (reserve?.[name] ?? 0) > 0) availableNames.push(name);
  }
  return selectBestSafeFoodName(availableNames, null);
}

/** Consumables usable even at full hunger (20/20). */
export const ALWAYS_CONSUMABLE_ITEMS = new Set([
  "golden_apple",
  "enchanted_golden_apple",
  "potion",
  "milk_bucket",
  "honey_bottle",
  "chorus_fruit",
  "ominous_bottle",
]);

export function isConsumableItem(bot: Bot, name: string) {
  return ALWAYS_CONSUMABLE_ITEMS.has(name) || isEdibleItem(bot, name);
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
 * Returns the smelted/cooked output for ANY vanilla or server-declared smeltable item.
 */
export function getSmeltOutput(
  inputName: string,
  serverRecipes?: readonly ServerRecipeRecord[],
): string | null {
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
  if (serverRecipes) {
    for (const recipe of serverRecipes) {
      if (
        recipe.category === "smelting" ||
        recipe.category === "blasting" ||
        recipe.category === "smoking"
      ) {
        if (
          recipe.ingredients.includes(inputName) ||
          recipe.alternatives?.some((slot) => slot.includes(inputName))
        ) {
          return recipe.resultItem;
        }
      }
    }
  }
  return null;
}

let cachedReverseSmeltKey = "";
let cachedReverseSmeltMap: Map<string, string[]> | null = null;

/**
 * Builds and caches the reverse smelting map (`output -> input[]`) merging vanilla rules
 * with server-pushed smelting/blasting/smoking recipes.
 */
export function getReverseSmeltingMap(
  bot: Bot | null | undefined,
  serverRecipes: readonly ServerRecipeRecord[] = [],
): Map<string, string[]> {
  const version = bot?.version || "1.21.4";
  const serverSig = serverRecipes
    .filter(
      (r) => r.category === "smelting" || r.category === "blasting" || r.category === "smoking",
    )
    .map((r) => `${r.id}:${r.resultItem}`)
    .join("|");
  const cacheKey = `${version}::${serverSig}`;
  if (cachedReverseSmeltMap && cachedReverseSmeltKey === cacheKey) {
    return cachedReverseSmeltMap;
  }

  const map = new Map<string, string[]>();
  const add = (output: string, input: string) => {
    const list = map.get(output) ?? [];
    if (!list.includes(input)) {
      list.push(input);
      map.set(output, list);
    }
  };
  const registry = getMinecraftRegistry(bot);
  for (const name of Object.keys(registry.itemsByName)) {
    const out = getSmeltOutput(name);
    if (out) add(out, name);
  }
  for (const [input, out] of Object.entries(DIRECT_SMELT_OUTPUTS)) {
    add(out, input);
  }
  for (const recipe of serverRecipes) {
    if (
      recipe.category === "smelting" ||
      recipe.category === "blasting" ||
      recipe.category === "smoking"
    ) {
      for (const ing of recipe.ingredients) {
        if (ing && !ing.startsWith("#")) add(recipe.resultItem, ing);
      }
      for (const slot of recipe.alternatives ?? []) {
        for (const ing of slot) {
          if (ing && !ing.startsWith("#")) add(recipe.resultItem, ing);
        }
      }
    }
  }

  cachedReverseSmeltKey = cacheKey;
  cachedReverseSmeltMap = map;
  return map;
}

const EXACT_FUEL_BURN_ITEMS: Record<string, number> = {
  lava_bucket: 100,
  coal_block: 80,
  dried_kelp_block: 20,
  blaze_rod: 12,
  coal: 8,
  charcoal: 8,
  bamboo_block: 1.5,
  stripped_bamboo_block: 1.5,
  crafting_table: 1.5,
  chest: 1.5,
  trapped_chest: 1.5,
  barrel: 1.5,
  bookshelf: 1.5,
  chiseled_bookshelf: 1.5,
  lectern: 1.5,
  composter: 1.5,
  jukebox: 1.5,
  note_block: 1.5,
  loom: 1.5,
  cartography_table: 1.5,
  fletching_table: 1.5,
  smithing_table: 1.5,
  daylight_detector: 1.5,
  mangrove_roots: 1.5,
  ladder: 1.5,
  crossbow: 1.5,
  bow: 1.5,
  fishing_rod: 1.5,
  wooden_sword: 1,
  wooden_pickaxe: 1,
  wooden_axe: 1,
  wooden_shovel: 1,
  wooden_hoe: 1,
  bowl: 0.5,
  stick: 0.5,
  azalea: 0.5,
  flowering_azalea: 0.5,
  dead_bush: 0.5,
  bamboo: 0.25,
  scaffolding: 0.25,
};

/**
 * Single source of truth for how many items a single unit of `itemName` smelts in a furnace.
 * Returns `0` for non-fuel items (including fireproof crimson/warped wood).
 */
export function getFuelBurnItems(itemName: string): number {
  if (!itemName) return 0;
  if (Object.prototype.hasOwnProperty.call(EXACT_FUEL_BURN_ITEMS, itemName)) {
    return EXACT_FUEL_BURN_ITEMS[itemName]!;
  }
  if (itemName.includes("crimson") || itemName.includes("warped")) return 0;
  if (itemName.endsWith("_boat") || itemName.endsWith("_chest_boat") || itemName.endsWith("_raft")) {
    return 6;
  }
  if (
    itemName.endsWith("_planks") ||
    itemName.endsWith("_log") ||
    itemName.endsWith("_wood") ||
    itemName.endsWith("_fence") ||
    itemName.endsWith("_fence_gate") ||
    itemName.endsWith("_stairs") ||
    itemName.endsWith("_pressure_plate") ||
    itemName.endsWith("_trapdoor") ||
    itemName.endsWith("_banner")
  ) {
    // Only wooden/bamboo variants burn; stone/iron/copper/brick variants do not.
    if (
      itemName.includes("stone") ||
      itemName.includes("brick") ||
      itemName.includes("iron") ||
      itemName.includes("gold") ||
      itemName.includes("copper") ||
      itemName.includes("quartz") ||
      itemName.includes("prismarine") ||
      itemName.includes("deepslate") ||
      itemName.includes("sandstone") ||
      itemName.includes("andesite") ||
      itemName.includes("diorite") ||
      itemName.includes("granite") ||
      itemName.includes("tuff") ||
      itemName.includes("purpur") ||
      itemName.includes("cobble") ||
      itemName.includes("blackstone")
    ) {
      return 0;
    }
    return 1.5;
  }
  if (itemName.endsWith("_door") && itemName !== "iron_door" && !itemName.includes("copper")) {
    return 1;
  }
  if (itemName.endsWith("_sign") || itemName.endsWith("_hanging_sign")) {
    return 1;
  }
  if (itemName.endsWith("_slab")) {
    if (
      itemName.startsWith("oak_") ||
      itemName.startsWith("spruce_") ||
      itemName.startsWith("birch_") ||
      itemName.startsWith("jungle_") ||
      itemName.startsWith("acacia_") ||
      itemName.startsWith("dark_oak_") ||
      itemName.startsWith("mangrove_") ||
      itemName.startsWith("cherry_") ||
      itemName.startsWith("pale_oak_") ||
      itemName.startsWith("bamboo_")
    ) {
      return 0.75;
    }
    return 0;
  }
  if (itemName.endsWith("_sapling") || itemName.endsWith("_wool")) return 0.5;
  if (itemName.endsWith("_button") && !itemName.includes("stone")) return 0.5;
  if (itemName.endsWith("_carpet")) return 0.335;
  return 0;
}

export function isValidFuel(itemName: string): boolean {
  return getFuelBurnItems(itemName) > 0;
}

/**
 * Selects the best fuel item in inventory (prefers dedicated fuels coal/charcoal before
 * spending wood planks/sticks/logs).
 */
export function pickBestFuelInInventory(
  bot: Bot,
  preferredFuel?: string,
  inventoryItems: readonly { name: string }[] = bot.inventory.items(),
): string | null {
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
