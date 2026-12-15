import type { ItemRichInfo } from "../decode/items.js";

interface WindowState {
  id: number;
  instance: number;
  title: string;
  inventoryType: number | null;
  stateId: number | null;
  full: boolean;
  slots: (ItemRichInfo | null)[];
  properties: Record<string, number>;
  trades: unknown[];
}

/**
 * Tracks confirmed server inventory slots separately from transient container layouts.
 * Handles Paper's `stateId === 0` refreshes, reused `windowId` values, non-sparse slot arrays,
 * and evicts shadowed cached slots on rejected updates so Mineflayer live slots stay visible.
 */
export class InventoryRecord {
  player = new Map<number, ItemRichInfo | null>();
  cursor: ItemRichInfo | null | undefined;
  window: WindowState | null = null;
  private nextWindow = 0;
  private playerStateId: number | null = null;
  private closed = new Set<number>();

  reset() {
    this.player.clear();
    this.closed.clear();
    this.window = null;
    this.cursor = undefined;
    this.playerStateId = null;
  }

  open(id: number, title: string, inventoryType: number | null = null) {
    this.close();
    this.window = {
      id,
      instance: ++this.nextWindow,
      title,
      inventoryType,
      stateId: null,
      full: false,
      slots: [],
      properties: {},
      trades: [],
    };
    return this.window;
  }

  close() {
    if (this.window) this.closed.add(this.window.id);
    this.window = null;
  }

  /** Clears a potentially stale player slot override so `readInventory` falls back to live Mineflayer slots. */
  invalidatePlayerSlot(slot?: number) {
    if (slot === undefined) {
      this.player.clear();
    } else {
      this.player.delete(slot);
    }
  }

  /**
   * Evicts a single cached player slot when live Mineflayer state (`bot.inventory.slots[slot]`)
   * diverges in `(name, count)` — e.g. Java 1.17–1.21.4 `ContainerSynchronizer` omitting redundant
   * `set_slot` echoes after accurate client-predicted clicks (`withdraw`, `deposit`, `craft`, `equip`).
   * Preserves rich 1.21.4 component metadata (`custom_name`, `lore`, enchants) whenever `(name, count)` match.
   */
  reconcilePlayerSlotWithLive(
    slot: number,
    liveItem: { name?: string; count?: number } | null | undefined,
  ): boolean {
    const cached = this.player.get(slot);
    if (cached === undefined) return false;
    const cachedName = cached?.name ?? null;
    const cachedCount = cached?.count ?? 0;
    const liveName = liveItem?.name ?? null;
    const liveCount = liveItem?.count ?? 0;
    if (cachedName !== liveName || cachedCount !== liveCount) {
      this.player.delete(slot);
      return true;
    }
    return false;
  }

  /** Reconciles the 36-slot player inventory grid (`9..44`) against live Mineflayer slots on window close. */
  reconcilePlayerGridWithLiveSlots(
    liveSlots: readonly ({ name?: string; count?: number } | null | undefined)[] | null | undefined,
  ): number {
    if (!Array.isArray(liveSlots)) return 0;
    let evicted = 0;
    for (let slot = 9; slot <= 44; slot++) {
      if (this.reconcilePlayerSlotWithLive(slot, liveSlots[slot])) {
        evicted++;
      }
    }
    return evicted;
  }

  applySlots(update: {
    windowId: number;
    stateId?: number;
    slot?: number;
    slotCount: number;
    inventoryStart: number;
    items: (ItemRichInfo | null)[];
    cursor?: ItemRichInfo | null;
  }) {
    const { windowId, stateId, slot, items } = update;
    const active = windowId === 0 ? null : this.window;
    if (windowId !== 0 && active?.id !== windowId) return "unmatched_window";

    const previous = active ? active.stateId : this.playerStateId;
    // Paper/Spigot may reset `stateId` to `0` on full resyncs or re-opened containers.
    const isFreshFullSync = slot === undefined && (stateId === 0 || (active !== null && !active.full));
    if (
      !isFreshFullSync &&
      previous !== null &&
      stateId !== undefined &&
      stateId !== 0 &&
      ((stateId - previous) & 32767) > 16384
    ) {
      return "older_state";
    }
    if (active && !active.full && slot !== undefined && this.closed.has(windowId)) {
      return "reused_window";
    }
    if (slot === undefined && update.slotCount !== items.length) return "incomplete_window";
    if (slot !== undefined && (!Number.isInteger(slot) || slot < 0 || slot >= update.slotCount)) {
      return "invalid_slot";
    }
    const start = slot ?? 0;

    if (active) {
      active.stateId = stateId ?? previous;
      if (slot === undefined) {
        active.full = true;
        this.closed.delete(windowId);
        active.slots = new Array<ItemRichInfo | null>(update.slotCount).fill(null);
      } else if (active.slots.length < update.slotCount) {
        const prevLen = active.slots.length;
        active.slots.length = update.slotCount;
        active.slots.fill(null, prevLen);
      }
    } else {
      this.playerStateId = stateId ?? previous;
    }

    for (const [index, item] of items.entries()) {
      const local = start + index;
      if (active) active.slots[local] = item;
      const playerSlot = active ? local - update.inventoryStart + 9 : local;
      if (!active || (playerSlot >= 9 && playerSlot <= 44)) {
        this.player.set(playerSlot, item ? { ...item, slot: playerSlot } : null);
      }
    }
    if (update.cursor !== undefined) this.cursor = update.cursor;
    return null;
  }
}
