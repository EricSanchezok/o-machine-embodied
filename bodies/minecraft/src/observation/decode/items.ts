/**
 * `observation/decode/items.ts` — Minecraft 1.21.4 item component & legacy NBT metadata decoder
 * (custom display name, lore, enchantments, potions, durability).
 *
 * Boundary: `observation/decode` only. Imports ONLY `./text.js` (and static `MinecraftRegistry`
 * type).
 */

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
  potion?: string;
  is_custom: boolean;
  item_id?: number;
  max_stack?: number;
  components?: Record<string, unknown>;
  unknown_reason?: string;
}

/**
 * Extracts 1.21.4 item components + legacy NBT metadata so custom plugin/mod items are perceived
 * identically to a human player.
 */
export function extractItemRichInfo(
  rawItem: unknown,
  registry?: MinecraftRegistry,
  maxLoreLines = 6,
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
  };
  if (!item.name) return null;

  let customName: string | undefined;
  const components = item.componentMap;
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

  const enchantments = extractItemEnchantments(item, registry);

  let durabilityPct: number | undefined;
  try {
    const maxDurability = item.maxDurability;
    const durabilityUsed = item.durabilityUsed;
    if (
      typeof maxDurability === "number" &&
      maxDurability > 0 &&
      typeof durabilityUsed === "number"
    ) {
      durabilityPct = Math.max(
        0,
        Math.min(100, Math.round(((maxDurability - durabilityUsed) / maxDurability) * 100)),
      );
    }
  } catch {
    // Ignore unsupported durability metadata shape.
  }

  let potion: string | undefined;
  const potionComponent = components?.get("potion_contents")?.data as
    | Record<string, unknown>
    | undefined;
  if (potionComponent && typeof potionComponent === "object") {
    const potionId = potionComponent["potionId"] ?? potionComponent["potion"];
    if (typeof potionId === "string" || typeof potionId === "number") {
      potion = String(potionId).replace(/^minecraft:/, "");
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
  if (durabilityPct !== undefined) info.durability_pct = durabilityPct;
  if (potion) info.potion = potion;
  return info;
}

function extractItemEnchantments(
  item: {
    enchants?: Array<{ name?: string; lvl?: number }>;
    componentMap?: Map<string, { type?: string; data?: unknown }>;
  },
  registry?: MinecraftRegistry,
): Array<{ name: string; level: number }> {
  const enchantments: Array<{ name: string; level: number }> = [];
  const seenNames = new Set<string>();
  const enchantmentsById = (registry?.enchantments ?? {}) as Record<number, { name?: string }>;

  const appendEnchantment = (rawId: unknown, rawLevel: unknown) => {
    const level = typeof rawLevel === "number" ? rawLevel : 1;
    let name: string | null = null;
    if (typeof rawId === "number") {
      name = enchantmentsById[rawId]?.name ?? `enchant_${rawId}`;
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

/** Decode a protocol stack without changing Mineflayer's live window or logging private NBT. */
export function decodeItemStack(
  value: unknown,
  registry: MinecraftRegistry,
  slot?: number,
): ItemRichInfo | null {
  if (!value || typeof value !== "object") return null;
  const stack = value as {
    itemId?: number;
    itemCount?: number;
    components?: { type: string; data: unknown }[];
  };
  if (stack.itemCount === 0) return null;
  const definition = stack.itemId === undefined ? undefined : registry.items[stack.itemId];
  const componentMap = new Map((stack.components ?? []).map((c) => [c.type, c]));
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
  );
  if (item) {
    item.item_id = stack.itemId;
    item.max_stack =
      Number(componentMap.get("max_stack_size")?.data ?? definition?.stackSize) || undefined;
    item.components = Object.fromEntries(
      [...componentMap]
        .filter(([name]) =>
          [
            "damage",
            "max_damage",
            "max_stack_size",
            "map_id",
            "potion_contents",
            "custom_model_data",
            "dyed_color",
            "rarity",
            "repair_cost",
            "trim",
            "fire_resistant",
            "food",
            "consumable",
            "unbreakable",
            "glider",
            "item_model",
            "instrument",
          ].includes(name),
        )
        .map(([name, component]) => [name, component.data]),
    );
    if (!Object.keys(item.components).length) delete item.components;
    if (!definition) item.unknown_reason = "unrecognized_item_id";
  }
  return item;
}
