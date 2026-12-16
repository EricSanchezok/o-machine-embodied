/**
 * Action (`action/inventory_resync.ts`) — Passive event-driven inventory/window confirmation.
 *
 * Responsibility: Wait for real server `window_items` or `set_slot` confirmations without ever
 * transmitting anti-cheat-triggering synthetic `window_click(stateId=-1, slot=-999, mode=5)` packets.
 * Non-responsibility: Does NOT mutate `ObservationStore` or emit protocol messages.
 */

import type { Bot } from "mineflayer";

const pendingPlayerSync = new WeakMap<Bot, Promise<boolean>>();

/**
 * Waits for a real server `set_slot` or `window_items` confirmation on `expectedWindowId`
 * (defaults to `bot.currentWindow?.id ?? 0`). Resolves `true` as soon as the server acknowledges
 * an update on that window, or `false` on timeout/window-close/disconnect.
 */
export function waitForWindowSlotSync(
  bot: Bot | null | undefined,
  expectedWindowId?: number,
  timeoutMs = 240,
): Promise<boolean> {
  if (!bot?._client?.on) return Promise.resolve(false);
  const windowId = expectedWindowId ?? bot.currentWindow?.id ?? 0;
  const client = bot._client;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      client.off("window_items", onWindowItems);
      client.off("set_slot", onSetSlot);
      client.off("set_cursor_item", onCursorOrPlayerSlot);
      client.off("set_player_inventory", onCursorOrPlayerSlot);
      for (const event of ["close_window", "respawn", "end"]) {
        client.off(event, onCancel);
      }
      resolve(confirmed);
    };
    const onCancel = () => finish(false);
    const onCursorOrPlayerSlot = () => finish(true);
    const onWindowItems = (packet: { windowId?: number }) => {
      if (packet?.windowId === windowId) finish(true);
    };
    const onSetSlot = (packet: { windowId?: number }) => {
      if (packet?.windowId === windowId || packet?.windowId === -1 || packet?.windowId === -2) {
        finish(true);
      }
    };

    const timeout = setTimeout(() => finish(false), Math.max(15, timeoutMs));
    client.on("window_items", onWindowItems);
    client.on("set_slot", onSetSlot);
    client.on("set_cursor_item", onCursorOrPlayerSlot);
    client.on("set_player_inventory", onCursorOrPlayerSlot);
    for (const event of ["close_window", "respawn", "end"]) {
      client.once(event, onCancel);
    }
  });
}

/**
 * Passively awaits a server inventory confirmation (`window_items` or `set_slot` on window `0`)
 * when no external container window is open. Never injects illegal synthetic `window_click`
 * packets that trigger Paper/anti-cheat kicks, and never runs while `bot.currentWindow` is open.
 */
export function syncInventoryWithServer(
  bot: Bot | null | undefined,
  timeoutMs = 240,
): Promise<boolean> {
  if (!bot?.inventory || bot.currentWindow || !bot._client?.on) {
    return Promise.resolve(false);
  }
  const active = pendingPlayerSync.get(bot);
  if (active) return active;

  const client = bot._client;
  const inventory = bot.inventory;
  const request = new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (received: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      client.off("window_items", onItems);
      client.off("set_slot", onSetSlot);
      client.off("set_cursor_item", onPlayerDirectUpdate);
      client.off("set_player_inventory", onPlayerDirectUpdate);
      for (const event of ["open_window", "open_horse_window", "respawn", "end"]) {
        client.off(event, cancel);
      }
      resolve(received);
    };
    const cancel = () => finish(false);
    const onPlayerDirectUpdate = () => finish(!bot.currentWindow && bot.inventory === inventory);
    const onItems = (packet: { windowId?: number; items?: unknown[] }) => {
      if (packet?.windowId === 0 && Array.isArray(packet.items)) {
        finish(!bot.currentWindow && bot.inventory === inventory);
      }
    };
    const onSetSlot = (packet: { windowId?: number }) => {
      if (packet?.windowId === 0 || packet?.windowId === -2) {
        finish(!bot.currentWindow && bot.inventory === inventory);
      }
    };
    const timeout = setTimeout(cancel, Math.max(15, timeoutMs));
    client.on("window_items", onItems);
    client.on("set_slot", onSetSlot);
    client.on("set_cursor_item", onPlayerDirectUpdate);
    client.on("set_player_inventory", onPlayerDirectUpdate);
    for (const event of ["open_window", "open_horse_window", "respawn", "end"]) {
      client.once(event, cancel);
    }
  }).finally(() => pendingPlayerSync.delete(bot));

  pendingPlayerSync.set(bot, request);
  return request;
}

/**
 * Safely parks a leftover cursor item (`window.selectedItem`) back into an empty player inventory
 * slot inside the currently open window before closing it so server-rejected clicks never spill
 * items onto the floor.
 */
export async function parkWindowCursorSafe(
  bot: Bot,
  window: NonNullable<Bot["currentWindow"]> | null | undefined,
  isCancelled: () => boolean,
): Promise<boolean> {
  if (!window || bot.currentWindow !== window || !window.selectedItem) return true;
  if (typeof bot.clickWindow !== "function") return false;
  const start = window.inventoryStart ?? 0;
  const end = window.inventoryEnd ?? window.slots.length;
  let emptySlot = -1;
  for (let s = start; s < end; s++) {
    if (!window.slots[s]) {
      emptySlot = s;
      break;
    }
  }
  if (emptySlot < 0 || isCancelled()) return false;
  try {
    const synced = waitForWindowSlotSync(bot, window.id, 180);
    await bot.clickWindow(emptySlot, 0, 0);
    await synced;
    return !window.selectedItem;
  } catch {
    return false;
  }
}

export interface GuiClickTransition {
  transition: "opened" | "closed" | "updated" | "unchanged";
  newWindowId?: number;
}

/**
 * Executes a GUI window click with pre-attached packet listeners so BOTH immediate slot updates
 * and deferred-tick Paper/Spigot plugin GUI transitions (`InventoryClickEvent.setCancelled(true)`
 * followed next tick by `open_window` + `window_items` or `close_window`) settle cleanly in one call.
 */
export async function waitForGuiClickOutcome(
  bot: Bot,
  previousWindowId: number,
  clickedSlot: number,
  runClick: () => Promise<void>,
  options: {
    syncTimeoutMs?: number;
    transitionGraceMs?: number;
    newWindowItemsTimeoutMs?: number;
  } = {},
): Promise<GuiClickTransition> {
  const syncTimeoutMs = Math.max(20, options.syncTimeoutMs ?? 240);
  const transitionGraceMs = Math.max(20, options.transitionGraceMs ?? 160);
  const newWindowItemsTimeoutMs = Math.max(20, options.newWindowItemsTimeoutMs ?? 220);

  const prevWindow = bot.currentWindow;
  const prevSlotItem = prevWindow?.slots?.[clickedSlot] ?? null;
  const prevName = prevSlotItem?.name ?? null;
  const prevCount = prevSlotItem?.count ?? 0;

  const client = bot._client;
  if (!client?.on) {
    await runClick();
    if (!bot.currentWindow) return { transition: "closed" };
    if (bot.currentWindow.id !== previousWindowId) {
      return { transition: "opened", newWindowId: bot.currentWindow.id };
    }
    const nowItem = bot.currentWindow.slots?.[clickedSlot] ?? null;
    const changed =
      Boolean(bot.currentWindow.selectedItem) ||
      (nowItem?.name ?? null) !== prevName ||
      (nowItem?.count ?? 0) !== prevCount;
    return { transition: changed ? "updated" : "unchanged" };
  }

  let openedWindowId: number | null = null;
  let newWindowPopulated = false;
  let closedPrev = false;
  let prevSynced = false;
  const waiters = new Set<() => void>();
  const notify = () => {
    for (const wake of [...waiters]) wake();
  };

  const waitUntil = (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
    if (predicate()) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(ok);
      };
      const check = () => {
        if (predicate()) finish(true);
      };
      const timer = setTimeout(() => finish(predicate()), Math.max(10, timeoutMs));
      waiters.add(check);
    });
  };

  const onOpenWindow = (pkt: { windowId?: number }) => {
    if (typeof pkt?.windowId === "number" && pkt.windowId !== previousWindowId) {
      openedWindowId = pkt.windowId;
      newWindowPopulated = false;
      notify();
    }
  };
  const onCloseWindow = (pkt: { windowId?: number }) => {
    if (pkt?.windowId === undefined || pkt.windowId === previousWindowId) {
      closedPrev = true;
      notify();
    }
  };
  const onWindowItems = (pkt: { windowId?: number }) => {
    if (openedWindowId !== null && pkt?.windowId === openedWindowId) {
      newWindowPopulated = true;
      notify();
    } else if (pkt?.windowId === previousWindowId) {
      prevSynced = true;
      notify();
    }
  };
  const onSlotOrCursor = (pkt?: { windowId?: number }) => {
    if (
      pkt?.windowId === undefined ||
      pkt.windowId === previousWindowId ||
      pkt.windowId === -1 ||
      pkt.windowId === -2
    ) {
      prevSynced = true;
      notify();
    }
  };
  const onDisconnect = () => {
    closedPrev = true;
    notify();
  };

  client.on("open_window", onOpenWindow);
  client.on("close_window", onCloseWindow);
  client.on("window_items", onWindowItems);
  client.on("set_slot", onSlotOrCursor);
  client.on("set_cursor_item", onSlotOrCursor);
  client.on("set_player_inventory", onSlotOrCursor);
  client.once("respawn", onDisconnect);
  client.once("end", onDisconnect);

  try {
    await runClick();

    // 1. Wait for either an immediate window transition or initial slot sync on the clicked window.
    await waitUntil(() => openedWindowId !== null || closedPrev || prevSynced, syncTimeoutMs);

    // 2. If Paper closed the old window, give a tiny 35ms grace for a back-to-back open_window.
    if (closedPrev && openedWindowId === null) {
      await waitUntil(() => openedWindowId !== null, 35);
      if (openedWindowId === null && !bot.currentWindow) {
        return { transition: "closed" };
      }
    }

    // 3. Deferred-tick Paper menu pattern: click was cancelled (slot restored unchanged, cursor
    //    empty), and a scheduled server task opens a new menu or closes the window 1–2 ticks later.
    if (openedWindowId === null && !closedPrev && bot.currentWindow?.id === previousWindowId) {
      const nowItem = bot.currentWindow.slots?.[clickedSlot] ?? null;
      const looksCancelledMenuClick =
        !bot.currentWindow.selectedItem &&
        (nowItem?.name ?? null) === prevName &&
        (nowItem?.count ?? 0) === prevCount;
      if (looksCancelledMenuClick) {
        await waitUntil(() => openedWindowId !== null || closedPrev, transitionGraceMs);
        if (closedPrev && openedWindowId === null) {
          await waitUntil(() => openedWindowId !== null, 35);
        }
      }
    }

    // 4. If a new window opened, await its `window_items` payload so callers read populated slots.
    if (openedWindowId !== null) {
      const targetId = openedWindowId;
      await waitUntil(
        () => newWindowPopulated && bot.currentWindow?.id === targetId,
        newWindowItemsTimeoutMs,
      );
      return { transition: "opened", newWindowId: targetId };
    }

    if (closedPrev || !bot.currentWindow) {
      return { transition: "closed" };
    }
    if (bot.currentWindow.id !== previousWindowId) {
      return { transition: "opened", newWindowId: bot.currentWindow.id };
    }
    const finalItem = bot.currentWindow.slots?.[clickedSlot] ?? null;
    const changed =
      Boolean(bot.currentWindow.selectedItem) ||
      (finalItem?.name ?? null) !== prevName ||
      (finalItem?.count ?? 0) !== prevCount;
    return { transition: changed ? "updated" : "unchanged" };
  } finally {
    client.off("open_window", onOpenWindow);
    client.off("close_window", onCloseWindow);
    client.off("window_items", onWindowItems);
    client.off("set_slot", onSlotOrCursor);
    client.off("set_cursor_item", onSlotOrCursor);
    client.off("set_player_inventory", onSlotOrCursor);
    client.off("respawn", onDisconnect);
    client.off("end", onDisconnect);
  }
}
