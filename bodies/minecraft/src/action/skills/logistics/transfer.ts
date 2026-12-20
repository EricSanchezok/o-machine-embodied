import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import type { ObservationStore } from "../../../observation/record/store.js";
import { resolveDoubleChestPair } from "../../../observation/read/warehouse.js";
import { readCarriedItems } from "../../../observation/read/inventory.js";
import { waitForWindowSlotSync } from "../../inventory_resync.js";
import { delay } from "../../../shared/timing.js";
import { sameStackAs } from "../../../observation/read/carried_item.js";

type Container = Awaited<ReturnType<Bot["openContainer"]>>;

/** Revalidate the exact halves throughout access. Every click also needs
 * the current window, matching components and, finally, two server counts. */
export function watchContainer(bot: Bot, store: ObservationStore | undefined, position: Vec3) {
  const read = () => {
    const { canonicalPos, otherHalfPos } = resolveDoubleChestPair(bot, position);
    const cells = otherHalfPos ? [canonicalPos, otherHalfPos] : [canonicalPos];
    return cells
      .map((pos) =>
        [pos.toString(), bot.blockAt(pos)?.name, store?.blockRef(pos, "structure")].join(":"),
      )
      .join("|");
  };
  const opened = read();
  return () => opened !== read();
}

interface TransferRequest {
  container: Container;
  position: Vec3;
  direction: "deposit" | "withdraw";
  name: string;
  amount: number;
  slot?: number;
  isCancelled: () => boolean;
  onSubmitted?: () => void;
  targetChanged?: () => boolean;
}

interface TransferEvidence {
  container: Container;
  quantity: number;
  inventoryChange: number;
  containerChange: number;
  submitted: boolean;
  reason?: string;
}

/** A click is a prediction. Read both sides of the same transfer and keep a partial quantity
 * only when the two signed changes agree and the cursor is empty. */
export async function transferStack(bot: Bot, request: TransferRequest): Promise<TransferEvidence> {
  const { direction, name, amount, slot, isCancelled, position } = request;
  let window = request.container;
  let submitted = false;
  const deposit = direction === "deposit";
  const inventory = () => readCarriedItems(bot).filter((it) => it.name === name);
  const contents = () => window.containerItems().filter((it) => it.name === name);
  const source = deposit ? inventory() : contents();
  const selected =
    slot === undefined
      ? source[0]
      : source.find(
          (it) =>
            (deposit && window.inventoryStart && it.slot >= window.inventoryStart
              ? it.slot - window.inventoryStart + 9
              : it.slot) === slot,
        );
  const matches = sameStackAs(selected);
  const result = (reason?: string, inventoryChange = 0, containerChange = 0, quantity = 0) => ({
    container: window,
    submitted,
    inventoryChange,
    containerChange,
    quantity,
    reason,
  });

  if (isCancelled() || bot.currentWindow !== window || request.targetChanged?.())
    return result("Container changed before transfer.");
  if (window.selectedItem) return result("Clear the cursor before transferring.");
  if (!selected) return result("The requested stack is no longer present.");
  if (slot === undefined && source.some((it) => !matches(it)))
    return result(
      "Different components share that item name. Inspect the stacks and choose a source slot.",
    );
  const count = (items: ReturnType<typeof inventory>) =>
    items.filter(matches).reduce((total, it) => total + it.count, 0);
  if (count(source) < amount) return result("The selected variant is short of the requested quantity.");
  const beforeInventory = count(inventory());
  const beforeContainer = count(contents());
  const block = bot.blockAt(position);
  try {
    await transferContainerSlotsSafe(
      bot,
      window,
      direction,
      name,
      selected.type,
      amount,
      () => isCancelled() || !!request.targetChanged?.(),
      matches,
      () => {
        request.onSubmitted?.();
        submitted = true;
      },
    );
    if (!submitted)
      return result(
        "No matching source or space in the destination. Inspect the slots before retrying.",
      );
    if (
      isCancelled() ||
      bot.currentWindow !== window ||
      window.selectedItem ||
      request.targetChanged?.()
    )
      return result("Transfer interrupted or cursor occupied. Inspect both ends.");
    // Modern vanilla accepts correctly predicted slot changes silently. A fresh server window
    // includes both inventories even if not a single corrective set_slot was sent.
    if (typeof bot._client?.write === "function" && block) {
      bot.closeWindow(window);
      if (
        isCancelled() ||
        bot.currentWindow ||
        request.targetChanged?.() ||
        bot.blockAt(position)?.name !== block.name
      )
        return result("The container changed before verification.");
      window = await bot.openContainer(block);
    }
    if (
      isCancelled() ||
      bot.currentWindow !== window ||
      window.selectedItem ||
      request.targetChanged?.()
    )
      return result("No stable verification window.");
    const inventoryChange = count(inventory()) - beforeInventory;
    const containerChange = count(contents()) - beforeContainer;
    const quantity = deposit ? -inventoryChange : inventoryChange;
    if (quantity <= 0 || quantity > amount || containerChange !== -inventoryChange)
      return result(
        "The two inventories do not show matching changes.",
        inventoryChange,
        containerChange,
      );
    return result(undefined, inventoryChange, containerChange, quantity);
  } catch (error) {
    if (!submitted) throw error;
    return result("Could not confirm the transfer. Inspect both inventories before retrying.");
  }
}

/** Shift whole stacks. Split a stack only into an empty or component-compatible destination. */
export async function transferContainerSlotsSafe(
  bot: Bot,
  openContainer: Awaited<ReturnType<Bot["openContainer"]>>,
  direction: "deposit" | "withdraw",
  itemName: string,
  itemType: number,
  requestedAmount: number,
  isCancelled: () => boolean,
  matches: (item: unknown) => boolean = () => true,
  onSubmitted?: () => void,
): Promise<void> {
  if (openContainer.selectedItem) throw new Error("Clear the window cursor before transferring.");
  const slots = openContainer.slots as
    | Array<{ name?: string; type?: number; count: number } | null>
    | undefined;
  const invStart = typeof openContainer.inventoryStart === "number" ? openContainer.inventoryStart : -1;
  const invEnd =
    typeof openContainer.inventoryEnd === "number"
      ? openContainer.inventoryEnd
      : Array.isArray(slots)
        ? slots.length
        : -1;

  const srcLo = direction === "deposit" ? invStart : 0;
  const srcHi = direction === "deposit" ? invEnd : invStart;
  const dstLo = direction === "deposit" ? 0 : invStart;
  const dstHi = direction === "deposit" ? invStart : invEnd;

  const findSourceSlots = (): number[] => {
    if (!Array.isArray(slots) || srcLo < 0 || srcHi <= srcLo) return [];
    const found: number[] = [];
    for (let i = srcLo; i < srcHi; i++) {
      const it = slots[i];
      if (it && it.name === itemName && matches(it) && it.count > 0) found.push(i);
    }
    return found;
  };

  let submitted = false;
  function authorizeClick() {
    if (isCancelled() || bot.currentWindow !== openContainer)
      throw new Error("Container transfer interrupted.");
    if (!submitted) {
      onSubmitted?.();
      submitted = true;
    }
  }
  const canUseDirectClicks =
    typeof bot.clickWindow === "function" &&
    invStart > 0 &&
    invEnd > invStart &&
    findSourceSlots().length > 0;

  if (!canUseDirectClicks) {
    if (typeof bot.clickWindow === "function" && invStart > 0 && Array.isArray(slots)) return;
    authorizeClick();
    if (direction === "deposit") {
      await openContainer.deposit(itemType, null, requestedAmount);
    } else {
      await openContainer.withdraw(itemType, null, requestedAmount);
    }
    return;
  }

  const clickWithServerSync = async (slot: number, mouseButton: 0 | 1, mode: 0 | 1) => {
    authorizeClick();
    const sync = waitForWindowSlotSync(bot, openContainer.id, 260);
    await bot.clickWindow(slot, mouseButton, mode);
    await sync;
  };

  // Prefer an empty slot. If only partial stacks remain, use the largest
  // compatible space. Re-read capacity before every new source selection.
  const destinationSpace = () => {
    let index = -1;
    let capacity = 0;
    for (let i = dstLo; i < dstHi; i++) {
      const stack = openContainer.slots[i];
      if (!stack) return { index: i, capacity: Infinity };
      if (stack.name !== itemName || !matches(stack)) continue;
      const free = stack.stackSize - stack.count;
      if (free > capacity) {
        index = i;
        capacity = free;
      }
    }
    return { index, capacity };
  };

  let remaining = requestedAmount;
  for (let guard = 0; guard < 64 && remaining > 0 && !isCancelled(); guard++) {
    if (bot.currentWindow !== openContainer) break;
    const { index: destination, capacity } = destinationSpace();
    if (capacity <= 0 || openContainer.selectedItem) break;
    const candidates = findSourceSlots();
    if (candidates.length === 0) break;

    // Prefer whole stacks (`count <= remaining`) first so Paper Shift-Click handles full stacks in 1 click.
    const wholeSlot = candidates.find((idx) => (slots![idx]?.count ?? 0) <= remaining);
    if (wholeSlot !== undefined) {
      const beforeCount = slots![wholeSlot]!.count;
      await clickWithServerSync(wholeSlot, 0, 1);
      const afterItem = slots![wholeSlot];
      const afterCount = afterItem && afterItem.name === itemName ? afterItem.count : 0;
      const moved = beforeCount - afterCount;
      if (moved <= 0) break;
      remaining -= moved;
      continue;
    }

    const partialSlot = candidates[0]!;
    const quantity = Math.min(remaining, capacity);
    const keepCount = slots![partialSlot]!.count - quantity;
    await clickWithServerSync(partialSlot, 0, 0);
    if (openContainer.selectedItem && !matches(openContainer.selectedItem)) break;
    if (quantity <= keepCount) {
      for (let k = 0; k < quantity && !isCancelled() && bot.currentWindow === openContainer; k++) {
        await clickWithServerSync(destination, 1, 0);
      }
      if (!isCancelled() && bot.currentWindow === openContainer) {
        await clickWithServerSync(partialSlot, 0, 0);
      }
    } else {
      for (let k = 0; k < keepCount && !isCancelled() && bot.currentWindow === openContainer; k++) {
        await clickWithServerSync(partialSlot, 1, 0);
      }
      if (!isCancelled() && bot.currentWindow === openContainer) {
        await clickWithServerSync(destination, 0, 0);
      }
    }
    remaining -= quantity;
  }

  // Brief authoritative settle window on live sockets so any delayed Paper rollback packet arrives
  // before callers assert final inventory/container deltas.
  if (submitted && bot._client && !isCancelled() && bot.currentWindow === openContainer) {
    await waitForWindowSlotSync(bot, openContainer.id, 140);
    await delay(80);
  }
}
