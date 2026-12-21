/**
 * Action Skill Helper (`action/skills/logistics/slot_drop.ts`) — Zero-cursor Java 1.21.4 native
 * slot drop (`ClickType.THROW`, `mode = 4`) and exact slot validation shared by `give` and `drop`.
 */

import type { Bot } from "mineflayer";

import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { extractItemRichInfo } from "../../../observation/decode/items.js";
import { countInventoryItem } from "../../../observation/read/inventory.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
import { selectDeliveryStack } from "./delivery.js";
import { syncInventoryWithServer, waitForWindowSlotSync } from "../../inventory_resync.js";

export function checkInventoryOpActive(isCancelled: () => boolean): void {
  if (isCancelled()) throw new Error("Action interrupted. Check the inventory before retrying.");
}

export function countDroppableItem(bot: Bot, itemName: string): number {
  const slots = (bot.inventory as { slots?: Array<{ name?: string; count: number } | null> })?.slots;
  if (!Array.isArray(slots)) return countInventoryItem(bot, itemName);
  let total = 0;
  for (let i = 9; i < 45; i++) {
    const it = slots[i];
    if (it?.name === itemName && it.count > 0) total += it.count;
  }
  const offhand = slots[45];
  if (offhand?.name === itemName && offhand.count > 0) total += offhand.count;
  return total;
}

/** Resolve identity and spending limit once, before any movement or inventory click. */
export function resolveDrop(
  bot: Bot,
  operation: "give" | "drop",
  options: { target?: string; slot?: number; count?: number; store?: ObservationStore },
) {
  const { slot, store } = options;
  const target = options.target?.trim();
  const supply = slot === undefined
    ? { ok: true as const, itemName: target, displayName: undefined }
    : resolveExplicitDropSlot(bot, store, slot, target);
  if (!supply.ok) return supply;
  const { itemName, displayName } = supply;
  if (!itemName) {
    return { ok: false as const, summary: `${operation} requires 'target' (item name) or 'slot' (9..45).` };
  }
  const selection = selectDeliveryStack(bot, itemName, slot);
  if (!selection.ok) return selection;
  const single = operation === "give" && slot === undefined &&
    getMinecraftRegistry(bot).itemsByName[itemName]?.stackSize === 1;
  const requestedCount = options.count ?? (single ? 1 : selection.count);
  if (!Number.isSafeInteger(requestedCount) || requestedCount < 1 || requestedCount > selection.count) {
    const where = slot === undefined ? "in inventory" : `in slot ${slot}`;
    return {
      ok: false as const,
      summary: `Choose a positive whole count within the ${selection.count}x ${itemName} available ${where}. Nothing tossed.`,
    };
  }
  return { ok: true as const, slot, itemName, displayName, requestedCount, matches: selection.matches };
}

function resolveExplicitDropSlot(
  bot: Bot,
  store: ObservationStore | undefined,
  slot: number,
  expectedTarget?: string,
):
  | { ok: true; itemName: string; displayName?: string }
  | { ok: false; summary: string } {
  if (!Number.isInteger(slot) || slot < 9 || slot > 45) {
    return {
      ok: false,
      summary: `Invalid inventory slot ${slot} (must be an integer 9..45; worn armor slots 5..8 must be unequipped first).`,
    };
  }
  const slotItem = bot.inventory?.slots?.[slot];
  if (!slotItem || slotItem.count <= 0) {
    return { ok: false, summary: `Inventory slot ${slot} is empty. Nothing tossed.` };
  }
  const rich = extractItemRichInfo(
    slotItem,
    getMinecraftRegistry(bot),
    slot,
    store?.getServerItemRegistries(),
  );
  const displayName = rich?.custom_name ?? undefined;
  const expected = expectedTarget?.trim();
  if (expected) {
    const lowerExpected = expected.toLowerCase();
    const matchesName = slotItem.name.toLowerCase() === lowerExpected;
    const matchesDisplay = Boolean(displayName && displayName.toLowerCase().includes(lowerExpected));
    if (!matchesName && !matchesDisplay) {
      return {
        ok: false,
        summary: `Inventory slot ${slot} holds '${slotItem.name}'${displayName ? ` ("${displayName}")` : ""}, not '${expected}'. Nothing tossed.`,
      };
    }
  }
  return {
    ok: true,
    itemName: slotItem.name,
    displayName,
  };
}

function reconcileStoreInventoryAfterDrop(bot: Bot, store?: ObservationStore): void {
  if (!store) return;
  const liveSlots = bot.inventory?.slots;
  if (!Array.isArray(liveSlots)) return;
  for (let s = 9; s <= 45; s++) {
    const cached = store.inventory.player.get(s);
    if (cached === undefined) continue;
    const live = liveSlots[s];
    if (!live) {
      store.inventory.player.set(s, null);
    } else if (!cached || live.name !== cached.name || live.count !== cached.count) {
      store.inventory.player.delete(s);
    }
  }
}

/**
 * Zero-cursor Java 1.21.4 native slot drop (`ClickType.THROW`, `mode = 4`) shared by `give` and
 * `drop`. Avoids Mineflayer's legacy cursor-based `bot.toss()` race where `selectedItem` leftovers
 * desync Paper 1.21.4 `stateId` and distort reported drop counts.
 */
export async function tossSelectedStacks(
  bot: Bot,
  selection: Extract<ReturnType<typeof resolveDrop>, { ok: true }>,
  options: { isCancelled: () => boolean; store?: ObservationStore; beforeThrow: () => void },
): Promise<{ dropped: number; remaining: number }> {
  const { itemName, slot: restrictedSlot, requestedCount, matches } = selection;
  const { isCancelled, store, beforeThrow } = options;
  checkInventoryOpActive(isCancelled);
  if (bot.currentWindow) {
    try {
      bot.closeWindow(bot.currentWindow);
    } catch {
      // ignore stale open-window close error
    }
    await delay(80);
    checkInventoryOpActive(isCancelled);
  }

  // `ClickType.THROW` (mode=4) requires an empty cursor; park any dirty `selectedItem` cleanly first.
  const inv = bot.inventory as Bot["inventory"] & {
    selectedItem?: { name?: string; count: number } | null;
  };
  if (inv?.selectedItem && typeof bot.clickWindow === "function" && Array.isArray(inv.slots)) {
    let emptySlot = -1;
    for (let i = 9; i < 45; i++) {
      if (!inv.slots[i]) {
        emptySlot = i;
        break;
      }
    }
    if (emptySlot >= 0) {
      const sync = waitForWindowSlotSync(bot, 0, 180);
      await bot.clickWindow(emptySlot, 0, 0);
      await sync;
    }
  }

  if (inv.selectedItem) throw new Error("Clear the inventory cursor before throwing.");
  const slots = inv.slots;
  const countInDropSlots = () => {
    if (restrictedSlot === undefined) return countDroppableItem(bot, itemName);
    const item = slots[restrictedSlot];
    return item?.name === itemName ? item.count : 0;
  };

  let remainingToDrop = requestedCount;
  const collectMatchingSlots = () => {
    const carried: Array<{ slot: number; count: number }> = [];
    let total = 0;
    for (let slot = restrictedSlot ?? 9; slot <= (restrictedSlot ?? 45); slot++) {
      // Prefer the carried inventory over spending the offhand.
      if (slot === 45 && total >= remainingToDrop) break;
      const item = slots[slot];
      if (item?.name !== itemName || item.count <= 0 || !matches(item)) continue;
      carried.push({ slot, count: item.count });
      total += item.count;
    }
    return { carried, total };
  };

  const beforeTotal = countInDropSlots();
  let singleClicksSincePause = 0;
  for (let guard = 0; guard < 128 && remainingToDrop > 0 && !isCancelled(); guard++) {
    // A walk, look or cursor sync can change the eligible stacks. Recheck
    // the entire remaining amount before spending any part.
    const { carried, total } = collectMatchingSlots();
    if (total < remainingToDrop) break;

    const fitting = carried
      .filter((m) => m.count <= remainingToDrop)
      .sort((a, b) => b.count - a.count);
    if (fitting.length > 0) {
      const pick = fitting[0]!;
      beforeThrow();
      const sync = waitForWindowSlotSync(bot, 0, 50);
      await bot.clickWindow(pick.slot, 1, 4);
      await sync;
      remainingToDrop -= pick.count;
      singleClicksSincePause = 0;
      continue;
    }

    const smallest = carried.slice().sort((a, b) => a.count - b.count)[0]!;
    const clicks = Math.min(remainingToDrop, smallest.count);
    for (let k = 0; k < clicks && !isCancelled(); k++) {
      const live = slots?.[smallest.slot];
      if (!live || live.name !== itemName || live.count <= 0) break;
      if (!matches(live)) break;
      beforeThrow();
      await bot.clickWindow(smallest.slot, 0, 4);
      remainingToDrop--;
      singleClicksSincePause++;
      if (singleClicksSincePause >= 4) {
        singleClicksSincePause = 0;
        await delay(45);
      }
    }
  }

  if (remainingToDrop === requestedCount) return { dropped: 0, remaining: beforeTotal };
  const settleDeadline = Date.now() + 350;
  while (Date.now() < settleDeadline && !isCancelled()) {
    const nowRemaining = countInDropSlots();
    if (!inv?.selectedItem && beforeTotal - nowRemaining === requestedCount) {
      break;
    }
    await syncInventoryWithServer(bot, Math.min(180, settleDeadline - Date.now()));
  }

  const finalRemaining = countInDropSlots();
  const dropped = Math.min(
    requestedCount - remainingToDrop,
    Math.max(0, beforeTotal - finalRemaining),
  );
  reconcileStoreInventoryAfterDrop(bot, store);
  return { dropped, remaining: finalRemaining };
}
