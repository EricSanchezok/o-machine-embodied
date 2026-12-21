import { isDeepStrictEqual } from "node:util";
import type { Bot } from "mineflayer";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { extractItemRichInfo } from "../decode/items.js";
import type { ObservationStore } from "../record/store.js";
import { readCarriedItems, readPlayerSlots } from "./inventory.js";

/** Keep equality local. Components can contain private text and must never enter a receipt. */
export function sameStackAs(item: unknown) {
  function identity(value: unknown) {
    const it = value as Record<string, unknown> | null;
    if (!it?.name) return null;
    const components =
      it.componentMap instanceof Map && it.componentMap.size
        ? [...it.componentMap.values()]
        : it.components;
    return structuredClone([
      it.name,
      it.metadata ?? 0,
      // Some drivers expose damage as a plain field instead of an NBT or component value.
      Object.getOwnPropertyDescriptor(it, "durabilityUsed")?.value ?? 0,
      it.nbt ?? null,
      it.customName ?? null,
      Array.isArray(components)
        ? components.slice().sort((a, b) => String(a.type).localeCompare(String(b.type)))
        : [],
      it.removedComponents ?? it.removeComponents ?? [],
    ]);
  }
  const snapshot = identity(item);
  return (other: unknown) => snapshot !== null && isDeepStrictEqual(snapshot, identity(other));
}

export function parseNumericInventorySlot(raw: string | number | undefined): number | undefined {
  if (typeof raw === "number" && Number.isInteger(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isInteger(parsed)) return parsed;
    }
  }
  return undefined;
}

/**
 * Resolves a carried player item by exact integer inventory slot (`9..45`), exact Minecraft item
 * name, or case-insensitive custom display name (disambiguating duplicate-ID custom discs/gear).
 */
export function resolveCarriedItem(
  bot: Bot,
  store: ObservationStore | undefined,
  selector: { target?: string; slot?: number },
): ReturnType<Bot["inventory"]["items"]>[number] | null {
  if (
    typeof selector.slot === "number" &&
    Number.isInteger(selector.slot) &&
    selector.slot >= 9 &&
    selector.slot <= 45
  ) {
    const direct = readPlayerSlots(bot)[selector.slot];
    if (direct) return direct;
  }
  const query = selector.target?.trim();
  return query ? namedCarriedItems(bot, store, query)[0] ?? null : null;
}

function namedCarriedItems(bot: Bot, store: ObservationStore | undefined, query: string) {
  const items = readCarriedItems(bot);
  const exact = items.filter((entry) => entry.name === query);
  if (exact.length) return exact;
  return items.filter(matchesItemName(bot, store, query));
}

export function matchesItemName(bot: Bot, store: ObservationStore | undefined, query: string) {
  const registry = getMinecraftRegistry(bot);
  const serverRegistries = store?.getServerItemRegistries();
  const lower = query.toLowerCase();
  return (item: Bot["heldItem"] | undefined) => !!item && (item.name === query ||
    extractItemRichInfo(item, registry, 0, serverRegistries)?.custom_name?.toLowerCase() === lower);
}

/** An explicit slot is a selection. If it is empty, never substitute a different stack. */
export function selectedUseItem(
  bot: Bot,
  selector: { target?: string; slot?: string | number },
  store?: ObservationStore,
) {
  if (selector.slot !== undefined) {
    const slot = parseNumericInventorySlot(selector.slot);
    if (slot === undefined) return null;
    const item = resolveCarriedItem(bot, store, { slot });
    if (selector.target && item?.name !== selector.target.trim()) return null;
    return item;
  }
  if (!selector.target) return bot.heldItem;
  // The same name can identify stacks with opposite effects. Never let
  // inventory ordering decide between variants for an irreversible use.
  const [first, ...rest] = namedCarriedItems(bot, store, selector.target.trim());
  if (!first || (rest.length && !rest.every(sameStackAs(first)))) return null;
  return first;
}
