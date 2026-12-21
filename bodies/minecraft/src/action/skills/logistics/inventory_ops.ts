/**
 * Inventory operations for dropping, equipping and using carried items.
 *
 * Responsibility: Execute direct inventory & item-use actions safely with real server confirmation.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { extractItemRichInfo } from "../../../observation/decode/items.js";
import {
  armorDestinations, equipmentAt, equipmentSlot, sameEquipmentStackAs, selectEquipment, type EquipmentRequest, type EquipmentTarget,
} from "../../../observation/read/equipment.js";
import { isAirBlock } from "../../../knowledge/blocks.js";
import { ATTACK_EXCLUDED } from "../../evidence.js";
import { isConsumableItem, PROJECTILE_WEAPONS } from "../../../knowledge/items.js";
import type { AtomicActionParams } from "../../../shared/actions.js";
import { beginItemUse } from "../primitives/item_use.js";
import { consumeCarriedItem } from "./consume.js";
import {
  sameStackAs,
  selectedUseItem,
} from "../../../observation/read/carried_item.js";
import {
  collectRecentServerFeedback,
  summarizeOpenWindow,
} from "../../../observation/read/scans.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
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

type EquipmentContext = Pick<AtomicActionContext, "isCancelled" | "store" | "onSubmitted">;

function inventoryOwner(bot: Bot, store?: ObservationStore) {
  const { inventory, entity } = bot;
  const world = store?.world;
  return () => bot.inventory === inventory && bot.entity === entity && world === store?.world && !bot.currentWindow;
}

// A swap can arrive as several slot and cursor packets. An unrelated first
// packet must neither confirm the transfer nor make a partial update final.
async function observeExchange(
  bot: Bot,
  isCancelled: () => boolean,
  active: () => boolean,
  complete: () => boolean,
) {
  const deadline = performance.now() + 650;
  do {
    checkInventoryOpActive(isCancelled);
    if (!active()) return false;
    const received = await syncInventoryWithServer(bot, Math.min(240, deadline - performance.now()));
    checkInventoryOpActive(isCancelled);
    if (!active()) return false;
    if (!bot.inventory.selectedItem && complete()) return true;
    if (!received) return false;
  } while (performance.now() < deadline);
  return false;
}

async function exchangeSlots(bot: Bot, from: number, to: number, context: EquipmentContext) {
  const active = inventoryOwner(bot, context.store);
  const { inventory } = bot;
  const source = sameEquipmentStackAs(inventory.slots[from]);
  const destination = sameEquipmentStackAs(inventory.slots[to]);
  const exchanged = () => source(inventory.slots[to]) && destination(inventory.slots[from]);
  checkInventoryOpActive(context.isCancelled);
  if (!active() || inventory.selectedItem || !inventory.slots[from]) return false;
  // Auto-equip may choose a different occupied hotbar slot. Only move the bound pair.
  await bot.moveSlotItem(from, to);
  const confirmed = await observeExchange(bot, context.isCancelled, active, exchanged);
  if (active()) {
    // Two variants can share a name and count, even after a rejected move.
    context.store?.inventory.invalidatePlayerSlot(from);
    context.store?.inventory.invalidatePlayerSlot(to);
  }
  return confirmed;
}

function uncertainExchange() {
  return {
    ok: false,
    summary: "Equipment change unconfirmed. Inspect the source, destination and cursor before retrying.",
    data: { unconfirmed: true },
  };
}

/** Reserve space for both hands before acting. Never drop an item to make room. */
export async function emptyHandsSafe(
  bot: Bot,
  destination: "hand" | "off-hand" | "both",
  isCancelled: () => boolean,
  options: Omit<EquipmentContext, "isCancelled"> = {},
): Promise<BlockActionOutcome> {
  checkInventoryOpActive(isCancelled);
  if (bot.currentWindow?.selectedItem || bot.inventory.selectedItem)
    return { ok: false, summary: "Clear the inventory cursor before changing equipment." };
  if (bot.currentWindow) {
    bot.closeWindow(bot.currentWindow);
    await delay(60);
    checkInventoryOpActive(isCancelled);
    if (bot.currentWindow || bot.inventory.selectedItem)
      return { ok: false, summary: "Close the open window and clear the inventory cursor first." };
  }

  const { inventory } = bot;
  const active = inventoryOwner(bot, options.store);
  const hand = equipmentSlot(bot, "hand");
  const offhand = equipmentSlot(bot, "off-hand");
  if (!Number.isInteger(hand) || hand < 36 || hand > 44)
    return { ok: false, summary: "Wait until the selected hotbar slot is known." };
  const clearHand = destination !== "off-hand" && !!inventory.slots[hand];
  const clearOffhand = destination !== "hand" && !!inventory.slots[offhand];
  const sameOffhand = sameEquipmentStackAs(inventory.slots[offhand]);
  const free: number[] = [];
  for (let slot = 9; slot < 45; slot++)
    if (!inventory.slots[slot] && slot !== hand) free.push(slot);
  const select = clearHand ? free.find(slot => slot >= 36) : undefined;
  const handStorage = clearHand ? select ?? free[0] : undefined;
  const offhandStorage = clearOffhand ? free.find(slot => slot !== handStorage) : undefined;
  if ((clearHand && handStorage === undefined) || (clearOffhand && offhandStorage === undefined))
    return { ok: false, summary: "Inventory is full. Free enough storage for the equipment first." };

  const context = { ...options, isCancelled };
  if (clearHand || clearOffhand)
    options.onSubmitted?.({ action: "equip", slot: destination, target: "empty" });
  if (select !== undefined) {
    bot.setQuickBarSlot(select - 36);
  } else if (handStorage !== undefined && !(await exchangeSlots(bot, hand, handStorage, context))) {
    return uncertainExchange();
  }
  if (offhandStorage !== undefined && (
    !active() || inventory.slots[offhandStorage] || !sameOffhand(inventory.slots[offhand]) ||
    !(await exchangeSlots(bot, offhand, offhandStorage, context))
  )) return uncertainExchange();

  checkInventoryOpActive(isCancelled);
  if (!active() || inventory.selectedItem ||
      (destination !== "off-hand" && bot.heldItem) ||
      (destination !== "hand" && inventory.slots[offhand])) return uncertainExchange();
  const label = destination === "both" ? "both hands" : destination;
  return { ok: true, summary: `Cleared ${label}.`, data: { cleared: destination } };
}

async function removeArmor(
  bot: Bot,
  slot: number,
  context: EquipmentContext,
): Promise<BlockActionOutcome> {
  const { isCancelled, store } = context;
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
  const active = inventoryOwner(bot, store);
  // Vanilla shift-click removes armor without a cursor or a drop path.
  context.onSubmitted?.({ action: "equip", slot: destination, target: "empty" });
  await bot.clickWindow(slot, 0, 1);
  const removed = await observeExchange(bot, isCancelled, active,
    () => !inventory.slots[slot] && quantity() === before + count);
  if (!removed) return uncertainExchange();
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
  options: EquipmentRequest & EquipmentContext & {
    selection?: EquipmentTarget;
  },
): Promise<BlockActionOutcome> {
  checkInventoryOpActive(options.isCancelled);
  const { store } = options;
  const selection = options.selection ?? selectEquipment(bot, options, store);
  if (typeof selection === "string") return { ok: false, summary: selection };
  if (!selection.current())
    return { ok: false, summary: "The equipment selection changed. Check the inventory before choosing again." };
  if (selection.clear) {
    const dest = selection.destination;
    if (dest === "hand" || dest === "off-hand" || dest === "both")
      return emptyHandsSafe(bot, dest, options.isCancelled, options);
    return removeArmor(bot, equipmentSlot(bot, dest), options);
  }

  const { sourceSlot, destination, inPlace } = selection;
  const before = equipmentAt(bot, destination);
  const item = inPlace ? before : bot.inventory.slots[sourceSlot];
  if (!item || (Number.isInteger(item.slot) && item.slot !== sourceSlot))
    return { ok: false, summary: "The selected item is no longer in its slot. Read the current inventory." };

  const active = inventoryOwner(bot, store);
  const matches = sameEquipmentStackAs(item);
  const hotbar = destination === "hand" && sourceSlot >= 36 && sourceSlot < 45;
  const destinationSlot = hotbar ? sourceSlot : equipmentSlot(bot, destination);
  if (!inPlace) {
    if (!hotbar && before && before.count < before.stackSize && sameStackAs(item)(before))
      return { ok: false, summary: "These stacks would merge. Clear the destination before switching copies." };
    options.onSubmitted?.({ action: "equip", target: item.name, source_slot: sourceSlot, slot: destination });
    if (hotbar) {
      await bot.equip(item, destination);
    } else if (!(await exchangeSlots(bot, sourceSlot, destinationSlot, options))) {
      return uncertainExchange();
    }
  }
  checkInventoryOpActive(options.isCancelled);
  const observed = equipmentAt(bot, destination);
  if (!active() || bot.inventory.selectedItem || !observed || !matches(observed) ||
      equipmentSlot(bot, destination) !== destinationSlot) return uncertainExchange();
  const rich = extractItemRichInfo(observed, getMinecraftRegistry(bot), 0);
  const remaining = rich?.durability_remaining;
  const condition = remaining === undefined ? "" : ` Durability ${remaining}/${rich?.durability_max}.`;
  const summary = inPlace
    ? `Already equipped ${observed.name} in ${destination}. Choose source_slot to switch copies.`
    : `Equipped ${observed.name} from slot ${sourceSlot} into ${destination}.`;
  return {
    ok: true,
    summary: summary + condition,
    data: {
      item: observed.name,
      slot: destination,
      ...(inPlace && { already_equipped: true }),
      ...(sourceSlot >= 9 && { source_slot: sourceSlot }),
      ...(remaining !== undefined && {
        durability_remaining: remaining, durability_max: rich?.durability_max, durability_pct: rich?.durability_pct,
      }),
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
