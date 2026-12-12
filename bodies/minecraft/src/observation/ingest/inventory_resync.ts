/**
 * Observation Ingest (`observation/ingest/inventory_resync.ts`) — Active sensing guard for
 * PaperMC 1.21.4 authoritative inventory synchronization.
 *
 * Active-sensing boundary note: Although `syncInventoryWithServer` transmits a single no-op
 * `window_click` packet (`stateId: -1, slot: -999`), it does NOT mutate Minecraft world state or
 * perform a gameplay action; it strictly prompts Paper 1.21.2–1.21.4 to resend the authoritative
 * 46-slot `window_items` snapshot (~20 ms, zero disconnect) whenever incremental `set_player_inventory`
 * / trailing `set_slot` updates are missed after ground pickups or window closes.
 *
 * Responsibility: Keep Mineflayer's local `bot.inventory` state synchronized with server truth.
 * Non-responsibility: Does NOT drop, equip, move, craft, or consume items.
 */

import type { Bot } from "mineflayer";

import { delay } from "../../shared/timing.js";

interface InternalSyncBot {
  _syncWindow?: (window: unknown) => Promise<void>;
  _client?: {
    once?: (event: string, listener: (...args: unknown[]) => void) => void;
    off?: (event: string, listener: (...args: unknown[]) => void) => void;
  };
}

const inflightSyncByBot = new WeakMap<Bot, Promise<boolean>>();
const lastCompletedSyncMsByBot = new WeakMap<Bot, number>();

/**
 * Forces an authoritative inventory resync from the connected Minecraft server.
 * Coalesces concurrent requests and returns `true` when a live server sync completed.
 */
export async function syncInventoryWithServer(
  bot: Bot | null | undefined,
  timeoutMs = 550,
): Promise<boolean> {
  if (!bot?.inventory) return false;
  const internalBot = bot as unknown as InternalSyncBot;
  if (typeof internalBot._syncWindow !== "function") {
    return false;
  }

  const inflightSync = inflightSyncByBot.get(bot);
  if (inflightSync) return inflightSync;

  const nowMs = Date.now();
  const previousSyncMs = lastCompletedSyncMsByBot.get(bot) ?? 0;
  if (nowMs - previousSyncMs < 140) {
    return true;
  }

  const syncPromise = (async () => {
    try {
      let onWindowItems: (() => void) | null = null;
      const waitForWindowItems = internalBot._client?.once
        ? new Promise<boolean>((resolve) => {
            const timeoutHandle = setTimeout(() => {
              if (onWindowItems) {
                internalBot._client?.off?.("window_items", onWindowItems);
              }
              resolve(false);
            }, timeoutMs);
            onWindowItems = () => {
              clearTimeout(timeoutHandle);
              resolve(true);
            };
            internalBot._client!.once!("window_items", onWindowItems);
          })
        : Promise.resolve(false);

      await Promise.race([
        internalBot._syncWindow!(bot.inventory).catch(() => undefined),
        delay(timeoutMs),
      ]);
      const receivedSnapshot = await waitForWindowItems;
      lastCompletedSyncMsByBot.set(bot, Date.now());
      return receivedSnapshot;
    } catch {
      return false;
    } finally {
      inflightSyncByBot.delete(bot);
    }
  })();

  inflightSyncByBot.set(bot, syncPromise);
  return syncPromise;
}

/**
 * Guards against silent ground-pickup desync on Paper 1.21.4: whenever the bot collects a
 * dropped item and receives no `inventory.updateSlot` within 220 ms, requests an authoritative
 * `window_items` sync and invokes `onSynced`.
 */
export function attachInventorySyncGuard(
  bot: Bot,
  onSynced?: () => void,
): () => void {
  let lastSlotUpdateMs = 0;
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  const onSlotUpdate = () => {
    lastSlotUpdateMs = Date.now();
  };

  const onPlayerCollect = (collector: { id?: number }) => {
    if (!bot.entity || collector?.id !== bot.entity.id) return;
    const collectedAtMs = Date.now();
    const timerHandle = setTimeout(() => {
      pendingTimers.delete(timerHandle);
      if (!bot.entity) return;
      if (lastSlotUpdateMs < collectedAtMs) {
        void syncInventoryWithServer(bot).then((synced) => {
          if (synced) onSynced?.();
        });
      }
    }, 220);
    pendingTimers.add(timerHandle);
  };

  const inventoryEmitter = bot.inventory as unknown as {
    on?: (event: string, listener: (...args: unknown[]) => void) => void;
    off?: (event: string, listener: (...args: unknown[]) => void) => void;
  };
  inventoryEmitter?.on?.("updateSlot", onSlotUpdate);
  bot.on("playerCollect", onPlayerCollect as (...args: unknown[]) => void);

  const detach = () => {
    for (const timerHandle of pendingTimers) clearTimeout(timerHandle);
    pendingTimers.clear();
    inventoryEmitter?.off?.("updateSlot", onSlotUpdate);
    bot.off("playerCollect", onPlayerCollect as (...args: unknown[]) => void);
  };
  bot.once("end", detach);
  return detach;
}
