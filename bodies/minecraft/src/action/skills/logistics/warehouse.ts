/**
 * Action Skill (`action/skills/logistics/warehouse.ts`) — Physical self-describing categorized
 * warehouse batch logistics (`deposit_sorted`, `restock`, `audit`).
 *
 * Implements Decision 1A:
 * - Physical sign/item-frame labels take top priority.
 * - Unlabeled legacy player chests automatically infer their category from observed contents.
 * - Opens each warehouse chest ONCE per pass to deposit/withdraw multiple stacks cleanly.
 * - Protects equipped combat gear, primary tools, essential food/torches/water_bucket, and `reserve`.
 */

import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

import {
  classifyItemCategory,
  inferCategoryFromItems,
  type WarehouseCategoryId,
} from "../../../knowledge/categories.js";
import { pickBestSafeFoodFromCounts } from "../../../knowledge/items.js";
import { countInventoryItem, readCarriedItems } from "../../../observation/read/inventory.js";
import {
  scanWarehouseContainers,
  type WarehouseContainerEntry,
} from "../../../observation/read/warehouse.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import type { WorldRecord } from "../../../observation/record/world_record.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer, waitForWindowSlotSync } from "../../inventory_resync.js";
import type { UnreachableBlocks } from "../../reachability.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { approachBlockWithinReach } from "../primitives/navigation.js";
import { transferContainerSlotsSafe } from "./containers.js";

const TOOL_TIERS = ["netherite", "diamond", "iron", "stone", "golden", "wooden"] as const;

function pickBestItemBySuffix(counts: Record<string, number>, suffix: string): string | null {
  for (const tier of TOOL_TIERS) {
    const candidate = `${tier}_${suffix}`;
    if ((counts[candidate] ?? 0) > 0) return candidate;
  }
  const anyMatch = Object.keys(counts).find((name) => name.endsWith(`_${suffix}`) && counts[name]! > 0);
  return anyMatch ?? null;
}

/**
 * Computes minimum quantities of essential survival/combat/tool gear plus explicit `reserve`
 * that `deposit_sorted` must NEVER put into storage chests.
 */
export function computeProtectedKeepCounts(
  inventoryCounts: Record<string, number>,
  reserve: Record<string, number> = {},
): Record<string, number> {
  const keep: Record<string, number> = {};
  const protectAtLeast = (item: string | null | undefined, qty: number) => {
    if (!item || qty <= 0) return;
    const held = inventoryCounts[item] ?? 0;
    if (held <= 0) return;
    keep[item] = Math.min(held, Math.max(keep[item] ?? 0, qty));
  };

  for (const [name, qty] of Object.entries(reserve)) {
    protectAtLeast(name, qty);
  }

  // Primary combat & utility gear (keep 1 best of each class).
  const bestSword = pickBestItemBySuffix(inventoryCounts, "sword");
  const bestPickaxe = pickBestItemBySuffix(inventoryCounts, "pickaxe");
  const bestAxe = pickBestItemBySuffix(inventoryCounts, "axe");
  const bestShovel = pickBestItemBySuffix(inventoryCounts, "shovel");
  protectAtLeast(bestSword, 1);
  protectAtLeast(bestPickaxe, 1);
  protectAtLeast(bestAxe, 1);
  protectAtLeast(bestShovel, 1);

  if ((inventoryCounts.bow ?? 0) > 0) {
    protectAtLeast("bow", 1);
    protectAtLeast("arrow", 64);
  }
  if ((inventoryCounts.crossbow ?? 0) > 0) {
    protectAtLeast("crossbow", 1);
    protectAtLeast("arrow", 64);
  }

  protectAtLeast("shield", 1);
  protectAtLeast("totem_of_undying", 1);
  protectAtLeast("shears", 1);
  protectAtLeast("flint_and_steel", 1);
  protectAtLeast("water_bucket", 1);
  protectAtLeast("torch", 16);

  // Keep a healthy stack of the best safe carried food.
  const bestFood = pickBestSafeFoodFromCounts(inventoryCounts);
  protectAtLeast(bestFood, 16);

  return keep;
}

/**
 * Ranks all openable warehouse bays for storing `itemName` using Decision 1A precedence:
 * 1. Explicit sign / item frame matches exact item name (+1000)
 * 2. Explicit sign / item frame category matches item category (+500)
 * 3. Bay already holds this exact item (without violating an incompatible explicit sign) (+320)
 * 4. Unlabeled bay's inferred content-majority category matches item category (+220)
 * 5. Explicit `[MISC]` bay (+100) or empty unlabeled bay (+60)
 */
export function scoreWarehouseBayForItem(
  bay: WarehouseContainerEntry,
  itemName: string,
  itemCategory: WarehouseCategoryId,
): number {
  if (bay.lidBlocked) return -Infinity;
  const alreadyHasItem = (bay.knownItems[itemName] ?? 0) > 0;
  const seemsFull = bay.inspected && bay.occupiedStacksEst >= bay.capacitySlots && !alreadyHasItem;
  if (seemsFull) return -Infinity;

  let score = -Infinity;
  if (bay.explicitItems.includes(itemName)) {
    score = 1000;
  } else if (bay.explicitCategory === itemCategory) {
    score = 500;
  } else if (alreadyHasItem && (!bay.explicitCategory || bay.explicitCategory === "misc")) {
    score = 320;
  } else if (!bay.explicitCategory && bay.inferredCategory === itemCategory) {
    score = 220;
  } else if (bay.explicitCategory === "misc") {
    score = 100;
  } else if (!bay.explicitCategory && bay.inspected && bay.totalItems === 0) {
    score = 60;
  } else if (!bay.explicitCategory && !bay.inspected) {
    score = 20;
  } else {
    return -Infinity;
  }

  if (alreadyHasItem) score += 25;
  score -= Math.min(40, bay.distance_m * 0.5);
  return score;
}

function orderBaysNearestNeighbor<T extends { pos: Vec3 }>(start: Vec3, bays: T[]): T[] {
  const remaining = [...bays];
  const ordered: T[] = [];
  let cursor = start;
  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const d = remaining[i]!.pos.distanceTo(cursor);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const picked = remaining.splice(bestIdx, 1)[0]!;
    ordered.push(picked);
    cursor = picked.pos;
  }
  return ordered;
}

function recordBaySnapshot(
  worldRecord: WorldRecord,
  bay: WarehouseContainerEntry,
  items: Record<string, number>,
): void {
  const effectiveCategory = bay.explicitCategory ?? inferCategoryFromItems(items);
  worldRecord.recordContainerContents(bay.pos, items, {
    otherHalfPos: bay.otherHalfPos,
    signLines: bay.signLines.length > 0 ? bay.signLines : undefined,
    label: bay.label || undefined,
    category: effectiveCategory ?? undefined,
  });
  bay.knownItems = { ...items };
  bay.inspected = true;
  bay.totalItems = Object.values(items).reduce((sum, n) => sum + Math.max(0, n), 0);
  bay.occupiedStacksEst = Object.values(items).reduce(
    (sum, n) => sum + (n > 0 ? Math.ceil(n / 64) : 0),
    0,
  );
  bay.inferredCategory = !bay.explicitCategory ? inferCategoryFromItems(items) : null;
  bay.effectiveCategory = bay.explicitCategory ?? bay.inferredCategory;
}

async function openWarehouseBay(
  bot: Bot,
  bay: WarehouseContainerEntry,
  options: {
    unreachable: UnreachableBlocks;
    isCancelled: () => boolean;
  },
): Promise<{
  container: Awaited<ReturnType<Bot["openContainer"]>>;
  openedPos: Vec3;
} | null> {
  // Approach whichever half of a double chest is closer to the bot.
  const openPos =
    bay.otherHalfPos &&
    bot.entity &&
    bay.otherHalfPos.distanceTo(bot.entity.position) < bay.pos.distanceTo(bot.entity.position)
      ? bay.otherHalfPos
      : bay.pos;

  const reached = await approachBlockWithinReach(bot, openPos, {
    walkThreshold: 3.3,
    standDistance: 2.2,
    timeoutMs: 8_000,
    isCancelled: options.isCancelled,
  });
  if (!reached || options.isCancelled() || !bot.entity) {
    if (!options.isCancelled()) options.unreachable.mark(openPos);
    return null;
  }
  const blk = bot.blockAt(openPos);
  if (!blk || blk.name !== bay.blockName) return null;
  if (bot.currentWindow) {
    try {
      bot.closeWindow(bot.currentWindow);
    } catch {
      // ignore stale window close error
    }
    await delay(100);
  }
  const container = await bot.openContainer(blk);
  await waitForWindowSlotSync(bot, container.id, 220);
  if (options.isCancelled() || bot.currentWindow !== container) {
    try {
      container.close();
    } catch {
      // ignore
    }
    return null;
  }
  return { container, openedPos: openPos };
}

function summarizeContainerItems(
  openContainer: Awaited<ReturnType<Bot["openContainer"]>>,
): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const item of openContainer.containerItems()) {
    totals[item.name] = (totals[item.name] ?? 0) + item.count;
  }
  return totals;
}

/**
 * Sorts carried non-protected loot into matching physical warehouse bays (sign/item-frame labels
 * first, Decision 1A content-inferred legacy chests second, `[MISC]`/empty fallback last), opening
 * each bay ONCE to deposit all assigned stacks in one aisle pass.
 */
export async function depositSortedToWarehouse(
  bot: Bot,
  options: {
    store?: ObservationStore;
    worldRecord: WorldRecord;
    unreachable: UnreachableBlocks;
    reserve?: Record<string, number>;
    onlyItem?: string;
    radius?: number;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled, worldRecord, unreachable } = options;
  const store = options.store;
  if (!store) {
    return { ok: false, summary: "ObservationStore unavailable for warehouse sorting." };
  }

  const bays = scanWarehouseContainers(bot, store, { radius: options.radius ?? 32 }).filter(
    (b) => !b.lidBlocked,
  );
  if (bays.length === 0) {
    return {
      ok: false,
      summary: "No openable warehouse storage chests/barrels found within 32m.",
    };
  }

  // Tally carried inventory from main + hotbar (excluding armor/offhand slots).
  const carriedTotals: Record<string, number> = {};
  for (const item of readCarriedItems(bot)) {
    carriedTotals[item.name] = (carriedTotals[item.name] ?? 0) + item.count;
  }

  const keepCounts = computeProtectedKeepCounts(carriedTotals, options.reserve);
  const toDeposit: Record<string, number> = {};
  for (const [name, qty] of Object.entries(carriedTotals)) {
    if (options.onlyItem && name !== options.onlyItem) continue;
    const surplus = qty - (keepCounts[name] ?? 0);
    if (surplus > 0) toDeposit[name] = surplus;
  }

  if (Object.keys(toDeposit).length === 0) {
    return {
      ok: true,
      summary: "No surplus items to deposit (carried survival gear, tools, and reserves preserved).",
      data: { deposited: {}, kept_protected: keepCounts, bays_visited: 0 },
    };
  }

  // Assign each depositable item to its best-scoring warehouse bay.
  const planByBay = new Map<WarehouseContainerEntry, Array<{ item: string; count: number }>>();
  const unrouted: Record<string, number> = {};

  for (const [itemName, qty] of Object.entries(toDeposit)) {
    const cat = classifyItemCategory(itemName);
    let bestBay: WarehouseContainerEntry | null = null;
    let bestScore = -Infinity;
    for (const bay of bays) {
      const s = scoreWarehouseBayForItem(bay, itemName, cat);
      if (s > bestScore) {
        bestScore = s;
        bestBay = bay;
      }
    }
    if (!bestBay) {
      unrouted[itemName] = qty;
      continue;
    }
    const list = planByBay.get(bestBay) ?? [];
    list.push({ item: itemName, count: qty });
    planByBay.set(bestBay, list);
  }

  const orderedBays = orderBaysNearestNeighbor(bot.entity.position, [...planByBay.keys()]);
  const depositedTotals: Record<string, number> = {};
  const byBay: Array<{ key: string; label: string; category: string | null; deposited: Record<string, number> }> = [];
  let baysVisited = 0;

  for (const bay of orderedBays) {
    if (isCancelled() || !bot.entity) break;
    const assignments = planByBay.get(bay) ?? [];
    if (assignments.length === 0) continue;

    const opened = await openWarehouseBay(bot, bay, { unreachable, isCancelled });
    if (!opened) {
      for (const a of assignments) unrouted[a.item] = (unrouted[a.item] ?? 0) + a.count;
      continue;
    }
    baysVisited++;
    const bayDeposited: Record<string, number> = {};
    try {
      for (const { item: itemName, count: wantQty } of assignments) {
        if (isCancelled() || bot.currentWindow !== opened.container) break;
        const currentHeld = countInventoryItem(bot, itemName);
        const keep = keepCounts[itemName] ?? 0;
        const maxMovable = Math.min(wantQty, Math.max(0, currentHeld - keep));
        if (maxMovable <= 0) continue;

        const stack = readCarriedItems(bot).find((it) => it.name === itemName);
        if (!stack) continue;

        const beforeInv = currentHeld;
        options.onSubmitted?.();
        try {
          await transferContainerSlotsSafe(
            bot,
            opened.container,
            "deposit",
            itemName,
            stack.type,
            maxMovable,
            isCancelled,
          );
          const deadline = Date.now() + 900;
          while (
            !isCancelled() &&
            bot.currentWindow === opened.container &&
            beforeInv - countInventoryItem(bot, itemName) < maxMovable &&
            Date.now() < deadline
          ) {
            await waitForWindowSlotSync(bot, opened.container.id, Math.min(200, deadline - Date.now()));
          }
          await delay(60);
          options.markProgress?.();
        } catch {
          // Bay may be full; track remaining as unrouted for fallback report.
        }
        const moved = Math.max(0, beforeInv - countInventoryItem(bot, itemName));
        if (moved > 0) {
          depositedTotals[itemName] = (depositedTotals[itemName] ?? 0) + moved;
          bayDeposited[itemName] = (bayDeposited[itemName] ?? 0) + moved;
        }
        const rem = maxMovable - moved;
        if (rem > 0) {
          unrouted[itemName] = (unrouted[itemName] ?? 0) + rem;
        }
      }
      recordBaySnapshot(worldRecord, bay, summarizeContainerItems(opened.container));
    } finally {
      if (bot.currentWindow === opened.container) {
        try {
          opened.container.close();
        } catch {
          // ignore
        }
        if (!isCancelled()) await syncInventoryWithServer(bot, 160);
      }
    }

    if (Object.keys(bayDeposited).length > 0) {
      byBay.push({
        key: bay.key,
        label: bay.label || bay.effectiveCategory || bay.key,
        category: bay.effectiveCategory,
        deposited: bayDeposited,
      });
    }
  }

  const totalItemsMoved = Object.values(depositedTotals).reduce((s, n) => s + n, 0);
  const movedSummary = Object.entries(depositedTotals)
    .map(([k, v]) => `${k}×${v}`)
    .join(", ");
  const unroutedSummary = Object.entries(unrouted)
    .map(([k, v]) => `${k}×${v}`)
    .join(", ");

  return {
    ok: totalItemsMoved > 0 || Object.keys(unrouted).length === 0,
    summary:
      totalItemsMoved > 0
        ? `Sorted ${totalItemsMoved} item(s) across ${baysVisited} warehouse bay(s): ${movedSummary}.${unroutedSummary ? ` Leftover unplaced: ${unroutedSummary}.` : ""}`
        : `Could not deposit items into nearby warehouse bays${unroutedSummary ? ` (remaining: ${unroutedSummary})` : ""}.`,
    data: {
      deposited: depositedTotals,
      kept_protected: keepCounts,
      bays_visited: baysVisited,
      by_bay: byBay,
      ...(Object.keys(unrouted).length > 0 ? { unplaced: unrouted } : {}),
    },
  };
}

/**
 * Withdraws target `goals` across multiple physical warehouse bays in one nearest-neighbor pass,
 * opening each bay once and returning exact withdrawn and still-short counts.
 */
export async function restockGoalsFromWarehouse(
  bot: Bot,
  options: {
    goals: Record<string, number>;
    store?: ObservationStore;
    worldRecord: WorldRecord;
    unreachable: UnreachableBlocks;
    radius?: number;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled, worldRecord, unreachable, store } = options;
  if (!store) {
    return { ok: false, summary: "ObservationStore unavailable for warehouse restock." };
  }
  const remaining: Record<string, number> = {};
  for (const [name, qty] of Object.entries(options.goals)) {
    if (qty > 0) remaining[name] = Math.round(qty);
  }
  if (Object.keys(remaining).length === 0) {
    return { ok: true, summary: "No items requested for restock.", data: { withdrawn: {}, still_short: {} } };
  }

  const bays = scanWarehouseContainers(bot, store, { radius: options.radius ?? 32 }).filter(
    (b) => !b.lidBlocked,
  );
  if (bays.length === 0) {
    return { ok: false, summary: "No openable warehouse containers found within 32m." };
  }

  // Prioritize bays already known to hold requested items; also keep uninspected category-matching bays as fallback.
  const matchingKnown = bays.filter((bay) =>
    Object.keys(remaining).some((item) => (bay.knownItems[item] ?? 0) > 0),
  );
  const matchingUninspected = bays.filter(
    (bay) =>
      !bay.inspected &&
      Object.keys(remaining).some(
        (item) =>
          bay.explicitItems.includes(item) ||
          bay.explicitCategory === classifyItemCategory(item) ||
          bay.explicitCategory === null,
      ),
  );

  const orderedKnown = orderBaysNearestNeighbor(bot.entity.position, matchingKnown);
  const orderedFallback = orderBaysNearestNeighbor(
    orderedKnown.at(-1)?.pos ?? bot.entity.position,
    matchingUninspected,
  );
  const visitQueue = [...orderedKnown, ...orderedFallback];

  const withdrawn: Record<string, number> = {};
  let baysVisited = 0;

  for (const bay of visitQueue) {
    const stillNeededItems = Object.entries(remaining).filter(([, qty]) => qty > 0);
    if (stillNeededItems.length === 0) break;
    if (isCancelled() || !bot.entity) break;

    const opened = await openWarehouseBay(bot, bay, { unreachable, isCancelled });
    if (!opened) continue;
    baysVisited++;
    try {
      for (const [itemName, wantQty] of stillNeededItems) {
        if (isCancelled() || bot.currentWindow !== opened.container) break;
        const containerStacks = opened.container.containerItems().filter((it) => it.name === itemName);
        const availableHere = containerStacks.reduce((s, it) => s + it.count, 0);
        if (availableHere <= 0) continue;

        const takeQty = Math.min(wantQty, availableHere);
        const beforeInv = countInventoryItem(bot, itemName);
        options.onSubmitted?.();
        try {
          await transferContainerSlotsSafe(
            bot,
            opened.container,
            "withdraw",
            itemName,
            containerStacks[0]!.type,
            takeQty,
            isCancelled,
          );
          const deadline = Date.now() + 900;
          while (
            !isCancelled() &&
            bot.currentWindow === opened.container &&
            countInventoryItem(bot, itemName) - beforeInv < takeQty &&
            Date.now() < deadline
          ) {
            await waitForWindowSlotSync(bot, opened.container.id, Math.min(200, deadline - Date.now()));
          }
          await delay(60);
          options.markProgress?.();
        } catch {
          // Inventory may be full; continue updating snapshot cleanly.
        }
        const got = Math.max(0, countInventoryItem(bot, itemName) - beforeInv);
        if (got > 0) {
          withdrawn[itemName] = (withdrawn[itemName] ?? 0) + got;
          remaining[itemName] = Math.max(0, (remaining[itemName] ?? 0) - got);
        }
      }
      recordBaySnapshot(worldRecord, bay, summarizeContainerItems(opened.container));
    } finally {
      if (bot.currentWindow === opened.container) {
        try {
          opened.container.close();
        } catch {
          // ignore
        }
        if (!isCancelled()) await syncInventoryWithServer(bot, 160);
      }
    }
  }

  const stillShort = Object.fromEntries(
    Object.entries(remaining).filter(([, qty]) => qty > 0),
  );
  const totalWithdrawn = Object.values(withdrawn).reduce((s, n) => s + n, 0);
  const withdrawnSummary = Object.entries(withdrawn)
    .map(([k, v]) => `${k}×${v}`)
    .join(", ");
  const shortSummary = Object.entries(stillShort)
    .map(([k, v]) => `${k}×${v}`)
    .join(", ");

  return {
    ok: totalWithdrawn > 0 || Object.keys(stillShort).length === 0,
    summary:
      totalWithdrawn > 0
        ? `Restocked ${totalWithdrawn} item(s) across ${baysVisited} bay(s): ${withdrawnSummary}.${shortSummary ? ` Still short: ${shortSummary}.` : ""}`
        : `Could not find requested items in nearby warehouse (${shortSummary}).`,
    data: {
      withdrawn,
      still_short: stillShort,
      bays_visited: baysVisited,
    },
  };
}

/**
 * Walks nearby warehouse containers to open and index uninspected chests/barrels into `WorldRecord`
 * (automatically inferring Decision 1A categories for unlabeled legacy player chests).
 */
export async function auditWarehouseContainers(
  bot: Bot,
  options: {
    store?: ObservationStore;
    worldRecord: WorldRecord;
    unreachable: UnreachableBlocks;
    radius?: number;
    includeAlreadyInspected?: boolean;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled, worldRecord, unreachable, store } = options;
  if (!store) {
    return { ok: false, summary: "ObservationStore unavailable for warehouse audit." };
  }

  const allBays = scanWarehouseContainers(bot, store, { radius: options.radius ?? 32 });
  const blockedCount = allBays.filter((b) => b.lidBlocked).length;
  const toVisit = allBays.filter(
    (b) => !b.lidBlocked && (options.includeAlreadyInspected || !b.inspected),
  );
  const ordered = orderBaysNearestNeighbor(bot.entity.position, toVisit);

  let audited = 0;
  for (const bay of ordered) {
    if (isCancelled() || !bot.entity) break;
    const opened = await openWarehouseBay(bot, bay, { unreachable, isCancelled });
    if (!opened) continue;
    try {
      recordBaySnapshot(worldRecord, bay, summarizeContainerItems(opened.container));
      audited++;
      options.markProgress?.();
    } finally {
      if (bot.currentWindow === opened.container) {
        try {
          opened.container.close();
        } catch {
          // ignore
        }
        if (!isCancelled()) await syncInventoryWithServer(bot, 140);
      }
    }
  }

  const finalBays = scanWarehouseContainers(bot, store, { radius: options.radius ?? 32 });
  const aggregate = worldRecord.getAggregateContainerStock(bot.entity.position, options.radius ?? 32);

  return {
    ok: true,
    summary: `Audited ${audited} warehouse bay(s) (${finalBays.length} total within ${options.radius ?? 32}m, ${blockedCount} lid-blocked, ${Object.keys(aggregate).length} distinct item type(s) indexed).`,
    data: {
      audited,
      total_bays: finalBays.length,
      lid_blocked: blockedCount,
      aggregate_stock: aggregate,
      bays: finalBays.map((b) => ({
        key: b.key,
        pos: { x: b.pos.x, y: b.pos.y, z: b.pos.z },
        is_double: b.isDouble,
        lid_blocked: b.lidBlocked,
        label: b.label,
        category: b.effectiveCategory,
        inferred_category: b.inferredCategory,
        total_items: b.totalItems,
      })),
    },
  };
}
