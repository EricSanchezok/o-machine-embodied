import type { MinecraftRegistry } from "./registry.js";
import { parseToolTier } from "./resources.js";

/**
 * Valuable tools (diamond, netherite, or any enchanted tool) are never auto-equipped once
 * remaining durability drops at or below this floor so enchanted/high-tier gear never shatters.
 */
export const VALUABLE_TOOL_DURABILITY_FLOOR = 12;

export interface ItemDurabilityInfo {
  max: number;
  used: number;
  remaining: number;
  pct: number;
}

/**
 * Reads exact Java 1.21.4 item durability from `componentMap.get('damage')` or `durabilityUsed`.
 */
export function getItemDurabilityInfo(
  item: {
    name: string;
    maxDurability?: number;
    durabilityUsed?: number;
    componentMap?: Map<string, { data?: unknown }>;
  },
  registry?: MinecraftRegistry,
): ItemDurabilityInfo | null {
  const override = item.componentMap?.get("max_damage")?.data;
  const maximum = typeof override === "number" ? override : item.maxDurability;
  const max = maximum ?? registry?.itemsByName[item.name]?.maxDurability;
  if (!max || !Number.isFinite(max) || max <= 0) return null;

  let used = 0;
  const dmgComp = item.componentMap?.get("damage")?.data;
  if (typeof dmgComp === "number" && Number.isFinite(dmgComp)) {
    used = dmgComp;
  } else if (typeof item.durabilityUsed === "number" && Number.isFinite(item.durabilityUsed)) {
    used = item.durabilityUsed;
  }
  const remaining = Math.max(0, Math.min(max, max - used));
  // Keep integer readouts except where rounding would imply broken or unused.
  const percent = (remaining / max) * 100;
  const rounded = Math.round(percent);
  return { max, used, remaining, pct: rounded === 0 || rounded === 100 ? percent : rounded };
}

/**
 * Returns true if breaking this tool would be a painful loss (diamond/netherite or enchanted).
 */
export function isValuableProtectedTool(
  itemName: string,
  enchants: ReadonlyArray<{ name: string; level: number }>,
): boolean {
  const tier = parseToolTier(itemName);
  return tier === "diamond" || tier === "netherite" || enchants.length > 0;
}
