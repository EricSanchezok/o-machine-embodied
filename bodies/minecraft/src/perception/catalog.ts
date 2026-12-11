/**
 * Layer 1 (`perception/catalog.ts`) — Dynamic, zero-whitelist Minecraft game dictionary.
 *
 * Derives foods, entities, harvestability, interactables, placeables, smelting/fuel rules,
 * replaceable foliage blocks, vanilla 1.21.4 recipes (803+ outputs), live server/datapack/mod
 * recipes, and 1.21.4 item/entity metadata directly from `minecraft-data` and protocol packets.
 *
 * Imports ONLY Layer 0 (`protocol/text.ts`). Never imports `motor/`, `control/`, or `runtime/`.
 */

import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import minecraftData from "minecraft-data";

import { extractComponentPlainText } from "../protocol/text.js";

const require = createRequire(import.meta.url);
const PATHFINDER_INTERACTABLE_LIST: string[] = require(
  "mineflayer-pathfinder/lib/interactable.json",
);
const PATHFINDER_INTERACTABLE_NAMES = new Set<string>(PATHFINDER_INTERACTABLE_LIST);

const minecraftRegistryCache = new Map<string, ReturnType<typeof minecraftData>>();

/**
 * Returns the cached `minecraft-data` registry for the connected bot's protocol version
 * (defaulting cleanly to `1.21.4` when disconnected or mocked).
 */
export function getMinecraftRegistry(
  bot: Bot | null | undefined,
): ReturnType<typeof minecraftData> {
  const version = bot?.version || "1.21.4";
  let cached = minecraftRegistryCache.get(version);
  if (!cached) {
    try {
      cached = minecraftData(version);
    } catch {
      cached = minecraftData("1.21.4");
    }
    minecraftRegistryCache.set(version, cached);
  }
  return cached;
}

/**
 * Natural air/foliage blocks that can be overwritten in-place when placing blocks or blueprints.
 */
export const REPLACEABLE_BLOCK_NAMES = new Set([
  "air",
  "cave_air",
  "void_air",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "dandelion",
  "poppy",
  "snow",
  "dead_bush",
  "oxeye_daisy",
  "cornflower",
  "azure_bluet",
  "water",
]);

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

/** Non-combat entities tagged under Hostile mobs in minecraft-data. */
const NON_COMBAT_HOSTILE_ENTITIES = new Set([
  "skeleton_horse",
  "zombie_horse",
  "evoker_fangs",
]);

/** Neutral mobs that should not be blindly attacked unless provoked. */
export const NEUTRAL_MOB_NAMES = new Set([
  "enderman",
  "zombified_piglin",
  "piglin",
]);

export const RANGED_HOSTILE_NAMES = new Set([
  "skeleton",
  "stray",
  "bogged",
  "pillager",
  "witch",
  "blaze",
  "ghast",
  "shulker",
  "breeze",
  "evoker",
  "illusioner",
]);

const RIDEABLE_ANIMAL_NAMES = new Set([
  "horse",
  "donkey",
  "mule",
  "camel",
  "llama",
  "trader_llama",
  "strider",
  "happy_ghast",
]);

const ANIMAL_BREEDING_ITEMS: Record<string, string[]> = {
  cow: ["wheat"],
  mooshroom: ["wheat"],
  sheep: ["wheat"],
  goat: ["wheat"],
  pig: ["carrot", "potato", "beetroot"],
  chicken: [
    "wheat_seeds",
    "pumpkin_seeds",
    "melon_seeds",
    "beetroot_seeds",
    "torchflower_seeds",
  ],
  rabbit: ["dandelion", "carrot", "golden_carrot"],
  horse: ["golden_apple", "golden_carrot", "wheat", "apple", "sugar"],
  donkey: ["golden_apple", "golden_carrot", "wheat", "apple"],
  wolf: ["bone", "beef", "porkchop", "chicken", "mutton", "cooked_beef", "cooked_porkchop"],
  cat: ["cod", "salmon"],
  bee: ["dandelion", "poppy", "cornflower", "oxeye_daisy"],
};

export const MATURE_CROP_MAX_AGE: Record<string, number> = {
  wheat: 7,
  carrots: 7,
  potatoes: 7,
  beetroots: 3,
  nether_wart: 3,
  sweet_berry_bush: 3,
  cocoa: 2,
};

export const CROP_REPLANT_SEED: Record<string, string> = {
  wheat: "wheat_seeds",
  carrots: "carrot",
  potatoes: "potato",
  beetroots: "beetroot_seeds",
  nether_wart: "nether_wart",
};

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

const RAW_MEAT_TO_COOKED: Record<string, string> = {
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

export interface ItemRichInfo {
  name: string;
  count: number;
  slot?: number;
  custom_name?: string;
  lore?: string[];
  enchants?: Array<{ name: string; level: number }>;
  durability_pct?: number;
  potion?: string;
  is_custom: boolean;
}

export type InteractableCategory =
  | "bed"
  | "container"
  | "door"
  | "furnace"
  | "station"
  | "switch"
  | "generic";

export interface ServerRecipeRecord {
  id: string;
  resultItem: string;
  resultCount: number;
  ingredients: string[];
  category: string;
}

export interface RecipeSearchEntry {
  item: string;
  result_count: number;
  needs_table: boolean;
  craftable_now: boolean;
  have_count: number;
  ingredients: Record<string, number>;
  missing: Record<string, number>;
  source: "vanilla" | "server";
}

/**
 * Captures server-pushed dynamic recipes (`declare_recipes` / `recipe_book_add`) so custom
 * datapack, plugin, or modded recipes are discoverable alongside vanilla `minecraft-data`.
 */
export class DynamicRecipeRegistry {
  private readonly recipesById = new Map<string, ServerRecipeRecord>();

  clear(): void {
    this.recipesById.clear();
  }

  size(): number {
    return this.recipesById.size;
  }

  list(): ServerRecipeRecord[] {
    return [...this.recipesById.values()];
  }

  ingestPacket(
    packetName: string,
    packet: unknown,
    registry: ReturnType<typeof minecraftData>,
  ): void {
    if (!packet || typeof packet !== "object") return;
    const packetRecord = packet as Record<string, unknown>;
    const itemsById = registry.items as Record<number, { name?: string }> | undefined;

    const resolveItemName = (raw: unknown): string | null => {
      if (typeof raw === "number") {
        return itemsById?.[raw]?.name ?? null;
      }
      if (typeof raw === "string") {
        return raw.replace(/^minecraft:/, "");
      }
      if (raw && typeof raw === "object") {
        const record = raw as Record<string, unknown>;
        if (typeof record["itemId"] === "number") return itemsById?.[record["itemId"]]?.name ?? null;
        if (typeof record["id"] === "number") return itemsById?.[record["id"]]?.name ?? null;
        if (typeof record["id"] === "string") return record["id"].replace(/^minecraft:/, "");
        if (record["item"]) return resolveItemName(record["item"]);
        if (record["result"]) return resolveItemName(record["result"]);
      }
      return null;
    };

    const rawEntries = Array.isArray(packetRecord["recipes"])
      ? (packetRecord["recipes"] as unknown[])
      : [];
    for (let index = 0; index < rawEntries.length; index++) {
      const entry = rawEntries[index];
      if (!entry || typeof entry !== "object") continue;
      const entryRecord = entry as Record<string, unknown>;
      const recipeId = String(
        entryRecord["name"] ??
          entryRecord["id"] ??
          entryRecord["recipeId"] ??
          `${packetName}_${index}`,
      );
      const recipePayload = (
        entryRecord["data"] && typeof entryRecord["data"] === "object"
          ? entryRecord["data"]
          : entryRecord["display"] && typeof entryRecord["display"] === "object"
            ? entryRecord["display"]
            : entryRecord
      ) as Record<string, unknown>;

      const resultObject =
        recipePayload["result"] ?? recipePayload["output"] ?? entryRecord["result"];
      const resultItem = resolveItemName(resultObject);
      if (!resultItem) continue;

      const resultRecord =
        resultObject && typeof resultObject === "object"
          ? (resultObject as Record<string, unknown>)
          : null;
      const resultCount =
        resultRecord && typeof resultRecord["itemCount"] === "number"
          ? Number(resultRecord["itemCount"])
          : resultRecord && typeof resultRecord["count"] === "number"
            ? Number(resultRecord["count"])
            : 1;

      const ingredientSet = new Set<string>();
      const rawIngredients =
        recipePayload["ingredients"] ?? recipePayload["inShape"] ?? recipePayload["ingredient"];
      const collectIngredients = (node: unknown, depth: number) => {
        if (depth > 4 || !node) return;
        if (Array.isArray(node)) {
          for (const child of node) collectIngredients(child, depth + 1);
          return;
        }
        const resolvedName = resolveItemName(node);
        if (resolvedName) {
          ingredientSet.add(resolvedName);
          return;
        }
        if (typeof node === "object") {
          const objectNode = node as Record<string, unknown>;
          if (objectNode["items"]) collectIngredients(objectNode["items"], depth + 1);
          if (objectNode["value"]) collectIngredients(objectNode["value"], depth + 1);
        }
      };
      collectIngredients(rawIngredients, 0);

      const category = String(entryRecord["type"] ?? recipePayload["type"] ?? "crafting");
      this.recipesById.set(recipeId, {
        id: recipeId,
        resultItem,
        resultCount: Math.max(1, resultCount),
        ingredients: [...ingredientSet].slice(0, 12),
        category,
      });
    }
  }
}

/**
 * Extracts 1.21.4 item components + legacy NBT metadata (custom name, lore, enchantments,
 * potions, durability) so custom plugin/mod items are perceived identically to a human player.
 */
export function extractItemRichInfo(
  rawItem: unknown,
  registry?: ReturnType<typeof minecraftData>,
  maxLoreLines = 6,
): ItemRichInfo | null {
  if (!rawItem || typeof rawItem !== "object") return null;
  const item = rawItem as {
    name?: string;
    count?: number;
    slot?: number;
    customName?: unknown;
    customLore?: unknown;
    enchants?: Array<{ name?: string; lvl?: number }>;
    maxDurability?: number;
    durabilityUsed?: number;
    componentMap?: Map<string, { type?: string; data?: unknown }>;
  };
  if (!item.name) return null;

  let customName: string | undefined;
  const components = item.componentMap;
  const rawNameComponent =
    components?.get("custom_name")?.data ?? components?.get("item_name")?.data;
  if (rawNameComponent !== undefined && rawNameComponent !== null) {
    const cleaned = extractComponentPlainText(rawNameComponent);
    if (cleaned) customName = cleaned;
  } else if (item.customName) {
    const cleaned = extractComponentPlainText(item.customName);
    if (cleaned) customName = cleaned;
  }

  let lore: string[] | undefined;
  const rawLore = components?.get("lore")?.data ?? item.customLore;
  if (Array.isArray(rawLore) && rawLore.length > 0) {
    const loreLines: string[] = [];
    for (const line of rawLore) {
      if (loreLines.length >= maxLoreLines) break;
      const cleaned = extractComponentPlainText(line);
      if (cleaned) loreLines.push(cleaned.slice(0, 140));
    }
    if (loreLines.length > 0) lore = loreLines;
  }

  const enchantments = extractItemEnchantments(item, registry);

  let durabilityPct: number | undefined;
  try {
    const maxDurability = item.maxDurability;
    const durabilityUsed = item.durabilityUsed;
    if (
      typeof maxDurability === "number" &&
      maxDurability > 0 &&
      typeof durabilityUsed === "number"
    ) {
      durabilityPct = Math.max(
        0,
        Math.min(100, Math.round(((maxDurability - durabilityUsed) / maxDurability) * 100)),
      );
    }
  } catch {
    // Ignore unsupported durability metadata shape.
  }

  let potion: string | undefined;
  const potionComponent = components?.get("potion_contents")?.data as
    | Record<string, unknown>
    | undefined;
  if (potionComponent && typeof potionComponent === "object") {
    const potionId = potionComponent["potionId"] ?? potionComponent["potion"];
    if (typeof potionId === "string" || typeof potionId === "number") {
      potion = String(potionId).replace(/^minecraft:/, "");
    }
  }

  const hasCustomData = Boolean(components?.has("custom_data"));
  const isCustom = Boolean(customName || (lore && lore.length > 0) || hasCustomData);

  const info: ItemRichInfo = {
    name: item.name,
    count: typeof item.count === "number" ? item.count : 1,
    is_custom: isCustom,
  };
  if (typeof item.slot === "number") info.slot = item.slot;
  if (customName) info.custom_name = customName;
  if (lore) info.lore = lore;
  if (enchantments.length > 0) info.enchants = enchantments;
  if (durabilityPct !== undefined) info.durability_pct = durabilityPct;
  if (potion) info.potion = potion;
  return info;
}

function extractItemEnchantments(
  item: {
    enchants?: Array<{ name?: string; lvl?: number }>;
    componentMap?: Map<string, { type?: string; data?: unknown }>;
  },
  registry?: ReturnType<typeof minecraftData>,
): Array<{ name: string; level: number }> {
  const enchantments: Array<{ name: string; level: number }> = [];
  const seenNames = new Set<string>();
  const enchantmentsById = (registry?.enchantments ?? {}) as Record<number, { name?: string }>;

  const appendEnchantment = (rawId: unknown, rawLevel: unknown) => {
    const level = typeof rawLevel === "number" ? rawLevel : 1;
    let name: string | null = null;
    if (typeof rawId === "number") {
      name = enchantmentsById[rawId]?.name ?? `enchant_${rawId}`;
    } else if (typeof rawId === "string" && rawId.trim()) {
      name = rawId.replace(/^minecraft:/, "");
    }
    if (!name || seenNames.has(name)) return;
    seenNames.add(name);
    enchantments.push({ name, level });
  };

  for (const componentKey of ["enchantments", "stored_enchantments"]) {
    const componentData = item.componentMap?.get(componentKey)?.data as
      | Record<string, unknown>
      | undefined;
    if (!componentData || typeof componentData !== "object") continue;
    const rawList = componentData["enchantments"] ?? componentData["levels"] ?? componentData;
    if (Array.isArray(rawList)) {
      for (const entry of rawList) {
        if (entry && typeof entry === "object") {
          const entryRecord = entry as Record<string, unknown>;
          appendEnchantment(
            entryRecord["id"] ?? entryRecord["name"],
            entryRecord["level"] ?? entryRecord["lvl"],
          );
        }
      }
    } else if (rawList && typeof rawList === "object") {
      for (const [key, value] of Object.entries(rawList as Record<string, unknown>)) {
        if (key === "showTooltip") continue;
        const numericKey = Number(key);
        appendEnchantment(Number.isFinite(numericKey) ? numericKey : key, value);
      }
    }
  }

  if (enchantments.length === 0) {
    try {
      const legacyEnchants = item.enchants;
      if (Array.isArray(legacyEnchants)) {
        for (const entry of legacyEnchants) {
          if (entry?.name) appendEnchantment(entry.name, entry.lvl ?? 1);
        }
      }
    } catch {
      // prismarine-item legacy getter can throw on 1.21.4 component items.
    }
  }
  return enchantments;
}

/**
 * Extracts a clean display name / hologram text from any Minecraft entity (e.g. LevelledMobs
 * custom mob names, NPC names, Waystone/Brewery/Grave `armor_stand` or `text_display` labels).
 */
export function extractEntityDisplayName(entity: unknown): string | null {
  if (!entity || typeof entity !== "object") return null;
  const candidate = entity as {
    name?: string;
    customName?: unknown;
    metadata?: unknown[];
  };

  if (candidate.customName) {
    const cleaned = extractComponentPlainText(candidate.customName);
    if (cleaned) return cleaned;
  }

  if (Array.isArray(candidate.metadata)) {
    // Index 2 is standard Entity custom_name (Optional<Component>) in 1.21.4.
    const customNameMeta = candidate.metadata[2];
    if (customNameMeta) {
      const cleaned = extractComponentPlainText(customNameMeta);
      if (cleaned) return cleaned;
    }
    // `text_display` entities store their chat component around metadata index 23.
    if (candidate.name === "text_display") {
      for (const metaIndex of [23, 22, 24]) {
        const displayMeta = candidate.metadata[metaIndex];
        if (displayMeta) {
          const cleaned = extractComponentPlainText(displayMeta);
          if (cleaned) return cleaned;
        }
      }
    }
  }

  return null;
}

export function isHostileMob(bot: Bot | null | undefined, entityName: string): boolean {
  if (!entityName || NON_COMBAT_HOSTILE_ENTITIES.has(entityName)) return false;
  const registry = getMinecraftRegistry(bot);
  const definition = (
    registry.entitiesByName as Record<string, { type?: string; category?: string } | undefined>
  )[entityName];
  if (!definition) return false;
  return definition.category === "Hostile mobs" || definition.type === "hostile";
}

export function isVehicleOrMount(bot: Bot | null | undefined, entityName: string): boolean {
  if (!entityName) return false;
  if (RIDEABLE_ANIMAL_NAMES.has(entityName)) return true;
  const registry = getMinecraftRegistry(bot);
  const definition = (
    registry.entitiesByName as Record<string, { category?: string } | undefined>
  )[entityName];
  return definition?.category === "Vehicles";
}

export function isPassiveFoodAnimal(bot: Bot | null | undefined, entityName: string): boolean {
  if (!entityName) return false;
  if (
    entityName === "cow" ||
    entityName === "mooshroom" ||
    entityName === "pig" ||
    entityName === "sheep" ||
    entityName === "chicken" ||
    entityName === "rabbit"
  ) {
    return true;
  }
  const registry = getMinecraftRegistry(bot);
  const definition = (
    registry.entitiesByName as Record<string, { type?: string; category?: string } | undefined>
  )[entityName];
  return definition?.type === "animal" && definition?.category === "Passive mobs";
}

export function getBreedingItemsForAnimal(entityName: string): readonly string[] {
  return ANIMAL_BREEDING_ITEMS[entityName] ?? [];
}

/**
 * Returns the highest-effective-quality safe food item carried in inventory, using
 * `minecraft-data`'s complete 41-food table dynamically.
 */
export function findBestSafeFood(bot: Bot): string | null {
  const registry = getMinecraftRegistry(bot);
  const foodsByName = registry.foodsByName as Record<
    string,
    { name: string; effectiveQuality?: number } | undefined
  >;
  let bestFood: { name: string; score: number } | null = null;
  for (const item of bot.inventory.items()) {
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

export function isBedBlock(blockName: string): boolean {
  return blockName.endsWith("_bed") || blockName === "bed_block";
}

export function isContainerBlock(blockName: string): boolean {
  return (
    blockName === "chest" ||
    blockName === "trapped_chest" ||
    blockName === "barrel" ||
    blockName === "ender_chest" ||
    blockName === "shulker_box" ||
    blockName.endsWith("_shulker_box")
  );
}

export function isFurnaceBlock(blockName: string): boolean {
  return blockName === "furnace" || blockName === "blast_furnace" || blockName === "smoker";
}

export function isDoorLikeBlock(blockName: string): boolean {
  return (
    blockName.endsWith("_door") ||
    blockName.endsWith("_fence_gate") ||
    blockName.endsWith("_trapdoor")
  );
}

export function isHandOpenableDoorLike(blockName: string): boolean {
  return isDoorLikeBlock(blockName) && blockName !== "iron_door" && blockName !== "iron_trapdoor";
}

export function isLogBlock(blockName: string): boolean {
  return blockName.endsWith("_log") || blockName.endsWith("_stem") || blockName === "bamboo_block";
}

/**
 * Classifies whether a block supports right-click world interaction dynamically
 * (doors, gates, trapdoors, beds, containers, furnaces, stations, switches, bells, signs,
 * and common server/mod blocks like waystones).
 */
export function classifyInteractableBlock(blockName: string): InteractableCategory | null {
  if (!blockName || blockName === "air" || blockName === "cave_air" || blockName === "void_air") {
    return null;
  }
  if (isBedBlock(blockName)) return "bed";
  if (isContainerBlock(blockName)) return "container";
  if (isDoorLikeBlock(blockName)) return "door";
  if (isFurnaceBlock(blockName)) return "furnace";
  if (
    blockName === "lever" ||
    blockName.endsWith("_button") ||
    blockName === "bell" ||
    blockName === "note_block" ||
    blockName === "repeater" ||
    blockName === "comparator" ||
    blockName === "daylight_detector" ||
    blockName === "jukebox" ||
    blockName === "respawn_anchor" ||
    blockName === "lodestone"
  ) {
    return "switch";
  }
  if (
    blockName === "crafting_table" ||
    blockName === "anvil" ||
    blockName === "chipped_anvil" ||
    blockName === "damaged_anvil" ||
    blockName === "enchanting_table" ||
    blockName === "grindstone" ||
    blockName === "smithing_table" ||
    blockName === "stonecutter" ||
    blockName === "loom" ||
    blockName === "cartography_table" ||
    blockName === "brewing_stand" ||
    blockName === "beacon" ||
    blockName === "lectern" ||
    blockName === "composter" ||
    blockName === "campfire" ||
    blockName === "soul_campfire" ||
    blockName === "cauldron" ||
    blockName === "water_cauldron" ||
    blockName === "lava_cauldron" ||
    blockName === "powder_snow_cauldron" ||
    blockName === "chiseled_bookshelf" ||
    blockName === "decorated_pot"
  ) {
    return "station";
  }
  if (PATHFINDER_INTERACTABLE_NAMES.has(blockName) || blockName.includes("waystone")) {
    return "generic";
  }
  return null;
}

/**
 * Checks whether the avatar can legitimately harvest `blockName` with current inventory tools
 * using `minecraft-data`'s authoritative `diggable`, `hardness`, and `harvestTools` table.
 */
export function canHarvestBlockDynamic(bot: Bot, blockName: string): boolean {
  const registry = getMinecraftRegistry(bot);
  const definition = registry.blocksByName[blockName] as
    | { diggable?: boolean; hardness?: number | null; harvestTools?: Record<string, boolean> }
    | undefined;
  if (!definition || !definition.diggable) return false;
  if (
    definition.hardness === null ||
    (typeof definition.hardness === "number" && definition.hardness < 0)
  ) {
    return false;
  }
  if (
    blockName === "water" ||
    blockName === "lava" ||
    blockName === "air" ||
    blockName === "cave_air" ||
    blockName === "void_air"
  ) {
    return false;
  }
  const requiredTools = definition.harvestTools;
  if (!requiredTools || Object.keys(requiredTools).length === 0) return true;
  for (const item of bot.inventory.items()) {
    if (requiredTools[String(item.type)]) {
      return true;
    }
  }
  return false;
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
 * Returns the smelted/cooked output for ANY vanilla smeltable item (all wood logs -> charcoal,
 * all ores/raw metals, all meats/fish, sand, stone, clay, terracotta, etc.).
 */
export function getSmeltOutput(inputName: string): string | null {
  if (!inputName) return null;
  if (DIRECT_SMELT_OUTPUTS[inputName]) return DIRECT_SMELT_OUTPUTS[inputName]!;
  if (inputName.endsWith("_log") || inputName.endsWith("_wood")) {
    // Crimson/warped stems are fireproof Nether wood and do not smelt to charcoal.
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

function summarizeRecipeIngredients(
  recipeRecord: Record<string, unknown>,
  registry: ReturnType<typeof minecraftData>,
): Record<string, number> {
  const counts: Record<string, number> = {};
  const itemsById = registry.items as Record<number, { name?: string }>;
  const incrementItemId = (raw: unknown) => {
    let itemId: number | null = null;
    if (typeof raw === "number" && raw >= 0) itemId = raw;
    else if (Array.isArray(raw) && typeof raw[0] === "number") itemId = raw[0];
    else if (raw && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "number") {
      itemId = (raw as { id: number }).id;
    }
    if (itemId === null) return;
    const itemName = itemsById[itemId]?.name;
    if (itemName) counts[itemName] = (counts[itemName] ?? 0) + 1;
  };

  if (Array.isArray(recipeRecord["inShape"])) {
    for (const row of recipeRecord["inShape"] as unknown[]) {
      if (Array.isArray(row)) {
        for (const cell of row) incrementItemId(cell);
      }
    }
  } else if (Array.isArray(recipeRecord["ingredients"])) {
    for (const ingredient of recipeRecord["ingredients"] as unknown[]) {
      incrementItemId(ingredient);
    }
  }
  return counts;
}

function recipeRequiresCraftingTable(recipeRecord: Record<string, unknown>): boolean {
  if (Array.isArray(recipeRecord["inShape"])) {
    const rows = recipeRecord["inShape"] as unknown[];
    if (rows.length > 2) return true;
    for (const row of rows) {
      if (Array.isArray(row) && row.length > 2) return true;
    }
    return false;
  }
  if (Array.isArray(recipeRecord["ingredients"])) {
    return (recipeRecord["ingredients"] as unknown[]).length > 4;
  }
  return false;
}

/**
 * Searches across ALL vanilla `minecraft-data` recipes (803+ outputs) plus any server-pushed
 * custom/datapack/plugin recipes with zero artificial whitelist.
 */
export function searchAllRecipes(
  bot: Bot,
  serverRecipes: DynamicRecipeRegistry | null,
  options: { query?: string; craftableOnly?: boolean; limit?: number } = {},
): { results: RecipeSearchEntry[]; totalMatched: number; truncated: boolean } {
  const registry = getMinecraftRegistry(bot);
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";
  const craftableOnly = Boolean(options.craftableOnly);
  const limit = Math.max(1, Math.min(150, options.limit ?? 40));

  const inventoryCounts: Record<string, number> = {};
  for (const item of bot.inventory.items()) {
    inventoryCounts[item.name] = (inventoryCounts[item.name] ?? 0) + item.count;
  }

  const nearbyCraftingTable = bot.findBlock({
    matching: (block) => block.name === "crafting_table",
    maxDistance: 24,
  });
  const canUseCraftingTable = Boolean(
    nearbyCraftingTable || (inventoryCounts["crafting_table"] ?? 0) > 0,
  );
  const craftingTableMarker =
    nearbyCraftingTable ??
    ({ name: "crafting_table" } as unknown as NonNullable<ReturnType<Bot["blockAt"]>>);

  const matchedRecipes: RecipeSearchEntry[] = [];
  const seenItemNames = new Set<string>();
  const itemsById = registry.items as Record<number, { id: number; name: string } | undefined>;
  const rawRecipes = registry.recipes as unknown as Record<
    string,
    Array<Record<string, unknown>> | undefined
  >;

  for (const [idString, recipeVariants] of Object.entries(rawRecipes)) {
    if (!recipeVariants || recipeVariants.length === 0) continue;
    const itemId = Number(idString);
    const itemDefinition = itemsById[itemId];
    if (!itemDefinition?.name) continue;
    const itemName = itemDefinition.name;
    if (normalizedQuery && !itemName.toLowerCase().includes(normalizedQuery)) continue;

    let inventoryRecipes: unknown[] = [];
    let tableRecipes: unknown[] = [];
    try {
      inventoryRecipes = bot.recipesFor(itemId, null, 1, null);
      if (inventoryRecipes.length === 0 && canUseCraftingTable) {
        tableRecipes = bot.recipesFor(itemId, null, 1, craftingTableMarker);
      }
    } catch {
      // Minimal mock bots without full prismarine-recipe loader.
    }

    const craftableNow = inventoryRecipes.length > 0 || tableRecipes.length > 0;
    if (craftableOnly && !craftableNow) continue;

    const representativeRecipe = recipeVariants[0]!;
    const ingredients = summarizeRecipeIngredients(representativeRecipe, registry);
    const missing: Record<string, number> = {};
    if (!craftableNow) {
      for (const [ingredientName, requiredCount] of Object.entries(ingredients)) {
        const availableCount = inventoryCounts[ingredientName] ?? 0;
        if (availableCount < requiredCount) {
          missing[ingredientName] = requiredCount - availableCount;
        }
      }
    }
    const resultCount =
      representativeRecipe["result"] &&
      typeof (representativeRecipe["result"] as { count?: unknown }).count === "number"
        ? Number((representativeRecipe["result"] as { count: number }).count)
        : 1;

    seenItemNames.add(itemName);
    matchedRecipes.push({
      item: itemName,
      result_count: resultCount,
      needs_table:
        inventoryRecipes.length > 0 ? false : recipeRequiresCraftingTable(representativeRecipe),
      craftable_now: craftableNow,
      have_count: inventoryCounts[itemName] ?? 0,
      ingredients,
      missing,
      source: "vanilla",
    });
  }

  // Merge live server-pushed custom/datapack/plugin recipes not already in vanilla catalog.
  if (serverRecipes) {
    for (const serverRecipe of serverRecipes.list()) {
      if (seenItemNames.has(serverRecipe.resultItem)) continue;
      if (
        normalizedQuery &&
        !serverRecipe.resultItem.toLowerCase().includes(normalizedQuery) &&
        !serverRecipe.id.toLowerCase().includes(normalizedQuery)
      ) {
        continue;
      }
      const ingredients: Record<string, number> = {};
      const missing: Record<string, number> = {};
      for (const ingredientName of serverRecipe.ingredients) {
        ingredients[ingredientName] = (ingredients[ingredientName] ?? 0) + 1;
      }
      let allIngredientsPresent = serverRecipe.ingredients.length > 0;
      for (const [ingredientName, requiredCount] of Object.entries(ingredients)) {
        const availableCount = inventoryCounts[ingredientName] ?? 0;
        if (availableCount < requiredCount) {
          allIngredientsPresent = false;
          missing[ingredientName] = requiredCount - availableCount;
        }
      }
      if (craftableOnly && !allIngredientsPresent) continue;
      seenItemNames.add(serverRecipe.resultItem);
      matchedRecipes.push({
        item: serverRecipe.resultItem,
        result_count: serverRecipe.resultCount,
        needs_table: true,
        craftable_now: allIngredientsPresent,
        have_count: inventoryCounts[serverRecipe.resultItem] ?? 0,
        ingredients,
        missing,
        source: "server",
      });
    }
  }

  // Rank craftable items first, then exact/prefix matches, then alphabetical.
  matchedRecipes.sort((entryA, entryB) => {
    if (entryA.craftable_now !== entryB.craftable_now) return entryA.craftable_now ? -1 : 1;
    if (normalizedQuery) {
      const aExact = entryA.item === normalizedQuery ? 1 : 0;
      const bExact = entryB.item === normalizedQuery ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      const aPrefix = entryA.item.startsWith(normalizedQuery) ? 1 : 0;
      const bPrefix = entryB.item.startsWith(normalizedQuery) ? 1 : 0;
      if (aPrefix !== bPrefix) return bPrefix - aPrefix;
    }
    return entryA.item.localeCompare(entryB.item);
  });

  return {
    results: matchedRecipes.slice(0, limit),
    totalMatched: matchedRecipes.length,
    truncated: matchedRecipes.length > limit,
  };
}

/**
 * Dynamically scans ALL currently craftable recipes (zero whitelist!) and selects the top
 * salient candidates for System-1 Jev's compact per-tick menu.
 */
export function scanSalientCraftables(
  bot: Bot,
  serverRecipes: DynamicRecipeRegistry | null,
  recentKeywords: readonly string[],
  limit = 4,
): Array<{ item: string; needsTable: boolean; haveCount: number }> {
  const { results } = searchAllRecipes(bot, serverRecipes, { craftableOnly: true, limit: 150 });
  if (results.length === 0) return [];

  const hasNearbyCraftingTable = Boolean(
    bot.findBlock({ matching: (block) => block.name === "crafting_table", maxDistance: 20 }),
  );

  const scoreCraftable = (entry: RecipeSearchEntry): number => {
    const itemName = entry.item;
    let score = 10;
    for (const keyword of recentKeywords) {
      if (keyword.length >= 3 && itemName.includes(keyword)) score += 80;
    }
    if (itemName === "crafting_table") {
      return entry.have_count === 0 && !hasNearbyCraftingTable ? 100 : -100;
    }
    if (itemName === "furnace") return entry.have_count === 0 ? 88 : -50;
    if (itemName === "shield") return entry.have_count === 0 ? 85 : -50;
    if (
      itemName.endsWith("_pickaxe") ||
      itemName.endsWith("_sword") ||
      itemName.endsWith("_axe")
    ) {
      score += entry.have_count === 0 ? 75 : 5;
    } else if (itemName === "torch" || itemName === "lantern") {
      score += entry.have_count < 8 ? 72 : 10;
    } else if (itemName === "stick") {
      score += entry.have_count < 8 ? 68 : -30;
    } else if (itemName.endsWith("_planks")) {
      score += entry.have_count < 16 ? 65 : -40;
    } else if (
      itemName.endsWith("_bed") ||
      itemName === "chest" ||
      itemName === "bread" ||
      itemName === "bow" ||
      itemName === "arrow"
    ) {
      score += entry.have_count === 0 ? 60 : 12;
    } else if (
      itemName.endsWith("_helmet") ||
      itemName.endsWith("_chestplate") ||
      itemName.endsWith("_leggings") ||
      itemName.endsWith("_boots")
    ) {
      score += entry.have_count === 0 ? 62 : 0;
    } else if (
      itemName.endsWith("_door") ||
      itemName.endsWith("_boat") ||
      itemName === "bucket" ||
      itemName === "ladder"
    ) {
      score += entry.have_count === 0 ? 35 : 8;
    }
    return score;
  };

  return results
    .map((entry) => ({ entry, score: scoreCraftable(entry) }))
    .filter((scored) => scored.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.item.localeCompare(b.entry.item))
    .slice(0, limit)
    .map((scored) => ({
      item: scored.entry.item,
      needsTable: scored.entry.needs_table,
      haveCount: scored.entry.have_count,
    }));
}

/**
 * Dynamically scans ALL currently smeltable items in inventory (zero hardcoded subset).
 */
export function scanDynamicSmeltables(
  bot: Bot,
  limit = 3,
): Array<{ input: string; output: string; haveInput: number }> {
  const hasFurnaceAvailable =
    bot.inventory.items().some((item) => isFurnaceBlock(item.name)) ||
    Boolean(bot.findBlock({ matching: (block) => isFurnaceBlock(block.name), maxDistance: 20 }));
  if (!hasFurnaceAvailable) return [];
  if (!pickBestFuelInInventory(bot)) return [];

  const countsByName = new Map<string, number>();
  for (const item of bot.inventory.items()) {
    countsByName.set(item.name, (countsByName.get(item.name) ?? 0) + item.count);
  }

  const candidates: Array<{ input: string; output: string; haveInput: number; priority: number }> =
    [];
  for (const [inputName, haveInput] of countsByName.entries()) {
    const outputName = getSmeltOutput(inputName);
    if (!outputName) continue;
    let priority = 20;
    if (inputName.startsWith("raw_") || inputName.endsWith("_ore")) priority = 80;
    else if (RAW_MEAT_TO_COOKED[inputName]) priority = 75;
    else if (inputName.endsWith("_log")) priority = 40;
    candidates.push({ input: inputName, output: outputName, haveInput, priority });
  }
  candidates.sort((a, b) => b.priority - a.priority || b.haveInput - a.haveInput);
  return candidates
    .slice(0, limit)
    .map(({ input, output, haveInput }) => ({ input, output, haveInput }));
}
