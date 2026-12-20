/**
 * `observation/decode/items.ts` — Minecraft 1.21.4 item component & legacy NBT metadata decoder
 * (custom display name, lore, enchantments, potions, durability, containers/books/bundles/etc.).
 *
 * Boundary: `observation/decode` only. Imports ONLY `./text.js` (and static `MinecraftRegistry`
 * type).
 */

import { getItemDurabilityInfo } from "../../knowledge/durability.js";
import { JAVA_1214_BUILTIN_POTION_IDS } from "../../knowledge/economy.js";
import type { MinecraftRegistry } from "../../knowledge/registry.js";
import { extractComponentPlainText } from "./text.js";

export interface ItemRichInfo {
  name: string;
  count: number;
  slot?: number;
  custom_name?: string;
  lore?: string[];
  enchants?: Array<{ name: string; level: number }>;
  durability_pct?: number;
  durability_remaining?: number;
  durability_max?: number;
  repair_cost?: number;
  potion?: string;
  customEffects?: boolean;
  firework?: { flight_duration: number; has_explosions: boolean };
  is_custom: boolean;
  item_id?: number;
  max_stack?: number;
  components?: Record<string, unknown>;
  removed_components?: string[];
  unknown_reason?: string;
}

export interface ServerItemRegistries {
  enchantments?: readonly string[];
  potions?: readonly string[];
}

const PRIVATE_ITEM_COMPONENTS = new Set(["custom_data", "profile"]);
const SURFACED_TOP_LEVEL_COMPONENTS = new Set([
  "custom_name",
  "item_name",
  "lore",
  "enchantments",
  "stored_enchantments",
]);

function normalizeComponentValue(
  value: unknown,
  registry: MinecraftRegistry | undefined,
  serverRegistries: ServerItemRegistries | undefined,
  depth = 0,
): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return value;
  if (ArrayBuffer.isView(value)) return { bytes: value.byteLength };
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((entry) => {
      if (
        entry &&
        typeof entry === "object" &&
        "itemCount" in (entry as Record<string, unknown>) &&
        registry
      ) {
        return decodeItemStack(entry, registry, undefined, serverRegistries, depth + 1);
      }
      return normalizeComponentValue(entry, registry, serverRegistries, depth + 1);
    });
  }
  const record = value as Record<string, unknown>;
  if ("itemCount" in record && "itemId" in record && registry) {
    return decodeItemStack(record, registry, undefined, serverRegistries, depth + 1);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (PRIVATE_ITEM_COMPONENTS.has(k)) continue;
    if ((k === "text" || k === "raw" || k === "filtered") && typeof v === "object") {
      const rendered = extractComponentPlainText(v);
      if (rendered) out[k] = rendered;
      continue;
    }
    out[k] = normalizeComponentValue(v, registry, serverRegistries, depth + 1);
  }
  return out;
}

/**
 * Extracts 1.21.4 item components + legacy NBT metadata so custom plugin/mod items are perceived
 * identically to a human player.
 */
export function extractItemRichInfo(
  rawItem: unknown,
  registry?: MinecraftRegistry,
  maxLoreLines = 6,
  serverRegistries?: ServerItemRegistries,
): ItemRichInfo | null {
  if (!rawItem || typeof rawItem !== "object") return null;
  const item = rawItem as {
    name?: string;
    count?: number;
    slot?: number;
    customName?: unknown;
    customLore?: unknown;
    enchants?: Array<{ name?: string; lvl?: number }>;
    maxDurability?: number;
    durabilityUsed?: number;
    componentMap?: Map<string, { type?: string; data?: unknown }>;
    components?: Array<{ type?: string; data?: unknown }>;
  };
  if (!item.name) return null;

  let customName: string | undefined;
  const components =
    item.componentMap ??
    (Array.isArray(item.components)
      ? new Map(
          item.components
            .filter((c): c is { type: string; data?: unknown } => Boolean(c?.type))
            .map((c) => [c.type, c]),
        )
      : undefined);
  const rawNameComponent =
    components?.get("custom_name")?.data ?? components?.get("item_name")?.data;
  if (rawNameComponent !== undefined && rawNameComponent !== null) {
    const cleaned = extractComponentPlainText(rawNameComponent);
    if (cleaned) customName = cleaned;
  } else if (item.customName) {
    const cleaned = extractComponentPlainText(item.customName);
    if (cleaned) customName = cleaned;
  }

  let lore: string[] | undefined;
  const rawLore = components?.get("lore")?.data ?? item.customLore;
  if (Array.isArray(rawLore) && rawLore.length > 0) {
    const loreLines: string[] = [];
    for (const line of rawLore) {
      if (loreLines.length >= maxLoreLines) break;
      const cleaned = extractComponentPlainText(line);
      if (cleaned) loreLines.push(cleaned);
    }
    if (loreLines.length > 0) lore = loreLines;
  }

  const enchantments = extractItemEnchantments(item, registry, serverRegistries);

  let potion: string | undefined;
  const potionComponent = components?.get("potion_contents")?.data as
    | Record<string, unknown>
    | undefined;
  if (potionComponent && typeof potionComponent === "object") {
    const potionId = potionComponent["potionId"] ?? potionComponent["potion"];
    if (typeof potionId === "number") {
      const resolved =
        serverRegistries?.potions?.[potionId] ?? JAVA_1214_BUILTIN_POTION_IDS[potionId];
      potion = resolved ? resolved.replace(/^minecraft:/, "") : String(potionId);
    } else if (typeof potionId === "string") {
      potion = potionId.replace(/^minecraft:/, "");
    }
  }

  let firework: { flight_duration: number; has_explosions: boolean } | undefined;
  if (item.name === "firework_rocket") {
    const fwComponent = components?.get("fireworks")?.data as
      | { flight_duration?: unknown; flightDuration?: unknown; explosions?: unknown }
      | undefined;
    const legacyFw = (
      item as { nbt?: { value?: { Fireworks?: { value?: Record<string, { value?: unknown }> } } } }
    ).nbt?.value?.Fireworks?.value;
    if (fwComponent && typeof fwComponent === "object") {
      const durRaw = fwComponent.flight_duration ?? fwComponent.flightDuration ?? 1;
      const expl = fwComponent.explosions;
      firework = {
        flight_duration: Number.isFinite(Number(durRaw)) ? Number(durRaw) : 1,
        has_explosions: Array.isArray(expl) && expl.length > 0,
      };
    } else if (legacyFw && typeof legacyFw === "object") {
      const durRaw = legacyFw["Flight"]?.value ?? 1;
      const explVal = (legacyFw["Explosions"]?.value as { value?: unknown[] } | undefined)?.value;
      firework = {
        flight_duration: Number.isFinite(Number(durRaw)) ? Number(durRaw) : 1,
        has_explosions: Array.isArray(explVal) && explVal.length > 0,
      };
    } else {
      firework = { flight_duration: 1, has_explosions: false };
    }
  }

  const hasCustomData = Boolean(components?.has("custom_data"));
  const isCustom = Boolean(customName || (lore && lore.length > 0) || hasCustomData);

  const info: ItemRichInfo = {
    name: item.name,
    count: typeof item.count === "number" ? item.count : 1,
    is_custom: isCustom,
  };
  if (typeof item.slot === "number") info.slot = item.slot;
  if (customName) info.custom_name = customName;
  if (lore) info.lore = lore;
  if (enchantments.length > 0) info.enchants = enchantments;
  try {
    const durability = getItemDurabilityInfo(
      {
        name: item.name,
        maxDurability: item.maxDurability,
        durabilityUsed: item.durabilityUsed,
        componentMap: components,
      },
      registry,
    );
    const used = components?.get("damage")?.data ?? item.durabilityUsed;
    if (durability && Number.isFinite(used)) {
      info.durability_pct = durability.pct;
      info.durability_remaining = durability.remaining;
      info.durability_max = durability.max;
    }
  } catch {
    // A client may not support this component shape. Leave the remaining budget unknown.
  }

  const rawRepairCost = components?.get("repair_cost")?.data;
  if (typeof rawRepairCost === "number" && Number.isFinite(rawRepairCost) && rawRepairCost > 0) {
    info.repair_cost = rawRepairCost;
  }
  if (potion) info.potion = potion;
  const effects = potionComponent?.customEffects ?? potionComponent?.custom_effects;
  if (effects != null && (!Array.isArray(effects) || effects.length > 0)) info.customEffects = true;
  if (firework) info.firework = firework;
  const rawTrim = components?.get("trim")?.data;
  if (rawTrim !== undefined && rawTrim !== null) {
    info.components = {
      ...(info.components ?? {}),
      trim: normalizeComponentValue(rawTrim, registry, serverRegistries, 1),
    };
  }
  return info;
}

export function extractItemEnchantments(
  item: {
    enchants?: Array<{ name?: string; lvl?: number }>;
    componentMap?: Map<string, { type?: string; data?: unknown }>;
  },
  registry?: MinecraftRegistry,
  serverRegistries?: ServerItemRegistries,
): Array<{ name: string; level: number }> {
  const enchantments: Array<{ name: string; level: number }> = [];
  const seenNames = new Set<string>();
  const enchantmentsById = (registry?.enchantments ?? {}) as Record<number, { name?: string }>;

  const appendEnchantment = (rawId: unknown, rawLevel: unknown) => {
    const level = typeof rawLevel === "number" ? rawLevel : 1;
    let name: string | null = null;
    if (typeof rawId === "number") {
      const serverName = serverRegistries?.enchantments?.[rawId];
      name = serverName
        ? serverName.replace(/^minecraft:/, "")
        : (enchantmentsById[rawId]?.name ?? `enchant_${rawId}`);
    } else if (typeof rawId === "string" && rawId.trim()) {
      name = rawId.replace(/^minecraft:/, "");
    }
    if (!name || seenNames.has(name)) return;
    seenNames.add(name);
    enchantments.push({ name, level });
  };

  for (const componentKey of ["enchantments", "stored_enchantments"]) {
    const componentData = item.componentMap?.get(componentKey)?.data as
      | Record<string, unknown>
      | undefined;
    if (!componentData || typeof componentData !== "object") continue;
    const rawList = componentData["enchantments"] ?? componentData["levels"] ?? componentData;
    if (Array.isArray(rawList)) {
      for (const entry of rawList) {
        if (entry && typeof entry === "object") {
          const entryRecord = entry as Record<string, unknown>;
          appendEnchantment(
            entryRecord["id"] ?? entryRecord["name"],
            entryRecord["level"] ?? entryRecord["lvl"],
          );
        }
      }
    } else if (rawList && typeof rawList === "object") {
      for (const [key, value] of Object.entries(rawList as Record<string, unknown>)) {
        if (key === "showTooltip") continue;
        const numericKey = Number(key);
        appendEnchantment(Number.isFinite(numericKey) ? numericKey : key, value);
      }
    }
  }

  if (enchantments.length === 0) {
    try {
      const legacyEnchants = item.enchants;
      if (Array.isArray(legacyEnchants)) {
        for (const entry of legacyEnchants) {
          if (entry?.name) appendEnchantment(entry.name, entry.lvl ?? 1);
        }
      }
    } catch {
      // prismarine-item legacy getter can throw on 1.21.4 component items.
    }
  }
  return enchantments;
}

/**
 * Decode a protocol stack without mutating Mineflayer's live window or leaking private NBT.
 * Preserves all non-private 1.21.4 item components (shulker `container`, `bundle_contents`,
 * books, attribute modifiers, trim, etc.) and tracks `removeComponents`.
 */
export function decodeItemStack(
  value: unknown,
  registry: MinecraftRegistry,
  slot?: number,
  serverRegistries?: ServerItemRegistries,
  depth = 0,
): ItemRichInfo | null {
  if (depth > 6 || !value || typeof value !== "object") return null;
  const stack = value as {
    itemId?: number;
    itemCount?: number;
    components?: { type: string; data: unknown }[];
    removeComponents?: Array<string | { type?: string }>;
  };
  if (
    typeof stack.itemCount !== "number" ||
    !Number.isInteger(stack.itemCount) ||
    stack.itemCount <= 0
  ) {
    return null;
  }
  const definition = stack.itemId === undefined ? undefined : registry.items[stack.itemId];
  const componentMap = new Map((stack.components ?? []).map((c) => [c.type, c]));
  const removedNames: string[] = [];
  for (const rem of stack.removeComponents ?? []) {
    const name = typeof rem === "string" ? rem : rem?.type;
    if (name) {
      removedNames.push(name.replace(/^minecraft:/, ""));
      componentMap.delete(name);
    }
  }

  const item = extractItemRichInfo(
    {
      name: definition?.name ?? "unknown_item",
      count: stack.itemCount,
      maxDurability: componentMap.get("max_damage")?.data ?? definition?.maxDurability,
      durabilityUsed: componentMap.get("damage")?.data ?? 0,
      componentMap,
      slot,
    },
    registry,
    Infinity,
    serverRegistries,
  );
  if (item) {
    item.item_id = stack.itemId;
    item.max_stack =
      Number(componentMap.get("max_stack_size")?.data ?? definition?.stackSize) || undefined;
    const generalComponents: Record<string, unknown> = {};
    for (const [name, component] of componentMap) {
      if (PRIVATE_ITEM_COMPONENTS.has(name) || SURFACED_TOP_LEVEL_COMPONENTS.has(name)) continue;
      generalComponents[name] = normalizeComponentValue(
        component.data,
        registry,
        serverRegistries,
        depth + 1,
      );
    }
    if (Object.keys(generalComponents).length > 0) item.components = generalComponents;
    if (removedNames.length > 0) item.removed_components = removedNames;
    if (!definition) item.unknown_reason = "unrecognized_item_id";
  }
  return item;
}

/** A label or unknown mixture cannot establish the effect of a remedy. */
export function restorativeEffect(info: ItemRichInfo | null) {
  if (!info?.potion || info.customEffects || info.is_custom) return;
  if (/^(?:strong_|long_)?(?:healing|regeneration|fire_resistance)$/.test(info.potion))
    return info.potion;
}

export function beneficialSplash(info: ItemRichInfo | null): boolean {
  if (info?.name !== "splash_potion") return false;
  const effect = restorativeEffect(info);
  return !!effect && !effect.endsWith("fire_resistance");
}
