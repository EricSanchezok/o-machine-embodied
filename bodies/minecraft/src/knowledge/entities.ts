/**
 * `knowledge/entities.ts` — Static Minecraft entity taxonomy (hostiles, neutrals, ranged mobs,
 * vehicles/mounts, passive food animals, breeding items) derived dynamically from `minecraft-data`.
 *
 * Boundary: static game knowledge only (`knowledge/registry.ts`). Never reads live world records.
 */

import type { Bot } from "mineflayer";

import { getMinecraftRegistry } from "./registry.js";

/** Non-combat entities tagged under Hostile mobs in minecraft-data. */
const NON_COMBAT_HOSTILE_ENTITIES = new Set([
  "skeleton_horse",
  "zombie_horse",
]);

/**
 * Neutral / conditionally-hostile mobs that should not be attacked unprovoked,
 * but immediately elevate to live threats when provoked (`damage_event`, `enderman.creepy`,
 * `wolf` anger, etc.). Note that in 1.21.4 several of these carry `category: "Passive mobs"`,
 * so observation sensors check `PROVOKABLE_NEUTRAL_MOBS` explicitly alongside `isHostileMob`.
 */
export const PROVOKABLE_NEUTRAL_MOBS = new Set([
  "enderman",
  "zombified_piglin",
  "piglin",
  "iron_golem",
  "wolf",
  "bee",
  "polar_bear",
  "panda",
  "dolphin",
  "llama",
  "trader_llama",
  "goat",
  "spider",
  "cave_spider",
]);

const NOCTURNAL_SPIDER_MOBS = new Set(["spider", "cave_spider"]);

/**
 * Returns true for neutral mobs that remain peaceful until provoked (excluding nocturnal spiders
 * which turn hostile in low light on their own). Derived directly from `PROVOKABLE_NEUTRAL_MOBS`.
 */
export function isPassivelyNeutralMob(entityName: string): boolean {
  return PROVOKABLE_NEUTRAL_MOBS.has(entityName) && !NOCTURNAL_SPIDER_MOBS.has(entityName);
}

/** Airborne hostile / combat projectile entity names tracked in 360° observation. */
export const PROJECTILE_ENTITY_NAMES = new Set([
  "arrow",
  "spectral_arrow",
  "trident",
  "fireball",
  "small_fireball",
  "dragon_fireball",
  "wither_skull",
  "shulker_bullet",
  "breeze_wind_charge",
  "wind_charge",
  "llama_spit",
  "potion",
]);

/** Non-mob hazardous transient entities (primed TNT, evoker fangs, lingering clouds). */
const HAZARD_ENTITY_NAMES = new Set(["tnt", "evoker_fangs", "area_effect_cloud"]);

/** Hostile mobs with ranged, beam, trident, or sonic attacks requiring shield/cover tactics. */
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
  "guardian",
  "elder_guardian",
  "drowned",
  "warden",
]);

const RIDEABLE_ANIMAL_NAMES = new Set([
  "horse",
  "donkey",
  "mule",
  "camel",
  "llama",
  "trader_llama",
  "strider",
  "pig",
  "happy_ghast",
]);

const ANIMAL_BREEDING_ITEMS: Readonly<Record<string, readonly string[]>> = {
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
    "pitcher_pod",
  ],
  rabbit: ["dandelion", "carrot", "golden_carrot"],
  horse: ["golden_apple", "golden_carrot", "wheat", "apple", "sugar"],
  donkey: ["golden_apple", "golden_carrot", "wheat", "apple"],
  llama: ["hay_block", "wheat"],
  trader_llama: ["hay_block", "wheat"],
  camel: ["cactus"],
  wolf: [
    "bone",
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
  ],
  cat: ["cod", "salmon"],
  ocelot: ["cod", "salmon"],
  fox: ["sweet_berries", "glow_berries"],
  bee: ["dandelion", "poppy", "cornflower", "oxeye_daisy", "sunflower", "pink_petals"],
  turtle: ["seagrass"],
  panda: ["bamboo"],
  strider: ["warped_fungus"],
  hoglin: ["crimson_fungus"],
  axolotl: ["tropical_fish_bucket"],
  frog: ["slime_ball"],
  sniffer: ["torchflower_seeds"],
  armadillo: ["spider_eye"],
};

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
  if (
    RIDEABLE_ANIMAL_NAMES.has(entityName) ||
    entityName.endsWith("_boat") ||
    entityName.endsWith("_raft") ||
    entityName === "boat" ||
    entityName === "chest_boat" ||
    entityName === "minecart" ||
    entityName.endsWith("_minecart")
  ) {
    return true;
  }
  const registry = getMinecraftRegistry(bot);
  const definition = (
    registry.entitiesByName as Record<string, { category?: string } | undefined>
  )[entityName];
  return definition?.category === "Vehicles";
}

export function getBreedingItemsForAnimal(entityName: string): readonly string[] {
  return ANIMAL_BREEDING_ITEMS[entityName] ?? [];
}
