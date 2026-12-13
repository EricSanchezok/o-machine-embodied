/**
 * `knowledge/affordances.ts` — Pure static Minecraft + Mod-friendly ecological affordance taxonomy
 * for AAA-grade zero-world-write Smart Objects and EQS spatial courtesy.
 *
 * Responsibility: Classify blocks, entities, overhead cover, and partner tools into 8 broad
 * everyday ecological families without reading or mutating live world state.
 * Non-responsibility: Never accesses live world blocks, entities, or Bot controls.
 */

import { AIR_BLOCK_NAMES, FLOWER_BLOCK_NAMES, HAZARD_BLOCK_NAMES } from "./blocks.js";

export type AffordanceKind =
  | "weather_shelter"
  | "warmth_hearth"
  | "scenic_overlook"
  | "living_company"
  | "nature_curiosity"
  | "workshop_study"
  | "social_mirroring"
  | "underground_caution";

export interface BlockAffordanceInfo {
  kind: "warmth_hearth" | "workshop_study" | "nature_curiosity";
  label: string;
  baseWeight: number;
  idealMinDist: number;
  idealMaxDist: number;
  /** Whether pausing with a brief gentle crouch beside this feature feels natural (e.g., campfire). */
  crouchFriendly: boolean;
}

export interface EntityAffordanceInfo {
  kind: "living_company";
  label: string;
  baseWeight: number;
  idealMinDist: number;
  idealMaxDist: number;
  /** Cute/tameable companions where a brief gentle crouch-hello feels natural. */
  crouchFriendly: boolean;
}

const NON_SHELTER_BLOCK_TOKENS = [
  "torch",
  "vine",
  "ladder",
  "sign",
  "banner",
  "rail",
  "button",
  "pressure_plate",
  "pane",
  "iron_bars",
  "fence",
  "chain",
  "candle",
  "flower",
  "grass",
  "fern",
  "sapling",
  "carpet",
  "snow",
  "cobweb",
  "scaffolding",
  "water",
  "lava",
  "fire",
  "bubble_column",
];

const WORK_TOOL_SUFFIXES = [
  "_pickaxe",
  "_axe",
  "_shovel",
  "_hoe",
  "_planks",
  "_log",
  "_wood",
  "_bricks",
  "_stone",
  "_cobblestone",
  "_deepslate",
  "_stairs",
  "_slab",
  "_wall",
  "_fence",
  "_fence_gate",
  "_door",
  "_trapdoor",
  "_concrete",
  "_terracotta",
  "_wool",
  "_glass",
];

const WORK_TOOL_EXACT = new Set([
  "shears",
  "brush",
  "flint_and_steel",
  "water_bucket",
  "lava_bucket",
  "torch",
  "soul_torch",
  "lantern",
  "soul_lantern",
  "dirt",
  "cobblestone",
  "stone",
  "glass",
  "sand",
  "gravel",
  "obsidian",
  "scaffolding",
]);

const WORKSHOP_EXACT_WEIGHTS: Readonly<Record<string, { label: string; weight: number }>> = {
  enchanting_table: { label: "enchanting table", weight: 1.35 },
  bookshelf: { label: "bookshelf", weight: 0.85 },
  chiseled_bookshelf: { label: "bookshelf", weight: 0.95 },
  brewing_stand: { label: "brewing stand", weight: 1.05 },
  anvil: { label: "anvil", weight: 0.95 },
  chipped_anvil: { label: "anvil", weight: 0.95 },
  damaged_anvil: { label: "anvil", weight: 0.95 },
  crafting_table: { label: "crafting table", weight: 0.85 },
  cartography_table: { label: "cartography table", weight: 1.0 },
  loom: { label: "loom", weight: 0.85 },
  smithing_table: { label: "smithing table", weight: 0.9 },
  stonecutter: { label: "stonecutter", weight: 0.85 },
  jukebox: { label: "jukebox", weight: 1.15 },
  bell: { label: "village bell", weight: 1.05 },
  lectern: { label: "lectern", weight: 1.1 },
  beacon: { label: "beacon", weight: 1.4 },
  respawn_anchor: { label: "respawn anchor", weight: 1.1 },
  crafter: { label: "crafter", weight: 0.95 },
  grindstone: { label: "grindstone", weight: 0.8 },
};

const NATURE_EXACT_WEIGHTS: Readonly<Record<string, { label: string; weight: number }>> = {
  amethyst_cluster: { label: "amethyst crystal", weight: 1.2 },
  large_amethyst_bud: { label: "amethyst crystal", weight: 1.0 },
  budding_amethyst: { label: "amethyst crystal", weight: 1.05 },
  beehive: { label: "beehive", weight: 1.0 },
  bee_nest: { label: "bee nest", weight: 1.05 },
  spore_blossom: { label: "spore blossom", weight: 1.15 },
  flowering_azalea: { label: "flowering azalea", weight: 0.95 },
  flowering_azalea_leaves: { label: "flowering azalea", weight: 0.9 },
  pink_petals: { label: "cherry petals", weight: 0.95 },
  lily_pad: { label: "lily pad", weight: 0.75 },
  glow_lichen: { label: "glow lichen", weight: 0.7 },
  water: { label: "water", weight: 0.72 },
};

const CHARMING_COMPANION_ANIMALS = new Set([
  "cat",
  "wolf",
  "fox",
  "panda",
  "axolotl",
  "parrot",
  "rabbit",
  "allay",
  "frog",
  "armadillo",
  "sniffer",
  "ocelot",
  "turtle",
]);

const FRIENDLY_LIVING_ENTITIES = new Set([
  "villager",
  "wandering_trader",
  "iron_golem",
  "snow_golem",
  "horse",
  "donkey",
  "mule",
  "camel",
  "llama",
  "trader_llama",
  "sheep",
  "cow",
  "mooshroom",
  "pig",
  "chicken",
  "goat",
  "bee",
  "dolphin",
  "squid",
  "glow_squid",
  "strider",
  "happy_ghast",
]);

const NON_LIVING_ENTITY_TYPES = new Set([
  "object",
  "orb",
  "projectile",
  "other",
  "global",
  "player",
  "hostile",
]);

/** Returns true if a block overhead provides real rain/storm shelter (roof, overhang, or leaf canopy). */
export function isOverheadShelterBlock(
  blockName: string | null | undefined,
  boundingBox?: string | null,
): boolean {
  if (!blockName || AIR_BLOCK_NAMES.has(blockName) || HAZARD_BLOCK_NAMES.has(blockName)) {
    return false;
  }
  const lower = blockName.toLowerCase();
  if (lower.endsWith("_leaves") || lower.includes("leaves") || lower.includes("canopy")) {
    return true;
  }
  for (const token of NON_SHELTER_BLOCK_TOKENS) {
    if (lower.includes(token)) return false;
  }
  return boundingBox === "block";
}

/** Returns true when a partner's held item suggests active mining, digging, or building work. */
export function isPartnerWorkingTool(itemName: string | null | undefined): boolean {
  if (!itemName) return false;
  const lower = itemName.toLowerCase();
  if (WORK_TOOL_EXACT.has(lower)) return true;
  return WORK_TOOL_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function isPropertyLit(properties?: Record<string, unknown> | null): boolean | null {
  if (!properties || !("lit" in properties)) return null;
  const raw = properties["lit"];
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") return raw.toLowerCase() === "true";
  return null;
}

/**
 * Classifies a world block into a zero-world-write ambient affordance family.
 * Supports both vanilla 1.21.4 blocks and modded blocks via semantic tokens.
 */
export function classifyAffordanceBlock(
  blockName: string | null | undefined,
  properties?: Record<string, unknown> | null,
): BlockAffordanceInfo | null {
  if (!blockName || AIR_BLOCK_NAMES.has(blockName)) return null;
  const lower = blockName.toLowerCase().replace(/^[a-z0-9_.-]+:/, "");

  // 1. Warmth & hearth sources (campfires, lit furnaces, lanterns, modded hearths/braziers).
  if (lower === "campfire" || lower === "soul_campfire") {
    if (isPropertyLit(properties) === false) return null;
    return {
      kind: "warmth_hearth",
      label: lower === "soul_campfire" ? "soul campfire" : "campfire",
      baseWeight: 1.5,
      idealMinDist: 2.0,
      idealMaxDist: 3.1,
      crouchFriendly: true,
    };
  }
  if (lower === "furnace" || lower === "blast_furnace" || lower === "smoker") {
    if (isPropertyLit(properties) === true) {
      return {
        kind: "warmth_hearth",
        label: `lit ${lower.replaceAll("_", " ")}`,
        baseWeight: 1.25,
        idealMinDist: 1.8,
        idealMaxDist: 2.8,
        crouchFriendly: false,
      };
    }
    return {
      kind: "workshop_study",
      label: lower.replaceAll("_", " "),
      baseWeight: 0.72,
      idealMinDist: 1.6,
      idealMaxDist: 2.5,
      crouchFriendly: false,
    };
  }
  if (lower === "lantern" || lower === "soul_lantern" || lower === "jack_o_lantern") {
    return {
      kind: "warmth_hearth",
      label: lower.replaceAll("_", " "),
      baseWeight: 0.78,
      idealMinDist: 1.8,
      idealMaxDist: 3.0,
      crouchFriendly: false,
    };
  }
  if (
    lower.includes("hearth") ||
    lower.includes("fireplace") ||
    lower.includes("bonfire") ||
    lower.includes("brazier") ||
    lower.includes("firepit")
  ) {
    if (isPropertyLit(properties) === false) return null;
    return {
      kind: "warmth_hearth",
      label: lower.replaceAll("_", " "),
      baseWeight: 1.35,
      idealMinDist: 2.0,
      idealMaxDist: 3.1,
      crouchFriendly: true,
    };
  }

  // 2. Workshop & home study stations (vanilla + modded tech/magic stations).
  const workshop = WORKSHOP_EXACT_WEIGHTS[lower];
  if (workshop) {
    return {
      kind: "workshop_study",
      label: workshop.label,
      baseWeight: workshop.weight,
      idealMinDist: 1.6,
      idealMaxDist: 2.5,
      crouchFriendly: false,
    };
  }
  if (
    lower.endsWith("_sign") ||
    lower.endsWith("_hanging_sign") ||
    lower.includes("altar") ||
    lower.includes("pedestal") ||
    lower.includes("workbench") ||
    lower.includes("bookshelf") ||
    lower.includes("terminal")
  ) {
    return {
      kind: "workshop_study",
      label: lower.replaceAll("_", " "),
      baseWeight: 0.88,
      idealMinDist: 1.6,
      idealMaxDist: 2.6,
      crouchFriendly: false,
    };
  }

  // 3. Nature curiosity (flowers, crystals, beehives, blossoms, shorelines).
  if (FLOWER_BLOCK_NAMES.has(lower)) {
    return {
      kind: "nature_curiosity",
      label: lower.replaceAll("_", " "),
      baseWeight: 0.82,
      idealMinDist: 1.5,
      idealMaxDist: 2.6,
      crouchFriendly: false,
    };
  }
  const nature = NATURE_EXACT_WEIGHTS[lower];
  if (nature) {
    return {
      kind: "nature_curiosity",
      label: nature.label,
      baseWeight: nature.weight,
      idealMinDist: 1.7,
      idealMaxDist: 2.9,
      crouchFriendly: false,
    };
  }
  if (
    lower.includes("blossom") ||
    lower.includes("crystal") ||
    lower.includes("coral") ||
    lower.includes("lotus") ||
    (lower.includes("flower") && !lower.includes("pot"))
  ) {
    return {
      kind: "nature_curiosity",
      label: lower.replaceAll("_", " "),
      baseWeight: 0.85,
      idealMinDist: 1.6,
      idealMaxDist: 2.7,
      crouchFriendly: false,
    };
  }

  return null;
}

/**
 * Classifies a nearby non-hostile entity into the `living_company` affordance family.
 * Automatically covers modded passive animals & villagers via Mineflayer entity `type`.
 */
export function classifyAffordanceEntity(entity: {
  name?: string | null;
  type?: string | null;
}): EntityAffordanceInfo | null {
  const rawName = entity.name?.toLowerCase().replace(/^[a-z0-9_.-]+:/, "") ?? "";
  if (!rawName) return null;
  const rawType = entity.type?.toLowerCase() ?? "";
  if (NON_LIVING_ENTITY_TYPES.has(rawType)) return null;

  if (CHARMING_COMPANION_ANIMALS.has(rawName)) {
    return {
      kind: "living_company",
      label: rawName.replaceAll("_", " "),
      baseWeight: 1.35,
      idealMinDist: 1.9,
      idealMaxDist: 3.4,
      crouchFriendly: true,
    };
  }
  if (FRIENDLY_LIVING_ENTITIES.has(rawName)) {
    return {
      kind: "living_company",
      label: rawName.replaceAll("_", " "),
      baseWeight: rawName === "villager" || rawName === "wandering_trader" ? 1.15 : 0.95,
      idealMinDist: 2.1,
      idealMaxDist: 3.8,
      crouchFriendly: false,
    };
  }
  if (
    rawType === "animal" ||
    rawType === "passive" ||
    rawType === "water_creature" ||
    rawType === "ambient"
  ) {
    return {
      kind: "living_company",
      label: rawName.replaceAll("_", " "),
      baseWeight: rawType === "ambient" ? 0.55 : 0.9,
      idealMinDist: 2.2,
      idealMaxDist: 3.8,
      crouchFriendly: false,
    };
  }
  return null;
}
