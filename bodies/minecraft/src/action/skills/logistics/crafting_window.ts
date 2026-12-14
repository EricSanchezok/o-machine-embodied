/**
 * Action Skill (`action/skills/logistics/crafting_window.ts`) — Low-level crafting window
 * stack-batch grid assembly, Shift-Click result collection, and guaranteed cursor/grid recovery.
 *
 * Non-responsibility: Does NOT select recipes, place crafting tables, or touch `WorldRecord`.
 */

import type { Bot } from "mineflayer";

import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { delay } from "../../../shared/timing.js";
import { waitForWindowSlotSync } from "../../inventory_resync.js";

export function checkCraftingActive(isCancelled: () => boolean): void {
  if (isCancelled()) throw new Error("Action interrupted. Check the inventory before retrying.");
}

/**
 * Safely returns any item held on `window.selectedItem` and any leftovers in crafting input slots
 * (`1..gridSize`) back to open player inventory slots so future crafting is never wedged.
 */
export async function recoverCraftingGridAndCursor(
  bot: Bot,
  window: Bot["inventory"],
  gridSlotCount: number,
): Promise<void> {
  if ((bot.currentWindow ?? bot.inventory) !== window) return;

  const findReturnSlot = (itemType: number, count: number): number => {
    const start = window.inventoryStart ?? 9;
    const end = window.inventoryEnd ?? 45;
    for (let i = start; i < end; i++) {
      const existing = window.slots[i];
      if (existing && existing.type === itemType && existing.stackSize - existing.count >= count) {
        return i;
      }
    }
    for (let i = start; i < end; i++) {
      if (!window.slots[i]) return i;
    }
    return -1;
  };

  try {
    if (window.selectedItem) {
      const dest = findReturnSlot(window.selectedItem.type, window.selectedItem.count);
      if (dest >= 0) {
        await bot.clickWindow(dest, 0, 0).catch(() => {});
        await waitForWindowSlotSync(bot, window.id, 120);
      }
    }
    for (let slot = 1; slot <= gridSlotCount; slot++) {
      const leftover = window.slots[slot];
      if (!leftover) continue;
      // Shift-click returns remainders (such as glass bottles from honey_block) cleanly.
      await bot.clickWindow(slot, 0, 1).catch(() => {});
      await waitForWindowSlotSync(bot, window.id, 100);
      if (window.slots[slot]) {
        await bot.clickWindow(slot, 0, 0).catch(() => {});
        await waitForWindowSlotSync(bot, window.id, 80);
        if (window.selectedItem) {
          const dest = findReturnSlot(window.selectedItem.type, window.selectedItem.count);
          if (dest >= 0) {
            await bot.clickWindow(dest, 0, 0).catch(() => {});
            await waitForWindowSlotSync(bot, window.id, 100);
          }
        }
      }
    }
  } catch {
    // Best-effort cleanup on disconnect/interruption.
  }
}

export interface ResolvedCraftPlan {
  resultId: number;
  resultCount: number;
  /** Map from grid slot index (1..4 or 1..9) to acceptable Minecraft numeric item IDs. */
  slotCandidates: Array<{ slot: number; acceptableIds: number[] }>;
  requiresTable: boolean;
}

/** Waits for a full `window_items` resync on `windowId` (or falls back to slot settle timeout). */
function waitForWindowItemsSync(bot: Bot, windowId: number, timeoutMs = 260): Promise<boolean> {
  if (!bot._client?.on) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      bot._client.off("window_items", onItems);
      resolve(ok);
    };
    const onItems = (pkt: { windowId?: number }) => {
      if (pkt?.windowId === windowId) finish(true);
    };
    const timer = setTimeout(() => finish(false), Math.max(40, timeoutMs));
    bot._client.on("window_items", onItems);
  });
}

/**
 * Executes `batches` craft iterations inside ONE already-open window (`bot.inventory` or an open
 * `crafting_table`), filling full stacks into the crafting grid and Shift-Clicking result slot `0`
 * (50x–200x faster than 1-by-1 clicking), always cleaning up cursor & grid remainders in `finally`.
 */
export async function assemblePlanBatchesInWindow(
  bot: Bot,
  window: Bot["inventory"],
  plan: ResolvedCraftPlan,
  batches: number,
  width: number,
  cancelled: () => boolean,
  onSubmitted?: () => void,
  markProgress?: () => void,
): Promise<number> {
  const gridSlotCount = width * width;
  const startSlot = window.inventoryStart ?? 9;
  const endSlot = window.inventoryEnd ?? 45;
  const cursor = () => window.selectedItem;
  const check = () => {
    checkCraftingActive(cancelled);
    if ((bot.currentWindow ?? bot.inventory) !== window) {
      throw new Error("The crafting window changed.");
    }
  };
  let fastClicksSinceYield = 0;
  const clickFast = async (slot: number, button = 0, mode = 0) => {
    check();
    await bot.clickWindow(slot, button, mode);
    fastClicksSinceYield++;
    // Pace bursts slightly so Paper 1.21.4 never flags packet bursts while avoiding 100ms timeouts
    // (Paper sends zero `set_slot` echoes when client-predicted `stateId` clicks match).
    if (fastClicksSinceYield >= 8) {
      fastClicksSinceYield = 0;
      await delay(10);
    }
    check();
  };

  const ensureCursorMatches = async (expectedId: number): Promise<boolean> => {
    if (cursor()?.type === expectedId) return true;
    await waitForWindowSlotSync(bot, window.id, 90);
    check();
    return cursor()?.type === expectedId;
  };

  let lastDepositFail = "";
  const syncWindowIfSupported = async () => {
    const syncFn = (bot as Bot & { _syncWindow?: (w: unknown) => Promise<void> })._syncWindow;
    if (!syncFn) return;
    await Promise.race([syncFn(window).catch(() => {}), delay(220)]);
  };

  const depositIngredientAcrossSlots = async (
    targets: readonly number[],
    itemId: number,
    desiredQty: number,
    slowMode: boolean,
  ): Promise<boolean> => {
    const pickBestSource = (rem: number) => {
      let best: (typeof window.slots)[number] | null = null;
      for (let i = startSlot; i < endSlot; i++) {
        const it = window.slots[i];
        if (!it || it.type !== itemId) continue;
        const better =
          !best ||
          (it.count <= rem && (best.count > rem || it.count > best.count)) ||
          (best.count > rem && it.count > best.count);
        if (better) best = it;
      }
      return best;
    };

    // Fast shared-cursor distribution for small per-slot batch counts (<= 6, e.g. stairs/tools):
    // picks up a stack ONCE and right-clicks across all target slots without 10 redundant put-backs!
    if (desiredQty <= 6) {
      let returnSlot = -1;
      for (const targetSlot of targets) {
        for (let guard = 0; guard < 24 && (window.slots[targetSlot]?.count ?? 0) < desiredQty; guard++) {
          check();
          if (cursor()?.type !== itemId) {
            if (cursor()) {
              lastDepositFail = `unexpected_cursor=${cursor()?.type} before slot=${targetSlot}`;
              return false;
            }
            const remTotal = targets.reduce(
              (sum, s) => sum + Math.max(0, desiredQty - (window.slots[s]?.count ?? 0)),
              0,
            );
            const src = pickBestSource(remTotal);
            if (!src) {
              lastDepositFail = `no_source id=${itemId} for slot=${targetSlot} need=${remTotal}`;
              return false;
            }
            returnSlot = src.slot;
            const pickupSync = waitForWindowSlotSync(bot, window.id, slowMode ? 180 : 120);
            await clickFast(src.slot, 0, 0);
            await pickupSync;
            if (!(await ensureCursorMatches(itemId))) {
              lastDepositFail = `pickup_mismatch src=${src.slot} cursor=${cursor()?.type ?? "null"} expect=${itemId}`;
              return false;
            }
          }
          const remSlot = desiredQty - (window.slots[targetSlot]?.count ?? 0);
          for (let k = 0; k < remSlot && cursor()?.type === itemId; k++) {
            await clickFast(targetSlot, 1, 0);
            if (slowMode) await delay(25);
          }
        }
        if ((window.slots[targetSlot]?.count ?? 0) < desiredQty) {
          lastDepositFail = `slot_short slot=${targetSlot} got=${window.slots[targetSlot]?.count ?? 0}/${desiredQty} cursor=${cursor()?.type ?? "null"}`;
          return false;
        }
      }
      if (cursor()) {
        const dest = returnSlot >= startSlot && !window.slots[returnSlot] ? returnSlot : window.slots.findIndex((s, i) => i >= startSlot && i < endSlot && !s);
        if (dest >= startSlot) {
          // Await server `set_cursor_item(empty)` before picking up the next ingredient so an
          // in-flight WAN empty-cursor echo from this putback can never wipe the next pickup!
          const putbackSync = waitForWindowSlotSync(bot, window.id, slowMode ? 180 : 120);
          await clickFast(dest, 0, 0);
          await putbackSync;
        }
      }
      return true;
    }

    // Whole-stack / binary-halving path for large per-slot counts (> 6, e.g. 16..64 planks/stairs).
    for (const targetSlot of targets) {
      for (let guard = 0; guard < 40 && (window.slots[targetSlot]?.count ?? 0) < desiredQty; guard++) {
        check();
        const rem = desiredQty - (window.slots[targetSlot]?.count ?? 0);
        const bestSource = pickBestSource(rem);
        if (!bestSource) {
          lastDepositFail = `no_source_bulk id=${itemId} slot=${targetSlot} rem=${rem}`;
          return false;
        }
        const { slot: srcSlot, count: srcCount } = bestSource;
        const half = Math.ceil(srcCount / 2);

        if (srcCount <= rem) {
          await clickFast(srcSlot, 0, 0);
          if (!(await ensureCursorMatches(itemId))) {
            lastDepositFail = `bulk_pickup_mismatch src=${srcSlot} cursor=${cursor()?.type ?? "null"}`;
            return false;
          }
          await clickFast(targetSlot, 0, 0);
        } else if (half <= rem) {
          await clickFast(srcSlot, 1, 0);
          if (!(await ensureCursorMatches(itemId))) {
            lastDepositFail = `split_pickup_mismatch src=${srcSlot} cursor=${cursor()?.type ?? "null"}`;
            return false;
          }
          await clickFast(targetSlot, 0, 0);
        } else if (half - rem <= 6) {
          await clickFast(srcSlot, 1, 0);
          if (!(await ensureCursorMatches(itemId))) {
            lastDepositFail = `split_trim_mismatch src=${srcSlot} cursor=${cursor()?.type ?? "null"}`;
            return false;
          }
          for (let k = 0; k < half - rem; k++) {
            if (cursor()?.type !== itemId) {
              lastDepositFail = `trim_cursor_lost k=${k} cursor=${cursor()?.type ?? "null"}`;
              return false;
            }
            await clickFast(srcSlot, 1, 0);
          }
          await clickFast(targetSlot, 0, 0);
        } else {
          await clickFast(srcSlot, 0, 0);
          if (!(await ensureCursorMatches(itemId))) {
            lastDepositFail = `rem_pickup_mismatch src=${srcSlot} cursor=${cursor()?.type ?? "null"}`;
            return false;
          }
          for (let k = 0; k < rem; k++) {
            if (cursor()?.type !== itemId) {
              lastDepositFail = `rem_cursor_lost k=${k} slot=${targetSlot} cursor=${cursor()?.type ?? "null"}`;
              return false;
            }
            await clickFast(targetSlot, 1, 0);
            if (slowMode) await delay(25);
          }
          if (cursor()) {
            const putbackSync = waitForWindowSlotSync(bot, window.id, slowMode ? 180 : 120);
            await clickFast(srcSlot, 0, 0);
            await putbackSync;
          }
        }
      }
      if ((window.slots[targetSlot]?.count ?? 0) < desiredQty) {
        lastDepositFail = `bulk_slot_short slot=${targetSlot} got=${window.slots[targetSlot]?.count ?? 0}/${desiredQty}`;
        return false;
      }
    }
    return true;
  };

  const resultStackSize = Math.max(
    1,
    getMinecraftRegistry(bot)?.items?.[plan.resultId]?.stackSize ?? 64,
  );
  const countInventoryMatchingId = (id: number): number => {
    let sum = 0;
    for (let i = startSlot; i < endSlot; i++) {
      const it = window.slots[i];
      if (it && it.type === id) sum += it.count;
    }
    return sum;
  };

  let craftedBatches = 0;
  let cursorRecoveries = 0;
  let failed = false;
  try {
    check();
    if (window.selectedItem || window.slots.slice(1, 1 + gridSlotCount).some(Boolean)) {
      await recoverCraftingGridAndCursor(bot, window, gridSlotCount);
      check();
      if (window.selectedItem || window.slots.slice(1, 1 + gridSlotCount).some(Boolean)) {
        throw new Error("The crafting grid is occupied.");
      }
    }

    while (craftedBatches < batches) {
      check();
      const remainingBatches = batches - craftedBatches;
      const availableById = new Map<number, number>();
      const stackSizeById = new Map<number, number>();
      let outputCapacity = 0;
      for (let i = startSlot; i < endSlot; i++) {
        const s = window.slots[i];
        if (!s) {
          outputCapacity += resultStackSize;
        } else {
          availableById.set(s.type, (availableById.get(s.type) ?? 0) + s.count);
          stackSizeById.set(s.type, Math.max(1, s.stackSize ?? 64));
          if (s.type === plan.resultId) {
            outputCapacity += Math.max(0, resultStackSize - s.count);
          }
        }
      }

      // Assign each grid slot an available item ID and compute max uniform stack depth per slot.
      const simulated = new Map(availableById);
      const slotsByChosenId = new Map<number, number[]>();
      let canFillOneBatch = true;
      for (const req of plan.slotCandidates) {
        const chosenId = req.acceptableIds.find((id) => (simulated.get(id) ?? 0) > 0);
        if (chosenId === undefined) {
          canFillOneBatch = false;
          break;
        }
        simulated.set(chosenId, (simulated.get(chosenId) ?? 1) - 1);
        const list = slotsByChosenId.get(chosenId) ?? [];
        list.push(req.slot);
        slotsByChosenId.set(chosenId, list);
      }

      if (!canFillOneBatch) {
        if (craftedBatches === 0) {
          throw new Error("The selected ingredients changed. Check the current inventory.");
        }
        break;
      }

      let maxIngredientBatches = remainingBatches;
      for (const [id, targets] of slotsByChosenId) {
        const totalAvail = availableById.get(id) ?? 0;
        const maxStack = stackSizeById.get(id) ?? 64;
        const perSlotAvail = Math.floor(totalAvail / targets.length);
        maxIngredientBatches = Math.min(maxIngredientBatches, perSlotAvail, maxStack);
      }

      // Account for slots that will be freed as ingredients leave inventory, while keeping Shift-Click
      // output bounded strictly within free inventory capacity so nothing ever drops on the ground.
      const maxOutputBatches = Math.floor(outputCapacity / Math.max(1, plan.resultCount));
      if (maxOutputBatches < 1) {
        if (craftedBatches === 0) throw new Error("Free inventory space for the result.");
        break;
      }
      const chunkBatches = Math.max(1, Math.min(remainingBatches, maxIngredientBatches, maxOutputBatches));

      let depositOk = true;
      lastDepositFail = "";
      for (const [id, targets] of slotsByChosenId) {
        if (!(await depositIngredientAcrossSlots(targets, id, chunkBatches, cursorRecoveries > 0))) {
          depositOk = false;
          break;
        }
      }

      if (!depositOk) {
        console.error(`[om-body-minecraft] craft deposit retry=${cursorRecoveries} fail=${lastDepositFail}`);
        await syncWindowIfSupported();
        await recoverCraftingGridAndCursor(bot, window, gridSlotCount);
        await syncWindowIfSupported();
        if (cursorRecoveries < 1) {
          cursorRecoveries++;
          continue;
        }
        if (craftedBatches === 0) {
          throw new Error(
            `The crafting cursor desynced while arranging ingredients (${lastDepositFail || "unknown"}); inventory was recovered cleanly.`,
          );
        }
        break;
      }

      for (let wait = 0; wait < 25 && window.slots[0]?.type !== plan.resultId; wait++) {
        check();
        await delay(20);
      }
      check();
      if (window.slots[0]?.type !== plan.resultId) {
        await recoverCraftingGridAndCursor(bot, window, gridSlotCount);
        if (craftedBatches === 0) {
          throw new Error("No matching output in the crafting grid.");
        }
        break;
      }

      const resultBefore = countInventoryMatchingId(plan.resultId);
      const outputCount = window.slots[0].count;
      const targetSlot = window.slots.findIndex(
        (item, idx) =>
          idx >= startSlot &&
          idx < endSlot &&
          (!item || (item.type === plan.resultId && item.stackSize - item.count >= outputCount)),
      );
      if (targetSlot < 0) {
        await recoverCraftingGridAndCursor(bot, window, gridSlotCount);
        if (craftedBatches === 0) throw new Error("Free inventory space for the result.");
        break;
      }

      // Mark action submitted right before taking the crafting result (never during input setup!).
      onSubmitted?.();
      // Shift-Click (mode=1) on slot 0 crafts the entire loaded stack (up to 64 batches) atomically!
      const resyncPromise = waitForWindowItemsSync(bot, window.id, 300);
      await bot.clickWindow(0, 0, 1);
      await resyncPromise;
      check();
      if (cursor()?.type === plan.resultId) {
        await clickFast(targetSlot, 0, 0);
      }

      // Compute exact batches actually consumed this round — wait briefly for trailing Paper 1.21.4
      // `set_slot` / `window_items` packets over WAN before declaring failure, and force `_syncWindow`
      // once if the local model still hasn't reflected the Shift-Click output.
      const readCraftedNow = () => {
        const resultAfter = countInventoryMatchingId(plan.resultId);
        const deltaItems = Math.max(0, resultAfter - resultBefore);
        const maxRemainingInGrid = plan.slotCandidates.reduce(
          (max, req) => Math.max(max, window.slots[req.slot]?.count ?? 0),
          0,
        );
        const batchesFromGrid = Math.max(0, chunkBatches - maxRemainingInGrid);
        const batchesFromDelta = Math.floor(deltaItems / Math.max(1, plan.resultCount));
        return Math.max(batchesFromDelta, batchesFromGrid);
      };
      let actualBatches = readCraftedNow();
      if (actualBatches <= 0) {
        await syncWindowIfSupported();
        const confirmDeadline = Date.now() + 450;
        while (!cancelled() && actualBatches <= 0 && Date.now() < confirmDeadline) {
          await delay(30);
          actualBatches = readCraftedNow();
        }
      }

      // Clear any leftover remainders (e.g. glass bottles from `honey_block`, buckets from `cake`,
      // or partial stacks when a mock only consumed 1 batch).
      if (window.slots.slice(1, 1 + gridSlotCount).some(Boolean) || window.selectedItem) {
        await recoverCraftingGridAndCursor(bot, window, gridSlotCount);
        await delay(40);
      }

      if (actualBatches <= 0) {
        if (craftedBatches === 0) {
          throw new Error("Shift-clicking crafting output did not complete; check inventory space.");
        }
        break;
      }

      craftedBatches += actualBatches;
      markProgress?.();
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // Always return any cursor item and grid items on error/cancel, and resync the window on
    // failure so Mineflayer's `closeWindow -> copyInventory` can never overwrite `bot.inventory`
    // with stale optimistic empty slots!
    if (failed) {
      await syncWindowIfSupported();
    }
    await recoverCraftingGridAndCursor(bot, window, gridSlotCount);
    if (failed) {
      await syncWindowIfSupported();
    }
  }

  return craftedBatches;
}
