/**
 * `knowledge/agriculture.ts` — Static Java 1.21.4 agriculture, horticulture, beekeeping,
 * campfire cooking, composter, and 28-species animal husbandry/taming taxonomy.
 *
 * Boundary: static game knowledge only (`knowledge/registry.ts`). Zero live world queries.
 */

import type { MinecraftRegistry } from "./registry.js";

export type CropHarvestFamily =
  | "single_replant"
  | "stalk_preserve_base"
  | "stem_gourd"
  | "interact_harvest";

export interface CropSpec {
  readonly block: string;
  readonly family: CropHarvestFamily;
  /** Mature `age` value for age-based crops (or `null` when maturity uses a boolean or height). */
  readonly maxAge: number | null;
  /** Minimum `age` worth harvesting via right-click (e.g. `sweet_berry_bush` at age 2 or 3). */
  readonly minInteractAge?: number;
  /** Boolean block property that signals harvestability (e.g. `berries` on `cave_vines`). */
  readonly booleanReadyProp?: string;
  /** Required `half` state when harvesting 2-block crops (`pitcher_crop` lower half). */
  readonly requiredHalf?: "lower" | "upper";
  /** Anchor block preserved on stalk/vine crops (`bottom` for cane/bamboo/cactus/kelp/twisting, `top` for weeping). */
  readonly preserveAnchor?: "bottom" | "top";
  /** Seed/item name planted back onto soil or log face (`null` if self-regenerating or no replant). */
  readonly replantItem: string | null;
  /** Valid supporting block(s) for replanting (`farmland`, `soul_sand`, `jungle_log`, etc.). */
  readonly validSoils: readonly string[];
  /** Whether a Fortune tool increases drop yield (and breaks instant-break crops with 0 durability loss). */
  readonly benefitsFromFortune: boolean;
  /** Preferred non-Fortune tool family (`axe` for gourds/bamboo, `hoe` for leaves/sculk, etc.). */
  readonly preferredTool?: "axe" | "hoe" | "shears";
  /** For `cocoa`, replants onto a horizontal log side face instead of top of soil. */
  readonly sideAttachedSoil?: boolean;
}

export const CROP_SPECS: Readonly<Record<string, CropSpec>> = {
  // 1. Single-cell replant crops
  wheat: {
    block: "wheat",
    family: "single_replant",
    maxAge: 7,
    replantItem: "wheat_seeds",
    validSoils: ["farmland"],
    benefitsFromFortune: true,
  },
  carrots: {
    block: "carrots",
    family: "single_replant",
    maxAge: 7,
    replantItem: "carrot",
    validSoils: ["farmland"],
    benefitsFromFortune: true,
  },
  potatoes: {
    block: "potatoes",
    family: "single_replant",
    maxAge: 7,
    replantItem: "potato",
    validSoils: ["farmland"],
    benefitsFromFortune: true,
  },
  beetroots: {
    block: "beetroots",
    family: "single_replant",
    maxAge: 3,
    replantItem: "beetroot_seeds",
    validSoils: ["farmland"],
    benefitsFromFortune: true,
  },
  nether_wart: {
    block: "nether_wart",
    family: "single_replant",
    maxAge: 3,
    replantItem: "nether_wart",
    validSoils: ["soul_sand"],
    benefitsFromFortune: true,
  },
  torchflower_crop: {
    block: "torchflower_crop",
    family: "single_replant",
    maxAge: 1,
    replantItem: "torchflower_seeds",
    validSoils: ["farmland"],
    benefitsFromFortune: false,
  },
  torchflower: {
    block: "torchflower",
    family: "single_replant",
    maxAge: null,
    replantItem: "torchflower_seeds",
    validSoils: ["farmland"],
    benefitsFromFortune: false,
  },
  pitcher_crop: {
    block: "pitcher_crop",
    family: "single_replant",
    maxAge: 4,
    requiredHalf: "lower",
    replantItem: "pitcher_pod",
    validSoils: ["farmland"],
    benefitsFromFortune: false,
  },

  // 2. Bottom/top-preserving stalk & vine crops (NEVER break anchor block!)
  sugar_cane: {
    block: "sugar_cane",
    family: "stalk_preserve_base",
    maxAge: null,
    preserveAnchor: "bottom",
    replantItem: null,
    validSoils: ["grass_block", "dirt", "sand", "red_sand", "podzol", "coarse_dirt", "mud"],
    benefitsFromFortune: false,
  },
  cactus: {
    block: "cactus",
    family: "stalk_preserve_base",
    maxAge: null,
    preserveAnchor: "bottom",
    replantItem: null,
    validSoils: ["sand", "red_sand"],
    benefitsFromFortune: false,
  },
  bamboo: {
    block: "bamboo",
    family: "stalk_preserve_base",
    maxAge: null,
    preserveAnchor: "bottom",
    replantItem: null,
    validSoils: ["grass_block", "dirt", "podzol", "sand", "red_sand", "gravel", "mycelium", "mud"],
    benefitsFromFortune: false,
    preferredTool: "axe",
  },
  kelp: {
    block: "kelp",
    family: "stalk_preserve_base",
    maxAge: null,
    preserveAnchor: "bottom",
    replantItem: null,
    validSoils: ["sand", "gravel", "dirt", "stone", "clay"],
    benefitsFromFortune: false,
  },
  kelp_plant: {
    block: "kelp_plant",
    family: "stalk_preserve_base",
    maxAge: null,
    preserveAnchor: "bottom",
    replantItem: null,
    validSoils: ["sand", "gravel", "dirt", "stone", "clay"],
    benefitsFromFortune: false,
  },
  twisting_vines: {
    block: "twisting_vines",
    family: "stalk_preserve_base",
    maxAge: null,
    preserveAnchor: "bottom",
    replantItem: null,
    validSoils: ["warped_nylium", "netherrack", "soul_soil"],
    benefitsFromFortune: false,
  },
  weeping_vines: {
    block: "weeping_vines",
    family: "stalk_preserve_base",
    maxAge: null,
    preserveAnchor: "top",
    replantItem: null,
    validSoils: ["netherrack", "nether_wart_block"],
    benefitsFromFortune: false,
  },
  chorus_flower: {
    block: "chorus_flower",
    family: "stalk_preserve_base",
    maxAge: null,
    preserveAnchor: "bottom",
    replantItem: null,
    validSoils: ["end_stone", "chorus_plant"],
    benefitsFromFortune: false,
  },

  // 3. Stem-preserving gourd crops (NEVER break adjacent stems!)
  melon: {
    block: "melon",
    family: "stem_gourd",
    maxAge: null,
    replantItem: null,
    validSoils: ["grass_block", "dirt", "coarse_dirt", "podzol", "farmland", "mud"],
    benefitsFromFortune: true,
    preferredTool: "axe",
  },
  pumpkin: {
    block: "pumpkin",
    family: "stem_gourd",
    maxAge: null,
    replantItem: null,
    validSoils: ["grass_block", "dirt", "coarse_dirt", "podzol", "farmland", "mud"],
    benefitsFromFortune: false,
    preferredTool: "axe",
  },

  // 4. Right-click / side-attached harvestable crops
  sweet_berry_bush: {
    block: "sweet_berry_bush",
    family: "interact_harvest",
    maxAge: 3,
    minInteractAge: 2,
    replantItem: null,
    validSoils: ["grass_block", "dirt", "podzol", "coarse_dirt", "farmland"],
    benefitsFromFortune: false,
  },
  cave_vines: {
    block: "cave_vines",
    family: "interact_harvest",
    maxAge: null,
    booleanReadyProp: "berries",
    replantItem: null,
    validSoils: [],
    benefitsFromFortune: false,
  },
  cave_vines_plant: {
    block: "cave_vines_plant",
    family: "interact_harvest",
    maxAge: null,
    booleanReadyProp: "berries",
    replantItem: null,
    validSoils: [],
    benefitsFromFortune: false,
  },
  cocoa: {
    block: "cocoa",
    family: "single_replant",
    maxAge: 2,
    replantItem: "cocoa_beans",
    validSoils: ["jungle_log", "stripped_jungle_log", "jungle_wood", "stripped_jungle_wood"],
    benefitsFromFortune: false,
    sideAttachedSoil: true,
  },
};

export const PROTECTED_CROP_STEM_BLOCKS = new Set([
  "melon_stem",
  "attached_melon_stem",
  "pumpkin_stem",
  "attached_pumpkin_stem",
]);

/** Seed/crop item name -> target soil block(s) & planted block name for `farm(mode="plant")`. */
export const PLANTABLE_SEED_SPECS: Readonly<
  Record<string, { block: string; validSoils: readonly string[]; sideAttached?: boolean }>
> = {
  wheat_seeds: { block: "wheat", validSoils: ["farmland"] },
  carrot: { block: "carrots", validSoils: ["farmland"] },
  potato: { block: "potatoes", validSoils: ["farmland"] },
  beetroot_seeds: { block: "beetroots", validSoils: ["farmland"] },
  melon_seeds: { block: "melon_stem", validSoils: ["farmland"] },
  pumpkin_seeds: { block: "pumpkin_stem", validSoils: ["farmland"] },
  torchflower_seeds: { block: "torchflower_crop", validSoils: ["farmland"] },
  pitcher_pod: { block: "pitcher_crop", validSoils: ["farmland"] },
  nether_wart: { block: "nether_wart", validSoils: ["soul_sand"] },
  cocoa_beans: {
    block: "cocoa",
    validSoils: ["jungle_log", "stripped_jungle_log", "jungle_wood", "stripped_jungle_wood"],
    sideAttached: true,
  },
  sweet_berries: { block: "sweet_berry_bush", validSoils: ["grass_block", "dirt", "podzol"] },
  sugar_cane: { block: "sugar_cane", validSoils: ["grass_block", "dirt", "sand", "red_sand"] },
  bamboo: { block: "bamboo", validSoils: ["grass_block", "dirt", "podzol", "sand", "mud"] },
};

export const TILLABLE_SOIL_BLOCKS = new Set([
  "dirt",
  "grass_block",
  "dirt_path",
  "coarse_dirt",
  "rooted_dirt",
]);

export const BONE_MEALABLE_BLOCK_NAMES = new Set([
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "melon_stem",
  "pumpkin_stem",
  "torchflower_crop",
  "pitcher_crop",
  "sweet_berry_bush",
  "cocoa",
  "cave_vines",
  "cave_vines_plant",
  "bamboo",
  "bamboo_sapling",
  "kelp",
  "moss_block",
  "azalea",
  "flowering_azalea",
]);

export function isBoneMealableBlock(blockName: string): boolean {
  return (
    BONE_MEALABLE_BLOCK_NAMES.has(blockName) ||
    blockName.endsWith("_sapling") ||
    blockName === "red_mushroom" ||
    blockName === "brown_mushroom" ||
    blockName === "crimson_fungus" ||
    blockName === "warped_fungus"
  );
}

/** Safe low-value items suitable for composting into `bone_meal` (ordered lowest value first). */
export const SAFE_COMPOSTABLE_ITEMS: readonly string[] = [
  "wheat_seeds",
  "beetroot_seeds",
  "melon_seeds",
  "pumpkin_seeds",
  "kelp",
  "dried_kelp",
  "short_grass",
  "tall_grass",
  "fern",
  "sweet_berries",
  "melon_slice",
  "poisonous_potato",
  "oak_leaves",
  "spruce_leaves",
  "birch_leaves",
  "jungle_leaves",
  "acacia_leaves",
  "dark_oak_leaves",
  "mangrove_leaves",
  "cherry_leaves",
  "azalea_leaves",
  "oak_sapling",
  "spruce_sapling",
  "birch_sapling",
  "wheat",
  "carrot",
  "potato",
  "beetroot",
  "pumpkin",
];

/** Raw foods that cook on a lit `campfire` / `soul_campfire` with zero fuel (4 slots, 30s). */
export const CAMPFIRE_COOKABLE_MAP: Readonly<Record<string, string>> = {
  beef: "cooked_beef",
  porkchop: "cooked_porkchop",
  chicken: "cooked_chicken",
  mutton: "cooked_mutton",
  rabbit: "cooked_rabbit",
  cod: "cooked_cod",
  salmon: "cooked_salmon",
  potato: "baked_potato",
  kelp: "dried_kelp",
};

export const BEEHIVE_BLOCK_NAMES = new Set(["beehive", "bee_nest"]);
export const CAMPFIRE_BLOCK_NAMES = new Set(["campfire", "soul_campfire"]);

export function getCropSpec(blockName: string): CropSpec | null {
  return CROP_SPECS[blockName] ?? null;
}

export function isSingleReplantCrop(blockName: string): boolean {
  return CROP_SPECS[blockName]?.family === "single_replant";
}

/** Evaluates static maturity for age- or boolean-driven crops (`single_replant` & `interact_harvest`). */
export function isCropStateMature(
  blockName: string,
  props: Record<string, unknown>,
  registry?: MinecraftRegistry,
  fallbackMetadata?: number,
): boolean {
  const spec = CROP_SPECS[blockName];
  if (!spec) return false;
  if (spec.requiredHalf && props["half"] !== undefined && props["half"] !== spec.requiredHalf) {
    return false;
  }
  if (spec.booleanReadyProp) {
    return props[spec.booleanReadyProp] === true;
  }
  if (spec.family === "stem_gourd") return true;
  if (spec.family === "stalk_preserve_base") return true;
  if (blockName === "torchflower") return true;

  const minAge = spec.minInteractAge ?? spec.maxAge;
  if (minAge === null) return false;
  let effectiveTarget = minAge;
  if (spec.minInteractAge === undefined && registry) {
    const def = registry.blocksByName[blockName] as
      | { states?: Array<{ name?: string; num_values?: number; values?: unknown[] }> }
      | undefined;
    const ageState = def?.states?.find((s) => s.name === "age");
    if (ageState && typeof ageState.num_values === "number" && ageState.num_values > 1) {
      effectiveTarget = ageState.num_values - 1;
    }
  }
  if (props["age"] !== undefined) {
    const ageVal = Number(props["age"]);
    return Number.isFinite(ageVal) && ageVal >= effectiveTarget;
  }
  if (
    typeof fallbackMetadata === "number" &&
    !spec.sideAttachedSoil &&
    !spec.requiredHalf
  ) {
    return fallbackMetadata >= effectiveTarget;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Complete Java 1.21.4 Animal Husbandry, Taming & Renewable Tend Matrix (28 Species)
// ---------------------------------------------------------------------------

export type AnimalTameMethod = "feed_until_owner" | "ride_until_tamed" | "trust_feed" | "none";
export type AnimalRenewableKind = "milk" | "stew" | "shear" | "brush" | "amethyst_dup";

export interface AnimalHusbandrySpec {
  readonly species: string;
  readonly breedItems: readonly string[];
  readonly tameItems: readonly string[];
  readonly lureItems: readonly string[];
  readonly approachMode: "normal" | "sneak_slow";
  readonly tameMethod: AnimalTameMethod;
  readonly canSit: boolean;
  readonly renewable: readonly AnimalRenewableKind[];
}

const FLOWER_BREED_ITEMS = [
  "dandelion",
  "poppy",
  "blue_orchid",
  "allium",
  "azure_bluet",
  "red_tulip",
  "orange_tulip",
  "white_tulip",
  "pink_tulip",
  "oxeye_daisy",
  "cornflower",
  "lily_of_the_valley",
  "sunflower",
  "lilac",
  "rose_bush",
  "peony",
  "pink_petals",
  "torchflower",
  "pitcher_plant",
] as const;

const CHICKEN_SEEDS = [
  "wheat_seeds",
  "pumpkin_seeds",
  "melon_seeds",
  "beetroot_seeds",
  "torchflower_seeds",
  "pitcher_pod",
] as const;

const WOLF_MEATS = [
  "beef",
  "porkchop",
  "chicken",
  "mutton",
  "rabbit",
  "cooked_beef",
  "cooked_porkchop",
  "cooked_chicken",
  "cooked_mutton",
  "cooked_rabbit",
  "rotten_flesh",
] as const;

export const ANIMAL_HUSBANDRY_TABLE: Readonly<Record<string, AnimalHusbandrySpec>> = {
  cow: {
    species: "cow",
    breedItems: ["wheat"],
    tameItems: [],
    lureItems: ["wheat"],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: ["milk"],
  },
  mooshroom: {
    species: "mooshroom",
    breedItems: ["wheat"],
    tameItems: [],
    lureItems: ["wheat"],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: ["milk", "stew", "shear"],
  },
  sheep: {
    species: "sheep",
    breedItems: ["wheat"],
    tameItems: [],
    lureItems: ["wheat"],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: ["shear"],
  },
  goat: {
    species: "goat",
    breedItems: ["wheat"],
    tameItems: [],
    lureItems: ["wheat"],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: ["milk"],
  },
  pig: {
    species: "pig",
    breedItems: ["carrot", "potato", "beetroot"],
    tameItems: [],
    lureItems: ["carrot", "potato", "beetroot", "carrot_on_a_stick"],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: [],
  },
  chicken: {
    species: "chicken",
    breedItems: CHICKEN_SEEDS,
    tameItems: [],
    lureItems: CHICKEN_SEEDS,
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: [],
  },
  rabbit: {
    species: "rabbit",
    breedItems: ["dandelion", "carrot", "golden_carrot"],
    tameItems: [],
    lureItems: ["dandelion", "carrot", "golden_carrot"],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: [],
  },
  horse: {
    species: "horse",
    breedItems: ["golden_apple", "golden_carrot"],
    tameItems: ["wheat", "apple", "sugar", "golden_carrot", "golden_apple"],
    lureItems: ["golden_apple", "golden_carrot", "wheat", "apple"],
    approachMode: "normal",
    tameMethod: "ride_until_tamed",
    canSit: false,
    renewable: [],
  },
  donkey: {
    species: "donkey",
    breedItems: ["golden_apple", "golden_carrot"],
    tameItems: ["wheat", "apple", "sugar", "golden_carrot", "golden_apple"],
    lureItems: ["golden_apple", "golden_carrot", "wheat", "apple"],
    approachMode: "normal",
    tameMethod: "ride_until_tamed",
    canSit: false,
    renewable: [],
  },
  mule: {
    species: "mule",
    breedItems: [],
    tameItems: ["wheat", "apple", "sugar"],
    lureItems: ["wheat", "apple"],
    approachMode: "normal",
    tameMethod: "ride_until_tamed",
    canSit: false,
    renewable: [],
  },
  camel: {
    species: "camel",
    breedItems: ["cactus"],
    tameItems: [],
    lureItems: ["cactus"],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: [],
  },
  llama: {
    species: "llama",
    breedItems: ["hay_block"],
    tameItems: ["wheat", "hay_block"],
    lureItems: ["hay_block"],
    approachMode: "normal",
    tameMethod: "ride_until_tamed",
    canSit: false,
    renewable: [],
  },
  trader_llama: {
    species: "trader_llama",
    breedItems: ["hay_block"],
    tameItems: ["wheat", "hay_block"],
    lureItems: ["hay_block"],
    approachMode: "normal",
    tameMethod: "ride_until_tamed",
    canSit: false,
    renewable: [],
  },
  wolf: {
    species: "wolf",
    breedItems: WOLF_MEATS,
    tameItems: ["bone"],
    lureItems: ["bone", ...WOLF_MEATS],
    approachMode: "normal",
    tameMethod: "feed_until_owner",
    canSit: true,
    renewable: [],
  },
  cat: {
    species: "cat",
    breedItems: ["cod", "salmon"],
    tameItems: ["cod", "salmon"],
    lureItems: ["cod", "salmon"],
    approachMode: "sneak_slow",
    tameMethod: "feed_until_owner",
    canSit: true,
    renewable: [],
  },
  ocelot: {
    species: "ocelot",
    breedItems: ["cod", "salmon"],
    tameItems: ["cod", "salmon"],
    lureItems: ["cod", "salmon"],
    approachMode: "sneak_slow",
    tameMethod: "trust_feed",
    canSit: false,
    renewable: [],
  },
  parrot: {
    species: "parrot",
    breedItems: [],
    tameItems: CHICKEN_SEEDS,
    lureItems: [],
    approachMode: "normal",
    tameMethod: "feed_until_owner",
    canSit: true,
    renewable: [],
  },
  fox: {
    species: "fox",
    breedItems: ["sweet_berries", "glow_berries"],
    tameItems: [],
    lureItems: ["sweet_berries", "glow_berries"],
    approachMode: "sneak_slow",
    tameMethod: "none",
    canSit: false,
    renewable: [],
  },
  bee: {
    species: "bee",
    breedItems: FLOWER_BREED_ITEMS,
    tameItems: [],
    lureItems: FLOWER_BREED_ITEMS,
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: [],
  },
  turtle: {
    species: "turtle",
    breedItems: ["seagrass"],
    tameItems: [],
    lureItems: ["seagrass"],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: [],
  },
  panda: {
    species: "panda",
    breedItems: ["bamboo"],
    tameItems: [],
    lureItems: ["bamboo"],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: [],
  },
  axolotl: {
    species: "axolotl",
    breedItems: ["tropical_fish_bucket"],
    tameItems: [],
    lureItems: ["tropical_fish_bucket"],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: [],
  },
  frog: {
    species: "frog",
    breedItems: ["slime_ball"],
    tameItems: [],
    lureItems: ["slime_ball"],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: [],
  },
  strider: {
    species: "strider",
    breedItems: ["warped_fungus"],
    tameItems: [],
    lureItems: ["warped_fungus", "warped_fungus_on_a_stick"],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: [],
  },
  hoglin: {
    species: "hoglin",
    breedItems: ["crimson_fungus"],
    tameItems: [],
    lureItems: [],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: [],
  },
  sniffer: {
    species: "sniffer",
    breedItems: ["torchflower_seeds"],
    tameItems: [],
    lureItems: ["torchflower_seeds"],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: [],
  },
  armadillo: {
    species: "armadillo",
    breedItems: ["spider_eye"],
    tameItems: [],
    lureItems: ["spider_eye"],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: ["brush"],
  },
  allay: {
    species: "allay",
    breedItems: [],
    tameItems: [],
    lureItems: [],
    approachMode: "normal",
    tameMethod: "none",
    canSit: false,
    renewable: ["amethyst_dup"],
  },
};

export function getAnimalHusbandrySpec(species: string): AnimalHusbandrySpec | null {
  return ANIMAL_HUSBANDRY_TABLE[species] ?? null;
}

export function getBreedingItemsForAnimal(entityName: string): readonly string[] {
  return ANIMAL_HUSBANDRY_TABLE[entityName]?.breedItems ?? [];
}

/** Static Java 1.21.4 Villager profession/type/level names (used cleanly by observation/decode). */
export const VILLAGER_PROFESSION_NAMES = [
  "none",
  "armorer",
  "butcher",
  "cartographer",
  "cleric",
  "farmer",
  "fisherman",
  "fletcher",
  "leatherworker",
  "librarian",
  "mason",
  "nitwit",
  "shepherd",
  "toolsmith",
  "weaponsmith",
] as const;

export const VILLAGER_BIOME_TYPE_NAMES = [
  "desert",
  "jungle",
  "plains",
  "savanna",
  "snow",
  "swamp",
  "taiga",
] as const;

export const VILLAGER_CAREER_LEVEL_NAMES = [
  "none",
  "novice",
  "apprentice",
  "journeyman",
  "expert",
  "master",
] as const;
