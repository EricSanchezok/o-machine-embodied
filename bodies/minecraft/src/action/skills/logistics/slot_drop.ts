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
import { syncInventoryWithServer, waitForWindowSlotSync } from "../../inventory_resync.js";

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

export function resolveExplicitDropSlot(
  bot: Bot,
  store: ObservationStore | undefined,
  slot: number,
  expectedTarget?: string,
):
  | { ok: true; slot: number; itemName: string; displayName?: string; count: number }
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
    slot,
    itemName: slotItem.name,
    displayName,
    count: slotItem.count,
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
export async function tossItemStacksSafe(
  bot: Bot,
  itemName: string,
  requestedCount: number,
  isCancelled: () => boolean,
  store?: ObservationStore,
  onlySlot?: number,
  sameStack?: (item: unknown) => boolean,
  beforeThrow?: () => void,
): Promise<{ dropped: number; remaining: number }> {
  if (bot.currentWindow) {
    try {
      bot.closeWindow(bot.currentWindow);
    } catch {
      // ignore stale open-window close error
    }
    await delay(80);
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
  const slots = inv?.slots as Array<{ name?: string; count: number } | null> | undefined;
  const restrictedSlot =
    typeof onlySlot === "number" && Number.isInteger(onlySlot) && onlySlot >= 9 && onlySlot <= 45
      ? onlySlot
      : undefined;
  const countInDropSlots = (): number => {
    if (restrictedSlot !== undefined && Array.isArray(slots)) {
      const it = slots[restrictedSlot];
      return it?.name === itemName && it.count > 0 ? it.count : 0;
    }
    return countDroppableItem(bot, itemName);
  };

  const beforeTotal = countInDropSlots();
  let remainingToDrop = Math.min(requestedCount, beforeTotal);
  if (remainingToDrop <= 0 || isCancelled()) {
    return { dropped: 0, remaining: beforeTotal };
  }

  const collectMatchingSlots = (): Array<{ slot: number; count: number }> => {
    if (!Array.isArray(slots)) return [];
    if (restrictedSlot !== undefined) {
      const it = slots[restrictedSlot];
      return it?.name === itemName && it.count > 0
        ? [{ slot: restrictedSlot, count: it.count }]
        : [];
    }
    const carried: Array<{ slot: number; count: number }> = [];
    for (let i = 9; i < 45; i++) {
      const it = slots[i];
      if (it?.name === itemName && it.count > 0) {
        carried.push({ slot: i, count: it.count });
      }
    }
    const carriedSum = carried.reduce((s, e) => s + e.count, 0);
    if (carriedSum < remainingToDrop) {
      const offhand = slots[45];
      if (offhand?.name === itemName && offhand.count > 0) {
        carried.push({ slot: 45, count: offhand.count });
      }
    }
    return carried;
  };

  let singleClicksSincePause = 0;
  for (let guard = 0; guard < 128 && remainingToDrop > 0 && !isCancelled(); guard++) {
    const matches = collectMatchingSlots();
    if (matches.length === 0) break;

    const fitting = matches
      .filter((m) => m.count <= remainingToDrop)
      .sort((a, b) => b.count - a.count);
    if (fitting.length > 0) {
      const pick = fitting[0]!;
      if (sameStack && !sameStack(slots?.[pick.slot])) break;
      beforeThrow?.();
      const sync = waitForWindowSlotSync(bot, 0, 50);
      await bot.clickWindow(pick.slot, 1, 4);
      await sync;
      remainingToDrop -= pick.count;
      singleClicksSincePause = 0;
      continue;
    }

    const smallest = matches.slice().sort((a, b) => a.count - b.count)[0]!;
    if (sameStack && !sameStack(slots?.[smallest.slot])) break;
    const clicks = Math.min(remainingToDrop, smallest.count);
    for (let k = 0; k < clicks && !isCancelled(); k++) {
      const live = slots?.[smallest.slot];
      if (!live || live.name !== itemName || live.count <= 0) break;
      if (sameStack && !sameStack(live)) break;
      beforeThrow?.();
      await bot.clickWindow(smallest.slot, 0, 4);
      remainingToDrop--;
      singleClicksSincePause++;
      if (singleClicksSincePause >= 4) {
        singleClicksSincePause = 0;
        await delay(45);
      }
    }
  }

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
