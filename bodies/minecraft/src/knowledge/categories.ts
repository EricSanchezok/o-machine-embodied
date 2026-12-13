/**
 * `knowledge/categories.ts` — Mod-friendly 10-category semantic item classifier and bilingual
 * (English / Chinese) warehouse sign label parser.
 *
 * Boundary: 100% pure static knowledge. Zero live world queries or `bot` references.
 */

export type WarehouseCategoryId =
  | "ores"
  | "stone"
  | "wood"
  | "mobs"
  | "food"
  | "gear"
  | "redstone"
  | "nether_end"
  | "fluids"
  | "misc";

export interface WarehouseCategorySpec {
  id: WarehouseCategoryId;
  tag: string;
  title: string;
  zhTitle: string;
  keywords: readonly string[];
}

export const WAREHOUSE_CATEGORIES: readonly WarehouseCategorySpec[] = [
  {
    id: "ores",
    tag: "[ORES]",
    title: "Ores & Metals",
    zhTitle: "矿物金属",
    keywords: [
      "ores",
      "ore",
      "metal",
      "metals",
      "ingot",
      "ingots",
      "gem",
      "gems",
      "mineral",
      "minerals",
      "diamond",
      "iron",
      "gold",
      "copper",
      "coal",
      "矿",
      "矿物",
      "矿石",
      "金属",
      "锭",
      "宝石",
    ],
  },
  {
    id: "stone",
    tag: "[STONE]",
    title: "Stone & Building",
    zhTitle: "石材建筑",
    keywords: [
      "stone",
      "stones",
      "cobble",
      "cobblestone",
      "build",
      "building",
      "blocks",
      "brick",
      "bricks",
      "masonry",
      "glass",
      "concrete",
      "terracotta",
      "dirt",
      "sand",
      "石",
      "石材",
      "石头",
      "圆石",
      "建筑",
      "砖",
      "土",
      "沙",
    ],
  },
  {
    id: "wood",
    tag: "[WOOD]",
    title: "Wood & Plants",
    zhTitle: "木材植物",
    keywords: [
      "wood",
      "woods",
      "log",
      "logs",
      "plank",
      "planks",
      "timber",
      "tree",
      "plant",
      "plants",
      "nature",
      "flower",
      "sapling",
      "木",
      "木材",
      "木头",
      "原木",
      "木板",
      "植物",
      "树",
    ],
  },
  {
    id: "mobs",
    tag: "[MOBS]",
    title: "Mob Drops",
    zhTitle: "怪物掉落",
    keywords: [
      "mobs",
      "mob",
      "drops",
      "drop",
      "loot",
      "monster",
      "bone",
      "string",
      "leather",
      "wool",
      "gunpowder",
      "怪",
      "怪物",
      "掉落",
      "战利品",
      "生物",
      "素材",
    ],
  },
  {
    id: "food",
    tag: "[FOOD]",
    title: "Food & Crops",
    zhTitle: "食物农作",
    keywords: [
      "food",
      "foods",
      "farm",
      "farming",
      "crop",
      "crops",
      "seed",
      "seeds",
      "meat",
      "bread",
      "食",
      "食物",
      "食品",
      "农作",
      "农作物",
      "种子",
      "粮",
    ],
  },
  {
    id: "gear",
    tag: "[GEAR]",
    title: "Tools & Armor",
    zhTitle: "工具装备",
    keywords: [
      "gear",
      "tool",
      "tools",
      "armor",
      "armour",
      "weapon",
      "weapons",
      "combat",
      "equip",
      "equipment",
      "工具",
      "装备",
      "武器",
      "护甲",
      "防具",
      "战斗",
    ],
  },
  {
    id: "redstone",
    tag: "[TECH]",
    title: "Redstone & Tech",
    zhTitle: "红石机械",
    keywords: [
      "tech",
      "redstone",
      "machine",
      "machines",
      "mech",
      "mechanism",
      "rail",
      "rails",
      "piston",
      "hopper",
      "红石",
      "机械",
      "科技",
      "电路",
      "机关",
    ],
  },
  {
    id: "nether_end",
    tag: "[NETHER]",
    title: "Nether & End",
    zhTitle: "下界末地",
    keywords: [
      "nether",
      "end",
      "ender",
      "obsidian",
      "blaze",
      "quartz",
      "portal",
      "下界",
      "地狱",
      "末地",
    ],
  },
  {
    id: "fluids",
    tag: "[FLUID]",
    title: "Fluids & Brewing",
    zhTitle: "流体药水",
    keywords: [
      "fluid",
      "fluids",
      "liquid",
      "bucket",
      "buckets",
      "brew",
      "brewing",
      "potion",
      "potions",
      "enchant",
      "magic",
      "流体",
      "液体",
      "桶",
      "药水",
      "酿造",
      "附魔",
    ],
  },
  {
    id: "misc",
    tag: "[MISC]",
    title: "Misc & Overflow",
    zhTitle: "杂物其他",
    keywords: ["misc", "other", "general", "junk", "overflow", "stuff", "杂", "杂物", "其他", "综合"],
  },
];

const ORE_EXACT = new Set([
  "coal",
  "charcoal",
  "diamond",
  "emerald",
  "lapis_lazuli",
  "amethyst_shard",
  "amethyst_block",
  "quartz",
  "raw_iron",
  "raw_gold",
  "raw_copper",
  "raw_iron_block",
  "raw_gold_block",
  "raw_copper_block",
  "iron_block",
  "gold_block",
  "copper_block",
  "diamond_block",
  "emerald_block",
  "lapis_block",
  "coal_block",
  "netherite_scrap",
  "netherite_ingot",
  "netherite_block",
  "ancient_debris",
  "flint",
]);

const REDSTONE_EXACT = new Set([
  "redstone",
  "redstone_block",
  "redstone_torch",
  "redstone_lamp",
  "repeater",
  "comparator",
  "piston",
  "sticky_piston",
  "observer",
  "hopper",
  "dropper",
  "dispenser",
  "crafter",
  "lever",
  "target",
  "daylight_detector",
  "tripwire_hook",
  "note_block",
  "rail",
  "powered_rail",
  "detector_rail",
  "activator_rail",
  "minecart",
  "chest_minecart",
  "hopper_minecart",
  "furnace_minecart",
  "tnt_minecart",
  "tnt",
  "sculk_sensor",
  "calibrated_sculk_sensor",
]);

const NETHER_END_EXACT = new Set([
  "obsidian",
  "crying_obsidian",
  "netherrack",
  "nether_bricks",
  "red_nether_bricks",
  "soul_sand",
  "soul_soil",
  "basalt",
  "polished_basalt",
  "smooth_basalt",
  "blackstone",
  "gilded_blackstone",
  "glowstone",
  "glowstone_dust",
  "shroomlight",
  "magma_block",
  "blaze_rod",
  "blaze_powder",
  "ghast_tear",
  "magma_cream",
  "nether_wart",
  "nether_wart_block",
  "warped_wart_block",
  "ender_pearl",
  "ender_eye",
  "end_stone",
  "end_stone_bricks",
  "purpur_block",
  "purpur_pillar",
  "chorus_fruit",
  "popped_chorus_fruit",
  "shulker_shell",
  "dragon_breath",
  "end_rod",
  "end_crystal",
  "nether_star",
]);

const FLUID_BREW_EXACT = new Set([
  "bucket",
  "water_bucket",
  "lava_bucket",
  "powder_snow_bucket",
  "milk_bucket",
  "glass_bottle",
  "potion",
  "splash_potion",
  "lingering_potion",
  "honey_bottle",
  "experience_bottle",
  "enchanted_book",
  "brewing_stand",
  "cauldron",
  "fermented_spider_eye",
  "glistering_melon_slice",
  "golden_carrot",
  "rabbit_foot",
  "pufferfish",
  "turtle_helmet",
]);

const MOB_DROP_EXACT = new Set([
  "bone",
  "bone_meal",
  "bone_block",
  "string",
  "spider_eye",
  "gunpowder",
  "rotten_flesh",
  "slime_ball",
  "slime_block",
  "leather",
  "rabbit_hide",
  "feather",
  "ink_sac",
  "glow_ink_sac",
  "phantom_membrane",
  "prismarine_shard",
  "prismarine_crystals",
  "scute",
  "turtle_scute",
  "armadillo_scute",
  "nautilus_shell",
  "heart_of_the_sea",
  "breeze_rod",
  "wind_charge",
  "egg",
  "honeycomb",
  "honey_block",
  "cobweb",
]);

const FOOD_EXACT = new Set([
  "apple",
  "golden_apple",
  "enchanted_golden_apple",
  "bread",
  "wheat",
  "hay_block",
  "carrot",
  "potato",
  "baked_potato",
  "poisonous_potato",
  "beetroot",
  "melon_slice",
  "melon",
  "pumpkin",
  "pumpkin_pie",
  "cookie",
  "cake",
  "sweet_berries",
  "glow_berries",
  "sugar",
  "sugar_cane",
  "cocoa_beans",
  "mushroom_stew",
  "rabbit_stew",
  "beetroot_soup",
  "suspicious_stew",
  "dried_kelp",
  "dried_kelp_block",
  "kelp",
  "beef",
  "cooked_beef",
  "porkchop",
  "cooked_porkchop",
  "chicken",
  "cooked_chicken",
  "mutton",
  "cooked_mutton",
  "rabbit",
  "cooked_rabbit",
  "cod",
  "cooked_cod",
  "salmon",
  "cooked_salmon",
  "tropical_fish",
]);

const GEAR_EXACT = new Set([
  "bow",
  "crossbow",
  "arrow",
  "spectral_arrow",
  "tipped_arrow",
  "shield",
  "trident",
  "mace",
  "elytra",
  "totem_of_undying",
  "shears",
  "flint_and_steel",
  "fishing_rod",
  "brush",
  "spyglass",
  "compass",
  "recovery_compass",
  "clock",
  "lead",
  "name_tag",
  "saddle",
  "firework_rocket",
  "carrot_on_a_stick",
  "warped_fungus_on_a_stick",
]);

const STONE_EXACT = new Set([
  "stone",
  "cobblestone",
  "mossy_cobblestone",
  "smooth_stone",
  "deepslate",
  "cobbled_deepslate",
  "granite",
  "diorite",
  "andesite",
  "calcite",
  "tuff",
  "dripstone_block",
  "dirt",
  "coarse_dirt",
  "rooted_dirt",
  "grass_block",
  "podzol",
  "mycelium",
  "mud",
  "packed_mud",
  "mud_bricks",
  "clay",
  "clay_ball",
  "brick",
  "bricks",
  "sand",
  "red_sand",
  "sandstone",
  "red_sandstone",
  "gravel",
  "glass",
  "tinted_glass",
  "ice",
  "packed_ice",
  "blue_ice",
  "snow_block",
  "snowball",
  "quartz_block",
  "prismarine",
  "dark_prismarine",
  "sea_lantern",
]);

const WOOD_EXACT = new Set([
  "stick",
  "bamboo",
  "bamboo_block",
  "stripped_bamboo_block",
  "paper",
  "book",
  "bookshelf",
  "chiseled_bookshelf",
  "crafting_table",
  "chest",
  "trapped_chest",
  "barrel",
  "ladder",
  "scaffolding",
  "vine",
  "moss_block",
  "moss_carpet",
  "lily_pad",
  "cactus",
  "brown_mushroom",
  "red_mushroom",
  "dandelion",
  "poppy",
  "sunflower",
]);

/**
 * Classifies any vanilla or modded Minecraft item name into one of 10 warehouse categories
 * using exact sets + suffix/stem rules so unknown mod items sort cleanly without hardcoding.
 */
export function classifyItemCategory(rawItemName: string): WarehouseCategoryId {
  const name = rawItemName.trim().toLowerCase().replace(/^[a-z0-9_.-]+:/, "");
  if (!name) return "misc";

  // High-specificity functional groups first.
  if (FLUID_BREW_EXACT.has(name) || name.endsWith("_bucket") || name.endsWith("_potion")) {
    return "fluids";
  }
  if (
    GEAR_EXACT.has(name) ||
    name.endsWith("_pickaxe") ||
    name.endsWith("_axe") ||
    name.endsWith("_shovel") ||
    name.endsWith("_hoe") ||
    name.endsWith("_sword") ||
    name.endsWith("_helmet") ||
    name.endsWith("_chestplate") ||
    name.endsWith("_leggings") ||
    name.endsWith("_boots") ||
    name.endsWith("_horse_armor") ||
    name.endsWith("_smithing_template") ||
    name.endsWith("_boat") ||
    name.endsWith("_raft")
  ) {
    return "gear";
  }
  if (REDSTONE_EXACT.has(name) || name.endsWith("_rail") || name.endsWith("_minecart")) {
    return "redstone";
  }
  if (
    ORE_EXACT.has(name) ||
    name.endsWith("_ore") ||
    name.startsWith("raw_") ||
    name.endsWith("_ingot") ||
    name.endsWith("_nugget") ||
    name.endsWith("_gem") ||
    name.endsWith("_crystal") ||
    name.endsWith("_dust")
  ) {
    return "ores";
  }
  if (
    NETHER_END_EXACT.has(name) ||
    name.startsWith("nether_") ||
    name.startsWith("ender_") ||
    name.startsWith("end_stone") ||
    name.startsWith("purpur_") ||
    name.startsWith("blackstone") ||
    name.startsWith("polished_blackstone") ||
    name.startsWith("soul_") ||
    name.startsWith("crimson_") ||
    name.startsWith("warped_")
  ) {
    return "nether_end";
  }
  if (
    MOB_DROP_EXACT.has(name) ||
    name.endsWith("_wool") ||
    name.endsWith("_skull") ||
    name.endsWith("_head") ||
    name.endsWith("_spawn_egg")
  ) {
    return "mobs";
  }
  if (
    FOOD_EXACT.has(name) ||
    name.endsWith("_seeds") ||
    name.startsWith("cooked_") ||
    name.endsWith("_stew") ||
    name.endsWith("_soup") ||
    name.endsWith("_berries")
  ) {
    return "food";
  }
  if (
    WOOD_EXACT.has(name) ||
    name.endsWith("_log") ||
    name.endsWith("_wood") ||
    name.endsWith("_stem") ||
    name.endsWith("_hyphae") ||
    name.endsWith("_planks") ||
    name.endsWith("_sapling") ||
    name.endsWith("_leaves") ||
    name.endsWith("_sign") ||
    name.endsWith("_hanging_sign") ||
    name.endsWith("_fence") ||
    name.endsWith("_fence_gate") ||
    name.endsWith("_door") ||
    name.endsWith("_trapdoor") ||
    name.endsWith("_button") ||
    name.endsWith("_pressure_plate") ||
    name.endsWith("_flower") ||
    name.endsWith("_tulip")
  ) {
    return "wood";
  }
  if (
    STONE_EXACT.has(name) ||
    name.includes("stone") ||
    name.includes("deepslate") ||
    name.includes("brick") ||
    name.includes("terracotta") ||
    name.includes("concrete") ||
    name.includes("glass") ||
    name.includes("quartz") ||
    name.includes("granite") ||
    name.includes("diorite") ||
    name.includes("andesite") ||
    name.includes("tuff") ||
    name.includes("copper") ||
    name.includes("prismarine") ||
    name.endsWith("_slab") ||
    name.endsWith("_stairs") ||
    name.endsWith("_wall") ||
    name.endsWith("_pillar") ||
    name.endsWith("_tile") ||
    name.endsWith("_tiles")
  ) {
    return "stone";
  }
  return "misc";
}

export interface ParsedSignLabel {
  category: WarehouseCategoryId | null;
  explicitItems: string[];
  label: string;
}

/**
 * Parses physical sign lines (supporting bilingual EN/ZH tags such as `[ORES]\n矿物金属`,
 * `木头 原木`, or explicit item names like `diamond iron_ingot`) into a warehouse category and
 * optional explicit item list.
 */
export function parseSignWarehouseCategory(
  signLines: readonly string[],
  knownItemNames?: ReadonlySet<string>,
): ParsedSignLabel {
  const cleanedLines = signLines.map((l) => l.trim()).filter((l) => l.length > 0);
  const label = cleanedLines.join(" / ");
  if (cleanedLines.length === 0) {
    return { category: null, explicitItems: [], label: "" };
  }

  const fullLower = cleanedLines.join(" ").toLowerCase();
  const explicitItems: string[] = [];
  const seenItems = new Set<string>();

  // Extract explicit item tokens (e.g. `iron_ingot`, `oak_log`, `diamond`).
  const rawTokens = fullLower
    .replaceAll(/[[\]()【】,:;|/\\]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  for (const tok of rawTokens) {
    const norm = tok.replace(/^minecraft:/, "");
    if (knownItemNames?.has(norm) && !seenItems.has(norm)) {
      seenItems.add(norm);
      explicitItems.push(norm);
    }
  }

  // 1. Exact bracketed tag check (`[ORES]`, `[STONE]`, `[TECH]`, `[NETHER]`, etc.).
  for (const spec of WAREHOUSE_CATEGORIES) {
    if (fullLower.includes(spec.tag.toLowerCase())) {
      return { category: spec.id, explicitItems, label };
    }
  }

  // 2. Bilingual keyword matching (token match for ASCII words, substring match for CJK).
  const tokenSet = new Set(rawTokens);
  for (const spec of WAREHOUSE_CATEGORIES) {
    for (const kw of spec.keywords) {
      const isAscii = /^[a-z0-9_]+$/.test(kw);
      if (isAscii ? tokenSet.has(kw) : fullLower.includes(kw)) {
        return { category: spec.id, explicitItems, label };
      }
    }
  }

  // 3. If the sign only names concrete items (e.g. `oak_log birch_log`), derive category from them.
  if (explicitItems.length > 0) {
    return {
      category: classifyItemCategory(explicitItems[0]!),
      explicitItems,
      label,
    };
  }

  return { category: null, explicitItems, label };
}

/**
 * Decision 1A fallback: infers a warehouse category for an unlabeled player chest from the
 * majority semantic category of its observed contents.
 */
export function inferCategoryFromItems(items: Record<string, number>): WarehouseCategoryId | null {
  const counts = new Map<WarehouseCategoryId, number>();
  let total = 0;
  for (const [name, qty] of Object.entries(items)) {
    if (qty <= 0) continue;
    const cat = classifyItemCategory(name);
    counts.set(cat, (counts.get(cat) ?? 0) + qty);
    total += qty;
  }
  if (total === 0) return null;

  let bestCat: WarehouseCategoryId = "misc";
  let bestCount = -1;
  for (const [cat, count] of counts.entries()) {
    if (cat === "misc") continue;
    if (count > bestCount) {
      bestCat = cat;
      bestCount = count;
    }
  }
  if (bestCount > 0 && bestCount / total >= 0.4) {
    return bestCat;
  }
  return "misc";
}
