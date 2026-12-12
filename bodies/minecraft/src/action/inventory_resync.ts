/** Explicit, action-initiated refresh of the player's own inventory. */
import type { Bot } from "mineflayer";

const pending = new WeakMap<Bot, Promise<boolean>>();

/** A new full snapshot of window 0 is the only evidence of a successful refresh. */
export function syncInventoryWithServer(
  bot: Bot | null | undefined,
  timeoutMs = 550,
): Promise<boolean> {
  if (
    !bot?.inventory ||
    bot.currentWindow ||
    !bot._client?.write ||
    !bot.supportFeature("stateIdUsed")
  ) {
    return Promise.resolve(false);
  }
  const active = pending.get(bot);
  if (active) return active;
  const client = bot._client;
  const inventory = bot.inventory;
  const request = new Promise<boolean>((resolve) => {
    const finish = (received: boolean) => {
      clearTimeout(timeout);
      client.off("window_items", onItems);
      for (const event of ["open_window", "open_horse_window", "respawn", "end"])
        client.off(event, cancel);
      resolve(received);
    };
    const cancel = () => finish(false);
    const onItems = (packet: { windowId: number; items: unknown[] }) => {
      if (packet.windowId === 0 && packet.items.length === inventory.slots.length) {
        finish(!bot.currentWindow && bot.inventory === inventory);
      }
    };
    const timeout = setTimeout(cancel, timeoutMs);
    client.on("window_items", onItems);
    for (const event of ["open_window", "open_horse_window", "respawn", "end"])
      client.once(event, cancel);
    try {
      // Mineflayer 4.39.0 inventory.js syncWindow uses an inert drag-end click.
      // Own the listener lifetime here so cancellation cannot leak a pending promise.
      if (inventory.selectedItem) return cancel();
      client.write("window_click", {
        windowId: 0,
        stateId: -1,
        slot: -999,
        mouseButton: 2,
        mode: 5,
        changedSlots: [],
        cursorItem: { itemCount: 0 },
      });
    } catch {
      cancel();
    }
  }).finally(() => pending.delete(bot));
  pending.set(bot, request);
  return request;
}
