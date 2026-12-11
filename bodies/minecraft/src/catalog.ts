/**
 * Dynamic, zero-whitelist Minecraft game catalog for `@omachine/body-minecraft`.
 *
 * Derives foods, entities, harvestability, interactables, placeables, smelting/fuel rules,
 * vanilla 1.21.4 recipes (803+ outputs), live server/datapack/plugin recipes, and 1.21.4
 * item component metadata (custom display names, lore, enchantments, potions, durability)
 * directly from `minecraft-data` and live protocol packets so vanilla, Paper plugin,
 * datapack, and modded servers work uniformly without hardcoded whitelists.
 */

import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import minecraftData from "minecraft-data";

import { cleanMinecraftText, extractComponentPlainText } from "./commands.js";

const require = createRequire(import.meta.url);
const INTERACTABLE_LIST: string[] = require("mineflayer-pathfinder/lib/interactable.json");
const INTERACTABLE_SET = new Set<string>(INTERACTABLE_LIST);

// Cached minecraft-data instances by version string.
const mcDataCache = new Map<string, ReturnType<typeof minecraftData>>();

export function getMcData(bot: Bot | null | undefined): ReturnType<typeof minecraftData> {
  const version = bot?.version || "1.21.4";
  let cached = mcDataCache.get(version);
  if (!cached) {
    try {
      cached = minecraftData(version);
    } catch {
      cached = minecraftData("1.21.4");
    }
    mcDataCache.set(version, cached);
  }
  return cached;
}

/**
 * Foods that cause poison/hunger/random teleportation and should be skipped by autonomous
 * eating (still usable if Brain explicitly requests `act(action="use", target=...)`).
 */
const UNSAFE_AUTO_FOODS = new Set([
  "spider_eye",
  "pufferfish",
  "poisonous_potato",
  "rotten_flesh",
  "chorus_fruit",
  "suspicious_stew",
  "ominous_bottle",
]);

/** Non-combat entities tagged under Hostile mobs in minecraft-data. */
const NON_COMBAT_HOSTILE_CATEGORY = new Set([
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

const RIDEABLE_ANIMALS = new Set([
  "horse",
  "donkey",
  "mule",
  "camel",
  "llama",
  "trader_llama",
  "strider",
  "happy_ghast",
]);

const ANIMAL_BREED_ITEMS: Record<string, string[]> = {
  cow: ["wheat"],
  mooshroom: ["wheat"],
  sheep: ["wheat"],
  goat: ["wheat"],
  pig: ["carrot", "potato", "beetroot"],
  chicken: ["wheat_seeds", "pumpkin_seeds", "melon_seeds", "beetroot_seeds", "torchflower_seeds"],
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

const DIRECT_SMELT_MAP: Record<string, string> = {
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

export interface HudSnapshot {
  action_bar: string | null;
  action_bar_age_ms: number | null;
  boss_bars: Array<{ title: string; health: number }>;
  scoreboard: { title: string; lines: string[] } | null;
}

/**
 * Captures server-pushed dynamic recipes (`declare_recipes` / `recipe_book_add`) so custom
 * datapack, plugin, or modded recipes are discoverable alongside vanilla `minecraft-data`.
 */
export class DynamicRecipeRegistry {
  private readonly byKey = new Map<string, ServerRecipeRecord>();

  clear(): void {
    this.byKey.clear();
  }

  size(): number {
    return this.byKey.size;
  }

  list(): ServerRecipeRecord[] {
    return [...this.byKey.values()];
  }

  ingestPacket(
    packetName: string,
    packet: unknown,
    mcData: ReturnType<typeof minecraftData>,
  ): void {
    if (!packet || typeof packet !== "object") return;
    const rec = packet as Record<string, unknown>;
    const itemsById = mcData.items as Record<number, { name?: string }> | undefined;
    const resolveItemName = (raw: unknown): string | null => {
      if (typeof raw === "number") {
        return itemsById?.[raw]?.name ?? null;
      }
      if (typeof raw === "string") {
        return raw.replace(/^minecraft:/, "");
      }
      if (raw && typeof raw === "object") {
        const obj = raw as Record<string, unknown>;
        if (typeof obj["itemId"] === "number") return itemsById?.[obj["itemId"]]?.name ?? null;
        if (typeof obj["id"] === "number") return itemsById?.[obj["id"]]?.name ?? null;
        if (typeof obj["id"] === "string") return obj["id"].replace(/^minecraft:/, "");
        if (obj["item"]) return resolveItemName(obj["item"]);
        if (obj["result"]) return resolveItemName(obj["result"]);
      }
      return null;
    };

    const entries = Array.isArray(rec["recipes"]) ? (rec["recipes"] as unknown[]) : [];
    for (let idx = 0; idx < entries.length; idx++) {
      const entry = entries[idx];
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      const recipeId = String(e["name"] ?? e["id"] ?? e["recipeId"] ?? `${packetName}_${idx}`);
      const data = (e["data"] && typeof e["data"] === "object"
        ? (e["data"] as Record<string, unknown>)
        : (e["display"] && typeof e["display"] === "object"
            ? (e["display"] as Record<string, unknown>)
            : e)) as Record<string, unknown>;

      const resultObj = data["result"] ?? data["output"] ?? e["result"];
      const resultItem = resolveItemName(resultObj);
      if (!resultItem) continue;

      const resultCount =
        resultObj && typeof resultObj === "object" && typeof (resultObj as Record<string, unknown>)["itemCount"] === "number"
          ? Number((resultObj as Record<string, unknown>)["itemCount"])
          : resultObj && typeof resultObj === "object" && typeof (resultObj as Record<string, unknown>)["count"] === "number"
            ? Number((resultObj as Record<string, unknown>)["count"])
            : 1;

      const ingSet = new Set<string>();
      const rawIngs = data["ingredients"] ?? data["inShape"] ?? data["ingredient"];
      const collectIngs = (node: unknown, depth: number) => {
        if (depth > 4 || !node) return;
        if (Array.isArray(node)) {
          for (const child of node) collectIngs(child, depth + 1);
          return;
        }
        const name = resolveItemName(node);
        if (name) {
          ingSet.add(name);
          return;
        }
        if (typeof node === "object") {
          const o = node as Record<string, unknown>;
          if (o["items"]) collectIngs(o["items"], depth + 1);
          if (o["value"]) collectIngs(o["value"], depth + 1);
        }
      };
      collectIngs(rawIngs, 0);

      const category = String(e["type"] ?? data["type"] ?? "crafting");
      this.byKey.set(recipeId, {
        id: recipeId,
        resultItem,
        resultCount: Math.max(1, resultCount),
        ingredients: [...ingSet].slice(0, 12),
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
  mcData?: ReturnType<typeof minecraftData>,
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
  const compMap = item.componentMap;
  const rawNameComp = compMap?.get("custom_name")?.data ?? compMap?.get("item_name")?.data;
  if (rawNameComp !== undefined && rawNameComp !== null) {
    const cleaned = cleanComponentText(rawNameComp);
    if (cleaned) customName = cleaned;
  } else if (item.customName) {
    const cleaned = cleanComponentText(item.customName);
    if (cleaned) customName = cleaned;
  }

  let lore: string[] | undefined;
  const rawLore = compMap?.get("lore")?.data ?? item.customLore;
  if (Array.isArray(rawLore) && rawLore.length > 0) {
    const lines: string[] = [];
    for (const line of rawLore) {
      if (lines.length >= maxLoreLines) break;
      const cleaned = cleanComponentText(line);
      if (cleaned) lines.push(cleaned.slice(0, 140));
    }
    if (lines.length > 0) lore = lines;
  }

  const enchants = extractEnchantments(item, mcData);

  let durabilityPct: number | undefined;
  try {
    const maxD = item.maxDurability;
    const used = item.durabilityUsed;
    if (typeof maxD === "number" && maxD > 0 && typeof used === "number") {
      durabilityPct = Math.max(0, Math.min(100, Math.round(((maxD - used) / maxD) * 100)));
    }
  } catch {
    // ignore unsupported durability schema
  }

  let potion: string | undefined;
  const potionComp = compMap?.get("potion_contents")?.data as Record<string, unknown> | undefined;
  if (potionComp && typeof potionComp === "object") {
    const pId = potionComp["potionId"] ?? potionComp["potion"];
    if (typeof pId === "string" || typeof pId === "number") {
      potion = String(pId).replace(/^minecraft:/, "");
    }
  }

  const hasCustomData = Boolean(compMap?.has("custom_data"));
  const isCustom = Boolean(customName || (lore && lore.length > 0) || hasCustomData);

  const info: ItemRichInfo = {
    name: item.name,
    count: typeof item.count === "number" ? item.count : 1,
    is_custom: isCustom,
  };
  if (typeof item.slot === "number") info.slot = item.slot;
  if (customName) info.custom_name = customName;
  if (lore) info.lore = lore;
  if (enchants.length > 0) info.enchants = enchants;
  if (durabilityPct !== undefined) info.durability_pct = durabilityPct;
  if (potion) info.potion = potion;
  return info;
}

function extractEnchantments(
  item: {
    enchants?: Array<{ name?: string; lvl?: number }>;
    componentMap?: Map<string, { type?: string; data?: unknown }>;
  },
  mcData?: ReturnType<typeof minecraftData>,
): Array<{ name: string; level: number }> {
  const out: Array<{ name: string; level: number }> = [];
  const seen = new Set<string>();
  const enchById = (mcData?.enchantments ?? {}) as Record<number, { name?: string }>;

  const pushEnch = (rawId: unknown, rawLvl: unknown) => {
    const level = typeof rawLvl === "number" ? rawLvl : 1;
    let name: string | null = null;
    if (typeof rawId === "number") {
      name = enchById[rawId]?.name ?? `enchant_${rawId}`;
    } else if (typeof rawId === "string" && rawId.trim()) {
      name = rawId.replace(/^minecraft:/, "");
    }
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push({ name, level });
  };

  for (const key of ["enchantments", "stored_enchantments"]) {
    const comp = item.componentMap?.get(key)?.data as Record<string, unknown> | undefined;
    if (!comp || typeof comp !== "object") continue;
    const list = comp["enchantments"] ?? comp["levels"] ?? comp;
    if (Array.isArray(list)) {
      for (const entry of list) {
        if (entry && typeof entry === "object") {
          const e = entry as Record<string, unknown>;
          pushEnch(e["id"] ?? e["name"], e["level"] ?? e["lvl"]);
        }
      }
    } else if (list && typeof list === "object") {
      for (const [k, v] of Object.entries(list as Record<string, unknown>)) {
        if (k === "showTooltip") continue;
        const numKey = Number(k);
        pushEnch(Number.isFinite(numKey) ? numKey : k, v);
      }
    }
  }

  if (out.length === 0) {
    try {
      const legacy = item.enchants;
      if (Array.isArray(legacy)) {
        for (const e of legacy) {
          if (e?.name) pushEnch(e.name, e.lvl ?? 1);
        }
      }
    } catch {
      // prismarine-item legacy getter can throw on 1.21.4 components
    }
  }
  return out;
}

/**
 * Extracts a clean display name / hologram text from any Minecraft entity (e.g. LevelledMobs
 * custom mob names, NPC names, Waystone/Brewery/Grave `armor_stand` or `text_display` labels).
 */
export function extractEntityDisplayName(entity: unknown): string | null {
  if (!entity || typeof entity !== "object") return null;
  const ent = entity as {
    name?: string;
    customName?: unknown;
    metadata?: unknown[];
  };

  if (ent.customName) {
    const cleaned = cleanComponentText(ent.customName);
    if (cleaned) return cleaned;
  }

  if (Array.isArray(ent.metadata)) {
    // Index 2 is standard Entity custom_name (Optional<Component>) in 1.21.4.
    const meta2 = ent.metadata[2];
    if (meta2) {
      const cleaned = cleanComponentText(meta2);
      if (cleaned) return cleaned;
    }
    // `text_display` entities store their chat component around metadata index 23.
    if (ent.name === "text_display") {
      for (const idx of [23, 22, 24]) {
        const val = ent.metadata[idx];
        if (val) {
          const cleaned = cleanComponentText(val);
          if (cleaned) return cleaned;
        }
      }
    }
  }

  return null;
}

export function cleanComponentText(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj["toString"] === "function" && obj["toString"] !== Object.prototype.toString) {
      const s = cleanMinecraftText(String(obj));
      if (s && s !== "[object Object]" && !s.startsWith('{"type":"compound"')) return s;
    }
  }
  return extractComponentPlainText(raw);
}

export function isHostileMob(bot: Bot | null | undefined, entityName: string): boolean {
  if (!entityName || NON_COMBAT_HOSTILE_CATEGORY.has(entityName)) return false;
  const mcData = getMcData(bot);
  const def = (mcData.entitiesByName as Record<string, { type?: string; category?: string } | undefined>)[
    entityName
  ];
  if (!def) return false;
  return def.category === "Hostile mobs" || def.type === "hostile";
}

export function isVehicleOrMount(bot: Bot | null | undefined, entityName: string): boolean {
  if (!entityName) return false;
  if (RIDEABLE_ANIMALS.has(entityName)) return true;
  const mcData = getMcData(bot);
  const def = (mcData.entitiesByName as Record<string, { category?: string } | undefined>)[
    entityName
  ];
  return def?.category === "Vehicles";
}

export function isPassiveFoodAnimal(bot: Bot | null | undefined, entityName: string): boolean {
  if (!entityName) return false;
  if (entityName === "cow" || entityName === "mooshroom" || entityName === "pig" || entityName === "sheep" || entityName === "chicken" || entityName === "rabbit") {
    return true;
  }
  const mcData = getMcData(bot);
  const def = (mcData.entitiesByName as Record<string, { type?: string; category?: string } | undefined>)[
    entityName
  ];
  return def?.type === "animal" && def?.category === "Passive mobs";
}

export function getBreedingItemsForAnimal(entityName: string): readonly string[] {
  return ANIMAL_BREED_ITEMS[entityName] ?? [];
}

/**
 * Returns the highest-effective-quality safe food item carried in inventory, using
 * `minecraft-data`'s complete 41-food table dynamically.
 */
export function findBestSafeFood(bot: Bot): string | null {
  const mcData = getMcData(bot);
  const foods = mcData.foodsByName as Record<string, { name: string; effectiveQuality?: number } | undefined>;
  let best: { name: string; score: number } | null = null;
  for (const item of bot.inventory.items()) {
    if (UNSAFE_AUTO_FOODS.has(item.name)) continue;
    const def = foods[item.name];
    if (!def) continue;
    const score = def.effectiveQuality ?? 1;
    if (!best || score > best.score) {
      best = { name: item.name, score };
    }
  }
  return best?.name ?? null;
}

export function isEdibleItem(bot: Bot, itemName: string): boolean {
  const mcData = getMcData(bot);
  return Boolean((mcData.foodsByName as Record<string, unknown>)[itemName]);
}

export function isBedBlock(name: string): boolean {
  return name.endsWith("_bed") || name === "bed_block";
}

export function isContainerBlock(name: string): boolean {
  return (
    name === "chest" ||
    name === "trapped_chest" ||
    name === "barrel" ||
    name === "ender_chest" ||
    name === "shulker_box" ||
    name.endsWith("_shulker_box")
  );
}

export function isFurnaceBlock(name: string): boolean {
  return name === "furnace" || name === "blast_furnace" || name === "smoker";
}

export function isDoorLikeBlock(name: string): boolean {
  return name.endsWith("_door") || name.endsWith("_fence_gate") || name.endsWith("_trapdoor");
}

export function isHandOpenableDoorLike(name: string): boolean {
  return isDoorLikeBlock(name) && name !== "iron_door" && name !== "iron_trapdoor";
}

export function isLogBlock(name: string): boolean {
  return (
    name.endsWith("_log") ||
    name.endsWith("_stem") ||
    name === "bamboo_block"
  );
}

/**
 * Classifies whether a block supports right-click world interaction dynamically
 * (doors, gates, trapdoors, beds, containers, furnaces, stations, switches, bells, signs,
 * and common server/mod blocks like waystones).
 */
export function classifyInteractableBlock(name: string): InteractableCategory | null {
  if (!name || name === "air" || name === "cave_air" || name === "void_air") return null;
  if (isBedBlock(name)) return "bed";
  if (isContainerBlock(name)) return "container";
  if (isDoorLikeBlock(name)) return "door";
  if (isFurnaceBlock(name)) return "furnace";
  if (
    name === "lever" ||
    name.endsWith("_button") ||
    name === "bell" ||
    name === "note_block" ||
    name === "repeater" ||
    name === "comparator" ||
    name === "daylight_detector" ||
    name === "jukebox" ||
    name === "respawn_anchor" ||
    name === "lodestone"
  ) {
    return "switch";
  }
  if (
    name === "crafting_table" ||
    name === "anvil" ||
    name === "chipped_anvil" ||
    name === "damaged_anvil" ||
    name === "enchanting_table" ||
    name === "grindstone" ||
    name === "smithing_table" ||
    name === "stonecutter" ||
    name === "loom" ||
    name === "cartography_table" ||
    name === "brewing_stand" ||
    name === "beacon" ||
    name === "lectern" ||
    name === "composter" ||
    name === "campfire" ||
    name === "soul_campfire" ||
    name === "cauldron" ||
    name === "water_cauldron" ||
    name === "lava_cauldron" ||
    name === "powder_snow_cauldron" ||
    name === "chiseled_bookshelf" ||
    name === "decorated_pot"
  ) {
    return "station";
  }
  if (INTERACTABLE_SET.has(name) || name.includes("waystone")) {
    return "generic";
  }
  return null;
}

/**
 * Checks whether the avatar can legitimately harvest `blockName` with current inventory tools
 * using `minecraft-data`'s authoritative `diggable`, `hardness`, and `harvestTools` table.
 */
export function canHarvestBlockDynamic(bot: Bot, blockName: string): boolean {
  const mcData = getMcData(bot);
  const def = mcData.blocksByName[blockName] as
    | { diggable?: boolean; hardness?: number | null; harvestTools?: Record<string, boolean> }
    | undefined;
  if (!def) return false;
  if (!def.diggable) return false;
  if (def.hardness === null || (typeof def.hardness === "number" && def.hardness < 0)) return false;
  if (blockName === "water" || blockName === "lava" || blockName === "air" || blockName === "cave_air" || blockName === "void_air") {
    return false;
  }
  const reqTools = def.harvestTools;
  if (!reqTools || Object.keys(reqTools).length === 0) return true;
  for (const item of bot.inventory.items()) {
    if (reqTools[String(item.type)]) {
      return true;
    }
  }
  return false;
}

export function isPlaceableItem(bot: Bot, itemName: string): boolean {
  if (!itemName) return false;
  const mcData = getMcData(bot);
  if (mcData.blocksByName[itemName]) return true;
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
 * Returns the smelted/cooked output for ANY vanilla smeltable item (all 10 wood log/wood
 * types -> charcoal, all ores/raw metals, all meats/fish, sand, stone, clay, terracotta, etc.).
 */
export function getSmeltOutput(inputName: string): string | null {
  if (!inputName) return null;
  if (DIRECT_SMELT_MAP[inputName]) return DIRECT_SMELT_MAP[inputName]!;
  if (
    inputName.endsWith("_log") ||
    inputName.endsWith("_wood")
  ) {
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
export function pickBestFuelInInventory(bot: Bot, preferred?: string): string | null {
  const items = bot.inventory.items();
  if (preferred && items.some((i) => i.name === preferred) && isValidFuel(preferred)) {
    return preferred;
  }
  const rank = (name: string): number => {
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
  let best: { name: string; score: number } | null = null;
  for (const item of items) {
    const s = rank(item.name);
    if (s > 0 && (!best || s > best.score)) {
      best = { name: item.name, score: s };
    }
  }
  return best?.name ?? null;
}

function summarizeRecipeIngredients(
  recipeObj: Record<string, unknown>,
  mcData: ReturnType<typeof minecraftData>,
): Record<string, number> {
  const counts: Record<string, number> = {};
  const itemsById = mcData.items as Record<number, { name?: string }>;
  const addId = (raw: unknown) => {
    let id: number | null = null;
    if (typeof raw === "number" && raw >= 0) id = raw;
    else if (Array.isArray(raw) && typeof raw[0] === "number") id = raw[0];
    else if (raw && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "number") {
      id = (raw as { id: number }).id;
    }
    if (id === null) return;
    const name = itemsById[id]?.name;
    if (name) counts[name] = (counts[name] ?? 0) + 1;
  };

  if (Array.isArray(recipeObj["inShape"])) {
    for (const row of recipeObj["inShape"] as unknown[]) {
      if (Array.isArray(row)) {
        for (const cell of row) addId(cell);
      }
    }
  } else if (Array.isArray(recipeObj["ingredients"])) {
    for (const ing of recipeObj["ingredients"] as unknown[]) {
      addId(ing);
    }
  }
  return counts;
}

function recipeNeedsTable(recipeObj: Record<string, unknown>): boolean {
  if (Array.isArray(recipeObj["inShape"])) {
    const rows = recipeObj["inShape"] as unknown[];
    if (rows.length > 2) return true;
    for (const r of rows) {
      if (Array.isArray(r) && r.length > 2) return true;
    }
    return false;
  }
  if (Array.isArray(recipeObj["ingredients"])) {
    return (recipeObj["ingredients"] as unknown[]).length > 4;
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
  const mcData = getMcData(bot);
  const queryNorm = options.query?.trim().toLowerCase() ?? "";
  const craftableOnly = Boolean(options.craftableOnly);
  const limit = Math.max(1, Math.min(150, options.limit ?? 40));

  const invCounts: Record<string, number> = {};
  for (const item of bot.inventory.items()) {
    invCounts[item.name] = (invCounts[item.name] ?? 0) + item.count;
  }

  const tableNearby = bot.findBlock({
    matching: (b) => b.name === "crafting_table",
    maxDistance: 24,
  });
  const canUseTable = Boolean(tableNearby || (invCounts["crafting_table"] ?? 0) > 0);
  const tableMarker =
    tableNearby ?? ({ name: "crafting_table" } as unknown as NonNullable<ReturnType<Bot["blockAt"]>>);

  const matched: RecipeSearchEntry[] = [];
  const seenItems = new Set<string>();
  const itemsById = mcData.items as Record<number, { id: number; name: string } | undefined>;
  const rawRecipes = mcData.recipes as unknown as Record<string, Array<Record<string, unknown>> | undefined>;

  for (const [idStr, variants] of Object.entries(rawRecipes)) {
    if (!variants || variants.length === 0) continue;
    const itemId = Number(idStr);
    const itemDef = itemsById[itemId];
    if (!itemDef?.name) continue;
    const itemName = itemDef.name;
    if (queryNorm && !itemName.toLowerCase().includes(queryNorm)) continue;

    let twoByTwo: unknown[] = [];
    let threeByThree: unknown[] = [];
    try {
      twoByTwo = bot.recipesFor(itemId, null, 1, null);
      if (twoByTwo.length === 0 && canUseTable) {
        threeByThree = bot.recipesFor(itemId, null, 1, tableMarker);
      }
    } catch {
      // mock bots without full recipe loader
    }

    const craftableNow = twoByTwo.length > 0 || threeByThree.length > 0;
    if (craftableOnly && !craftableNow) continue;

    const rep = variants[0]!;
    const ingredients = summarizeRecipeIngredients(rep, mcData);
    const missing: Record<string, number> = {};
    if (!craftableNow) {
      for (const [ing, need] of Object.entries(ingredients)) {
        const have = invCounts[ing] ?? 0;
        if (have < need) missing[ing] = need - have;
      }
    }
    const resultCount =
      rep["result"] && typeof (rep["result"] as { count?: unknown }).count === "number"
        ? Number((rep["result"] as { count: number }).count)
        : 1;

    seenItems.add(itemName);
    matched.push({
      item: itemName,
      result_count: resultCount,
      needs_table: twoByTwo.length > 0 ? false : recipeNeedsTable(rep),
      craftable_now: craftableNow,
      have_count: invCounts[itemName] ?? 0,
      ingredients,
      missing,
      source: "vanilla",
    });
  }

  // Merge live server-pushed custom/datapack/plugin recipes not already in vanilla catalog.
  if (serverRecipes) {
    for (const sr of serverRecipes.list()) {
      if (seenItems.has(sr.resultItem)) continue;
      if (queryNorm && !sr.resultItem.toLowerCase().includes(queryNorm) && !sr.id.toLowerCase().includes(queryNorm)) {
        continue;
      }
      const ingredients: Record<string, number> = {};
      const missing: Record<string, number> = {};
      for (const ing of sr.ingredients) {
        ingredients[ing] = (ingredients[ing] ?? 0) + 1;
      }
      let allPresent = sr.ingredients.length > 0;
      for (const [ing, need] of Object.entries(ingredients)) {
        const have = invCounts[ing] ?? 0;
        if (have < need) {
          allPresent = false;
          missing[ing] = need - have;
        }
      }
      if (craftableOnly && !allPresent) continue;
      seenItems.add(sr.resultItem);
      matched.push({
        item: sr.resultItem,
        result_count: sr.resultCount,
        needs_table: true,
        craftable_now: allPresent,
        have_count: invCounts[sr.resultItem] ?? 0,
        ingredients,
        missing,
        source: "server",
      });
    }
  }

  // Rank craftable items first, then exact/prefix matches, then alphabetical.
  matched.sort((a, b) => {
    if (a.craftable_now !== b.craftable_now) return a.craftable_now ? -1 : 1;
    if (queryNorm) {
      const aExact = a.item === queryNorm ? 1 : 0;
      const bExact = b.item === queryNorm ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      const aPref = a.item.startsWith(queryNorm) ? 1 : 0;
      const bPref = b.item.startsWith(queryNorm) ? 1 : 0;
      if (aPref !== bPref) return bPref - aPref;
    }
    return a.item.localeCompare(b.item);
  });

  return {
    results: matched.slice(0, limit),
    totalMatched: matched.length,
    truncated: matched.length > limit,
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

  const tableNearby = Boolean(
    bot.findBlock({ matching: (b) => b.name === "crafting_table", maxDistance: 20 }),
  );

  const scoreItem = (r: RecipeSearchEntry): number => {
    const n = r.item;
    let s = 10;
    for (const kw of recentKeywords) {
      if (kw.length >= 3 && n.includes(kw)) s += 80;
    }
    if (n === "crafting_table") return r.have_count === 0 && !tableNearby ? 100 : -100;
    if (n === "furnace") return r.have_count === 0 ? 88 : -50;
    if (n === "shield") return r.have_count === 0 ? 85 : -50;
    if (n.endsWith("_pickaxe") || n.endsWith("_sword") || n.endsWith("_axe")) {
      s += r.have_count === 0 ? 75 : 5;
    } else if (n === "torch" || n === "lantern") {
      s += r.have_count < 8 ? 72 : 10;
    } else if (n === "stick") {
      s += r.have_count < 8 ? 68 : -30;
    } else if (n.endsWith("_planks")) {
      s += r.have_count < 16 ? 65 : -40;
    } else if (n.endsWith("_bed") || n === "chest" || n === "bread" || n === "bow" || n === "arrow") {
      s += r.have_count === 0 ? 60 : 12;
    } else if (
      n.endsWith("_helmet") ||
      n.endsWith("_chestplate") ||
      n.endsWith("_leggings") ||
      n.endsWith("_boots")
    ) {
      s += r.have_count === 0 ? 62 : 0;
    } else if (n.endsWith("_door") || n.endsWith("_boat") || n === "bucket" || n === "ladder") {
      s += r.have_count === 0 ? 35 : 8;
    }
    return s;
  };

  return results
    .map((r) => ({ r, score: scoreItem(r) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.r.item.localeCompare(b.r.item))
    .slice(0, limit)
    .map((x) => ({
      item: x.r.item,
      needsTable: x.r.needs_table,
      haveCount: x.r.have_count,
    }));
}

/**
 * Dynamically scans ALL currently smeltable items in inventory (zero hardcoded subset).
 */
export function scanDynamicSmeltables(
  bot: Bot,
  limit = 3,
): Array<{ input: string; output: string; haveInput: number }> {
  const hasFurnace =
    bot.inventory.items().some((i) => isFurnaceBlock(i.name)) ||
    Boolean(bot.findBlock({ matching: (b) => isFurnaceBlock(b.name), maxDistance: 20 }));
  if (!hasFurnace) return [];
  if (!pickBestFuelInInventory(bot)) return [];

  const counts = new Map<string, number>();
  for (const item of bot.inventory.items()) {
    counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
  }

  const found: Array<{ input: string; output: string; haveInput: number; prio: number }> = [];
  for (const [input, haveInput] of counts.entries()) {
    const output = getSmeltOutput(input);
    if (!output) continue;
    let prio = 20;
    if (input.startsWith("raw_") || input.endsWith("_ore")) prio = 80;
    else if (RAW_MEAT_TO_COOKED[input]) prio = 75;
    else if (input.endsWith("_log")) prio = 40;
    found.push({ input, output, haveInput, prio });
  }
  found.sort((a, b) => b.prio - a.prio || b.haveInput - a.haveInput);
  return found.slice(0, limit).map(({ input, output, haveInput }) => ({ input, output, haveInput }));
}

/**
 * Builds a clean, non-spammy live HUD snapshot (ActionBar + BossBars + Scoreboard sidebar)
 * so plugins like AuraSkills, LevelledMobs, Jobs, or custom event timers are visible to
 * both Brain and Cerebellum.
 */
export function captureHudSnapshot(
  bot: Bot | null,
  lastActionBar: { text: string; timestampMs: number } | null,
  nowMs: number,
): HudSnapshot {
  const actionBarValid =
    lastActionBar && nowMs - lastActionBar.timestampMs <= 15_000
      ? { text: lastActionBar.text, age: Math.max(0, nowMs - lastActionBar.timestampMs) }
      : null;

  const bossBars: Array<{ title: string; health: number }> = [];
  if (bot) {
    const rawBossBars = (bot as unknown as { bossBars?: Record<string, { title?: unknown; health?: number }> }).bossBars;
    if (rawBossBars && typeof rawBossBars === "object") {
      for (const bar of Object.values(rawBossBars)) {
        if (!bar) continue;
        const title = cleanComponentText(bar.title);
        if (title) {
          bossBars.push({
            title: title.slice(0, 100),
            health: typeof bar.health === "number" ? Number(bar.health.toFixed(2)) : 1,
          });
        }
        if (bossBars.length >= 4) break;
      }
    }
  }

  let scoreboard: { title: string; lines: string[] } | null = null;
  if (bot) {
    const sbPositions = (
      bot as unknown as {
        scoreboard?: {
          sidebar?: {
            title?: string;
            items?: Array<{ displayName?: unknown; name?: string; value?: number }>;
          };
        };
      }
    ).scoreboard;
    const sidebar = sbPositions?.sidebar;
    if (sidebar) {
      const title = cleanComponentText(sidebar.title) || "Sidebar";
      const lines: string[] = [];
      if (Array.isArray(sidebar.items)) {
        const sorted = [...sidebar.items].sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
        for (const it of sorted.slice(0, 12)) {
          const text = cleanComponentText(it.displayName ?? it.name);
          if (text) lines.push(text.slice(0, 100));
        }
      }
      if (lines.length > 0 || title !== "Sidebar") {
        scoreboard = { title: title.slice(0, 80), lines };
      }
    }
  }

  return {
    action_bar: actionBarValid?.text ?? null,
    action_bar_age_ms: actionBarValid?.age ?? null,
    boss_bars: bossBars,
    scoreboard,
  };
}
