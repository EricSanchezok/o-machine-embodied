/**
 * Action Skill (`action/skills/logistics/warehouse.ts`) — Pure objective multi-container batch
 * logistics (`restock`, `audit`).
 *
 * Responsibility:
 * - Open each storage container ONCE per pass in nearest-neighbor order.
 * - `restock`: withdraw exact requested `item_id`s from containers known to hold them, displaying
 *   them in item frames, or uninspected nearby containers as fallback — zero hardcoded category
 *   tables or natural-language sign guessing.
 * - `audit`: open uninspected containers to sync live item totals and anvil custom names into
 *   `WorldRecord`.
 * Non-responsibility: Does NOT guess storage semantics from player signs (the Brain owns sorting).
 */

import { prepareStationHand } from "../primitives/loadout.js";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

import {
  extractCustomContainerTitle,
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
import { transferStack, watchContainer } from "./transfer.js";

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
  customName?: string,
): void {
  const effectiveCustomName = customName ?? bay.customName;
  const effectiveLabel = bay.label || effectiveCustomName || undefined;
  worldRecord.recordContainerContents(bay.pos, items, {
    otherHalfPos: bay.otherHalfPos,
    signLines: bay.signLines.length > 0 ? bay.signLines : undefined,
    label: effectiveLabel,
    customName: effectiveCustomName,
  });
  bay.knownItems = { ...items };
  bay.inspected = true;
  if (effectiveCustomName) bay.customName = effectiveCustomName;
  if (effectiveLabel) bay.label = effectiveLabel;
  bay.totalItems = Object.values(items).reduce((sum, n) => sum + Math.max(0, n), 0);
  bay.occupiedStacksEst = Object.values(items).reduce(
    (sum, n) => sum + (n > 0 ? Math.ceil(n / 64) : 0),
    0,
  );
}

async function openWarehouseBay(
  bot: Bot,
  bay: WarehouseContainerEntry,
  options: {
    store?: ObservationStore;
    unreachable: UnreachableBlocks;
    isCancelled: () => boolean;
  },
): Promise<{
  container: Awaited<ReturnType<Bot["openContainer"]>>;
  openedPos: Vec3;
  targetChanged: () => boolean;
} | null> {
  // Approach whichever half of a double chest is closer to the bot.
  const openPos =
    bay.otherHalfPos &&
    bot.entity &&
    bay.otherHalfPos.distanceTo(bot.entity.position) < bay.pos.distanceTo(bot.entity.position)
      ? bay.otherHalfPos
      : bay.pos;

  const targetChanged = watchContainer(bot, options.store, openPos);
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
  if (options.isCancelled() || targetChanged()) return null;
  prepareStationHand(bot);
  const container = await bot.openContainer(blk);
  await waitForWindowSlotSync(bot, container.id, 220);
  if (options.isCancelled() || bot.currentWindow !== container || targetChanged()) {
    try {
      if (bot.currentWindow === container) container.close();
    } catch {
      // ignore
    }
    return null;
  }
  return { container, openedPos: openPos, targetChanged };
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
 * Withdraws exact target `goals` across nearby physical containers in one nearest-neighbor pass:
 * 1. Containers already known to hold the exact requested `item_id`
 * 2. Uninspected containers displaying a requested `item_id` in an attached item frame
 * 3. Remaining uninspected openable containers if still short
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
    return {
      ok: true,
      summary: "No items requested for restock.",
      data: { withdrawn: {}, still_short: {} },
    };
  }

  const bays = scanWarehouseContainers(bot, store, { radius: options.radius ?? 32 }).filter(
    (b) => !b.lidBlocked,
  );
  if (bays.length === 0) {
    return { ok: false, summary: "No openable warehouse containers found within 32m." };
  }

  const requestedNames = Object.keys(remaining);
  const matchingKnown = bays.filter((bay) =>
    requestedNames.some((item) => (bay.knownItems[item] ?? 0) > 0),
  );
  const knownKeys = new Set(matchingKnown.map((b) => b.key));
  const matchingFramed = bays.filter(
    (bay) =>
      !knownKeys.has(bay.key) &&
      !bay.inspected &&
      requestedNames.some((item) => bay.framedItems.includes(item)),
  );
  const framedKeys = new Set(matchingFramed.map((b) => b.key));
  const otherUninspected = bays.filter(
    (bay) => !knownKeys.has(bay.key) && !framedKeys.has(bay.key) && !bay.inspected,
  );

  const orderedKnown = orderBaysNearestNeighbor(bot.entity.position, matchingKnown);
  const orderedFramed = orderBaysNearestNeighbor(
    orderedKnown.at(-1)?.pos ?? bot.entity.position,
    matchingFramed,
  );
  const orderedOther = orderBaysNearestNeighbor(
    orderedFramed.at(-1)?.pos ?? orderedKnown.at(-1)?.pos ?? bot.entity.position,
    otherUninspected,
  );
  const visitQueue = [...orderedKnown, ...orderedFramed, ...orderedOther];

  const withdrawn: Record<string, number> = {};
  let baysVisited = 0;

  for (const bay of visitQueue) {
    const stillNeededItems = Object.entries(remaining).filter(([, qty]) => qty > 0);
    if (stillNeededItems.length === 0) break;
    if (isCancelled() || !bot.entity) break;

    const opened = await openWarehouseBay(bot, bay, { unreachable, isCancelled, store: options.store });
    if (!opened) continue;
    baysVisited++;
    try {
      for (const [itemName, wantQty] of stillNeededItems) {
        if (isCancelled() || bot.currentWindow !== opened.container) break;
        const containerStacks = opened.container.containerItems().filter((it) => it.name === itemName);
        const availableHere = containerStacks.reduce((s, it) => s + it.count, 0);
        if (availableHere <= 0) continue;

        const takeQty = Math.min(wantQty, availableHere);
        const evidence = await transferStack(bot, {
          container: opened.container,
          position: opened.openedPos,
          direction: "withdraw",
          name: itemName,
          amount: takeQty,
          isCancelled,
          onSubmitted: options.onSubmitted,
          targetChanged: opened.targetChanged,
        });
        opened.container = evidence.container;
        options.markProgress?.();
        if (evidence.reason) {
          if (!evidence.submitted) continue;
          worldRecord.forgetContainer(bay.pos);
          return {
            ok: false,
            summary: `Unconfirmed withdrawal of ${itemName}. ${evidence.reason}`,
            data: {
              withdrawn,
              still_short: remaining,
              unconfirmed: true,
              pos: bay.pos,
              inventory_change: evidence.inventoryChange,
              container_change: evidence.containerChange,
            },
          };
        }
        withdrawn[itemName] = (withdrawn[itemName] ?? 0) + evidence.quantity;
        remaining[itemName] = wantQty - evidence.quantity;
      }
      const customName = extractCustomContainerTitle((opened.container as { title?: unknown }).title);
      recordBaySnapshot(worldRecord, bay, summarizeContainerItems(opened.container), customName);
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
 * Walks nearby storage containers to open and index uninspected chests/barrels (live items and
 * anvil custom names) into `WorldRecord`.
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
    const opened = await openWarehouseBay(bot, bay, { unreachable, isCancelled, store: options.store });
    if (!opened) continue;
    try {
      const customName = extractCustomContainerTitle((opened.container as { title?: unknown }).title);
      recordBaySnapshot(worldRecord, bay, summarizeContainerItems(opened.container), customName);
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
        ...(b.customName ? { custom_name: b.customName } : {}),
        ...(b.signs.length > 0 ? { signs: b.signs } : {}),
        ...(b.framedItems.length > 0 ? { framed_items: b.framedItems } : {}),
        label: b.label,
        total_items: b.totalItems,
      })),
    },
  };
}
