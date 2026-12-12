import type { Bot } from "mineflayer";
import { extractComponentPlainText } from "../decode/text.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { decodeItemStack } from "../decode/items.js";
import { publicEvidence } from "../decode/evidence.js";
import type { ObservationStore } from "../record/store.js";

/** Track the logical player slots separately from each transient menu layout. */
export function applyInventoryPacket(
  bot: Bot,
  store: ObservationStore,
  kind: string,
  packet: Record<string, unknown>,
) {
  const inventory = store.inventory;
  const registry = getMinecraftRegistry(bot);
  const id = Number(packet.windowId);
  let reason: string | null = null;
  switch (kind) {
    case "open_window":
    case "open_horse_window":
      inventory.open(
        id,
        store.redactor?.scrub(extractComponentPlainText(packet.windowTitle)) ??
          extractComponentPlainText(packet.windowTitle),
      );
      break;
    case "close_window":
      if (inventory.window?.id === id) inventory.close();
      else reason = "unmatched_window";
      break;
    case "set_player_inventory": {
      const index = Number(packet.slotId);
      const slot = index < 9 ? index + 36 : index === 40 ? 45 : index >= 36 ? 44 - index : index;
      if (index < 0 || index > 40) reason = "invalid_slot";
      else inventory.player.set(slot, decodeItemStack(packet.contents, registry, slot));
      break;
    }
    case "set_cursor_item":
      inventory.cursor = decodeItemStack(packet.contents, registry);
      break;
    case "craft_progress_bar":
      if (inventory.window?.id === id)
        inventory.window.properties[String(packet.property)] = Number(packet.value);
      else reason = "unmatched_window";
      break;
    case "trade_list":
      if (inventory.window?.id === id && Array.isArray(packet.trades))
        inventory.window.trades = publicEvidence(packet.trades, store.redactor) as unknown[];
      else reason = "unmatched_window";
      break;
    case "window_items":
    case "set_slot": {
      const layout = id === 0 ? bot.inventory : bot.currentWindow;
      if (!layout || layout.id !== id) {
        reason = "missing_layout";
        break;
      }
      const slot = kind === "set_slot" ? Number(packet.slot) : undefined;
      const items = Array.isArray(packet.items) ? packet.items : [packet.item];
      reason = inventory.applySlots({
        windowId: id,
        slot,
        stateId: typeof packet.stateId === "number" ? packet.stateId : undefined,
        slotCount: layout.slots.length,
        inventoryStart: layout.inventoryStart,
        items: items.map((raw, i) => decodeItemStack(raw, registry, (slot ?? 0) + i)),
        cursor: "carriedItem" in packet ? decodeItemStack(packet.carriedItem, registry) : undefined,
      });
      break;
    }
  }
  const window = inventory.window;
  const evidence = reason
    ? { reason, windowId: id }
    : {
        ...(Number.isInteger(id) ? { windowId: id } : {}),
        instance: window?.instance,
        ...(["open_window", "open_horse_window"].includes(kind) ? { title: window?.title } : {}),
        ...(kind === "set_slot"
          ? {
              slot: packet.slot,
              item:
                id === 0
                  ? inventory.player.get(Number(packet.slot))
                  : window?.slots[Number(packet.slot)],
            }
          : {}),
        ...(kind === "window_items"
          ? { slots: id === 0 ? [...inventory.player] : window?.slots, cursor: inventory.cursor }
          : {}),
        ...(kind === "set_cursor_item" ? { cursor: inventory.cursor } : {}),
        ...(["trade_list", "craft_progress_bar", "set_player_inventory"].includes(kind)
          ? packet
          : {}),
      };
  store.record(kind, evidence);
}
