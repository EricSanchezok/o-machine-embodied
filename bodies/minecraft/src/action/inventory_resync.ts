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
