/**
 * `knowledge/blocks.ts` — Single-source static Minecraft block rules:
 * air/replaceable/hazard/protected-clear/flower taxonomies, interactable classification,
 * dynamic crop maturity from `block.states`, built-structure detection, and harvestability.
 *
 * Boundary: static game knowledge only (`knowledge/registry.ts`). Never queries or mutates live world blocks.
 */

import { createRequire } from "node:module";
import type { Bot } from "mineflayer";

import { getMinecraftRegistry, type MinecraftRegistry } from "./registry.js";

const require = createRequire(import.meta.url);
const PATHFINDER_INTERACTABLE_LIST: string[] = require(
  "mineflayer-pathfinder/lib/interactable.json",
);

/**
 * Non-interactive noise blocks included in `mineflayer-pathfinder/lib/interactable.json`
 * (e.g. `farmland`, `flower_pot`, `redstone_ore`, `tnt`) that must never pollute interactables.
 */
const NON_INTERACTABLE_PATHFINDER_EXCLUSIONS = new Set([
  "farmland",
  "flower_pot",
  "redstone_ore",
  "deepslate_redstone_ore",
  "redstone_torch",
  "redstone_wall_torch",
  "tnt",
  "dirt_path",
  "grass_path",
]);

const PATHFINDER_INTERACTABLE_NAMES = new Set<string>(
  PATHFINDER_INTERACTABLE_LIST.filter(
    (name) => !NON_INTERACTABLE_PATHFINDER_EXCLUSIONS.has(name) && !name.startsWith("potted_"),
  ),
);

export type InteractableCategory =
  | "bed"
  | "container"
  | "door"
  | "furnace"
  | "station"
  | "switch"
  | "generic";

/** Canonical air block names (single source of truth across observation, projection, and action). */
export const AIR_BLOCK_NAMES = new Set(["air", "cave_air", "void_air"]);

export function isAirBlock(blockName: string | null | undefined): boolean {
  return Boolean(blockName && AIR_BLOCK_NAMES.has(blockName));
}

/**
 * Natural air/foliage/fluid blocks that Minecraft actually replaces in-place when placing a block.
 * Flowers (`dandelion`, `poppy`, etc.) are NOT replaceable in vanilla Minecraft.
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
  "dead_bush",
  "snow",
  "water",
  "lava",
  "seagrass",
  "tall_seagrass",
  "vine",
  "glow_lichen",
  "fire",
  "soul_fire",
  "bubble_column",
  "hanging_roots",
  "crimson_roots",
  "warped_roots",
  "nether_sprouts",
]);

/** Canonical environmental hazard blocks (single source of truth across navigation, digging, and S1). */
export const HAZARD_BLOCK_NAMES = new Set([
  "lava",
  "fire",
  "soul_fire",
  "campfire",
  "soul_campfire",
  "magma_block",
  "cactus",
  "sweet_berry_bush",
  "powder_snow",
  "wither_rose",
]);

export function isHazardBlock(blockName: string | null | undefined): boolean {
  return Boolean(blockName && HAZARD_BLOCK_NAMES.has(blockName));
}

export const FLOWER_BLOCK_NAMES = new Set([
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
  "closed_eyeblossom",
  "open_eyeblossom",
]);

/** High-value utility/world blocks that autonomous blueprint clearing must never break blindly. */
export const PROTECTED_CLEAR_BLOCK_NAMES = new Set([
  "chest",
  "trapped_chest",
  "barrel",
  "ender_chest",
  "shulker_box",
  "spawner",
  "trial_spawner",
  "vault",
  "beacon",
  "enchanting_table",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "furnace",
  "blast_furnace",
  "smoker",
  "hopper",
  "dispenser",
  "dropper",
  "crafter",
  "brewing_stand",
  "respawn_anchor",
  "lodestone",
  "end_portal_frame",
  "command_block",
  "repeating_command_block",
  "chain_command_block",
  "bedrock",
]);

export function isProtectedClearBlock(blockName: string): boolean {
  return (
    PROTECTED_CLEAR_BLOCK_NAMES.has(blockName) ||
    blockName.endsWith("_bed") ||
    blockName.endsWith("_shulker_box")
  );
}

/** Fallback crop max ages when a registry state definition does not expose `age`. */
export const MATURE_CROP_MAX_AGE: Record<string, number> = {
  wheat: 7,
  carrots: 7,
  potatoes: 7,
  beetroots: 3,
  nether_wart: 3,
  sweet_berry_bush: 3,
  cocoa: 2,
  torchflower_crop: 1,
  pitcher_crop: 4,
};

export const CROP_REPLANT_SEED: Record<string, string> = {
  wheat: "wheat_seeds",
  carrots: "carrot",
  potatoes: "potato",
  beetroots: "beetroot_seeds",
  nether_wart: "nether_wart",
};

const cropMaxAgeCache = new WeakMap<MinecraftRegistry, Map<string, number | null>>();

/**
 * Resolves the mature `age` value for a crop block dynamically from `minecraft-data` `block.states`
 * (supporting newer/modded crops), falling back to `MATURE_CROP_MAX_AGE`.
 */
export function getCropMaxAge(registry: MinecraftRegistry, blockName: string): number | null {
  if (!Object.prototype.hasOwnProperty.call(MATURE_CROP_MAX_AGE, blockName)) {
    return null;
  }
  let cache = cropMaxAgeCache.get(registry);
  if (!cache) {
    cache = new Map();
    cropMaxAgeCache.set(registry, cache);
  }
  if (cache.has(blockName)) return cache.get(blockName) ?? null;

  const def = registry.blocksByName[blockName] as
    | { states?: Array<{ name?: string; num_values?: number; values?: unknown[] }> }
    | undefined;
  const ageState = def?.states?.find((s) => s.name === "age");
  let resolved: number | null = MATURE_CROP_MAX_AGE[blockName] ?? null;
  if (ageState) {
    if (typeof ageState.num_values === "number" && ageState.num_values > 1) {
      resolved = ageState.num_values - 1;
    } else if (Array.isArray(ageState.values) && ageState.values.length > 1) {
      const numericVals = ageState.values.map(Number).filter(Number.isFinite);
      if (numericVals.length > 0) {
        resolved = Math.max(...numericVals);
      }
    }
  }
  cache.set(blockName, resolved);
  return resolved;
}

/**
 * Checks whether a live crop block instance is mature using its `age` property (preventing
 * multi-property metadata bugs like `cocoa`, where `metadata` packs both `facing` and `age`).
 */
export function isCropBlockMature(
  registry: MinecraftRegistry,
  block: {
    name: string;
    metadata?: number;
    getProperties?: () => Record<string, unknown>;
  },
): boolean {
  const maxAge = getCropMaxAge(registry, block.name);
  if (maxAge === null) return false;
  const props = block.getProperties?.();
  if (props && props["age"] !== undefined) {
    const parsed = Number(props["age"]);
    if (Number.isFinite(parsed)) return parsed >= maxAge;
  }
  return (block.metadata ?? 0) >= maxAge;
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
    blockName.endsWith("_shulker_box") ||
    blockName === "hopper" ||
    blockName === "dispenser" ||
    blockName === "dropper" ||
    blockName === "crafter" ||
    blockName === "brewing_stand" ||
    blockName === "chiseled_bookshelf" ||
    blockName === "decorated_pot"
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

export function isTrapdoorBlock(blockName: string): boolean {
  return blockName.endsWith("_trapdoor");
}

export function isHandOpenableTrapdoor(blockName: string): boolean {
  return isTrapdoorBlock(blockName) && blockName !== "iron_trapdoor";
}

export function isLogBlock(blockName: string): boolean {
  return blockName.endsWith("_log") || blockName.endsWith("_stem") || blockName === "bamboo_block";
}

export function isBuiltBlockName(blockName: string): boolean {
  return (
    blockName.endsWith("_planks") ||
    blockName.endsWith("_door") ||
    blockName.endsWith("_glass") ||
    blockName.endsWith("_glass_pane") ||
    blockName.endsWith("_stairs") ||
    blockName.endsWith("_slab") ||
    blockName.endsWith("_fence") ||
    blockName.endsWith("_bed") ||
    blockName === "glass" ||
    isContainerBlock(blockName) ||
    isFurnaceBlock(blockName) ||
    blockName === "crafting_table" ||
    blockName === "torch" ||
    blockName === "wall_torch" ||
    blockName === "lantern" ||
    blockName.includes("bricks")
  );
}

/**
 * Pure static classifier for blocks indicating a log is adjacent to a player-built structure
 * rather than a standalone wild tree.
 */
export function isBuiltNeighborBlockName(blockName: string): boolean {
  return (
    blockName.endsWith("_planks") ||
    blockName.endsWith("_door") ||
    blockName.endsWith("_glass") ||
    blockName === "glass" ||
    blockName === "chest" ||
    blockName.endsWith("_bed")
  );
}

/**
 * Classifies whether a block supports meaningful right-click world interaction.
 * Excludes non-interactive noise (`farmland`, `flower_pot`, `potted_*`, `redstone_ore`, `tnt`, etc.).
 */
export function classifyInteractableBlock(blockName: string): InteractableCategory | null {
  if (!blockName || isAirBlock(blockName)) {
    return null;
  }
  if (NON_INTERACTABLE_PATHFINDER_EXCLUSIONS.has(blockName) || blockName.startsWith("potted_")) {
    return null;
  }
  if (isBedBlock(blockName)) return "bed";
  if (isFurnaceBlock(blockName)) return "furnace";
  if (isContainerBlock(blockName)) return "container";
  if (isDoorLikeBlock(blockName)) return "door";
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
    blockName === "beacon" ||
    blockName === "lectern" ||
    blockName === "composter" ||
    blockName === "campfire" ||
    blockName === "soul_campfire" ||
    blockName === "cauldron" ||
    blockName === "water_cauldron" ||
    blockName === "lava_cauldron" ||
    blockName === "powder_snow_cauldron"
  ) {
    return "station";
  }
  if (PATHFINDER_INTERACTABLE_NAMES.has(blockName)) {
    return "generic";
  }
  return null;
}

/**
 * Checks whether the avatar can legitimately harvest `blockName` with carried inventory items
 * using `minecraft-data`'s authoritative `diggable`, `hardness`, and `harvestTools` table.
 */
export function canHarvestBlockDynamic(
  bot: Bot,
  blockName: string,
  carriedItems?: readonly { type?: number; name?: string }[],
): boolean {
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
  if (blockName === "water" || blockName === "lava" || isAirBlock(blockName)) {
    return false;
  }
  const requiredTools = definition.harvestTools;
  if (!requiredTools || Object.keys(requiredTools).length === 0) return true;
  const items = carriedItems ?? bot.inventory.items();
  for (const item of items) {
    const itemId =
      typeof item.type === "number"
        ? item.type
        : item.name
          ? (registry.itemsByName[item.name] as { id?: number } | undefined)?.id
          : undefined;
    if (itemId !== undefined && requiredTools[String(itemId)]) {
      return true;
    }
  }
  return false;
}
