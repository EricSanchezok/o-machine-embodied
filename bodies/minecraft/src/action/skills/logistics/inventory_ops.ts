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
import { countInventoryItem } from "../../../observation/read/inventory.js";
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

async function waitForRecipientPickup(
  bot: Bot,
  recipientUsername: string,
  recipientEntityId: number | undefined,
  itemName: string,
  sinceMs: number,
  store: ObservationStore | undefined,
  isCancelled: () => boolean,
  timeoutMs = 3_200,
): Promise<boolean> {
  const alreadyCollected = () =>
    store?.recentCollects.some(
      (c) =>
        c.at_ms >= sinceMs &&
        (c.collector_name === recipientUsername ||
          (recipientEntityId !== undefined && c.collector_id === recipientEntityId)) &&
        (!c.item_name || c.item_name === itemName),
    ) ?? false;

  if (alreadyCollected()) return true;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (collected: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      bot.off?.("playerCollect", onCollect as (...args: unknown[]) => void);
      resolve(collected);
    };
    const onCollect = (
      collector: { id?: number; username?: string; name?: string } | undefined,
    ) => {
      if (!collector) return;
      const matchesRecipient =
        collector.username === recipientUsername ||
        collector.name === recipientUsername ||
        (recipientEntityId !== undefined && collector.id === recipientEntityId);
      if (matchesRecipient) finish(true);
    };
    const poll = setInterval(() => {
      if (isCancelled() || !bot.entity) finish(false);
      else if (alreadyCollected()) finish(true);
    }, 80);
    const timer = setTimeout(() => finish(alreadyCollected()), timeoutMs);
    bot.on?.("playerCollect", onCollect as (...args: unknown[]) => void);
  });
}

function countDroppableItem(bot: Bot, itemName: string): number {
  const slots = (bot.inventory as { slots?: Array<{ name?: string; count: number } | null> })?.slots;
  if (!Array.isArray(slots)) return countInventoryItem(bot, itemName);
  let total = 0;
  for (let i = 9; i < 45; i++) {
    const it = slots[i];
    if (it?.name === itemName && it.count > 0) total += it.count;
  }
  const offhand = slots[45];
  if (offhand?.name === itemName && offhand.count > 0) total += offhand.count;
  return total;
}

/**
 * Zero-cursor Java 1.21.4 native slot drop (`ClickType.THROW`, `mode = 4`) shared by `give` and
 * `drop`. Avoids Mineflayer's legacy cursor-based `bot.toss()` race where `selectedItem` leftovers
 * desync Paper 1.21.4 `stateId` and distort reported drop counts.
 */
function reconcileStoreInventoryAfterDrop(bot: Bot, store?: ObservationStore): void {
  if (!store) return;
  const liveSlots = bot.inventory?.slots;
  if (!Array.isArray(liveSlots)) return;
  for (let s = 9; s <= 45; s++) {
    const cached = store.inventory.player.get(s);
    if (cached === undefined) continue;
    const live = liveSlots[s];
    if (!live) {
      store.inventory.player.set(s, null);
    } else if (!cached || live.name !== cached.name || live.count !== cached.count) {
      store.inventory.player.delete(s);
    }
  }
}

export async function tossItemStacksSafe(
  bot: Bot,
  itemName: string,
  requestedCount: number,
  isCancelled: () => boolean,
  store?: ObservationStore,
): Promise<{ dropped: number; remaining: number }> {
  if (bot.currentWindow) {
    try {
      bot.closeWindow(bot.currentWindow);
    } catch {
      // ignore stale open-window close error
    }
    await delay(80);
  }

  // `ClickType.THROW` (mode=4) requires an empty cursor; park any dirty `selectedItem` cleanly first.
  const inv = bot.inventory as Bot["inventory"] & {
    selectedItem?: { name?: string; count: number } | null;
  };
  if (inv?.selectedItem && typeof bot.clickWindow === "function" && Array.isArray(inv.slots)) {
    let emptySlot = -1;
    for (let i = 9; i < 45; i++) {
      if (!inv.slots[i]) {
        emptySlot = i;
        break;
      }
    }
    if (emptySlot >= 0) {
      const sync = waitForWindowSlotSync(bot, 0, 180);
      await bot.clickWindow(emptySlot, 0, 0);
      await sync;
    }
  }

  const slots = inv?.slots as Array<{ name?: string; count: number } | null> | undefined;
  const countInDropSlots = (): number => countDroppableItem(bot, itemName);

  const beforeTotal = countInDropSlots();
  let remainingToDrop = Math.min(requestedCount, beforeTotal);
  if (remainingToDrop <= 0 || isCancelled()) {
    return { dropped: 0, remaining: beforeTotal };
  }

  const collectMatchingSlots = (): Array<{ slot: number; count: number }> => {
    if (!Array.isArray(slots)) return [];
    const carried: Array<{ slot: number; count: number }> = [];
    for (let i = 9; i < 45; i++) {
      const it = slots[i];
      if (it?.name === itemName && it.count > 0) {
        carried.push({ slot: i, count: it.count });
      }
    }
    const carriedSum = carried.reduce((s, e) => s + e.count, 0);
    if (carriedSum < remainingToDrop) {
      const offhand = slots[45];
      if (offhand?.name === itemName && offhand.count > 0) {
        carried.push({ slot: 45, count: offhand.count });
      }
    }
    return carried;
  };

  let singleClicksSincePause = 0;
  for (let guard = 0; guard < 128 && remainingToDrop > 0 && !isCancelled(); guard++) {
    const matches = collectMatchingSlots();
    if (matches.length === 0) break;

    // 1. Exact-fit or largest full stack `<= remainingToDrop`: Ctrl+Q (`button=1, mode=4`) drops
    // the entire stack in 1 packet with zero cursor occupancy.
    const fitting = matches
      .filter((m) => m.count <= remainingToDrop)
      .sort((a, b) => b.count - a.count);
    if (fitting.length > 0) {
      const pick = fitting[0]!;
      const sync = waitForWindowSlotSync(bot, 0, 50);
      await bot.clickWindow(pick.slot, 1, 4);
      await sync;
      remainingToDrop -= pick.count;
      singleClicksSincePause = 0;
      continue;
    }

    // 2. Final partial remainder (`0 < remainingToDrop < smallestSlot.count`): Q (`button=0, mode=4`)
    // drops 1 item directly from the smallest stack with zero cursor occupancy.
    const smallest = matches.slice().sort((a, b) => a.count - b.count)[0]!;
    const clicks = Math.min(remainingToDrop, smallest.count);
    for (let k = 0; k < clicks && !isCancelled(); k++) {
      const live = slots?.[smallest.slot];
      if (!live || live.name !== itemName || live.count <= 0) break;
      await bot.clickWindow(smallest.slot, 0, 4);
      remainingToDrop--;
      singleClicksSincePause++;
      if (singleClicksSincePause >= 4) {
        singleClicksSincePause = 0;
        await delay(45);
      }
    }
  }

  // Wait for any trailing Paper 1.21.4 slot sync / resync packet before computing final totals.
  const settleDeadline = Date.now() + 350;
  while (Date.now() < settleDeadline && !isCancelled()) {
    const nowRemaining = countInDropSlots();
    if (!inv?.selectedItem && beforeTotal - nowRemaining === requestedCount) {
      break;
    }
    await syncInventoryWithServer(bot, Math.min(180, settleDeadline - Date.now()));
  }

  const finalRemaining = countInDropSlots();
  const dropped = Math.max(0, beforeTotal - finalRemaining);
  reconcileStoreInventoryAfterDrop(bot, store);
  return { dropped, remaining: finalRemaining };
}

/**
 * Tosses `count` of `target` cleanly to `player`: approaches within <= 2.6m, verifies clear LOS
 * and absence of lava/fire between bot and recipient, flushes look orientation across 1 physics
 * tick before tossing via zero-cursor native `ClickType.THROW` (`mode = 4`), and watches
 * `playerCollect` to report `confirmed_received` vs `tossed_uncollected`.
 */
export async function giveItemToPlayer(
  bot: Bot,
  options: {
    player?: string;
    target?: string;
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
  const itemName = options.target?.trim();
  if (!username || !itemName) {
    return { ok: false, summary: "give requires both 'player' and 'target' (item name)." };
  }
  checkInventoryOpActive(options.isCancelled);
  const playerEntity = bot.players[username]?.entity;
  if (!playerEntity) {
    return { ok: false, summary: `Player '${username}' is not visible nearby.` };
  }
  const item = bot.inventory.items().find((entry) => entry.name === itemName);
  if (!item) {
    return { ok: false, summary: `No '${itemName}' in inventory.` };
  }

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
      summary: `Could not get within 2.6m of ${username} to hand over ${itemName}.`,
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

  const totalAvailable = countDroppableItem(bot, itemName);
  if (totalAvailable === 0) {
    return {
      ok: false,
      summary: `No carried '${itemName}' in inventory (worn armor must be unequipped first).`,
    };
  }
  const isSingleGear =
    itemName.endsWith("_pickaxe") ||
    itemName.endsWith("_sword") ||
    itemName.endsWith("_axe") ||
    itemName.endsWith("_shovel") ||
    itemName.endsWith("_hoe") ||
    itemName.endsWith("_helmet") ||
    itemName.endsWith("_chestplate") ||
    itemName.endsWith("_leggings") ||
    itemName.endsWith("_boots") ||
    itemName === "shield" ||
    itemName === "bow" ||
    itemName === "crossbow" ||
    itemName === "trident" ||
    itemName === "fishing_rod" ||
    itemName === "elytra";
  const requestedCount =
    options.count !== undefined
      ? Math.round(options.count)
      : isSingleGear
        ? 1
        : totalAvailable;
  if (totalAvailable < requestedCount || requestedCount < 1) {
    return { ok: false, summary: `Only ${totalAvailable} ${itemName} available. Nothing tossed.` };
  }
  const amountToGive = requestedCount;

  const tossedAtMs = Date.now();
  checkInventoryOpActive(options.isCancelled);
  options.onSubmitted?.();
  const { dropped: tossedDelta, remaining } = await tossItemStacksSafe(
    bot,
    itemName,
    amountToGive,
    options.isCancelled,
    options.store,
  );
  if (tossedDelta > 0) {
    options.onGiftTossed?.();
    options.markProgress?.();
  }
  checkInventoryOpActive(options.isCancelled);
  if (tossedDelta !== amountToGive) {
    return {
      ok: false,
      summary: `Expected to toss ${amountToGive}x ${itemName} to ${username}, but inventory decreased by ${tossedDelta} (remaining=${remaining}).`,
      data: {
        player: username,
        item: itemName,
        requested: amountToGive,
        tossed: tossedDelta,
        remaining,
      },
    };
  }

  const confirmedReceived = await waitForRecipientPickup(
    bot,
    username,
    freshPlayerEntity.id,
    itemName,
    tossedAtMs,
    options.store,
    options.isCancelled,
    3_200,
  );
  const deliveryStatus: "confirmed_received" | "tossed_uncollected" = confirmedReceived
    ? "confirmed_received"
    : "tossed_uncollected";

  options.onCue?.(
    confirmedReceived
      ? `Gave ${amountToGive}x ${itemName} to ${username} (picked up)`
      : `Tossed ${amountToGive}x ${itemName} toward ${username} (on ground, not yet picked up)`,
  );

  return {
    ok: true,
    deliveryStatus,
    summary: confirmedReceived
      ? `Delivered ${amountToGive}x ${itemName} to ${username} (confirmed picked up; remaining=${remaining}).`
      : `Tossed ${amountToGive}x ${itemName} toward ${username} (remaining=${remaining}; still on ground / uncollected so far).`,
    data: {
      player: username,
      item: itemName,
      tossed: amountToGive,
      delivery_status: deliveryStatus,
      receipt_confirmed: confirmedReceived,
      remaining,
    },
  };
}

export async function dropInventoryItem(
  bot: Bot,
  options: {
    target?: string;
    count?: number;
    store?: ObservationStore;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  const itemName = options.target?.trim();
  if (!itemName) {
    return { ok: false, summary: "drop requires 'target' (item name)." };
  }
  checkInventoryOpActive(options.isCancelled);
  const item = bot.inventory.items().find((entry) => entry.name === itemName);
  if (!item) {
    return { ok: false, summary: `No '${itemName}' in inventory to drop.` };
  }
  const totalAvailable = countDroppableItem(bot, itemName);
  if (totalAvailable === 0) {
    return {
      ok: false,
      summary: `No carried '${itemName}' in inventory to drop (worn armor must be unequipped first).`,
    };
  }
  if (options.count !== undefined && totalAvailable < options.count) {
    return { ok: false, summary: "Insufficient items. Nothing dropped." };
  }
  const amountToDrop = Math.max(
    1,
    Math.min(totalAvailable, Math.round(options.count ?? totalAvailable)),
  );
  checkInventoryOpActive(options.isCancelled);
  options.onSubmitted?.();
  const { dropped, remaining } = await tossItemStacksSafe(
    bot,
    itemName,
    amountToDrop,
    options.isCancelled,
    options.store,
  );
  if (dropped > 0) {
    options.markProgress?.();
  }
  checkInventoryOpActive(options.isCancelled);
  const ok = dropped === amountToDrop;
  return {
    ok,
    summary: ok
      ? `Dropped ${dropped}x ${itemName} (remaining=${remaining}).`
      : `Drop count mismatch: requested ${amountToDrop}x ${itemName}, inventory decreased by ${dropped} (remaining=${remaining}).`,
    data: { item: itemName, dropped, requested: amountToDrop, remaining },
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
    const dest =
      options.slot === "off-hand" || options.slot === "both" ? options.slot : "hand";
    return emptyHandsSafe(bot, dest, options.isCancelled);
  }
  if (!itemName && numericSlot === undefined) {
    return {
      ok: false,
      summary: "equip requires 'target' (item name, custom name, or 'empty') or an integer inventory 'slot' (9..45).",
    };
  }
  checkInventoryOpActive(options.isCancelled);
  const item = resolveCarriedItem(bot, options.store, { target: itemName, slot: numericSlot });
  if (!item) {
    return {
      ok: false,
      summary:
        numericSlot !== undefined
          ? `Inventory slot ${numericSlot} is empty.`
          : `No '${itemName}' in inventory to equip.`,
    };
  }
  const validDestinations = new Set(["hand", "off-hand", "head", "torso", "legs", "feet"]);
  const destination = (
    typeof options.slot === "string" && validDestinations.has(options.slot) ? options.slot : "hand"
  ) as "hand" | "off-hand" | "head" | "torso" | "legs" | "feet";
  checkInventoryOpActive(options.isCancelled);
  await bot.equip(item, destination);
  return {
    ok: true,
    summary: `Equipped ${item.name} into ${destination}.`,
    data: { item: item.name, slot: destination, ...(numericSlot !== undefined ? { source_slot: numericSlot } : {}) },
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
