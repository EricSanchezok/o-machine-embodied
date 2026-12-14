/**
 * Action Skill (`action/skills/containers.ts`) — Container transfer (`chest` / `barrel` /
 * `shulker_box` / `hopper` / `dispenser` / `dropper`) and generic server/plugin GUI window clicks.
 *
 * Responsibility: Read live player slots from the open window (`readCarriedItems`), confirm
 * transfers via server `set_slot`/`window_items` events, protect private `ender_chest` contents
 * from entering shared `WorldRecord`, and validate window slot indices strictly.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { isContainerBlock } from "../../../knowledge/blocks.js";
import { inferCategoryFromItems } from "../../../knowledge/categories.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { extractItemRichInfo } from "../../../observation/decode/items.js";
import { countInventoryItem, readCarriedItems } from "../../../observation/read/inventory.js";
import { summarizeOpenWindow } from "../../../observation/read/scans.js";
import {
  findAttachedContainerLabels,
  isChestLidBlocked,
  resolveDoubleChestPair,
} from "../../../observation/read/warehouse.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import type { WorldRecord } from "../../../observation/record/world_record.js";
import { syncInventoryWithServer, waitForWindowSlotSync } from "../../inventory_resync.js";
import type { UnreachableBlocks } from "../../reachability.js";
import { type BlockActionOutcome, findReachableBlocks } from "../primitives/blocks.js";
import { approachBlockWithinReach } from "../primitives/navigation.js";

function checkContainerActive(isCancelled: () => boolean): void {
  if (isCancelled()) throw new Error("Action interrupted. Check the container before retrying.");
}

/**
 * Inspects, deposits into, or withdraws from any reachable container and updates `WorldRecord`
 * for shared physical containers (never writing private `ender_chest` contents to shared memory).
 */
export async function transferContainerItems(
  bot: Bot,
  options: {
    mode?: string;
    target?: string;
    count?: number;
    items?: Record<string, number>;
    pos?: { x: number; y: number; z: number };
    worldRecord: WorldRecord;
    store?: ObservationStore;
    targetChanged?: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
    unreachable: UnreachableBlocks;
    isCancelled: () => boolean;
  },
): Promise<BlockActionOutcome> {
  const { isCancelled, worldRecord, unreachable, store } = options;
  const registry = getMinecraftRegistry(bot);
  const serverRegistries = store?.getServerItemRegistries();
  const mode = (options.mode ?? "inspect").toLowerCase();
  const itemName = options.target?.trim();
  const batchEntries = options.items
    ? Object.entries(options.items)
        .map(([k, v]) => [k.trim(), Math.floor(v)] as const)
        .filter(([k, v]) => k.length > 0 && Number.isInteger(v) && v > 0)
    : [];
  const isBatchMode = batchEntries.length > 0;
  const lookupItem = itemName || batchEntries[0]?.[0];

  let containerBlock: ReturnType<Bot["blockAt"]> = null;
  if (options.pos) {
    containerBlock = bot.blockAt(
      new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z)),
    );
  } else if (mode === "take" && lookupItem) {
    const remembered = worldRecord.findContainerWithItem(lookupItem, bot.entity.position, 28);
    if (remembered) containerBlock = bot.blockAt(remembered.pos);
  }
  if (!options.pos && (!containerBlock || !isContainerBlock(containerBlock.name))) {
    const candidates = findReachableBlocks(
      bot,
      unreachable,
      (block) => isContainerBlock(block.name) && block.name !== "ender_chest",
      24,
      4,
    );
    if (candidates.length > 0) containerBlock = bot.blockAt(candidates[0]!);
  }
  if (!containerBlock || !isContainerBlock(containerBlock.name)) {
    return { ok: false, summary: "No reachable container found within 24m." };
  }

  // Resolve double-chest canonical pair & pre-check lid occlusion before walking/opening (prevents 10s hang!).
  const pair = resolveDoubleChestPair(bot, containerBlock.position);
  if (isChestLidBlocked(bot, pair.canonicalPos, pair.otherHalfPos)) {
    return {
      ok: false,
      summary: `Cannot open ${containerBlock.name} at (${pair.canonicalPos.x},${pair.canonicalPos.y},${pair.canonicalPos.z}): an opaque block directly above blocks its lid.`,
      data: {
        lid_blocked: true,
        block: containerBlock.name,
        canonical_pos: { x: pair.canonicalPos.x, y: pair.canonicalPos.y, z: pair.canonicalPos.z },
        ...(pair.otherHalfPos
          ? { other_half: { x: pair.otherHalfPos.x, y: pair.otherHalfPos.y, z: pair.otherHalfPos.z } }
          : {}),
      },
    };
  }

  const reached = await approachBlockWithinReach(bot, containerBlock.position, {
    walkThreshold: 3.2,
    standDistance: 2.3,
    maxReach: 4.5,
    timeoutMs: 8_000,
    isCancelled,
  });
  if (!reached) {
    if (!isCancelled()) unreachable.mark(containerBlock.position);
    return {
      ok: false,
      summary: `Could not reach ${containerBlock.name} at (${containerBlock.position.x},${containerBlock.position.y},${containerBlock.position.z}).`,
    };
  }
  if (isCancelled() || !bot.entity) return { ok: false, summary: "chest action cancelled." };

  checkContainerActive(isCancelled);
  if (bot.blockAt(containerBlock.position)?.name !== containerBlock.name) {
    return { ok: false, summary: "The selected container changed. Inspect that location again." };
  }
  if (mode !== "inspect" && mode !== "store" && mode !== "take") {
    return { ok: false, summary: "Choose inspect, store or take for a container." };
  }
  if (options.targetChanged?.()) return { ok: false, summary: "The selected container changed." };

  const openContainer = await bot.openContainer(containerBlock);
  try {
    await waitForWindowSlotSync(bot, openContainer.id, 220);
    checkContainerActive(isCancelled);
    if (
      bot.currentWindow !== openContainer ||
      bot.blockAt(containerBlock.position)?.name !== containerBlock.name
    ) {
      return { ok: false, summary: "The container closed or changed before the transfer." };
    }

    let movedCount = 0;
    const transferred: Record<string, number> = {};
    const shortages: Record<string, number> = {};
    const transferOneItem = async (
      targetItem: string,
      requestedCount: number | undefined,
      strict: boolean,
    ): Promise<BlockActionOutcome | null> => {
      const inventoryBefore = countInventoryItem(bot, targetItem);
      const containerBefore = openContainer
        .containerItems()
        .filter((it) => it.name === targetItem)
        .reduce((sum, it) => sum + it.count, 0);
      const depositing = mode === "store";
      const source = depositing ? readCarriedItems(bot) : openContainer.containerItems();
      const stack = source.find((it) => it.name === targetItem);
      const available = depositing ? inventoryBefore : containerBefore;
      const desired = requestedCount ?? (depositing ? available : Math.min(16, available));
      const amount = strict ? desired : Math.min(desired, available);

      if (!stack || !Number.isInteger(amount) || amount < 1 || available < amount) {
        if (strict) {
          throw new Error(
            `Need ${desired} ${targetItem}, only ${available} available. Nothing transferred.`,
          );
        }
        if (desired > 0) shortages[targetItem] = desired;
        return null;
      }
      if (amount < desired) {
        shortages[targetItem] = desired - amount;
      }

      options.onSubmitted?.();
      if (depositing) await openContainer.deposit(stack.type, null, amount);
      else await openContainer.withdraw(stack.type, null, amount);
      const expected = depositing ? amount : -amount;
      const readDeltas = () => ({
        inventoryChange: countInventoryItem(bot, targetItem) - inventoryBefore,
        containerChange:
          openContainer
            .containerItems()
            .filter((it) => it.name === targetItem)
            .reduce((sum, it) => sum + it.count, 0) - containerBefore,
      });
      // Wait for BOTH chest and player-slot `set_slot` updates to arrive (especially over WAN latency).
      const syncDeadline = Date.now() + 750;
      let { inventoryChange, containerChange } = readDeltas();
      while (
        !isCancelled() &&
        bot.currentWindow === openContainer &&
        (inventoryChange !== -expected || containerChange !== expected) &&
        Date.now() < syncDeadline
      ) {
        await waitForWindowSlotSync(bot, openContainer.id, Math.min(200, syncDeadline - Date.now()));
        ({ inventoryChange, containerChange } = readDeltas());
      }
      options.markProgress?.();
      if (
        isCancelled() ||
        bot.currentWindow !== openContainer ||
        inventoryChange !== -expected ||
        containerChange !== expected
      ) {
        return {
          ok: false,
          summary: `Transfer unconfirmed. ${targetItem} changed by ${inventoryChange} in inventory and ${containerChange} in the container. Inspect both before retrying.`,
          data: {
            unconfirmed: true,
            inventory_change: inventoryChange,
            container_change: containerChange,
          },
        };
      }
      movedCount += amount;
      transferred[targetItem] = (transferred[targetItem] ?? 0) + amount;
      return null;
    };

    if (mode !== "inspect") {
      if (isBatchMode) {
        for (const [mat, qty] of batchEntries) {
          checkContainerActive(isCancelled);
          const errOutcome = await transferOneItem(mat, qty, false);
          if (errOutcome) return errOutcome;
        }
        if (movedCount === 0) {
          const shortStr = Object.entries(shortages)
            .map(([k, v]) => `${k}×${v}`)
            .join(", ");
          throw new Error(
            `None of the requested items were available to ${mode} (${shortStr}). Nothing transferred.`,
          );
        }
      } else {
        if (!itemName) throw new Error("Choose an item (or items map) to store or take.");
        const errOutcome = await transferOneItem(itemName, options.count, true);
        if (errOutcome) return errOutcome;
      }
    }

    const snapshotTotals: Record<string, number> = {};
    const richItems: Array<ReturnType<typeof extractItemRichInfo>> = [];
    for (const containerItem of openContainer.containerItems()) {
      snapshotTotals[containerItem.name] =
        (snapshotTotals[containerItem.name] ?? 0) + containerItem.count;
      const richInfo = extractItemRichInfo(containerItem, registry, 4, serverRegistries);
      if (richInfo) richItems.push(richInfo);
    }
    // Never write private per-player ender_chest contents into shared spatial WorldRecord.
    if (containerBlock.name !== "ender_chest") {
      const labels = findAttachedContainerLabels(bot, pair.canonicalPos, pair.otherHalfPos);
      const effectiveCategory = labels.explicitCategory ?? inferCategoryFromItems(snapshotTotals);
      worldRecord.recordContainerContents(pair.canonicalPos, snapshotTotals, {
        otherHalfPos: pair.otherHalfPos,
        signLines: labels.signLines.length > 0 ? labels.signLines : undefined,
        label: labels.label || undefined,
        category: effectiveCategory ?? undefined,
      });
    }
    const totalSlots = openContainer.inventoryStart ?? 27;
    const emptySlots = Math.max(0, totalSlots - openContainer.containerItems().length);

    const positionPayload = {
      x: pair.canonicalPos.x,
      y: pair.canonicalPos.y,
      z: pair.canonicalPos.z,
    };
    const contentsSummary =
      Object.entries(snapshotTotals)
        .map(([name, qty]) => `${name}=${qty}`)
        .join(", ") || "empty";
    const batchSummary = Object.entries(transferred)
      .map(([name, qty]) => `${name}×${qty}`)
      .join(", ");
    const shortageNote =
      Object.keys(shortages).length > 0
        ? ` (short: ${Object.entries(shortages)
            .map(([k, v]) => `${k}×${v}`)
            .join(", ")})`
        : "";

    const summary =
      mode === "store"
        ? `Deposited ${isBatchMode ? batchSummary : `${movedCount}x ${itemName ?? "items"}`} into ${containerBlock.name} at (${positionPayload.x},${positionPayload.y},${positionPayload.z})${shortageNote}. Container now holds: ${contentsSummary}.`
        : mode === "take"
          ? `Withdrew ${isBatchMode ? batchSummary : `${movedCount}x ${itemName}`} from ${containerBlock.name} at (${positionPayload.x},${positionPayload.y},${positionPayload.z})${shortageNote}. Container now holds: ${contentsSummary}.`
          : `Inspected ${containerBlock.name} at (${positionPayload.x},${positionPayload.y},${positionPayload.z}) (${emptySlots} empty slot(s)): ${contentsSummary}.`;

    return {
      ok: true,
      summary,
      data: {
        mode,
        block: containerBlock.name,
        pos: positionPayload,
        moved: movedCount,
        ...(isBatchMode ? { transferred, shortages } : {}),
        empty_slots: emptySlots,
        totals: snapshotTotals,
        items: richItems,
      },
    };
  } finally {
    if (bot.currentWindow === openContainer) {
      try {
        openContainer.close();
      } catch {
        // Ignore close errors.
      }
      if (!isCancelled()) {
        await syncInventoryWithServer(bot, 180);
      }
    }
  }
}

/**
 * Inspects, clicks, right-clicks, shift-clicks, or closes any currently open server/plugin GUI
 * window while strictly validating slot numbers and reporting leftover cursor items.
 */
export async function interactWithOpenWindow(
  bot: Bot,
  options: {
    mode?: string;
    slot?: string | number;
    store?: ObservationStore;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  const registry = getMinecraftRegistry(bot);
  const serverRegistries = options.store?.getServerItemRegistries();
  const mode = (options.mode ?? "inspect").toLowerCase();
  const activeWindow = bot.currentWindow;

  if (mode === "close") {
    if (!activeWindow) return { ok: true, summary: "No open window to close." };
    checkContainerActive(options.isCancelled);
    bot.closeWindow(activeWindow);
    await syncInventoryWithServer(bot, 180);
    return { ok: true, summary: "Closed active GUI window." };
  }
  if (!activeWindow) {
    return { ok: false, summary: "No server GUI / container window is currently open." };
  }
  if (mode === "inspect") {
    const windowSummary = summarizeOpenWindow(bot, { store: options.store })!;
    return {
      ok: true,
      summary: `Open window '${windowSummary.title}' (${windowSummary.slots.length} non-empty slot(s)).`,
      data: { ...windowSummary },
    };
  }
  if (["click", "right_click", "quick_move"].includes(mode)) {
    const rawSlot = options.slot;
    let slotIndex = NaN;
    if (typeof rawSlot === "number") {
      slotIndex = rawSlot;
    } else if (typeof rawSlot === "string" && rawSlot.trim() !== "") {
      slotIndex = Number(rawSlot.trim());
    }
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= activeWindow.slots.length) {
      return {
        ok: false,
        summary: `Invalid window slot '${String(options.slot)}' (valid range 0..${activeWindow.slots.length - 1}).`,
      };
    }
    const clickedItem = extractItemRichInfo(
      activeWindow.slots[slotIndex],
      registry,
      4,
      serverRegistries,
    );
    checkContainerActive(options.isCancelled);
    if (bot.currentWindow !== activeWindow) throw new Error("Window changed.");
    options.onSubmitted?.();
    await bot.clickWindow(slotIndex, mode === "right_click" ? 1 : 0, mode === "quick_move" ? 1 : 0);
    await waitForWindowSlotSync(bot, activeWindow.id, 240);
    checkContainerActive(options.isCancelled);
    options.markProgress?.();

    const updatedWindow = summarizeOpenWindow(bot, { store: options.store });
    const leftoverCursor = bot.currentWindow?.selectedItem
      ? extractItemRichInfo(bot.currentWindow.selectedItem, registry, 2, serverRegistries)
      : null;

    return {
      ok: true,
      summary: leftoverCursor
        ? `Clicked slot ${slotIndex} (${clickedItem?.custom_name ?? clickedItem?.name ?? "empty"}); cursor now holds ${leftoverCursor.name} x${leftoverCursor.count}.`
        : `Clicked slot ${slotIndex} (${clickedItem?.custom_name ?? clickedItem?.name ?? "empty"}).`,
      data: {
        clicked_slot: slotIndex,
        clicked_item: clickedItem,
        window_still_open: Boolean(updatedWindow),
        ...(leftoverCursor ? { cursor_item: leftoverCursor } : {}),
        ...(updatedWindow ? { open_window: updatedWindow } : {}),
      },
    };
  }
  return {
    ok: false,
    summary: `Unknown window mode '${mode}' (use inspect | click | right_click | quick_move | close).`,
  };
}
