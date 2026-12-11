/**
 * PaperMC 1.21.4 authoritative live inventory synchronization for `@omachine/body-minecraft`.
 *
 * Paper 1.21.2–1.21.4 can leave client inventory slots stale after ground pickups or closing
 * 3x3 crafting/furnace/chest windows when incremental `set_player_inventory` / trailing
 * `set_slot` packets are missed. Calling Mineflayer's `bot._syncWindow(bot.inventory)`
 * sends a no-op `window_click` (`stateId: -1, slot: -999`), prompting Paper to immediately
 * push back a fresh authoritative 46-slot `window_items` snapshot (~20 ms, zero disconnect).
 */

import type { Bot } from "mineflayer";

interface InternalSyncBot {
  _syncWindow?: (window: unknown) => Promise<void>;
  _client?: {
    once?: (event: string, fn: (...args: unknown[]) => void) => void;
    off?: (event: string, fn: (...args: unknown[]) => void) => void;
  };
}

const activeSyncs = new WeakMap<Bot, Promise<boolean>>();
const lastSyncMs = new WeakMap<Bot, number>();

/**
 * Forces an authoritative inventory resync from the connected Minecraft server.
 * Coalesces concurrent requests and returns `true` when a live server sync completed.
 */
export async function syncInventoryWithServer(
  bot: Bot | null | undefined,
  timeoutMs = 550,
): Promise<boolean> {
  if (!bot?.inventory) return false;
  const internal = bot as unknown as InternalSyncBot;
  if (typeof internal._syncWindow !== "function") {
    return false;
  }

  const inflight = activeSyncs.get(bot);
  if (inflight) return inflight;

  const now = Date.now();
  const prev = lastSyncMs.get(bot) ?? 0;
  if (now - prev < 140) {
    return true;
  }

  const promise = (async () => {
    try {
      let onWindowItems: (() => void) | null = null;
      const waitWindowItems = internal._client?.once
        ? new Promise<boolean>((resolve) => {
            const t = setTimeout(() => {
              if (onWindowItems) internal._client?.off?.("window_items", onWindowItems);
              resolve(false);
            }, timeoutMs);
            onWindowItems = () => {
              clearTimeout(t);
              resolve(true);
            };
            internal._client!.once!("window_items", onWindowItems);
          })
        : Promise.resolve(false);

      await Promise.race([
        internal._syncWindow!(bot.inventory).catch(() => undefined),
        sleep(timeoutMs),
      ]);
      const received = await waitWindowItems;
      lastSyncMs.set(bot, Date.now());
      return received;
    } catch {
      return false;
    } finally {
      activeSyncs.delete(bot);
    }
  })();

  activeSyncs.set(bot, promise);
  return promise;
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
    const collectMs = Date.now();
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      if (!bot.entity) return;
      if (lastSlotUpdateMs < collectMs) {
        void syncInventoryWithServer(bot).then((synced) => {
          if (synced) onSynced?.();
        });
      }
    }, 220);
    pendingTimers.add(timer);
  };

  const invEmitter = bot.inventory as unknown as {
    on?: (ev: string, fn: (...args: unknown[]) => void) => void;
    off?: (ev: string, fn: (...args: unknown[]) => void) => void;
  };
  invEmitter?.on?.("updateSlot", onSlotUpdate);
  bot.on("playerCollect", onPlayerCollect as (...args: unknown[]) => void);

  const cleanup = () => {
    for (const t of pendingTimers) clearTimeout(t);
    pendingTimers.clear();
    invEmitter?.off?.("updateSlot", onSlotUpdate);
    bot.off("playerCollect", onPlayerCollect as (...args: unknown[]) => void);
  };
  bot.once("end", cleanup);
  return cleanup;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
