/**
 * Inventory operations for dropping, equipping and using carried items.
 *
 * Responsibility: Execute direct inventory & item-use actions safely with real server confirmation.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { isAirBlock } from "../../../knowledge/blocks.js";
import { ATTACK_EXCLUDED } from "../../evidence.js";
import { isConsumableItem, PROJECTILE_WEAPONS } from "../../../knowledge/items.js";
import type { AtomicActionParams } from "../../../shared/actions.js";
import { beginItemUse } from "../primitives/item_use.js";
import { consumeCarriedItem } from "./consume.js";
import {
  parseNumericInventorySlot,
  resolveCarriedItem,
  sameStackAs,
  selectedUseItem,
} from "../../../observation/read/carried_item.js";
import {
  collectRecentServerFeedback,
  summarizeOpenWindow,
} from "../../../observation/read/scans.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer, waitForWindowSlotSync } from "../../inventory_resync.js";
import { smoothLookAt } from "../../kinematics.js";
import type { AtomicActionContext, AtomicActionOutcome } from "../../space_types.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { approachBlockWithinReach } from "../primitives/navigation.js";
import {
  checkInventoryOpActive,
  countDroppableItem,
  resolveDrop,
  tossSelectedStacks,
} from "./slot_drop.js";
import { observeDelivery } from "./delivery.js";

export async function dropInventoryItem(
  bot: Bot,
  options: {
    target?: string;
    slot?: number;
    count?: number;
    store?: ObservationStore;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  checkInventoryOpActive(options.isCancelled);
  const selection = resolveDrop(bot, "drop", options);
  if (!selection.ok) return selection;
  const { slot, itemName, displayName, requestedCount } = selection;
  const receipt = observeDelivery(bot, undefined, selection.matches, requestedCount);
  let dropped: number, slotRemaining: number;
  try {
    ({ dropped, remaining: slotRemaining } = await tossSelectedStacks(bot, selection, {
      isCancelled: options.isCancelled,
      store: options.store,
      beforeThrow() {
        options.onSubmitted?.();
        receipt.arm();
      },
    }));
  } finally {
    receipt.dispose();
  }
  const remaining = slot !== undefined ? countDroppableItem(bot, itemName) : slotRemaining;
  if (dropped > 0) {
    options.markProgress?.();
  }
  checkInventoryOpActive(options.isCancelled);
  const ok = dropped === requestedCount;
  const label = displayName ? `${itemName} ("${displayName}")` : itemName;
  return {
    ok,
    summary: ok
      ? `Dropped ${dropped}x ${label}${slot !== undefined ? ` from slot ${slot}` : ""} (remaining=${remaining}).`
      : `Drop count mismatch: requested ${requestedCount}x ${label}, inventory decreased by ${dropped} (remaining=${remaining}).`,
    data: {
      item: itemName,
      ...(slot !== undefined ? { slot, slot_remaining: slotRemaining } : {}),
      ...(displayName ? { display_name: displayName } : {}),
      dropped,
      requested: requestedCount,
      remaining,
    },
  };
}

/**
 * Safely clears main hand, off-hand, or both without EVER tossing items on the ground when the
 * inventory is full (unlike Mineflayer's built-in `bot.unequip("hand")`).
 */
export async function emptyHandsSafe(
  bot: Bot,
  destination: "hand" | "off-hand" | "both",
  isCancelled: () => boolean,
): Promise<BlockActionOutcome> {
  checkInventoryOpActive(isCancelled);
  if (bot.currentWindow) {
    try {
      bot.closeWindow(bot.currentWindow);
    } catch {
      // Ignore stale window close errors.
    }
    await delay(60);
  }
  const slots = bot.inventory?.slots;
  const wantHand = destination === "hand" || destination === "both";
  const wantOffhand = destination === "off-hand" || destination === "both";
  const currentHotbarIdx = Number.isInteger(bot.quickBarSlot) ? bot.quickBarSlot : 0;
  const currentHotbarSlot = 36 + currentHotbarIdx;
  const hasMainItem = Boolean(
    Array.isArray(slots) ? slots[currentHotbarSlot] : bot.heldItem,
  );
  const hasOffhandItem = Boolean(Array.isArray(slots) ? slots[45] : null);

  const emptyHotbarIndices: number[] = [];
  const emptyMainSlots: number[] = [];
  if (Array.isArray(slots)) {
    for (let i = 0; i < 9; i++) {
      if (!slots[36 + i]) emptyHotbarIndices.push(i);
    }
    for (let s = 9; s <= 35; s++) {
      if (!slots[s]) emptyMainSlots.push(s);
    }
  }

  // Atomic upfront slot budget check so we never leave half-cleared hands or drop items.
  let chosenHotbarIndex = currentHotbarIdx;
  let mainHandDestSlot: number | null = null;
  if (wantHand && hasMainItem) {
    if (emptyHotbarIndices.length > 0) {
      chosenHotbarIndex = emptyHotbarIndices[0]!;
    } else if (emptyMainSlots.length > 0 && typeof bot.clickWindow === "function") {
      mainHandDestSlot = emptyMainSlots[0]!;
    } else {
      return {
        ok: false,
        summary: "Inventory is full; store or drop an item to free a slot before emptying your hand.",
      };
    }
  }

  let offhandDestSlot: number | null = null;
  if (wantOffhand && hasOffhandItem) {
    const reservedHotbarSlot = 36 + chosenHotbarIndex;
    const freeMain = emptyMainSlots.find((s) => s !== mainHandDestSlot);
    const freeOtherHotbar = emptyHotbarIndices
      .map((i) => 36 + i)
      .find((s) => s !== reservedHotbarSlot);
    offhandDestSlot = freeMain ?? freeOtherHotbar ?? null;
    if (offhandDestSlot === null || typeof bot.clickWindow !== "function") {
      return {
        ok: false,
        summary:
          "Inventory is full; store or drop an item to free a slot before clearing your off-hand.",
      };
    }
  }

  const moveSlotToEmpty = async (fromSlot: number, toEmptySlot: number) => {
    const s1 = waitForWindowSlotSync(bot, 0, 220);
    await bot.clickWindow(fromSlot, 0, 0);
    await s1;
    checkInventoryOpActive(isCancelled);
    const s2 = waitForWindowSlotSync(bot, 0, 220);
    await bot.clickWindow(toEmptySlot, 0, 0);
    await s2;
  };

  if (wantHand && hasMainItem) {
    if (chosenHotbarIndex !== currentHotbarIdx) {
      if (typeof bot.setQuickBarSlot === "function") {
        bot.setQuickBarSlot(chosenHotbarIndex);
      } else {
        (bot as { quickBarSlot?: number }).quickBarSlot = chosenHotbarIndex;
      }
      await delay(40);
    } else if (mainHandDestSlot !== null) {
      await moveSlotToEmpty(currentHotbarSlot, mainHandDestSlot);
    }
  }

  if (wantOffhand && hasOffhandItem && offhandDestSlot !== null) {
    await moveSlotToEmpty(45, offhandDestSlot);
  }

  await syncInventoryWithServer(bot, 160);
  const label =
    destination === "both"
      ? "both hands"
      : destination === "off-hand"
        ? "off-hand"
        : "main hand";
  return {
    ok: true,
    summary: `Cleared ${label}.`,
    data: { cleared: destination },
  };
}

const armorDestinations = ["head", "torso", "legs", "feet"] as const;

async function removeArmor(
  bot: Bot,
  slot: number,
  isCancelled: () => boolean,
  store?: ObservationStore,
): Promise<BlockActionOutcome> {
  checkInventoryOpActive(isCancelled);
  const inventory = bot.inventory;
  if (bot.currentWindow || inventory.selectedItem)
    return { ok: false, summary: "Close the open window and clear the inventory cursor first." };
  const slots = inventory.slots;
  const item = slots[slot];
  const destination = armorDestinations[slot - 5]!;
  if (!item) return { ok: true, summary: `${destination} is already empty.`, data: { cleared: destination } };
  if (!slots.slice(9, 45).some((it) => !it))
    return { ok: false, summary: "Free a carried inventory slot before removing equipment." };
  const same = sameStackAs(item);
  const count = item.count;
  const storage = () => inventory.slots.slice(9, 45);
  const quantity = () => storage().reduce((n, it) => n + (it && same(it) ? it.count : 0), 0);
  const before = quantity();
  const world = store?.world;
  // Vanilla inventory shift-click performs a single transfer without a cursor or a drop path.
  await bot.clickWindow(slot, 0, 1);
  await syncInventoryWithServer(bot, 240);
  checkInventoryOpActive(isCancelled);
  if (
    world !== store?.world ||
    bot.inventory !== inventory ||
    bot.currentWindow ||
    inventory.selectedItem ||
    inventory.slots[slot] ||
    quantity() !== before + count
  ) {
    return {
      ok: false,
      summary: `Could not confirm removing ${item.name}. Check worn and carried items before retrying.`,
    };
  }
  store?.inventory.reconcilePlayerSlotWithLive(slot, null);
  storage().forEach((it, i) => {
    if (it && same(it)) store?.inventory.reconcilePlayerSlotWithLive(i + 9, it);
  });
  return {
    ok: true,
    summary: `Removed ${item.name} from ${destination} into inventory.`,
    data: { cleared: destination, item: item.name, count },
  };
}

export async function equipSpecificItem(
  bot: Bot,
  options: {
    target?: string;
    slot?: string | number;
    store?: ObservationStore;
    isCancelled: () => boolean;
  },
): Promise<BlockActionOutcome> {
  const itemName = options.target?.trim();
  const numericSlot = parseNumericInventorySlot(options.slot);

  if (itemName?.toLowerCase() === "empty" || itemName?.toLowerCase() === "none") {
    const dest = options.slot ?? "hand";
    if (dest === "hand" || dest === "off-hand" || dest === "both")
      return emptyHandsSafe(bot, dest, options.isCancelled);
    const index = armorDestinations.findIndex((name) => name === dest);
    if (index < 0)
      return { ok: false, summary: "Choose hand, off-hand, both, head, torso, legs or feet to clear." };
    return removeArmor(bot, 5 + index, options.isCancelled, options.store);
  }
  if (!itemName && numericSlot === undefined) {
    return {
      ok: false,
      summary:
        "equip requires 'target' (item name, custom name, or 'empty') or an integer inventory 'slot' (9..45).",
    };
  }
  checkInventoryOpActive(options.isCancelled);
  if (numericSlot !== undefined && (numericSlot < 9 || numericSlot > 45))
    return { ok: false, summary: "Choose a carried inventory slot from 9 through 45." };
  const item = resolveCarriedItem(
    bot,
    options.store,
    numericSlot === undefined ? { target: itemName } : { slot: numericSlot },
  );
  if (!item) {
    return {
      ok: false,
      summary:
        numericSlot !== undefined
          ? `Inventory slot ${numericSlot} is empty.`
          : `No '${itemName}' in inventory to equip.`,
    };
  }
  const dest = numericSlot !== undefined ? "hand" : (options.slot ?? "hand");
  const destination = (["hand", "off-hand", ...armorDestinations] as const).find((name) => name === dest);
  if (!destination)
    return { ok: false, summary: "Choose hand, off-hand, head, torso, legs or feet for equipment." };
  checkInventoryOpActive(options.isCancelled);
  await bot.equip(item, destination);
  return {
    ok: true,
    summary: `Equipped ${item.name} into ${destination}.`,
    data: {
      item: item.name,
      slot: destination,
      ...(numericSlot !== undefined ? { source_slot: numericSlot } : {}),
    },
  };
}

export async function useCarriedItem(
  bot: Bot,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  checkInventoryOpActive(context.isCancelled);
  const item = selectedUseItem(bot, params, context.store);
  if (!item) {
    return { ok: false, summary: "No unique match. Check the main hand or select an exact inventory slot." };
  }
  const resolvedName = item.name;
  if (context.allowAttacks === false && PROJECTILE_WEAPONS.has(resolvedName))
    return { ok: false, summary: ATTACK_EXCLUDED, effect: "not_submitted" };
  const owner = bot.entity;
  const matches = sameStackAs(item);
  const submit = () => {
    checkInventoryOpActive(context.isCancelled);
    if (bot.entity !== owner || !matches(bot.heldItem))
      throw new Error("The selected stack is no longer in hand. Check inventory before retrying.");
    context.onSubmitted?.({ ...params, target: resolvedName });
  };
  if (isConsumableItem(bot, resolvedName)) {
    return consumeCarriedItem(bot, item, params, { ...context, onSubmitted: submit });
  }
  if (params.action === "consume" || params.mode?.trim().toLowerCase() === "evade") {
    return { ok: false, summary: `${resolvedName} is not a known food or drink.` };
  }
  await bot.equip(item, "hand");
  checkInventoryOpActive(context.isCancelled);

  const startedAtMs = Date.now();
  const prevActionBar = context.store?.getLastActionBar()?.text ?? null;
  let usedOn: { block: string; pos: Vec3 } | undefined;
  if (params.pos) {
    const pos = new Vec3(params.pos.x, params.pos.y, params.pos.z).floored();
    await approachBlockWithinReach(bot, pos, {
      walkThreshold: 4.0,
      standDistance: 2.8,
      maxReach: 4.6,
      timeoutMs: 6_000,
      isCancelled: context.isCancelled,
    });
    checkInventoryOpActive(context.isCancelled);
    const block = bot.blockAt(pos);
    if (block && !isAirBlock(block.name)) {
      await smoothLookAt(bot, pos.offset(0.5, 0.5, 0.5), {
        speed: "purposeful",
        isCancelled: context.isCancelled,
      });
      submit();
      await bot.activateBlock(block);
      usedOn = { block: block.name, pos };
      await delay(180);
    }
  }

  if (!usedOn) {
    submit();
    const hold = beginItemUse(bot, "use");
    try {
      await delay(320);
    } finally {
      if (!context.isCancelled() && bot.entity === owner) hold.release();
    }
  }

  checkInventoryOpActive(context.isCancelled);
  context.markProgress?.();
  if (!bot.currentWindow) await syncInventoryWithServer(bot, 180);
  const openWindow = summarizeOpenWindow(bot, { store: context.store });
  const feedback = collectRecentServerFeedback(context.store, startedAtMs, prevActionBar);
  const detail = feedback.server_messages?.length
    ? ` Server: ${feedback.server_messages.join(" | ")}`
    : feedback.action_bar
      ? ` HUD: ${feedback.action_bar}`
      : "";
  const place = usedOn ? ` on ${usedOn.block} at ${usedOn.pos}` : "";
  const opened = openWindow ? ` and opened window '${openWindow.title}'` : "";
  return {
    ok: true,
    summary: `Used ${resolvedName}${place}${opened}.${detail}`,
    data: {
      item: resolvedName,
      ...(usedOn && { pos: { x: usedOn.pos.x, y: usedOn.pos.y, z: usedOn.pos.z } }),
      ...(openWindow && { open_window: openWindow }),
      ...feedback,
    },
  };
}
