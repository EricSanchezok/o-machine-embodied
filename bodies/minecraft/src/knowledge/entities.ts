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

/** A predicted pass through another player alone does not endanger the
 * avatar by splash or knockback from an area effect. */
export const DIRECT_IMPACT_PROJECTILES = new Set([
  "arrow",
  "spectral_arrow",
  "trident",
  "small_fireball",
  "shulker_bullet",
  "llama_spit",
]);

/**
 * Airborne projectiles physically mitigated by a raised offhand shield in Java 1.21.4.
 * Explicitly excludes splash/lingering `potion` (magic AoE bypasses shields and slows movement),
 * `dragon_fireball`, and `wither_skull` — those must be dodged laterally rather than shield-braced.
 */
export const SHIELD_BLOCKABLE_PROJECTILE_NAMES = new Set([
  ...DIRECT_IMPACT_PROJECTILES,
  "fireball",
  "breeze_wind_charge",
  "wind_charge",
]);

/** Airborne combat projectiles tracked in observation. */
export const PROJECTILE_ENTITY_NAMES = new Set([
  ...SHIELD_BLOCKABLE_PROJECTILE_NAMES,
  "dragon_fireball",
  "wither_skull",
  "potion",
]);

export function isShieldBlockableProjectile(projectileName: string | null | undefined): boolean {
  return Boolean(projectileName && SHIELD_BLOCKABLE_PROJECTILE_NAMES.has(projectileName));
}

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

export function isHostileMob(bot: Bot | null | undefined, entityName: string): boolean {
  if (!entityName || NON_COMBAT_HOSTILE_ENTITIES.has(entityName)) return false;
  const registry = getMinecraftRegistry(bot);
  const definition = (
    registry.entitiesByName as Record<string, { type?: string; category?: string } | undefined>
  )[entityName];
  if (!definition) return false;
  return definition.category === "Hostile mobs" || definition.type === "hostile";
}

/** Utility/container minecart entities that are interactive rather than rideable mounts. */
export const NON_RIDEABLE_MINECART_NAMES = new Set([
  "chest_minecart",
  "hopper_minecart",
  "furnace_minecart",
  "tnt_minecart",
  "spawner_minecart",
  "command_block_minecart",
]);

export function isVehicleOrMount(bot: Bot | null | undefined, entityName: string): boolean {
  if (!entityName || NON_RIDEABLE_MINECART_NAMES.has(entityName)) return false;
  if (
    RIDEABLE_ANIMAL_NAMES.has(entityName) ||
    entityName.endsWith("_boat") ||
    entityName.endsWith("_raft") ||
    entityName === "boat" ||
    entityName === "chest_boat" ||
    entityName === "minecart"
  ) {
    return true;
  }
  const registry = getMinecraftRegistry(bot);
  const definition = (
    registry.entitiesByName as Record<string, { category?: string } | undefined>
  )[entityName];
  return definition?.category === "Vehicles";
}
