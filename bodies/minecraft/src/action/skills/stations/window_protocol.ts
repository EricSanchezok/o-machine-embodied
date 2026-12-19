/**
 * Protocol-Native Workstation Window Primitives (`action/skills/stations/window_protocol.ts`) —
 * Direct Java 1.21.4 packet-level container/merchant session manager bypassing upstream Mineflayer
 * & `prismarine-windows` 1.21.4 regressions:
 *  - Pre-attaches `open_window`, `trade_list`, `craft_progress_bar`, `window_items`, and `set_slot`
 *    listeners BEFORE sending `activateBlock` / `activateEntity` (eliminating same-tick races).
 *  - Tracks authoritative server `stateId`, `properties` (`craft_progress_bar`), and raw 1.21.4
 *    `Slot` payloads (including 4-slot `minecraft:smithing` where `prismarine-windows` only models 3!).
 *  - Guarantees inventory headroom & safe withdrawal of station input slots before closing so
 *    endgame gear is never dropped on the floor.
 */

import { prepareStationHand } from "../primitives/loadout.js";
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type { Window } from "prismarine-windows";

import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import {
  decodeItemStack,
  type ItemRichInfo,
  type ServerItemRegistries,
} from "../../../observation/decode/items.js";
import { readCarriedItems } from "../../../observation/read/inventory.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";

const require = createRequire(import.meta.url);
const prismarineItemFactory = require("prismarine-item") as (version: string) => {
  fromNotch: (raw: unknown) => unknown;
};

/** Verified Java 1.21.4 protocol `open_window.inventoryType` numeric IDs. */
export const STATION_WINDOW_TYPE_IDS = {
  anvil: 8,
  beacon: 9,
  brewing_stand: 11,
  enchantment: 13,
  grindstone: 15,
  lectern: 17,
  merchant: 19,
  smithing: 21,
  stonecutter: 24,
} as const;

export interface RawTradeOfferPacket {
  inputItem1?: {
    itemId?: number;
    itemCount?: number;
    components?: unknown[];
  };
  inputItem2?: {
    itemId?: number;
    itemCount?: number;
    components?: unknown[];
  } | null;
  outputItem?: unknown;
  tradeDisabled?: boolean;
  nbTradeUses?: number;
  maximumNbTradeUses?: number;
  xp?: number;
  specialPrice?: number;
  priceMultiplier?: number;
  demand?: number;
}

export interface RawTradeListPacket {
  windowId: number;
  trades: RawTradeOfferPacket[];
  villagerLevel: number;
  experience: number;
  isRegularVillager: boolean;
  canRestock: boolean;
}

export interface StationWindowSession {
  readonly bot: Bot;
  readonly windowId: number;
  readonly inventoryType: number;
  readonly window: Window | null;
  readonly properties: Map<number, number>;
  readonly rawSlots: Array<unknown>;
  stateId: number;
  tradeList: RawTradeListPacket | null;
  closed: boolean;
  /** Number of container slots BEFORE player inventory (4 for 1.21.4 smithing, otherwise window.inventoryStart). */
  readonly containerSlotCount: number;
  readonly serverRegistries?: ServerItemRegistries;
  decodeSlot(slotIndex: number): ItemRichInfo | null;
  findInventorySlot(
    predicate: (info: ItemRichInfo, rawSlotIndex: number) => boolean,
  ): { slot: number; info: ItemRichInfo } | null;
  waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean>;
  dispose(): void;
  readonly cursorItem: ItemRichInfo | null;
}

/** Verifies carried main+hotbar has at least `minFreeSlots` free slots so closing stations never spills gear. */
export function ensureWorkstationInventoryHeadroom(
  bot: Bot,
  minFreeSlots = 2,
): { ok: boolean; freeSlots: number; reason?: string } {
  const used = readCarriedItems(bot).length;
  const freeSlots = Math.max(0, 36 - used);
  if (freeSlots < minFreeSlots) {
    return {
      ok: false,
      freeSlots,
      reason: `Need at least ${minFreeSlots} free inventory slot(s) before opening workstation (currently ${freeSlots} free). Deposit surplus items first.`,
    };
  }
  return { ok: true, freeSlots };
}

/** Converts a player inventory slot index (`9..44`) into the matching open workstation window slot index. */
export function playerSlotToWindowSlot(playerSlot: number, containerSlotCount: number): number {
  return containerSlotCount + (playerSlot - 9);
}

/**
 * Opens a Java 1.21.4 workstation block or merchant entity cleanly with pre-attached packet
 * listeners (`open_window`, `craft_progress_bar`, `trade_list`, `window_items`, `set_slot`).
 */
export async function openStationWindow(
  bot: Bot,
  trigger: () => Promise<void>,
  options: {
    expectedTypes?: readonly number[];
    target?: "block" | "entity";
    containerSlotCountOverride?: number;
    serverRegistries?: ServerItemRegistries;
    timeoutMs?: number;
    isCancelled?: () => boolean;
  } = {},
): Promise<StationWindowSession | null> {
  const client = bot._client;
  if (!client) return null;
  const registry = getMinecraftRegistry(bot);

  // Close any stale lingering window cleanly before opening a new workstation.
  if (bot.currentWindow) {
    try {
      bot.closeWindow(bot.currentWindow);
    } catch {
      // ignore
    }
    await delay(120);
  }

  // Always clear sneak before right-clicking a workstation so shift-click never suppresses GUI opening.
  if (typeof bot.setControlState === "function") {
    const wasSneaking = Boolean(bot.controlState?.sneak);
    try {
      bot.setControlState("sneak", false);
    } catch {
      // ignore
    }
    if (wasSneaking) await delay(50);
  }

  if (options.isCancelled?.()) return null;
  if (options.target !== "entity") prepareStationHand(bot);

  let openedWindowId: number | null = null;
  let openedInventoryType = -1;
  let stateId = 0;
  let tradeList: RawTradeListPacket | null = null;
  const properties = new Map<number, number>();
  const rawSlots: Array<unknown> = [];
  let cursorRaw: unknown = null;
  let closed = false;
  let disposed = false;

  const expectedSet = options.expectedTypes ? new Set(options.expectedTypes) : null;

  const onOpenWindow = (pkt: { windowId?: number; inventoryType?: number }) => {
    if (typeof pkt?.windowId !== "number") return;
    if (expectedSet && typeof pkt.inventoryType === "number" && !expectedSet.has(pkt.inventoryType)) {
      // Immediately close any stray non-matching window (e.g. adjacent chest/furnace) so no orphan GUI lingers.
      try {
        if (bot.currentWindow && bot.currentWindow.id === pkt.windowId) {
          bot.closeWindow(bot.currentWindow);
        } else {
          client.write("close_window", { windowId: pkt.windowId });
        }
      } catch {
        // ignore
      }
      return;
    }
    openedWindowId = pkt.windowId;
    openedInventoryType = typeof pkt.inventoryType === "number" ? pkt.inventoryType : -1;
  };

  const onCraftProgressBar = (pkt: { windowId?: number; property?: number; value?: number }) => {
    if (openedWindowId === null || pkt?.windowId !== openedWindowId) return;
    if (typeof pkt.property === "number" && typeof pkt.value === "number") {
      properties.set(pkt.property, pkt.value);
    }
  };

  const onTradeList = (pkt: RawTradeListPacket) => {
    if (!pkt || typeof pkt.windowId !== "number") return;
    if (openedWindowId === null || pkt.windowId === openedWindowId) {
      openedWindowId = pkt.windowId;
      tradeList = pkt;
    }
  };

  const onWindowItems = (pkt: {
    windowId?: number;
    stateId?: number;
    items?: unknown[];
    carriedItem?: unknown;
  }) => {
    if (openedWindowId === null || pkt?.windowId !== openedWindowId) return;
    if (typeof pkt.stateId === "number") stateId = pkt.stateId;
    if (pkt.carriedItem !== undefined) cursorRaw = pkt.carriedItem;
    if (Array.isArray(pkt.items)) {
      rawSlots.length = pkt.items.length;
      for (let i = 0; i < pkt.items.length; i++) {
        rawSlots[i] = pkt.items[i];
      }
    }
  };

  const onSetSlot = (pkt: { windowId?: number; stateId?: number; slot?: number; item?: unknown }) => {
    if (pkt?.windowId === -1 && pkt.slot === -1) {
      cursorRaw = pkt.item;
      return;
    }
    if (openedWindowId === null || pkt?.windowId !== openedWindowId) return;
    if (typeof pkt.stateId === "number") stateId = pkt.stateId;
    if (typeof pkt.slot === "number" && pkt.slot >= 0) {
      rawSlots[pkt.slot] = pkt.item;
    }
  };

  const onCloseWindow = (pkt: { windowId?: number }) => {
    if (openedWindowId !== null && pkt?.windowId === openedWindowId) {
      closed = true;
    }
  };

  client.on("open_window", onOpenWindow);
  client.on("craft_progress_bar", onCraftProgressBar);
  client.on("trade_list", onTradeList);
  client.on("window_items", onWindowItems);
  client.on("set_slot", onSetSlot);
  client.on("close_window", onCloseWindow);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    client.off("open_window", onOpenWindow);
    client.off("craft_progress_bar", onCraftProgressBar);
    client.off("trade_list", onTradeList);
    client.off("window_items", onWindowItems);
    client.off("set_slot", onSetSlot);
    client.off("close_window", onCloseWindow);
  };

  try {
    await trigger();
  } catch {
    dispose();
    return null;
  }

  const timeoutMs = options.timeoutMs ?? 4_500;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !options.isCancelled?.() && !closed) {
    if (openedWindowId !== null && (rawSlots.length > 0 || tradeList !== null)) break;
    await delay(40);
  }
  // Brief grace for `window_items` if `open_window` just arrived.
  if (openedWindowId !== null && rawSlots.length === 0) {
    const syncDeadline = Date.now() + 500;
    while (Date.now() < syncDeadline && rawSlots.length === 0 && !closed) {
      await delay(30);
    }
  }

  if (openedWindowId === null) {
    dispose();
    return null;
  }

  const currentWindow =
    bot.currentWindow && bot.currentWindow.id === openedWindowId ? bot.currentWindow : null;
  const containerSlotCount =
    options.containerSlotCountOverride ??
    (openedInventoryType === STATION_WINDOW_TYPE_IDS.smithing
      ? 4
      : currentWindow?.inventoryStart ??
        Math.max(0, rawSlots.length - 36));

  const session: StationWindowSession = {
    bot,
    windowId: openedWindowId,
    inventoryType: openedInventoryType,
    window: currentWindow,
    properties,
    rawSlots,
    get stateId() {
      return stateId;
    },
    set stateId(v: number) {
      stateId = v;
    },
    get tradeList() {
      return tradeList;
    },
    set tradeList(v: RawTradeListPacket | null) {
      tradeList = v;
    },
    get closed() {
      return closed;
    },
    set closed(v: boolean) {
      closed = v;
    },
    containerSlotCount,
    serverRegistries: options.serverRegistries,
    decodeSlot(slotIndex: number): ItemRichInfo | null {
      const raw = rawSlots[slotIndex];
      if (!raw) return null;
      return decodeItemStack(raw, registry, slotIndex, options.serverRegistries);
    },
    findInventorySlot(predicate) {
      const start = containerSlotCount;
      const end = Math.min(rawSlots.length, start + 36);
      for (let i = start; i < end; i++) {
        const info = session.decodeSlot(i);
        if (info && info.count > 0 && predicate(info, i)) {
          return { slot: i, info };
        }
      }
      return null;
    },
    async waitFor(predicate: () => boolean, waitTimeoutMs: number): Promise<boolean> {
      const end = Date.now() + waitTimeoutMs;
      while (Date.now() < end && !closed && !options.isCancelled?.()) {
        if (predicate()) return true;
        await delay(40);
      }
      return predicate();
    },
    dispose,
    get cursorItem() {
      return cursorRaw ? decodeItemStack(cursorRaw, registry, -1, options.serverRegistries) : null;
    },
  };

  return session;
}

/**
 * Sends a protocol-native Java 1.21.4 `window_click` packet directly on `bot._client` using the
 * authoritative tracked `stateId`. Works identically on standard windows AND 4-slot 1.21.4
 * `minecraft:smithing` where `prismarine-windows` miscalculates slot offsets!
 */
export async function sendProtocolWindowClick(
  session: StationWindowSession,
  slot: number,
  mouseButton: 0 | 1 = 0,
  mode: 0 | 1 = 0,
  waitMs = 260,
): Promise<void> {
  if (session.closed || !session.bot._client) return;
  const prevState = session.stateId;
  session.bot._client.write("window_click", {
    windowId: session.windowId,
    stateId: session.stateId,
    slot,
    mouseButton,
    mode,
    changedSlots: [],
    cursorItem: { itemCount: 0 },
  });
  await session.waitFor(() => session.stateId !== prevState, waitMs);
  await delay(50);
}

/**
 * Moves either an entire stack or an exact `exactCount` of items from a player inventory window
 * slot (`>= containerSlotCount`) into a station input slot (`< containerSlotCount`), returning any
 * remaining items on cursor cleanly back to the source slot!
 */
export async function placeItemsIntoStationSlot(
  session: StationWindowSession,
  sourceWindowSlot: number,
  destStationSlot: number,
  exactCount?: number,
): Promise<boolean> {
  const srcInfo = session.decodeSlot(sourceWindowSlot);
  if (!srcInfo || srcInfo.count <= 0) return false;
  const desired = exactCount !== undefined ? Math.min(exactCount, srcInfo.count) : srcInfo.count;
  if (desired <= 0) return false;

  // Pickup entire source stack onto cursor (`mode=0, button=0`)
  await sendProtocolWindowClick(session, sourceWindowSlot, 0, 0, 320);

  if (desired >= srcInfo.count) {
    // Deposit full stack directly into dest slot
    await sendProtocolWindowClick(session, destStationSlot, 0, 0, 320);
  } else {
    // Right-click (`button=1`) drops exactly 1 item per click into dest slot!
    for (let i = 0; i < desired && !session.closed; i++) {
      await sendProtocolWindowClick(session, destStationSlot, 1, 0, 220);
    }
    // Put remaining stack on cursor safely back into source slot!
    await sendProtocolWindowClick(session, sourceWindowSlot, 0, 0, 320);
  }

  const placed = session.decodeSlot(destStationSlot);
  return Boolean(placed && placed.count > 0);
}

/** Shift-clicks (`mode=1, button=0`) a station output or leftover slot cleanly into player inventory. */
export async function quickMoveStationSlot(
  session: StationWindowSession,
  slot: number,
  waitMs = 380,
): Promise<boolean> {
  const before = session.decodeSlot(slot);
  if (!before || before.count <= 0) return false;
  await sendProtocolWindowClick(session, slot, 0, 1, waitMs);
  const after = session.decodeSlot(slot);
  return !after || after.count < before.count;
}

/**
 * Executes EXACTLY ONE normal left-click (`mode=0, button=0`) on `outputSlot` (so merchant trades
 * execute 1 trade instead of shift-click's full stack!) and deposits the resulting cursor item
 * cleanly into a matching or empty player inventory slot!
 */
export async function takeSingleOutputToInventory(
  session: StationWindowSession,
  outputSlot: number,
  waitMs = 380,
): Promise<boolean> {
  const before = session.decodeSlot(outputSlot);
  if (!before || before.count <= 0) return false;
  await sendProtocolWindowClick(session, outputSlot, 0, 0, waitMs);
  await delay(60);

  // Deposit cursor into a stackable or empty player inventory slot (`containerSlotCount .. +35`).
  const cur = session.cursorItem;
  if (cur && cur.count > 0) {
    const start = session.containerSlotCount;
    const end = Math.min(session.rawSlots.length, start + 36);
    let destSlot = -1;
    // Prefer stacking onto an existing partial stack of the same un-customized item, otherwise first empty slot.
    for (let i = start; i < end; i++) {
      const info = session.decodeSlot(i);
      if (
        info &&
        info.name === cur.name &&
        !cur.is_custom &&
        !info.is_custom &&
        !cur.enchants?.length &&
        !info.enchants?.length &&
        info.count + cur.count <= (info.max_stack ?? 64)
      ) {
        destSlot = i;
        break;
      }
    }
    if (destSlot < 0) {
      for (let i = start; i < end; i++) {
        if (!session.decodeSlot(i)) {
          destSlot = i;
          break;
        }
      }
    }
    if (destSlot >= 0) {
      await sendProtocolWindowClick(session, destSlot, 0, 0, 320);
    }
  }
  return true;
}

/**
 * Reconciles `bot.inventory.slots[9..44]` from server-authoritative `session.rawSlots`
 * (`containerSlotCount .. +35`), permanently immunizing `bot.inventory` against
 * `prismarine-windows`'s off-by-one 3-slot `minecraft:smithing` cache corruption!
 */
function reconcileBotInventoryFromRawSlots(session: StationWindowSession): void {
  const inv = session.bot.inventory as unknown as {
    updateSlot?: (slot: number, item: unknown) => void;
    slots?: unknown[];
  };
  if (!inv || session.rawSlots.length < session.containerSlotCount + 36) return;
  try {
    const ItemCtor = prismarineItemFactory(session.bot.version || "1.21.4");
    for (let i = 0; i < 36; i++) {
      const raw = session.rawSlots[session.containerSlotCount + i] as
        | { itemCount?: number }
        | null
        | undefined;
      const item = raw && typeof raw.itemCount === "number" && raw.itemCount > 0
        ? ItemCtor.fromNotch(raw)
        : null;
      if (typeof inv.updateSlot === "function") {
        inv.updateSlot(9 + i, item);
      } else if (Array.isArray(inv.slots)) {
        inv.slots[9 + i] = item;
      }
    }
  } catch {
    // Fallback gracefully if prismarine-item version mismatch occurs in unit tests.
  }
}

/**
 * Withdraws any items still sitting on cursor or in workstation input slots back into inventory,
 * sends `close_window`, reconciles `bot.inventory` from authoritative `rawSlots`, disposes packet
 * listeners, and syncs inventory with the server so endgame gear is NEVER dropped or desynced!
 */
export async function safeCloseStationWindow(
  session: StationWindowSession,
  returnSlots: readonly number[] = [],
): Promise<void> {
  try {
    if (!session.closed) {
      // First clear anything still held on cursor into an empty inventory slot so closing never drops it!
      if (session.cursorItem && session.cursorItem.count > 0) {
        const start = session.containerSlotCount;
        const end = Math.min(session.rawSlots.length, start + 36);
        for (let i = start; i < end; i++) {
          if (!session.decodeSlot(i)) {
            await sendProtocolWindowClick(session, i, 0, 0, 280).catch(() => {});
            break;
          }
        }
      }
      for (const slot of returnSlots) {
        const info = session.decodeSlot(slot);
        if (info && info.count > 0) {
          await quickMoveStationSlot(session, slot, 320).catch(() => {});
        }
      }
      await delay(80);
      if (session.bot.currentWindow && session.bot.currentWindow.id === session.windowId) {
        try {
          session.bot.closeWindow(session.bot.currentWindow);
        } catch {
          session.bot._client?.write("close_window", { windowId: session.windowId });
        }
      } else {
        session.bot._client?.write("close_window", { windowId: session.windowId });
      }
      session.closed = true;
    }
  } finally {
    // Immediately project exact server-authoritative `rawSlots` onto `bot.inventory` (defeating 3-slot smithing shift!)
    reconcileBotInventoryFromRawSlots(session);
    session.dispose();
    await delay(140);
    await syncInventoryWithServer(session.bot, 260).catch(() => {});
  }
}

/** Finds nearest entity matching `entityId` or predicate within `radius`. */
export function findTargetMerchantEntity(
  bot: Bot,
  options: { entityId?: number; profession?: string; radius?: number },
  predicate: (entity: Entity) => boolean,
): Entity | null {
  if (!bot.entity) return null;
  if (options.entityId !== undefined) {
    const exact = bot.entities[options.entityId];
    return exact && exact.isValid && predicate(exact) ? exact : null;
  }
  const origin = bot.entity.position;
  const radius = Math.max(4, Math.min(32, options.radius ?? 20));
  return (
    Object.values(bot.entities ?? {})
      .filter((e) => Boolean(e) && e.isValid && e.position.distanceTo(origin) <= radius && predicate(e))
      .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin))[0] ?? null
  );
}
