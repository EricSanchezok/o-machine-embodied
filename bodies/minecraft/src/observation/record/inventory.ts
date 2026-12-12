import type { ItemRichInfo } from "../decode/items.js";

interface WindowState {
  id: number;
  instance: number;
  title: string;
  stateId: number | null;
  full: boolean;
  slots: (ItemRichInfo | null)[];
  properties: Record<string, number>;
  trades: unknown[];
}

/** Only apply server slots within a known layout. An empty slot is a confirmed value. */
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

  open(id: number, title: string) {
    this.close();
    this.window = {
      id,
      instance: ++this.nextWindow,
      title,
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
    if (previous !== null && stateId !== undefined && ((stateId - previous) & 32767) > 16384)
      return "older_state";
    if (active && !active.full && slot !== undefined && this.closed.has(windowId))
      return "reused_window";
    if (slot === undefined && update.slotCount !== items.length) return "incomplete_window";
    if (slot !== undefined && (!Number.isInteger(slot) || slot < 0 || slot >= update.slotCount))
      return "invalid_slot";
    const start = slot ?? 0;

    if (active) {
      active.stateId = stateId ?? previous;
      if (slot === undefined) active.full = true;
    } else this.playerStateId = stateId ?? previous;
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
