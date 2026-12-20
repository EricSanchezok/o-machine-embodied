/**
 * Action Skill (`action/skills/inventory_ops.ts`) — Player-to-player gifting (`give` with
 * proximity, LOS, physicsTick look flush, and `playerCollect` receipt confirmation), dropping,
 * equipping armor/shield/hand items, and consuming/using items.
 *
 * Responsibility: Execute direct inventory & item-use actions safely with real server confirmation.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { HAZARD_BLOCK_NAMES, isAirBlock } from "../../../knowledge/blocks.js";
import { isEdibleItem } from "../../../knowledge/items.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { extractItemRichInfo } from "../../../observation/decode/items.js";
import {
  collectRecentServerFeedback,
  summarizeOpenWindow,
} from "../../../observation/read/scans.js";
import { readSight } from "../../../observation/read/sight.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer, waitForWindowSlotSync } from "../../inventory_resync.js";
import { smoothLookAt, waitOnePhysicsTick } from "../../kinematics.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { approachBlockWithinReach, navigateToGoal } from "../primitives/navigation.js";
import {
  countDroppableItem,
  resolveExplicitDropSlot,
  tossItemStacksSafe,
} from "./slot_drop.js";

import { observeDelivery, selectDeliveryStack, sameStackAs } from "./delivery.js";

export { tossItemStacksSafe } from "./slot_drop.js";

const { goals } = pathfinderPkg;

function checkInventoryOpActive(isCancelled: () => boolean): void {
  if (isCancelled()) throw new Error("Action interrupted. Check the inventory before retrying.");
}

function hasTossPathHazard(bot: Bot, from: Vec3, to: Vec3): boolean {
  const mid = from.plus(to).scaled(0.5).floored();
  const atMid = bot.blockAt(mid);
  const belowMid = bot.blockAt(mid.offset(0, -1, 0));
  if (atMid && HAZARD_BLOCK_NAMES.has(atMid.name)) return true;
  if (belowMid && HAZARD_BLOCK_NAMES.has(belowMid.name)) {
    return true;
  }
  return false;
}

/**
 * Tosses `count` of `target` (or exact `slot`) cleanly to `player`: approaches within <= 2.6m,
 * verifies clear LOS and absence of lava/fire between bot and recipient, flushes look orientation
 * across 1 physics tick before tossing via zero-cursor native `ClickType.THROW` (`mode = 4`), and
 * watches `playerCollect` to report `confirmed_received` vs `tossed_uncollected`.
 */
export async function giveItemToPlayer(
  bot: Bot,
  options: {
    player?: string;
    target?: string;
    slot?: number;
    count?: number;
    store?: ObservationStore;
    isCancelled: () => boolean;
    onCue?: (text: string) => void;
    onGiftTossed?: () => void;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome & { deliveryStatus?: "confirmed_received" | "tossed_uncollected" }> {
  const username = options.player?.trim();
  const explicitSlot = options.slot;
  let itemName = options.target?.trim();
  let slotDisplayName: string | undefined;
  if (!username || (!itemName && explicitSlot === undefined)) {
    return {
      ok: false,
      summary: "give requires 'player' and either 'target' (item name) or 'slot' (9..45).",
    };
  }
  checkInventoryOpActive(options.isCancelled);
  const playerEntity = bot.players[username]?.entity;
  if (!playerEntity) {
    return { ok: false, summary: `Player '${username}' is not visible nearby.` };
  }
  if (explicitSlot !== undefined) {
    const resolved = resolveExplicitDropSlot(bot, options.store, explicitSlot, itemName);
    if (!resolved.ok) return resolved;
    itemName = resolved.itemName;
    slotDisplayName = resolved.displayName;
  } else {
    const item = bot.inventory.items().find((entry) => entry.name === itemName);
    if (!item) {
      return { ok: false, summary: `No '${itemName}' in inventory.` };
    }
  }

  const selection = selectDeliveryStack(bot, itemName!, explicitSlot);
  if (!selection.ok) return selection;
  if (bot.entity.position.distanceTo(playerEntity.position) > 2.6) {
    await navigateToGoal(
      bot,
      new goals.GoalNear(
        playerEntity.position.x,
        playerEntity.position.y,
        playerEntity.position.z,
        2.0,
      ),
      { timeoutMs: 8_000, isCancelled: options.isCancelled },
    );
  }
  if (options.isCancelled() || !bot.entity) return { ok: false, summary: "give cancelled." };

  const freshPlayerEntity = bot.players[username]?.entity;
  if (!freshPlayerEntity || bot.entity.position.distanceTo(freshPlayerEntity.position) > 3.2) {
    return {
      ok: false,
      summary: `Could not get within 3.2m of ${username} to hand over ${itemName}.`,
    };
  }

  const recipientAim = freshPlayerEntity.position.offset(0, 1.35, 0);
  if (readSight(bot, recipientAim, false).collision_blocked === true) {
    return {
      ok: false,
      summary: `Line of sight to ${username} is blocked; move to a clear spot before tossing ${itemName}.`,
    };
  }
  if (hasTossPathHazard(bot, bot.entity.position, freshPlayerEntity.position)) {
    return {
      ok: false,
      summary: `Hazard (lava/fire/cactus) sits between you and ${username}; move away before tossing ${itemName}.`,
    };
  }

  checkInventoryOpActive(options.isCancelled);
  await smoothLookAt(bot, recipientAim, { speed: "purposeful", isCancelled: options.isCancelled });
  // Let Paper receive our updated yaw/pitch packet on a physics tick before tossing!
  await waitOnePhysicsTick(bot);
  if (options.isCancelled() || !bot.entity) return { ok: false, summary: "give cancelled." };

  let totalAvailable: number;
  if (explicitSlot !== undefined) {
    const freshSlot = resolveExplicitDropSlot(bot, options.store, explicitSlot, itemName);
    if (!freshSlot.ok) return freshSlot;
    totalAvailable = freshSlot.count;
  } else {
    totalAvailable = countDroppableItem(bot, itemName!);
    if (totalAvailable === 0) {
      return {
        ok: false,
        summary: `No carried '${itemName}' in inventory (worn armor must be unequipped first).`,
      };
    }
  }
  const resolvedName = itemName!;
  const singleItem = getMinecraftRegistry(bot).itemsByName[resolvedName]?.stackSize === 1;
  const requestedCount =
    options.count !== undefined
      ? Math.round(options.count)
      : explicitSlot !== undefined
        ? totalAvailable
        : singleItem
          ? 1
          : totalAvailable;
  if (totalAvailable < requestedCount || requestedCount < 1) {
    return {
      ok: false,
      summary:
        explicitSlot !== undefined
          ? `Slot ${explicitSlot} only holds ${totalAvailable}x ${resolvedName}. Nothing tossed.`
          : `Only ${totalAvailable} ${resolvedName} available. Nothing tossed.`,
    };
  }
  const amountToGive = requestedCount;

  checkInventoryOpActive(options.isCancelled);
  const sender = bot.entity;
  const world = options.store?.world;
  const receipt = observeDelivery(bot, freshPlayerEntity, selection.matches, amountToGive);
  let tossedDelta: number, slotRemaining: number, received: number;
  try {
    ({ dropped: tossedDelta, remaining: slotRemaining } = await tossItemStacksSafe(
      bot,
      resolvedName,
      amountToGive,
      options.isCancelled,
      options.store,
      explicitSlot,
      selection.matches,
      () => {
        if (
          bot.players[username]?.entity !== freshPlayerEntity ||
          bot.entity.position.distanceTo(freshPlayerEntity.position) > 3.2 ||
          readSight(bot, freshPlayerEntity.position.offset(0, 1.35, 0), false).collision_blocked ||
          hasTossPathHazard(bot, bot.entity.position, freshPlayerEntity.position)
        ) {
          throw new Error(
            "Recipient moved or the toss path changed. Inspect inventory and recipient.",
          );
        }
        receipt.arm();
        options.onSubmitted?.();
      },
    ));
    if (tossedDelta > 0 && !options.isCancelled()) {
      options.onGiftTossed?.();
      options.markProgress?.();
    }
    // The item is already in flight. A new action can own the controls while
    // the old receipt listens for this exact drop and recipient.
    const stale = () =>
      bot.entity !== sender ||
      options.store?.world !== world ||
      bot.players[username]?.entity !== freshPlayerEntity;
    received = await receipt.wait(stale, tossedDelta === amountToGive ? 3200 : 0);
    if (stale()) received = 0;
  } finally {
    receipt.dispose();
  }
  const remaining =
    explicitSlot !== undefined ? countDroppableItem(bot, resolvedName) : slotRemaining;
  const label = slotDisplayName ? `${resolvedName} ("${slotDisplayName}")` : resolvedName;
  if (tossedDelta !== amountToGive) {
    return {
      ok: false,
      summary: `Requested ${amountToGive}x ${label}. Inventory decreased by ${tossedDelta}. Check inventory and recipient before continuing.`,
      data: {
        player: username,
        item: resolvedName,
        slot: explicitSlot,
        requested: amountToGive,
        tossed: tossedDelta,
        received,
        remaining,
      },
    };
  }
  const confirmedReceived = received === amountToGive;
  const deliveryStatus: "confirmed_received" | "tossed_uncollected" = confirmedReceived
    ? "confirmed_received"
    : "tossed_uncollected";

  if (!options.isCancelled())
    options.onCue?.(
      confirmedReceived
        ? `Gave ${amountToGive}x ${label} to ${username} (picked up)`
        : `Tossed ${amountToGive}x ${label} toward ${username} (receipt unconfirmed)`,
    );

  return {
    ok: true,
    deliveryStatus,
    summary: confirmedReceived
      ? `Delivered ${amountToGive}x ${label}${explicitSlot !== undefined ? ` from slot ${explicitSlot}` : ""} to ${username} (confirmed picked up; remaining=${remaining}).`
      : `Tossed ${amountToGive}x ${label}${explicitSlot !== undefined ? ` from slot ${explicitSlot}` : ""} toward ${username} (remaining=${remaining}; receipt unconfirmed).`,
    data: {
      player: username,
      item: resolvedName,
      ...(explicitSlot !== undefined ? { slot: explicitSlot, slot_remaining: slotRemaining } : {}),
      ...(slotDisplayName ? { display_name: slotDisplayName } : {}),
      tossed: amountToGive,
      delivery_status: deliveryStatus,
      received,
      receipt_confirmed: confirmedReceived,
      remaining,
    },
  };
}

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
  const explicitSlot = options.slot;
  let itemName = options.target?.trim();
  let slotDisplayName: string | undefined;
  if (!itemName && explicitSlot === undefined) {
    return { ok: false, summary: "drop requires 'target' (item name) or 'slot' (9..45)." };
  }
  checkInventoryOpActive(options.isCancelled);
  let totalAvailable: number;
  if (explicitSlot !== undefined) {
    const resolved = resolveExplicitDropSlot(bot, options.store, explicitSlot, itemName);
    if (!resolved.ok) return resolved;
    itemName = resolved.itemName;
    slotDisplayName = resolved.displayName;
    totalAvailable = resolved.count;
  } else {
    const item = bot.inventory.items().find((entry) => entry.name === itemName);
    if (!item) {
      return { ok: false, summary: `No '${itemName}' in inventory to drop.` };
    }
    totalAvailable = countDroppableItem(bot, itemName!);
    if (totalAvailable === 0) {
      return {
        ok: false,
        summary: `No carried '${itemName}' in inventory to drop (worn armor must be unequipped first).`,
      };
    }
  }
  const resolvedName = itemName!;
  if (options.count !== undefined && totalAvailable < options.count) {
    return {
      ok: false,
      summary:
        explicitSlot !== undefined
          ? `Slot ${explicitSlot} only holds ${totalAvailable}x ${resolvedName}. Nothing dropped.`
          : "Insufficient items. Nothing dropped.",
    };
  }
  const amountToDrop = Math.max(
    1,
    Math.min(totalAvailable, Math.round(options.count ?? totalAvailable)),
  );
  checkInventoryOpActive(options.isCancelled);
  const selection = selectDeliveryStack(bot, resolvedName, explicitSlot);
  if (!selection.ok) return selection;
  const receipt = observeDelivery(bot, undefined, selection.matches, amountToDrop);
  let dropped: number, slotRemaining: number;
  try {
    ({ dropped, remaining: slotRemaining } = await tossItemStacksSafe(
      bot,
      resolvedName,
      amountToDrop,
      options.isCancelled,
      options.store,
      explicitSlot,
      selection.matches,
      () => {
        options.onSubmitted?.();
        receipt.arm();
      },
    ));
  } finally {
    receipt.dispose();
  }
  const remaining = explicitSlot !== undefined ? countDroppableItem(bot, resolvedName) : slotRemaining;
  if (dropped > 0) {
    options.markProgress?.();
  }
  checkInventoryOpActive(options.isCancelled);
  const ok = dropped === amountToDrop;
  const label = slotDisplayName ? `${resolvedName} ("${slotDisplayName}")` : resolvedName;
  return {
    ok,
    summary: ok
      ? `Dropped ${dropped}x ${label}${explicitSlot !== undefined ? ` from slot ${explicitSlot}` : ""} (remaining=${remaining}).`
      : `Drop count mismatch: requested ${amountToDrop}x ${label}, inventory decreased by ${dropped} (remaining=${remaining}).`,
    data: {
      item: resolvedName,
      ...(explicitSlot !== undefined ? { slot: explicitSlot, slot_remaining: slotRemaining } : {}),
      ...(slotDisplayName ? { display_name: slotDisplayName } : {}),
      dropped,
      requested: amountToDrop,
      remaining,
    },
  };
}

/**
 * Resolves a carried player item by exact integer inventory slot (`9..45`), exact Minecraft item
 * name, or case-insensitive custom display name (disambiguating duplicate-ID custom discs/gear).
 */
export function resolveCarriedItem(
  bot: Bot,
  store: ObservationStore | undefined,
  selector: { target?: string; slot?: number },
): ReturnType<Bot["inventory"]["items"]>[number] | null {
  const slots = bot.inventory?.slots;
  if (
    typeof selector.slot === "number" &&
    Number.isInteger(selector.slot) &&
    selector.slot >= 9 &&
    selector.slot <= 45
  ) {
    const direct = Array.isArray(slots) ? slots[selector.slot] : null;
    if (direct) return direct;
  }
  const query = selector.target?.trim();
  if (!query) return null;
  const items = bot.inventory?.items?.() ?? [];
  const exact = items.find((entry) => entry.name === query);
  if (exact) return exact;
  const registry = getMinecraftRegistry(bot);
  const serverRegistries = store?.getServerItemRegistries();
  const lower = query.toLowerCase();
  const byCustomName = items.find((entry) => {
    const rich = extractItemRichInfo(entry, registry, 0, serverRegistries);
    return rich?.custom_name?.toLowerCase() === lower;
  });
  return byCustomName ?? null;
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

export function parseNumericInventorySlot(raw: string | number | undefined): number | undefined {
  if (typeof raw === "number" && Number.isInteger(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isInteger(parsed)) return parsed;
    }
  }
  return undefined;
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

export async function useEquippedItem(
  bot: Bot,
  options: {
    onSubmitted?: () => void;
    markProgress?: () => void;
    store?: ObservationStore;
    target?: string;
    slot?: number;
    pos?: { x: number; y: number; z: number };
    isCancelled: () => boolean;
  },
): Promise<BlockActionOutcome> {
  const itemName = options.target?.trim() ?? (options.slot === undefined ? bot.heldItem?.name : undefined);
  if (!itemName && options.slot === undefined) {
    return { ok: false, summary: "use requires 'target' (item name), an inventory 'slot', or a held item." };
  }
  checkInventoryOpActive(options.isCancelled);
  const item = resolveCarriedItem(bot, options.store, { target: itemName, slot: options.slot });
  if (!item) {
    return {
      ok: false,
      summary:
        options.slot !== undefined
          ? `Inventory slot ${options.slot} is empty.`
          : `No '${itemName}' in inventory to use.`,
    };
  }
  const resolvedName = item.name;
  checkInventoryOpActive(options.isCancelled);
  await bot.equip(item, "hand");
  if (options.isCancelled()) return { ok: false, summary: "use cancelled." };

  if (
    isEdibleItem(bot, resolvedName) ||
    resolvedName === "milk_bucket" ||
    resolvedName === "potion" ||
    resolvedName === "honey_bottle"
  ) {
    const alwaysEdible =
      resolvedName === "golden_apple" ||
      resolvedName === "enchanted_golden_apple" ||
      resolvedName === "chorus_fruit" ||
      resolvedName === "milk_bucket" ||
      resolvedName === "potion" ||
      resolvedName === "honey_bottle";
    if (!alwaysEdible && typeof bot.food === "number" && bot.food >= 20) {
      return {
        ok: false,
        summary: "Food is full (20/20); no item consumed.",
        data: { item: resolvedName, health: Math.round(bot.health), food: Math.round(bot.food) },
      };
    }
    options.onSubmitted?.();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        clearInterval(cancelPoll);
      };
      const abortConsume = (reason: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          bot.deactivateItem();
        } catch {
          // Ignore deactivate error on cancel/timeout.
        }
        reject(new Error(reason));
      };
      const timer = setTimeout(() => abortConsume("Consume timed out."), 3_500);
      const cancelPoll = setInterval(() => {
        if (options.isCancelled() || !bot.entity) {
          abortConsume("Action interrupted. Check food level before retrying.");
        }
      }, 40);
      Promise.resolve(bot.consume()).then(
        () => {
          if (settled) return;
          settled = true;
          cleanup();
          options.markProgress?.();
          resolve();
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
    });
    checkInventoryOpActive(options.isCancelled);
    await syncInventoryWithServer(bot, 200);
    return {
      ok: true,
      summary: `Consumed ${resolvedName} (hp=${Math.round(bot.health)}/20, food=${Math.round(bot.food)}/20).`,
      data: { item: resolvedName, health: Math.round(bot.health), food: Math.round(bot.food) },
    };
  }

  const startedAtMs = Date.now();
  const prevActionBar = options.store?.getLastActionBar()?.text ?? null;

  if (options.pos) {
    const targetPosition = new Vec3(
      Math.floor(options.pos.x),
      Math.floor(options.pos.y),
      Math.floor(options.pos.z),
    );
    await approachBlockWithinReach(bot, targetPosition, {
      walkThreshold: 4.0,
      standDistance: 2.8,
      maxReach: 4.6,
      timeoutMs: 6_000,
      isCancelled: options.isCancelled,
    });
    const targetBlock = bot.blockAt(targetPosition);
    if (targetBlock && !isAirBlock(targetBlock.name)) {
      checkInventoryOpActive(options.isCancelled);
      await smoothLookAt(bot, targetPosition.offset(0.5, 0.5, 0.5), {
        speed: "purposeful",
        isCancelled: options.isCancelled,
      });
      checkInventoryOpActive(options.isCancelled);
      options.onSubmitted?.();
      await bot.activateBlock(targetBlock);
      await delay(180);
      options.markProgress?.();
      checkInventoryOpActive(options.isCancelled);
      if (!bot.currentWindow) await syncInventoryWithServer(bot, 180);
      const openWindow = summarizeOpenWindow(bot, { store: options.store });
      const feedback = collectRecentServerFeedback(options.store, startedAtMs, prevActionBar);
      const fbText = feedback.server_messages?.length
        ? ` Server: ${feedback.server_messages.join(" | ")}`
        : feedback.action_bar
          ? ` HUD: ${feedback.action_bar}`
          : "";
      return {
        ok: true,
        summary: `Used ${resolvedName} on ${targetBlock.name} at (${targetPosition.x}, ${targetPosition.y}, ${targetPosition.z}).${fbText}`,
        data: {
          item: resolvedName,
          pos: { x: targetPosition.x, y: targetPosition.y, z: targetPosition.z },
          ...(openWindow ? { open_window: openWindow } : {}),
          ...feedback,
        },
      };
    }
  }

  checkInventoryOpActive(options.isCancelled);
  options.onSubmitted?.();
  bot.activateItem();
  try {
    await delay(320);
  } finally {
    try {
      bot.deactivateItem();
    } catch {
      // Ignore deactivate errors on instant-use items.
    }
  }
  checkInventoryOpActive(options.isCancelled);
  options.markProgress?.();
  if (!bot.currentWindow) await syncInventoryWithServer(bot, 180);
  const openWindow = summarizeOpenWindow(bot, { store: options.store });
  const feedback = collectRecentServerFeedback(options.store, startedAtMs, prevActionBar);
  const fbText = feedback.server_messages?.length
    ? ` Server: ${feedback.server_messages.join(" | ")}`
    : feedback.action_bar
      ? ` HUD: ${feedback.action_bar}`
      : "";
  return {
    ok: true,
    summary: openWindow
      ? `Used ${resolvedName} and opened window '${openWindow.title}'.${fbText}`
      : `Used ${resolvedName}.${fbText}`,
    data: {
      item: resolvedName,
      ...(openWindow ? { open_window: openWindow } : {}),
      ...feedback,
    },
  };
}
