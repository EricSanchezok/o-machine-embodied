/**
 * `knowledge/economy.ts` — Static Java 1.21.4 villager professions & job-sites (all 15 +
 * wandering_trader), 42-enchantment compatibility & repair matrix, complete 1.21.4 brewing DAG
 * (including Trial Chambers potions & fermented spider eye inversions), beacon pyramid rules,
 * smithing upgrades/trims, and enchanting-table 5x5x2 bookshelf ring geometry.
 *
 * Boundary: pure static game rules only (`knowledge/registry.ts`, `knowledge/agriculture.ts`).
 * Zero live world queries (`bot.blockAt`, `bot.entities`, etc.).
 */

import {
  VILLAGER_BIOME_TYPE_NAMES,
  VILLAGER_CAREER_LEVEL_NAMES,
  VILLAGER_PROFESSION_NAMES,
} from "./agriculture.js";
import type { MinecraftRegistry } from "./registry.js";

export { VILLAGER_BIOME_TYPE_NAMES, VILLAGER_CAREER_LEVEL_NAMES, VILLAGER_PROFESSION_NAMES };

export type VillagerProfessionName = (typeof VILLAGER_PROFESSION_NAMES)[number];

/** All 13 tradeable Java 1.21.4 villager professions mapped to their exact job-site block. */
export const PROFESSION_TO_WORKSTATION: Readonly<Record<string, string>> = {
  armorer: "blast_furnace",
  butcher: "smoker",
  cartographer: "cartography_table",
  cleric: "brewing_stand",
  farmer: "composter",
  fisherman: "barrel",
  fletcher: "fletching_table",
  leatherworker: "cauldron",
  librarian: "lectern",
  mason: "stonecutter",
  shepherd: "loom",
  toolsmith: "smithing_table",
  weaponsmith: "grindstone",
};

export const WORKSTATION_TO_PROFESSION: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(PROFESSION_TO_WORKSTATION).map(([prof, block]) => [block, prof]),
);

export const NON_TRADEABLE_VILLAGER_PROFESSIONS = new Set<string>(["none", "nitwit"]);

export function isTradeableVillagerProfession(profession: string | undefined): boolean {
  if (!profession) return false;
  return Object.hasOwn(PROFESSION_TO_WORKSTATION, profession);
}

/**
 * Computes the true Java 1.21.4 villager net emerald/input1 price factoring `specialPrice`
 * (Hero of the Village / cured zombie villager / reputation) and `demand * priceMultiplier`.
 */
export function computeNetVillagerInputCount(offer: {
  baseCount: number;
  specialPrice?: number;
  demand?: number;
  priceMultiplier?: number;
}): number {
  const base = Math.max(1, Math.floor(offer.baseCount));
  const demandAdj = Math.floor(base * (offer.demand ?? 0) * (offer.priceMultiplier ?? 0));
  const net = base + (offer.specialPrice ?? 0) + demandAdj;
  return Math.max(1, Math.min(64, net));
}

// ---------------------------------------------------------------------------
// Java 1.21.4 Enchantment Compatibility, Curses, Repair Materials & Bookshelf Ring
// ---------------------------------------------------------------------------

export const CURSE_ENCHANTMENTS = new Set<string>(["binding_curse", "vanishing_curse"]);

/** Evaluates pairwise enchantment compatibility directly from `minecraft-data` 1.21.4 exclusions. */
export function areEnchantmentsCompatible(
  enchantA: string,
  enchantB: string,
  registry: MinecraftRegistry,
): boolean {
  const a = enchantA.replace(/^minecraft:/, "").toLowerCase();
  const b = enchantB.replace(/^minecraft:/, "").toLowerCase();
  if (a === b) return true;
  const defA = registry.enchantmentsByName?.[a] as { exclude?: string[] } | undefined;
  const defB = registry.enchantmentsByName?.[b] as { exclude?: string[] } | undefined;
  if (defA?.exclude?.includes(b)) return false;
  if (defB?.exclude?.includes(a)) return false;
  return true;
}

export function getEnchantmentMaxLevel(enchantName: string, registry: MinecraftRegistry): number {
  const clean = enchantName.replace(/^minecraft:/, "").toLowerCase();
  const def = registry.enchantmentsByName?.[clean] as { maxLevel?: number } | undefined;
  return def?.maxLevel ?? 1;
}

/** Lists all enchantment incompatibilities when combining `leftEnchants` with `rightEnchants`. */
export function findEnchantmentConflicts(
  leftEnchants: ReadonlyArray<{ name: string; level: number }>,
  rightEnchants: ReadonlyArray<{ name: string; level: number }>,
  registry: MinecraftRegistry,
): Array<{ left: string; right: string }> {
  const conflicts: Array<{ left: string; right: string }> = [];
  for (const l of leftEnchants) {
    for (const r of rightEnchants) {
      if (!areEnchantmentsCompatible(l.name, r.name, registry)) {
        conflicts.push({ left: l.name, right: r.name });
      }
    }
  }
  return conflicts;
}

/** Exact vanilla Java 1.21.4 anvil unit-repair materials for non-tiered gear. */
export const SPECIAL_ITEM_REPAIR_MATERIALS: Readonly<Record<string, readonly string[]>> = {
  elytra: ["phantom_membrane"],
  turtle_helmet: ["turtle_scute"],
  mace: ["breeze_rod"],
  wolf_armor: ["armadillo_scute"],
  shield: [
    "oak_planks",
    "spruce_planks",
    "birch_planks",
    "jungle_planks",
    "acacia_planks",
    "dark_oak_planks",
    "mangrove_planks",
    "cherry_planks",
    "bamboo_planks",
    "pale_oak_planks",
    "crimson_planks",
    "warped_planks",
  ],
};

/** Returns valid anvil repair material item names for any repairable Java 1.21.4 tool/armor. */
export function getRepairMaterialsForItem(itemName: string): readonly string[] {
  const clean = itemName.replace(/^minecraft:/, "").toLowerCase();
  if (SPECIAL_ITEM_REPAIR_MATERIALS[clean]) {
    return SPECIAL_ITEM_REPAIR_MATERIALS[clean]!;
  }
  if (clean.startsWith("netherite_")) return ["netherite_ingot"];
  if (clean.startsWith("diamond_")) return ["diamond"];
  if (clean.startsWith("iron_") || clean.startsWith("chainmail_")) return ["iron_ingot"];
  if (clean.startsWith("golden_")) return ["gold_ingot"];
  if (clean.startsWith("leather_")) return ["leather"];
  if (clean.startsWith("stone_")) return ["cobblestone", "cobbled_deepslate", "blackstone"];
  if (clean.startsWith("wooden_")) return SPECIAL_ITEM_REPAIR_MATERIALS["shield"]!;
  return [];
}

/**
 * Exact Java 1.21.4 Enchanting Table bookshelf check geometry:
 * 5x5 perimeter (`|dx|===2 || |dz|===2`) across `dy in [0, 1]`, each requiring its paired inner
 * air-ring cell `(dx/2, dy, dz/2)` (and `(dx/2, 0, dz/2)` for `dy=0..1`) to be completely air!
 */
export interface BookshelfCheckOffset {
  readonly shelf: readonly [number, number, number];
  readonly airCheck: readonly [number, number, number];
}

export const ENCHANTING_BOOKSHELF_OFFSETS: readonly BookshelfCheckOffset[] = (() => {
  const list: BookshelfCheckOffset[] = [];
  for (const dy of [0, 1]) {
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        if (Math.abs(dx) !== 2 && Math.abs(dz) !== 2) continue;
        // Exact Vanilla `EnchantingTableBlock.isValidBookShelf`: checks `pos.offset(dx/2, dy, dz/2)`
        // truncated toward zero (`Math.trunc(dx / 2)`, `Math.trunc(dz / 2)`).
        list.push({
          shelf: [dx, dy, dz],
          airCheck: [Math.trunc(dx / 2), dy, Math.trunc(dz / 2)],
        });
      }
    }
  }
  return list;
})();

/** Computes exact max enchanting table level (8..30) for `0..15` valid bookshelves. */
export function maxEnchantLevelForBookshelves(validBookshelves: number): number {
  const count = Math.max(0, Math.min(15, Math.floor(validBookshelves)));
  if (count === 0) return 8;
  return Math.min(30, 8 + Math.floor((count * 22) / 15));
}

// ---------------------------------------------------------------------------
// Complete Java 1.21.4 Brewing DAG (All Vanilla + 1.21 Trial Chambers Potions)
// ---------------------------------------------------------------------------

export type PotionContainerKind = "potion" | "splash_potion" | "lingering_potion";

interface BasePotionRecipe {
  readonly steps: readonly string[];
  readonly supportsLong: boolean;
  readonly supportsStrong: boolean;
}

/** Ordered base reagent chains starting from `water` bottle for every Java 1.21.4 potion effect. */
export const BREWING_BASE_RECIPES: Readonly<Record<string, BasePotionRecipe>> = {
  awkward: { steps: ["nether_wart"], supportsLong: false, supportsStrong: false },
  weakness: { steps: ["fermented_spider_eye"], supportsLong: true, supportsStrong: false },
  night_vision: { steps: ["nether_wart", "golden_carrot"], supportsLong: true, supportsStrong: false },
  invisibility: {
    steps: ["nether_wart", "golden_carrot", "fermented_spider_eye"],
    supportsLong: true,
    supportsStrong: false,
  },
  leaping: { steps: ["nether_wart", "rabbit_foot"], supportsLong: true, supportsStrong: true },
  fire_resistance: { steps: ["nether_wart", "magma_cream"], supportsLong: true, supportsStrong: false },
  swiftness: { steps: ["nether_wart", "sugar"], supportsLong: true, supportsStrong: true },
  slowness: {
    steps: ["nether_wart", "sugar", "fermented_spider_eye"],
    supportsLong: true,
    supportsStrong: true,
  },
  turtle_master: {
    steps: ["nether_wart", "turtle_helmet"],
    supportsLong: true,
    supportsStrong: true,
  },
  water_breathing: { steps: ["nether_wart", "pufferfish"], supportsLong: true, supportsStrong: false },
  healing: {
    steps: ["nether_wart", "glistering_melon_slice"],
    supportsLong: false,
    supportsStrong: true,
  },
  harming: {
    steps: ["nether_wart", "glistering_melon_slice", "fermented_spider_eye"],
    supportsLong: false,
    supportsStrong: true,
  },
  poison: { steps: ["nether_wart", "spider_eye"], supportsLong: true, supportsStrong: true },
  regeneration: { steps: ["nether_wart", "ghast_tear"], supportsLong: true, supportsStrong: true },
  strength: { steps: ["nether_wart", "blaze_powder"], supportsLong: true, supportsStrong: true },
  slow_falling: {
    steps: ["nether_wart", "phantom_membrane"],
    supportsLong: true,
    supportsStrong: false,
  },
  // Java 1.21 / 1.21.4 Trial Chambers potions
  wind_charged: { steps: ["nether_wart", "breeze_rod"], supportsLong: false, supportsStrong: false },
  weaving: { steps: ["nether_wart", "cobweb"], supportsLong: false, supportsStrong: false },
  oozing: { steps: ["nether_wart", "slime_block"], supportsLong: false, supportsStrong: false },
  infested: { steps: ["nether_wart", "stone"], supportsLong: false, supportsStrong: false },
};

const POTION_ALIASES: Readonly<Record<string, string>> = {
  instant_health: "healing",
  health: "healing",
  heal: "healing",
  instant_damage: "harming",
  damage: "harming",
  speed: "swiftness",
  jump_boost: "leaping",
  jump: "leaping",
  fire_res: "fire_resistance",
  water_breath: "water_breathing",
  invis: "invisibility",
  regen: "regeneration",
};

export interface BrewingPlan {
  readonly ok: boolean;
  readonly potionId: string;
  readonly containerKind: PotionContainerKind;
  readonly reagents: readonly string[];
  readonly error?: string;
}

/**
 * Pure DAG planner resolving any Java 1.21.4 target potion name + container form (`potion`,
 * `splash_potion`, `lingering_potion`) into its exact ordered brewing-stand reagent sequence.
 */
export function planBrewingSteps(
  rawTarget: string,
  requestedContainer?: PotionContainerKind,
): BrewingPlan {
  let clean = rawTarget.trim().toLowerCase().replace(/^minecraft:/, "").replace(/[\s-]+/g, "_");
  let container: PotionContainerKind = requestedContainer ?? "potion";

  if (clean.startsWith("lingering_potion_of_") || clean.startsWith("lingering_")) {
    container = "lingering_potion";
    clean = clean.replace(/^lingering_(?:potion_of_)?/, "");
  } else if (clean.startsWith("splash_potion_of_") || clean.startsWith("splash_")) {
    container = "splash_potion";
    clean = clean.replace(/^splash_(?:potion_of_)?/, "");
  } else if (clean.startsWith("potion_of_")) {
    clean = clean.replace(/^potion_of_/, "");
  }

  let modifier: "none" | "long" | "strong" = "none";
  if (clean.startsWith("long_")) {
    modifier = "long";
    clean = clean.slice("long_".length);
  } else if (clean.endsWith("_plus") || clean.endsWith("+")) {
    modifier = "long";
    clean = clean.replace(/(?:_plus|\+)$/, "");
  } else if (clean.startsWith("strong_")) {
    modifier = "strong";
    clean = clean.slice("strong_".length);
  } else if (clean.endsWith("_2") || clean.endsWith("_ii")) {
    modifier = "strong";
    clean = clean.replace(/_(?:2|ii)$/, "");
  }

  clean = POTION_ALIASES[clean] ?? clean;

  if (clean === "water" || clean === "water_bottle") {
    const reagents: string[] = [];
    if (container === "splash_potion") reagents.push("gunpowder");
    if (container === "lingering_potion") reagents.push("gunpowder", "dragon_breath");
    return { ok: true, potionId: "water", containerKind: container, reagents };
  }

  const base = BREWING_BASE_RECIPES[clean];
  if (!base) {
    return {
      ok: false,
      potionId: clean,
      containerKind: container,
      reagents: [],
      error: `Unknown Java 1.21.4 potion '${rawTarget}'. Valid base effects: ${Object.keys(BREWING_BASE_RECIPES).join(", ")}.`,
    };
  }
  if (modifier === "long" && !base.supportsLong) {
    return {
      ok: false,
      potionId: `long_${clean}`,
      containerKind: container,
      reagents: [],
      error: `Potion '${clean}' does not support extended (redstone / long_) duration in Minecraft 1.21.4.`,
    };
  }
  if (modifier === "strong" && !base.supportsStrong) {
    return {
      ok: false,
      potionId: `strong_${clean}`,
      containerKind: container,
      reagents: [],
      error: `Potion '${clean}' does not support upgraded (glowstone_dust / strong_) potency in Minecraft 1.21.4.`,
    };
  }

  const reagents = [...base.steps];
  if (modifier === "long") reagents.push("redstone");
  if (modifier === "strong") reagents.push("glowstone_dust");
  if (container === "splash_potion") reagents.push("gunpowder");
  if (container === "lingering_potion") reagents.push("gunpowder", "dragon_breath");

  const potionId = modifier === "none" ? clean : `${modifier}_${clean}`;
  return { ok: true, potionId, containerKind: container, reagents };
}

// ---------------------------------------------------------------------------
// Java 1.21.4 Beacon Pyramid & Smithing Upgrade / Armor Trim Rules
// ---------------------------------------------------------------------------

export const BEACON_BASE_BLOCKS = new Set<string>([
  "iron_block",
  "gold_block",
  "emerald_block",
  "diamond_block",
  "netherite_block",
]);

export const BEACON_PAYMENT_ITEMS = new Set<string>([
  "iron_ingot",
  "gold_ingot",
  "emerald",
  "diamond",
  "netherite_ingot",
]);

export interface BeaconEffectSpec {
  readonly name: string;
  /** Verified Java 1.21.4 0-indexed `effects` registry ID sent in `set_beacon_effect`. */
  readonly protocolId: number;
  readonly minTier: 1 | 2 | 3 | 4;
  readonly secondaryOnly?: boolean;
}

export const BEACON_EFFECTS: Readonly<Record<string, BeaconEffectSpec>> = {
  speed: { name: "speed", protocolId: 0, minTier: 1 },
  haste: { name: "haste", protocolId: 2, minTier: 1 },
  resistance: { name: "resistance", protocolId: 10, minTier: 2 },
  jump_boost: { name: "jump_boost", protocolId: 7, minTier: 2 },
  strength: { name: "strength", protocolId: 4, minTier: 3 },
  regeneration: { name: "regeneration", protocolId: 9, minTier: 4, secondaryOnly: true },
};

export function validateBeaconSelection(
  pyramidTier: number,
  primaryName: string,
  secondaryName?: string,
): { ok: boolean; primaryId?: number; secondaryId?: number; error?: string } {
  if (pyramidTier < 1) {
    return {
      ok: false,
      error: "Beacon has no valid 3x3 metal/gem pyramid underneath (tier 0).",
    };
  }
  const pSpec = BEACON_EFFECTS[primaryName.toLowerCase()];
  if (!pSpec || pSpec.secondaryOnly) {
    return {
      ok: false,
      error: `Invalid primary beacon effect '${primaryName}'. Valid primaries: speed, haste, resistance, jump_boost, strength.`,
    };
  }
  if (pyramidTier < pSpec.minTier) {
    return {
      ok: false,
      error: `Beacon effect '${pSpec.name}' requires pyramid tier ${pSpec.minTier} (current tier: ${pyramidTier}).`,
    };
  }
  let secondaryId: number | undefined;
  if (secondaryName) {
    const sKey = secondaryName.toLowerCase();
    if (pyramidTier < 4) {
      return {
        ok: false,
        error: `Secondary beacon power ('${sKey}') requires a full tier-4 pyramid (current tier: ${pyramidTier}).`,
      };
    }
    if (sKey === "regeneration") {
      secondaryId = BEACON_EFFECTS["regeneration"]!.protocolId;
    } else if (sKey === pSpec.name) {
      secondaryId = pSpec.protocolId;
    } else {
      return {
        ok: false,
        error: `Secondary beacon power must be 'regeneration' or repeat primary '${pSpec.name}' for Level II.`,
      };
    }
  }
  return { ok: true, primaryId: pSpec.protocolId, secondaryId };
}

/** Exact Java 1.21.4 diamond -> netherite Smithing Table upgrade outputs. */
export const SMITHING_NETHERITE_UPGRADES: Readonly<Record<string, string>> = {
  diamond_helmet: "netherite_helmet",
  diamond_chestplate: "netherite_chestplate",
  diamond_leggings: "netherite_leggings",
  diamond_boots: "netherite_boots",
  diamond_sword: "netherite_sword",
  diamond_pickaxe: "netherite_pickaxe",
  diamond_axe: "netherite_axe",
  diamond_shovel: "netherite_shovel",
  diamond_hoe: "netherite_hoe",
};

/** All 11 valid Java 1.21.4 Armor Trim materials (including 1.21.4 `resin_brick`). */
export const ARMOR_TRIM_MATERIALS = new Set<string>([
  "amethyst_shard",
  "copper_ingot",
  "diamond",
  "emerald",
  "gold_ingot",
  "iron_ingot",
  "lapis_lazuli",
  "netherite_ingot",
  "quartz",
  "redstone",
  "resin_brick",
]);

/**
 * Exact Java 1.21.4 `BuiltInRegistries.POTION` static protocol ID table (`0..45`).
 * Java 1.21.4 does NOT transmit `minecraft:potion` via `registry_data` packets, and
 * `minecraft-data` 1.21.4 ships no `potions.json`, so `items.ts` uses this table whenever
 * `serverRegistries?.potions` does not provide a custom server override.
 */
export const JAVA_1214_BUILTIN_POTION_IDS: readonly string[] = [
  "water",
  "mundane",
  "thick",
  "awkward",
  "night_vision",
  "long_night_vision",
  "invisibility",
  "long_invisibility",
  "leaping",
  "long_leaping",
  "strong_leaping",
  "fire_resistance",
  "long_fire_resistance",
  "swiftness",
  "long_swiftness",
  "strong_swiftness",
  "slowness",
  "long_slowness",
  "strong_slowness",
  "turtle_master",
  "long_turtle_master",
  "strong_turtle_master",
  "water_breathing",
  "long_water_breathing",
  "healing",
  "strong_healing",
  "harming",
  "strong_harming",
  "poison",
  "long_poison",
  "strong_poison",
  "regeneration",
  "long_regeneration",
  "strong_regeneration",
  "strength",
  "long_strength",
  "strong_strength",
  "weakness",
  "long_weakness",
  "luck",
  "slow_falling",
  "long_slow_falling",
  "wind_charged",
  "weaving",
  "oozing",
  "infested",
];
