/**
 * `knowledge/blocks.ts` — Static Minecraft block rules (interactable classification, crop ages,
 * replaceable foliage, harvestability via `minecraft-data` `harvestTools`).
 *
 * Boundary: static game knowledge only (`knowledge/registry.ts`). Never mutates world state.
 */

import { createRequire } from "node:module";
import type { Bot } from "mineflayer";

import { getMinecraftRegistry } from "./registry.js";

const require = createRequire(import.meta.url);
const PATHFINDER_INTERACTABLE_LIST: string[] = require(
  "mineflayer-pathfinder/lib/interactable.json",
);
const PATHFINDER_INTERACTABLE_NAMES = new Set<string>(PATHFINDER_INTERACTABLE_LIST);

export type InteractableCategory =
  | "bed"
  | "container"
  | "door"
  | "furnace"
  | "station"
  | "switch"
  | "generic";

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
 * Classifies whether a block supports right-click world interaction dynamically.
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
