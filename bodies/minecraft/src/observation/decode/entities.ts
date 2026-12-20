/**
 * `observation/decode/entities.ts` — Entity display name and hologram text decoder
 * (LevelledMobs custom names, NPC labels, Waystone/Brewery/Grave `armor_stand` & `text_display`).
 *
 * Boundary: `observation/decode` only. Imports ONLY `./text.js`.
 */

import {
  VILLAGER_BIOME_TYPE_NAMES,
  VILLAGER_CAREER_LEVEL_NAMES,
  VILLAGER_PROFESSION_NAMES,
} from "../../knowledge/agriculture.js";
import type { MinecraftRegistry } from "../../knowledge/registry.js";
import {
  decodeItemStack,
  extractItemRichInfo,
  type ItemRichInfo,
  type ServerItemRegistries,
} from "./items.js";
import { extractComponentPlainText } from "./text.js";

/** A spawn packet can precede its stack metadata, even in the same server tick. */
export function decodeDroppedItem<T>(entity: { getDroppedItem?: () => T | null }) {
  try {
    return entity.getDroppedItem?.() ?? null;
  } catch {
    return null;
  }
}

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
  if (/[❤♥★☆⚔☠༻༺]|ꓧꓑ|ꓡꓦꓡ|\b\d+\s*\/\s*\d+\b|\bHP\b/i.test(clean)) return true;
  const speciesWord = entityName.replaceAll("_", " ").trim();
  if (speciesWord && new RegExp(`\\b${speciesWord}\\b`, "i").test(clean) && /\d/.test(clean)) {
    return true;
  }
  return false;
}

/**
 * Normalizes noisy RPG plugin mob display names (e.g. LevelledMobs Unicode homoglyphs & raw
 * translation keys like `ꓡꓦꓡ18 ༺ entity.minecraft.phantom༻ 38ꓧꓑ`) into compact, readable labels
 * such as `phantom(Lv18, 38HP)`. Preserves genuine player-assigned names and custom boss titles.
 */
export function normalizeMobDisplayName(
  rawDisplayName: string | null | undefined,
  speciesName: string,
  rawCustomNameMeta?: unknown,
): string | null {
  if (!rawDisplayName) return null;
  const trimmed = rawDisplayName.trim();
  if (!trimmed) return null;
  if (!isPluginGeneratedMobLabel(trimmed, speciesName, rawCustomNameMeta)) {
    return trimmed;
  }
  const levelMatch = trimmed.match(/(?:ꓡꓦꓡ|\b(?:lv|lvl|level)\.?)\s*(\d+)/i);
  const hpMatch =
    trimmed.match(/(\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?)\s*(?:ꓧꓑ|hp\b|[❤♥])/i) ??
    trimmed.match(/(?:ꓧꓑ|\bhp\b|[❤♥])\s*(\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?)/i);
  const tags: string[] = [];
  if (levelMatch?.[1]) tags.push(`Lv${levelMatch[1]}`);
  if (hpMatch?.[1]) tags.push(`${hpMatch[1].replace(/\s+/g, "")}HP`);
  if (tags.length === 0) return null;
  return `${speciesName}(${tags.join(", ")})`;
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

export interface DecodedAnimalMetadata {
  is_baby: boolean;
  tamed: boolean;
  sitting: boolean;
  owner_uuid: string | null;
  sheared?: boolean;
  wool_color?: number;
  armadillo_state?: number;
  bee_anger?: number;
  has_egg?: boolean;
}

export interface DecodedVillagerMetadata {
  is_baby: boolean;
  is_wandering_trader: boolean;
  type_id: number;
  type_name: string;
  profession_id: number;
  profession_name: string;
  level: number;
  level_name: string;
  unhappy_ticks: number;
}

export interface DecodedFishingBobberMetadata {
  biting: boolean;
  hooked_entity_id: number | null;
}

export function getMetadataByKey(
  entity: { name?: string; metadata?: unknown[] },
  registry: MinecraftRegistry | undefined,
  key: string,
  fallbackIndex?: number,
): unknown {
  const meta = Array.isArray(entity.metadata) ? entity.metadata : [];
  const entityDef = entity.name
    ? (registry?.entitiesByName as Record<string, { metadataKeys?: string[] } | undefined>)?.[
        entity.name
      ]
    : undefined;
  const idx = entityDef?.metadataKeys?.indexOf(key) ?? -1;
  if (idx >= 0) return meta[idx];
  return fallbackIndex !== undefined ? meta[fallbackIndex] : undefined;
}

/**
 * Decodes Java 1.21.4 animal/pet metadata cleanly via `registry.entitiesByName[name].metadataKeys`
 * (falling back to standard 1.21.4 indices when registry metadataKeys are unavailable).
 */
export function decodeAnimalMetadata(
  entity: unknown,
  registry?: MinecraftRegistry,
): DecodedAnimalMetadata {
  if (!entity || typeof entity !== "object") {
    return { is_baby: false, tamed: false, sitting: false, owner_uuid: null };
  }
  const ent = entity as { name?: string; metadata?: unknown[] };
  const name = ent.name ?? "";
  const babyVal = getMetadataByKey(ent, registry, "baby", 16);
  const is_baby = babyVal === true;

  let tamed = false;
  let sitting = false;
  let owner_uuid: string | null = null;

  if (TAMEABLE_ENTITY_NAMES.has(name)) {
    const flagsVal = getMetadataByKey(ent, registry, "flags", 17);
    if (typeof flagsVal === "number") {
      sitting = (flagsVal & 0x01) !== 0;
      tamed = (flagsVal & 0x04) !== 0;
    }
    const rawOwner = getMetadataByKey(ent, registry, "owneruuid", 18);
    if (typeof rawOwner === "string" && rawOwner.trim()) {
      owner_uuid = rawOwner.trim();
      tamed = true;
    }
  } else if (ABSTRACT_HORSE_ENTITY_NAMES.has(name)) {
    const flagsVal = getMetadataByKey(ent, registry, "flags", 17);
    if (typeof flagsVal === "number") {
      tamed = (flagsVal & 0x02) !== 0;
    }
  } else if (name === "fox") {
    const trusted0 = getMetadataByKey(ent, registry, "trusted_0");
    const trusted1 = getMetadataByKey(ent, registry, "trusted_1");
    if (typeof trusted0 === "string" && trusted0.trim()) {
      owner_uuid = trusted0.trim();
      tamed = true;
    } else if (typeof trusted1 === "string" && trusted1.trim()) {
      owner_uuid = trusted1.trim();
      tamed = true;
    }
  }

  const result: DecodedAnimalMetadata = { is_baby, tamed, sitting, owner_uuid };
  if (name === "sheep") {
    const woolByte = getMetadataByKey(ent, registry, "wool", 17);
    if (typeof woolByte === "number") {
      result.sheared = (woolByte & 0x10) !== 0;
      result.wool_color = woolByte & 0x0f;
    }
  } else if (name === "armadillo") {
    const state = getMetadataByKey(ent, registry, "armadillo_state", 17);
    if (typeof state === "number") result.armadillo_state = state;
  } else if (name === "bee") {
    const anger = getMetadataByKey(ent, registry, "remaining_anger_time", 18);
    if (typeof anger === "number") result.bee_anger = anger;
  } else if (name === "turtle") {
    const hasEgg = getMetadataByKey(ent, registry, "has_egg");
    if (typeof hasEgg === "boolean") result.has_egg = hasEgg;
  }
  return result;
}

/**
 * Decodes Java 1.21.4 `villager` & `wandering_trader` metadata (`villager_data`: type,
 * profession `0..14`, career level `1..5`, baby flag, unhappy ticks).
 */
export function decodeVillagerMetadata(
  entity: unknown,
  registry?: MinecraftRegistry,
): DecodedVillagerMetadata | null {
  if (!entity || typeof entity !== "object") return null;
  const ent = entity as { name?: string; metadata?: unknown[] };
  if (ent.name !== "villager" && ent.name !== "wandering_trader") return null;
  const is_baby = getMetadataByKey(ent, registry, "baby", 16) === true;
  const unhappyRaw = getMetadataByKey(ent, registry, "unhappy_counter", 17);
  const unhappy_ticks = typeof unhappyRaw === "number" && Number.isFinite(unhappyRaw) ? unhappyRaw : 0;

  if (ent.name === "wandering_trader") {
    return {
      is_baby,
      is_wandering_trader: true,
      type_id: 2,
      type_name: "plains",
      profession_id: -1,
      profession_name: "wandering_trader",
      level: 1,
      level_name: "wandering_trader",
      unhappy_ticks,
    };
  }

  const rawData = getMetadataByKey(ent, registry, "villager_data", 18) as
    | { villagerType?: number; villagerProfession?: number; level?: number }
    | undefined;
  const type_id =
    typeof rawData?.villagerType === "number" && Number.isFinite(rawData.villagerType)
      ? rawData.villagerType
      : 2;
  const profession_id =
    typeof rawData?.villagerProfession === "number" && Number.isFinite(rawData.villagerProfession)
      ? rawData.villagerProfession
      : 0;
  const level =
    typeof rawData?.level === "number" && Number.isFinite(rawData.level) ? rawData.level : 1;

  return {
    is_baby,
    is_wandering_trader: false,
    type_id,
    type_name: VILLAGER_BIOME_TYPE_NAMES[type_id] ?? `type_${type_id}`,
    profession_id,
    profession_name: VILLAGER_PROFESSION_NAMES[profession_id] ?? `profession_${profession_id}`,
    level,
    level_name: VILLAGER_CAREER_LEVEL_NAMES[level] ?? `level_${level}`,
    unhappy_ticks,
  };
}

/**
 * Decodes Java 1.21.4 displayed item metadata for `item_frame`, `glow_item_frame` (metadata key
 * `item`, fallback index 8), and `item_display` (`item_stack`, fallback index 23). Handles both
 * raw protocol stacks (`{ itemId, itemCount, components }`) and Mineflayer `Item` objects.
 */
export function decodeEntityDisplayedItem(
  entity: unknown,
  registry?: MinecraftRegistry,
  serverRegistries?: ServerItemRegistries,
): ItemRichInfo | null {
  if (!entity || typeof entity !== "object") return null;
  const ent = entity as { name?: string; metadata?: unknown[] };
  if (
    ent.name !== "item_frame" &&
    ent.name !== "glow_item_frame" &&
    ent.name !== "item_display"
  ) {
    return null;
  }
  const raw =
    ent.name === "item_display"
      ? getMetadataByKey(ent, registry, "item_stack", 23)
      : getMetadataByKey(ent, registry, "item", 8);
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  let decoded: ItemRichInfo | null = null;
  if ("itemId" in rec && "itemCount" in rec && registry) {
    decoded = decodeItemStack(rec, registry, undefined, serverRegistries);
  } else if (typeof rec.name === "string") {
    decoded = extractItemRichInfo(rec, registry, 4, serverRegistries);
  } else if (typeof rec.itemId === "number" && registry) {
    decoded = decodeItemStack({ ...rec, itemCount: rec.itemCount ?? 1 }, registry, undefined, serverRegistries);
  }
  if (!decoded || !decoded.name || decoded.name === "air" || decoded.name === "unknown_item") {
    return null;
  }
  return decoded;
}

/**
 * Decodes Java 1.21.4 `fishing_bobber` entity metadata (`hooked_entity` at key 8, `biting` boolean
 * at key 9) for 100% server-authoritative bite detection.
 */
export function decodeFishingBobberMetadata(
  entity: unknown,
  registry?: MinecraftRegistry,
): DecodedFishingBobberMetadata {
  if (!entity || typeof entity !== "object") {
    return { biting: false, hooked_entity_id: null };
  }
  const ent = entity as { name?: string; metadata?: unknown[] };
  const hookedRaw = getMetadataByKey(ent, registry, "hooked_entity", 8);
  const bitingRaw = getMetadataByKey(ent, registry, "biting", 9);
  const hooked_entity_id =
    typeof hookedRaw === "number" && hookedRaw > 0 ? hookedRaw - 1 : null;
  return {
    biting: bitingRaw === true,
    hooked_entity_id,
  };
}
