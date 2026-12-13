/**
 * `observation/decode/entities.ts` — Entity display name and hologram text decoder
 * (LevelledMobs custom names, NPC labels, Waystone/Brewery/Grave `armor_stand` & `text_display`).
 *
 * Boundary: `observation/decode` only. Imports ONLY `./text.js`.
 */

import { extractComponentPlainText } from "./text.js";

/**
 * Extracts a clean display name / hologram text from any Minecraft entity.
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
    // Java 1.21.4 uses 22 for glow color, 23 for text, and 24 for line width.
    if (candidate.name === "text_display")
      return extractComponentPlainText(candidate.metadata[23]) || null;
  }

  return null;
}

export interface AnimalProtectionMeta {
  hasCustomName: boolean;
  customName: string | null;
  isBaby: boolean;
  isTamed: boolean;
  isLeashed: boolean;
}

const TAMEABLE_ENTITY_NAMES = new Set(["wolf", "cat", "parrot"]);
const ABSTRACT_HORSE_ENTITY_NAMES = new Set([
  "horse",
  "donkey",
  "mule",
  "skeleton_horse",
  "zombie_horse",
  "llama",
  "trader_llama",
  "camel",
]);
const AGEABLE_ANIMAL_NAMES = new Set([
  "cow",
  "mooshroom",
  "pig",
  "sheep",
  "chicken",
  "rabbit",
  "goat",
  "fox",
  "panda",
  "polar_bear",
  "turtle",
  "bee",
  "axolotl",
  "sniffer",
  "armadillo",
  "hoglin",
  "strider",
  ...TAMEABLE_ENTITY_NAMES,
  ...ABSTRACT_HORSE_ENTITY_NAMES,
]);

function containsEntityTranslationKey(raw: unknown, depth = 0): boolean {
  if (depth > 8 || raw === null || raw === undefined) return false;
  if (typeof raw === "string") {
    return raw.includes("entity.minecraft.");
  }
  if (Array.isArray(raw)) {
    return raw.some((item) => containsEntityTranslationKey(item, depth + 1));
  }
  if (typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (k === "translate" && typeof v === "string" && v.startsWith("entity.")) return true;
      if (
        k === "translate" &&
        v &&
        typeof v === "object" &&
        typeof (v as { value?: unknown }).value === "string" &&
        ((v as { value: string }).value.startsWith("entity.") ||
          (v as { value: string }).value.includes("entity.minecraft."))
      ) {
        return true;
      }
      if (containsEntityTranslationKey(v, depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Distinguishes automated RPG-level / health-bar plugin nametags (LevelledMobs, MythicMobs,
 * HealthBar: `translate: "entity.minecraft.*"`, `Lv.3`, `Lvl 5`, `❤`, `♥`, `HP`, Unicode `ꓧꓑ`,
 * `༻`, or `<Species> 3`) from genuine player anvil name-tags (e.g. `EricsPet`, `Fluffy`).
 */
export function isPluginGeneratedMobLabel(
  customName: string,
  entityName: string,
  rawCustomNameMeta?: unknown,
): boolean {
  if (rawCustomNameMeta !== undefined && containsEntityTranslationKey(rawCustomNameMeta)) {
    return true;
  }
  const clean = customName.trim();
  if (!clean) return false;
  if (/\b(?:lv|lvl|level)\s*\.?\s*\d+\b/i.test(clean)) return true;
  if (/[❤♥★☆⚔☠༻༺]|ꓧꓑ|\b\d+\s*\/\s*\d+\b|\bHP\b/i.test(clean)) return true;
  const speciesWord = entityName.replaceAll("_", " ").trim();
  if (speciesWord && new RegExp(`\\b${speciesWord}\\b`, "i").test(clean) && /\d/.test(clean)) {
    return true;
  }
  return false;
}

/**
 * Decodes Java 1.21.4 entity metadata protection signals so autonomous hunting never kills
 * named pets, tamed companions, leashed animals, or baby animals (which drop zero loot).
 *
 * Java 1.21.4 Entity metadata indices:
 * - 2: Entity custom_name (`Optional<Component>`)
 * - 16: AgeableMob `DATA_BABY_ID` (boolean)
 * - 17: TameableAnimal `DATA_FLAGS_ID` (byte; bit 0x04 = tamed) OR AbstractHorse `DATA_ID_FLAGS`
 *       (byte; bit 0x02 = tamed)
 */
export function inspectAnimalProtectionMeta(entity: unknown): AnimalProtectionMeta {
  if (!entity || typeof entity !== "object") {
    return {
      hasCustomName: false,
      customName: null,
      isBaby: false,
      isTamed: false,
      isLeashed: false,
    };
  }
  const candidate = entity as {
    name?: string;
    customName?: unknown;
    metadata?: unknown[];
    leashHolder?: unknown;
  };
  const customName = extractEntityDisplayName(entity);
  const name = candidate.name ?? "";
  const meta = Array.isArray(candidate.metadata) ? candidate.metadata : [];

  const isBaby = AGEABLE_ANIMAL_NAMES.has(name) && meta[16] === true;
  let isTamed = false;
  if (TAMEABLE_ENTITY_NAMES.has(name) && typeof meta[17] === "number") {
    isTamed = (meta[17] & 0x04) !== 0;
  } else if (ABSTRACT_HORSE_ENTITY_NAMES.has(name) && typeof meta[17] === "number") {
    isTamed = (meta[17] & 0x02) !== 0;
  }
  const isLeashed = Boolean(candidate.leashHolder);
  const isPlayerCustomName = Boolean(
    customName && !isPluginGeneratedMobLabel(customName, name, candidate.customName ?? meta[2]),
  );

  return {
    hasCustomName: isPlayerCustomName,
    customName,
    isBaby,
    isTamed,
    isLeashed,
  };
}
