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

import { isAirBlock } from "../../../knowledge/blocks.js";
import { ATTACK_EXCLUDED } from "../../evidence.js";
import { isConsumableItem, PROJECTILE_WEAPONS } from "../../../knowledge/items.js";
import type { AtomicActionParams } from "../../../shared/actions.js";
import { beginItemUse } from "../primitives/item_use.js";
import { consumeCarriedItem } from "./consume.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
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
import { DELIVERY_APPROACH_M, deliveryStands, readDeliveryToss } from "../../../observation/read/delivery_geometry.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer, waitForWindowSlotSync } from "../../inventory_resync.js";
import { smoothLookAngles, smoothLookAt, waitOnePhysicsTick } from "../../kinematics.js";
import type { AtomicActionContext, AtomicActionOutcome } from "../../space_types.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { approachBlockWithinReach, navigateToGoal } from "../primitives/navigation.js";
import {
  countDroppableItem,
  resolveExplicitDropSlot,
  tossItemStacksSafe,
} from "./slot_drop.js";

import { observeDelivery, selectDeliveryStack } from "./delivery.js";

export { tossItemStacksSafe } from "./slot_drop.js";

const { goals } = pathfinderPkg;

function checkInventoryOpActive(isCancelled: () => boolean): void {
  if (isCancelled()) throw new Error("Action interrupted. Check the inventory before retrying.");
}

/** Give and companion food aid share one trajectory, slot transfer and pickup receipt. */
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
    approach?: boolean;
    canSubmit?: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<AtomicActionOutcome> {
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
  const recipient = bot.players[username]?.entity;
  if (!recipient) {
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

  const sender = bot.entity;
  const world = options.store?.world;
  const stale = () =>
    bot.entity !== sender ||
    options.store?.world !== world ||
    bot.players[username]?.entity !== recipient;
  const resolvedName = itemName!;
  const selection = selectDeliveryStack(bot, resolvedName, explicitSlot);
  if (!selection.ok) return selection;
  const changed = (): AtomicActionOutcome => ({
    ok: false, effect: "not_submitted",
    disposition: options.approach === false ? "benign" : "blocked",
    summary: `The recipient, supply or landing changed. Nothing tossed to ${username}.`,
  });
  const aimFromHere = () => sender.position.distanceTo(recipient.position) <= DELIVERY_APPROACH_M
    ? readDeliveryToss(bot, recipient)
    : undefined;
  let aim = aimFromHere();
  if (!aim) {
    if (options.approach === false) return changed();
    const stands = deliveryStands(bot, recipient);
    if (stands.length) {
      const destinations = stands.map(({ x, y, z }) => new goals.GoalBlock(x, y, z));
      await navigateToGoal(bot, new goals.GoalCompositeAny(destinations), {
        timeoutMs: 8_000,
        isCancelled: () => options.isCancelled() || stale(),
      });
      if (options.isCancelled() || stale()) return changed();
      aim = aimFromHere();
    }
  }
  if (!aim) {
    return {
      ok: false,
      summary: `No clear landing within reach of ${username}. Leave about two blocks of space on firm, open ground. Nothing tossed.`,
    };
  }

  checkInventoryOpActive(options.isCancelled);
  await smoothLookAngles(bot, aim.yaw, aim.pitch, {
    speed: "purposeful",
    isCancelled: options.isCancelled,
  });
  await waitOnePhysicsTick(bot);
  if (options.isCancelled() || !bot.entity) return { ok: false, summary: "give cancelled." };

  let totalAvailable: number;
  if (explicitSlot !== undefined) {
    const freshSlot = resolveExplicitDropSlot(bot, options.store, explicitSlot, itemName);
    if (!freshSlot.ok) return freshSlot;
    totalAvailable = freshSlot.count;
  } else {
    totalAvailable = countDroppableItem(bot, resolvedName);
    if (totalAvailable === 0) {
      return {
        ok: false,
        summary: `No carried '${itemName}' in inventory (worn armor must be unequipped first).`,
      };
    }
  }
  const singleItem = getMinecraftRegistry(bot).itemsByName[resolvedName]?.stackSize === 1;
  const defaultCount = singleItem && explicitSlot === undefined ? 1 : totalAvailable;
  const requestedCount = Math.round(options.count ?? defaultCount);
  if (totalAvailable < requestedCount || requestedCount < 1) {
    return {
      ok: false,
      summary:
        explicitSlot !== undefined
          ? `Slot ${explicitSlot} only holds ${totalAvailable}x ${resolvedName}. Nothing tossed.`
          : `Only ${totalAvailable} ${resolvedName} available. Nothing tossed.`,
    };
  }

  checkInventoryOpActive(options.isCancelled);
  const receipt = observeDelivery(bot, recipient, selection.matches, requestedCount);
  let tossedDelta: number, slotRemaining: number;
  let received: number, returned: number, collectedByOthers: number;
  const deliveryChanged = new Error("Handoff changed during a throw. Inspect inventory and recipient.");
  let submitted = false;
  try {
    ({ dropped: tossedDelta, remaining: slotRemaining } = await tossItemStacksSafe(
      bot,
      resolvedName,
      requestedCount,
      options.isCancelled,
      options.store,
      explicitSlot,
      selection.matches,
      () => {
        if (stale() || !readDeliveryToss(bot, recipient, { facing: sender }) || options.canSubmit?.() === false)
          throw deliveryChanged;
        options.onSubmitted?.();
        submitted = true;
        receipt.arm();
      },
    ));
    if (tossedDelta > 0 && !options.isCancelled()) {
      options.onGiftTossed?.();
      options.markProgress?.();
    }
    // The item is already in flight. A new action can own the controls while
    // the old receipt listens for this exact drop and recipient.
    ({ received, returned, collectedByOthers } = await receipt.wait(
      stale,
      tossedDelta === requestedCount ? 3200 : 0,
    ));
  } catch (error) {
    if (options.approach === false && !submitted && error === deliveryChanged) return changed();
    throw error;
  } finally {
    receipt.dispose();
  }
  const remaining = countDroppableItem(bot, resolvedName);
  const label = slotDisplayName ? `${resolvedName} ("${slotDisplayName}")` : resolvedName;
  const counts = {
    player: username,
    item: resolvedName,
    tossed: tossedDelta,
    received,
    ...(returned > 0 && { returned }),
    ...(collectedByOthers > 0 && { collected_by_others: collectedByOthers }),
    remaining,
  };
  if (tossedDelta !== requestedCount) {
    return {
      ok: false,
      summary: `Requested ${requestedCount}x ${label}. Inventory decreased by ${tossedDelta}. Check inventory and recipient before continuing.`,
      data: { ...counts, slot: explicitSlot, requested: requestedCount },
    };
  }
  if (returned === requestedCount) {
    return {
      ok: false,
      effect: "no_effect",
      summary: `Picked up all ${returned}x ${label} again. ${username} received none. Make space before handing it over.`,
      data: counts,
    };
  }
  if (collectedByOthers > 0) {
    return {
      ok: false,
      summary: `Of ${requestedCount}x ${label}, ${username} picked up ${received} and others picked up ${collectedByOthers}. Check before sending more.`,
      data: counts,
    };
  }
  const confirmedReceived = received === requestedCount;
  const deliveryStatus: "confirmed_received" | "tossed_uncollected" = confirmedReceived
    ? "confirmed_received"
    : "tossed_uncollected";

  if (!options.isCancelled())
    options.onCue?.(
      confirmedReceived
        ? `Gave ${requestedCount}x ${label} to ${username} (picked up)`
        : `Tossed ${requestedCount}x ${label} toward ${username} (receipt unconfirmed)`,
    );

  return {
    ok: true,
    deliveryStatus,
    summary: confirmedReceived
      ? `Delivered ${requestedCount}x ${label}${explicitSlot !== undefined ? ` from slot ${explicitSlot}` : ""} to ${username} (confirmed picked up; remaining=${remaining}).`
      : `Tossed ${requestedCount}x ${label}${explicitSlot !== undefined ? ` from slot ${explicitSlot}` : ""} toward ${username} (remaining=${remaining}; receipt unconfirmed).`,
    data: {
      ...counts,
      ...(explicitSlot !== undefined ? { slot: explicitSlot, slot_remaining: slotRemaining } : {}),
      ...(slotDisplayName ? { display_name: slotDisplayName } : {}),
      delivery_status: deliveryStatus,
      receipt_confirmed: confirmedReceived,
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
