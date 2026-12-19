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
      if ((bot.currentWindow ?? bot.inventory) !== window) return;
      const leftover = window.slots[slot];
      if (!leftover) continue;
      // Shift-click returns remainders (such as glass bottles from honey_block) cleanly.
      await bot.clickWindow(slot, 0, 1).catch(() => {});
      await waitForWindowSlotSync(bot, window.id, 100);
      if ((bot.currentWindow ?? bot.inventory) !== window) return;
      if (window.slots[slot]) {
        await bot.clickWindow(slot, 0, 0).catch(() => {});
        await waitForWindowSlotSync(bot, window.id, 80);
        if ((bot.currentWindow ?? bot.inventory) !== window) return;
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

const cursorEchoSupportByBot = new WeakMap<Bot, "supported" | "silent">();

/**
 * Awaits the server's authoritative cursor echo (`set_cursor_item` in Java 1.21.4 or
 * `set_slot(windowId=-1)` on older protocols) matching the expected remaining count. Ignores unrelated container `set_slot` packets that
 * Paper 1.21.4 emits *before* `set_cursor_item(empty)`, preventing delayed empty-cursor echoes
 * from wiping the next pickup across WAN.
 */
function waitForCursorEcho(
  bot: Bot,
  expectedCount: number,
  timeoutMs: number,
  expectedType?: number,
): Promise<boolean> {
  const client = bot._client;
  if (!client?.on) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (matched: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.off("set_cursor_item", onCursorItem);
      client.off("set_slot", onSetSlot);
      client.off("window_items", onWindowItems);
      for (const ev of ["close_window", "respawn", "end"]) {
        client.off(ev, onCancel);
      }
      resolve(matched);
    };
    const onCancel = () => finish(false);
    type Stack = { itemCount?: number; itemId?: number } | null;
    const active = bot.currentWindow ?? bot.inventory;
    const observe = (stack: Stack | undefined) => {
      if ((bot.currentWindow ?? bot.inventory) !== active) return finish(false);
      if (stack === undefined) return;
      // Some connections only echo the cursor in full snapshots. The result slot
      // can release clickWindow before the corresponding snapshot arrives.
      cursorEchoSupportByBot.set(bot, "supported");
      if ((stack?.itemCount ?? 0) !== expectedCount) return;
      if (expectedCount && expectedType !== undefined && stack?.itemId !== expectedType) return;
      finish(true);
    };
    const onCursorItem = (pkt: { contents?: Stack; item?: Stack }) =>
      observe("contents" in pkt ? pkt.contents : pkt.item);
    const onSetSlot = (pkt: { windowId?: number; item?: Stack }) => {
      if (pkt.windowId === -1) observe(pkt.item);
    };
    const onWindowItems = (packet: { windowId: number; carriedItem?: Stack }) => {
      if (packet.windowId === active.id) observe(packet.carriedItem);
    };

    const timer = setTimeout(() => finish(false), Math.max(20, timeoutMs));
    client.on("set_cursor_item", onCursorItem);
    client.on("set_slot", onSetSlot);
    client.on("window_items", onWindowItems);
    for (const ev of ["close_window", "respawn", "end"]) {
      client.once(ev, onCancel);
    }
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
  // Moving an ingredient can change the cursor even if no result is taken.
  let submitted = false;
  const beforeWrite = () => {
    if (submitted) return;
    onSubmitted?.();
    submitted = true;
  };
  // Silence on one recipe is not evidence about the next open window.
  if (cursorEchoSupportByBot.get(bot) === "silent") cursorEchoSupportByBot.delete(bot);
  let fastClicksSinceYield = 0;
  const clickFast = async (slot: number, button = 0, mode = 0) => {
    check();
    // A pickup can have no cursor echo even when later placements return full
    // snapshots. Probe each distribution step independently of the pickup.
    const held = cursor();
    const splitting = mode === 0 && button === 1 && held;
    const distributing = splitting && slot >= 1 && slot <= gridSlotCount;
    const expectedSlotCount = (window.slots[slot]?.count ?? 0) + 1;
    const expectedHeld = held ? held.count - 1 : 0;
    const knownEcho = cursorEchoSupportByBot.get(bot) === "supported";
    const split = splitting && (distributing || knownEcho)
      ? waitForCursorEcho(bot, expectedHeld, knownEcho ? 240 : 120, held.type)
      : undefined;
    beforeWrite();
    await bot.clickWindow(slot, button, mode);
    if (split) await split;
    if (distributing) {
      check();
      const placed = window.slots[slot];
      const carried = cursor();
      if (
        placed?.type !== held.type ||
        placed.count !== expectedSlotCount ||
        (carried?.count ?? 0) !== expectedHeld ||
        (carried && carried.type !== held.type)
      ) {
        throw new Error(
          `Input transfer interrupted at slot ${slot}. Expected ${expectedSlotCount} × ${itemName(held.type)} and ${expectedHeld} on cursor. ${gridEvidence()} Check inventory after cleanup.`,
        );
      }
    }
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
  let firstDepositFail = "";
  const registry = getMinecraftRegistry(bot);
  const itemName = (id: number) => registry?.items?.[id]?.name ?? `item ${id}`;
  const describe = (item: typeof window.selectedItem | undefined) =>
    item ? `${item.count} × ${itemName(item.type)}` : "empty";
  const gridEvidence = () => {
    const occupied = window.slots.slice(1, gridSlotCount + 1)
      .flatMap((item, i) => item ? [`${i + 1}=${describe(item)}`] : []);
    return `Grid [${occupied.join(", ") || "empty"}], cursor ${describe(cursor())}.`;
  };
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
        // Prefer the largest stack <= rem (exact whole-stack drop), else the SMALLEST stack > rem
        // so binary halving splits a 32-stack into 16 rather than forcing 21-click right-click loops
        // off a 64-stack!
        const better =
          !best ||
          (it.count <= rem && (best.count > rem || it.count > best.count)) ||
          (it.count > rem && best.count > rem && it.count < best.count);
        if (better) best = it;
      }
      return best;
    };

    const pickupSlotVerified = async (
      srcSlot: number,
      button: 0 | 1,
      expectedId: number,
      slowMode: boolean,
    ): Promise<boolean> => {
      const mode = cursorEchoSupportByBot.get(bot);
      const shouldDrain = mode === "supported" || (mode === undefined && Boolean(bot._client?.on));
      if (shouldDrain) {
        const timeoutMs = mode === "supported" ? 240 : 120;
        const count = window.slots[srcSlot]?.count ?? 0;
        const echoPromise = waitForCursorEcho(
          bot,
          button === 1 ? Math.ceil(count / 2) : count,
          timeoutMs,
          expectedId,
        );
        await clickFast(srcSlot, button, 0);
        const gotEcho = await echoPromise;
        if (!gotEcho && cursorEchoSupportByBot.get(bot) === undefined) {
          cursorEchoSupportByBot.set(bot, "silent");
        }
      } else if (slowMode) {
        const pickupSync = waitForWindowSlotSync(bot, window.id, 90);
        await clickFast(srcSlot, button, 0);
        await pickupSync;
      } else {
        await clickFast(srcSlot, button, 0);
      }
      check();
      return ensureCursorMatches(expectedId);
    };

    const depositWholeVerified = async (targetSlot: number, slowMode: boolean): Promise<void> => {
      if (cursorEchoSupportByBot.get(bot) === "supported") {
        // Wait specifically for Paper 1.21.4's `set_cursor_item(empty)` (NOT `set_slot(slot=1)`
        // which arrives first!) so the empty-cursor packet is drained before the next pickup.
        const dropEcho = waitForCursorEcho(bot, 0, 240);
        await clickFast(targetSlot, 0, 0);
        await dropEcho;
      } else if (slowMode) {
        const dropSync = waitForWindowSlotSync(bot, window.id, 80);
        await clickFast(targetSlot, 0, 0);
        await dropSync;
      } else {
        await clickFast(targetSlot, 0, 0);
      }
    };

    const putbackCursorVerified = async (destSlot: number, slowMode: boolean): Promise<void> => {
      if (cursorEchoSupportByBot.get(bot) === "supported") {
        const putbackEcho = waitForCursorEcho(bot, 0, 240);
        await clickFast(destSlot, 0, 0);
        await putbackEcho;
        return;
      }
      const timeoutMs = slowMode ? 120 : 100;
      const putbackSync = waitForWindowSlotSync(bot, window.id, timeoutMs);
      await clickFast(destSlot, 0, 0);
      await putbackSync;
      if (cursor()) {
        await waitForWindowSlotSync(bot, window.id, timeoutMs);
      }
    };

    // Fast shared-cursor distribution for small per-slot batch counts (<= 6, e.g. stairs/tools):
    // picks up a stack ONCE and right-clicks across all target slots without redundant put-backs.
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
              lastDepositFail = `Missing ${remTotal} × ${itemName(itemId)} while filling slot ${targetSlot}`;
              return false;
            }
            returnSlot = src.slot;
            if (!(await pickupSlotVerified(src.slot, 0, itemId, slowMode))) {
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
          await putbackCursorVerified(dest, slowMode);
        }
      }
      return true;
    }

    // Whole-stack / binary-halving path for large per-slot counts (> 6, e.g. 16..64 bread/planks/stairs).
    // Every pickup, whole-stack drop, and putback drains Paper 1.21.4's `set_cursor_item` / `set_slot`
    // confirmation so cross-WAN empty-cursor echoes never race with the next pickup (`rem_cursor_lost`).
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
          if (!(await pickupSlotVerified(srcSlot, 0, itemId, slowMode))) {
            lastDepositFail = `bulk_pickup_mismatch src=${srcSlot} cursor=${cursor()?.type ?? "null"}`;
            return false;
          }
          await depositWholeVerified(targetSlot, slowMode);
        } else if (half <= rem) {
          if (!(await pickupSlotVerified(srcSlot, 1, itemId, slowMode))) {
            lastDepositFail = `split_pickup_mismatch src=${srcSlot} cursor=${cursor()?.type ?? "null"}`;
            return false;
          }
          await depositWholeVerified(targetSlot, slowMode);
        } else if (half - rem <= 6) {
          if (!(await pickupSlotVerified(srcSlot, 1, itemId, slowMode))) {
            lastDepositFail = `split_trim_mismatch src=${srcSlot} cursor=${cursor()?.type ?? "null"}`;
            return false;
          }
          for (let k = 0; k < half - rem; k++) {
            if (cursor()?.type !== itemId) {
              lastDepositFail = `trim_cursor_lost k=${k} cursor=${cursor()?.type ?? "null"}`;
              return false;
            }
            await clickFast(srcSlot, 1, 0);
            await delay(slowMode ? 30 : 12);
          }
          await depositWholeVerified(targetSlot, slowMode);
        } else {
          // O(log N) binary pre-split when `rem > 6` and an empty inventory slot is available:
          // splits a 64-stack once into 32+32 so the next iteration drops 16 atomically instead of
          // firing 20 fragile 1-by-1 right-clicks over WAN!
          const emptySlot =
            rem > 6
              ? window.slots.findIndex((s, i) => i >= startSlot && i < endSlot && !s)
              : -1;
          if (emptySlot >= startSlot && srcCount >= 16) {
            if (!(await pickupSlotVerified(srcSlot, 1, itemId, slowMode))) {
              lastDepositFail = `presplit_pickup_mismatch src=${srcSlot} cursor=${cursor()?.type ?? "null"}`;
              return false;
            }
            await depositWholeVerified(emptySlot, slowMode);
            continue;
          }
          if (!(await pickupSlotVerified(srcSlot, 0, itemId, slowMode))) {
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
            const dest =
              !window.slots[srcSlot]
                ? srcSlot
                : window.slots.findIndex((s, i) => i >= startSlot && i < endSlot && !s);
            if (dest >= startSlot) {
              await putbackCursorVerified(dest, slowMode);
            }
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
    registry?.items?.[plan.resultId]?.stackSize ?? 64,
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
      beforeWrite();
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
          throw new Error(
            firstDepositFail
              ? `Ingredient transfer failed (${firstDepositFail}). Recheck inventory and cursor.`
              : "The selected ingredients changed. Check the current inventory.",
          );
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

      if (
        depositOk &&
        (cursor() ||
          [...slotsByChosenId].some(([id, slots]) =>
            slots.some(
              (slot) =>
                window.slots[slot]?.type !== id || window.slots[slot]?.count !== chunkBatches,
            ),
          ))
      ) {
        const differences = [...slotsByChosenId].flatMap(([id, slots]) =>
          slots.flatMap(slot => {
            const actual = window.slots[slot];
            return actual?.type === id && actual.count === chunkBatches ? [] :
              [`slot ${slot} expected ${chunkBatches} × ${itemName(id)}, saw ${describe(actual)}`];
          }),
        );
        lastDepositFail = differences.slice(0, 3).join(", ") || "cursor still occupied";
        depositOk = false;
      }
      if (!depositOk) {
        firstDepositFail ||= `${lastDepositFail || "ingredient transfer interrupted"}. ${gridEvidence()}`;
        await syncWindowIfSupported();
        await recoverCraftingGridAndCursor(bot, window, gridSlotCount);
        await syncWindowIfSupported();
        check();
        const changed = [...new Set([...slotsByChosenId.keys(), plan.resultId])].flatMap(id => {
          const before = availableById.get(id) ?? 0;
          const after = countInventoryMatchingId(id);
          return before === after ? [] : [`${itemName(id)} ${before} → ${after}`];
        });
        if (changed.length || cursor() || window.slots.slice(1, 1 + gridSlotCount).some(Boolean)) {
          throw new Error(
            `Crafting interrupted while arranging inputs. ${firstDepositFail} After cleanup, ${gridEvidence()} ` +
            `Inventory changes: ${changed.join(", ") || "none observed"}. Check inventory before retrying.`,
          );
        }
        if (cursorRecoveries < 2) {
          cursorRecoveries++;
          continue;
        }
        if (craftedBatches === 0) {
          throw new Error(
            `Could not arrange the ingredients. ${firstDepositFail} Inputs returned and no output taken. Verify inventory before retrying.`,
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

      beforeWrite();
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
        const batches = deltaItems / plan.resultCount;
        if (cursor() || !Number.isInteger(batches) || batches > chunkBatches) return 0;
        // A returned container is not a remaining ingredient. Each ingredient slot
        // must account for the same number of batches as the output increase.
        for (const [id, slots] of slotsByChosenId) {
          for (const slot of slots) {
            const stack = window.slots[slot];
            const remaining = stack?.type === id ? stack.count : 0;
            if (remaining !== chunkBatches - batches) return 0;
          }
        }
        return batches;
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
      check();
      const unconfirmed = actualBatches <= 0
        ? `${itemName(plan.resultId)} ${resultBefore} → ${countInventoryMatchingId(plan.resultId)}. ${gridEvidence()}`
        : "";
      // Clear any leftover remainders (e.g. glass bottles from `honey_block`, buckets from `cake`,
      // or partial stacks when a mock only consumed 1 batch).
      if (window.slots.slice(1, 1 + gridSlotCount).some(Boolean) || window.selectedItem) {
        await recoverCraftingGridAndCursor(bot, window, gridSlotCount);
        await delay(40);
      }

      if (
        actualBatches <= 0 ||
        window.selectedItem ||
        window.slots.slice(1, 1 + gridSlotCount).some(Boolean)
      ) {
        throw new Error(
          `Cannot reconcile crafting output with inputs and cursor after ${craftedBatches} confirmed batches. ${unconfirmed} After cleanup, ${gridEvidence()} Check inventory before continuing.`,
        );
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
    if (submitted) await recoverCraftingGridAndCursor(bot, window, gridSlotCount);
    if (failed) {
      await syncWindowIfSupported();
    }
  }

  return craftedBatches;
}
