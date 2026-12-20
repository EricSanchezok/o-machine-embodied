import type { Bot } from "mineflayer";
import { extractComponentPlainText } from "../decode/text.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { decodeItemStack, type ItemRichInfo } from "../decode/items.js";
import { publicEvidence } from "../decode/evidence.js";
import type { ObservationStore } from "../record/store.js";

function scrubItemText(item: ItemRichInfo | null, store: ObservationStore): ItemRichInfo | null {
  if (!item || !store.redactor) return item;
  if (item.custom_name) item.custom_name = store.redactor.scrub(item.custom_name);
  if (item.lore) item.lore = item.lore.map((line) => store.redactor!.scrub(line));
  return item;
}

/** Track the logical player slots separately from each transient menu layout. */
export function applyInventoryPacket(
  bot: Bot,
  store: ObservationStore,
  kind: string,
  packet: Record<string, unknown>,
) {
  const inventory = store.inventory;
  const registry = getMinecraftRegistry(bot);
  const serverRegistries = store.getServerItemRegistries();
  const id = Number(packet.windowId);
  let reason: string | null = null;
  const decode = (raw: unknown, slot?: number) =>
    scrubItemText(decodeItemStack(raw, registry, slot, serverRegistries), store);

  switch (kind) {
    case "open_window":
    case "open_horse_window": {
      const title = extractComponentPlainText(packet.windowTitle);
      const invType =
        typeof packet.inventoryType === "number" ? packet.inventoryType : null;
      inventory.open(id, store.redactor?.scrub(title) ?? title, invType);
      break;
    }
    case "close_window":
      if (inventory.window?.id === id) inventory.close();
      else reason = "unmatched_window";
      break;
    case "set_player_inventory": {
      const index = Number(packet.slotId);
      const slot = index < 9 ? index + 36 : index === 40 ? 45 : index >= 36 ? 44 - index : index;
      if (index < 0 || index > 40) reason = "invalid_slot";
      else inventory.confirmPlayerSlot(slot, decode(packet.contents, slot));
      break;
    }
    case "set_cursor_item":
      inventory.cursor = decode(packet.contents);
      break;
    case "craft_progress_bar":
      if (inventory.window?.id === id) {
        inventory.window.properties[String(packet.property)] = Number(packet.value);
      } else {
        reason = "unmatched_window";
      }
      break;
    case "trade_list":
      if (inventory.window?.id === id && Array.isArray(packet.trades)) {
        inventory.window.trades = publicEvidence(packet.trades, store.redactor) as unknown[];
      } else {
        reason = "unmatched_window";
      }
      break;
    case "window_items":
    case "set_slot": {
      // Minecraft uses windowId = -1 for carried cursor item and windowId = -2 for direct player slot.
      if (kind === "set_slot" && id === -1) {
        inventory.cursor = decode(packet.item);
        break;
      }
      if (kind === "set_slot" && id === -2) {
        const rawSlot = Number(packet.slot);
        const mappedSlot =
          rawSlot >= 0 && rawSlot < 9
            ? rawSlot + 36
            : rawSlot === 40
              ? 45
              : rawSlot >= 36 && rawSlot <= 39
                ? 44 - rawSlot
                : rawSlot;
        if (mappedSlot >= 0 && mappedSlot <= 45) {
          inventory.confirmPlayerSlot(mappedSlot, decode(packet.item, mappedSlot));
        } else {
          reason = "invalid_slot";
        }
        break;
      }

      const layout = id === 0 ? bot.inventory : bot.currentWindow;
      if (!layout || layout.id !== id) {
        reason = "missing_layout";
        // Evict shadowed player slot(s) so Mineflayer's live inventory remains visible if packet order raced.
        if (id === 0) {
          inventory.invalidatePlayerSlot(kind === "set_slot" ? Number(packet.slot) : undefined);
        }
        break;
      }
      const slot = kind === "set_slot" ? Number(packet.slot) : undefined;
      const items = Array.isArray(packet.items) ? packet.items : [packet.item];
      // Java 1.21.4 `minecraft:smithing` (inventoryType=21) has 4 station slots + 36 player slots = 40,
      // while `prismarine-windows` still models 1.19's 3-slot layout (`slots.length=39, inventoryStart=3`).
      const isSmithing1214 =
        id !== 0 &&
        (inventory.window?.inventoryType === 21 ||
          (kind === "window_items" &&
            items.length === 40 &&
            layout.slots.length === 39 &&
            layout.inventoryStart === 3));
      const slotCount = isSmithing1214 ? 40 : layout.slots.length;
      const inventoryStart = isSmithing1214 ? 4 : layout.inventoryStart;
      reason = inventory.applySlots({
        windowId: id,
        slot,
        stateId: typeof packet.stateId === "number" ? packet.stateId : undefined,
        slotCount,
        inventoryStart,
        items: items.map((raw, i) => decode(raw, (slot ?? 0) + i)),
        cursor: "carriedItem" in packet ? decode(packet.carriedItem) : undefined,
      });
      if (reason && id === 0) {
        inventory.invalidatePlayerSlot(slot);
      }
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
                id === -1
                  ? inventory.cursor
                  : id === 0 || id === -2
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
