import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { expect, it } from "vitest";
import { assemblePlanBatchesInWindow } from "../src/action/skills/logistics/crafting_window.js";
import { installJava1214InventoryProtocolCompat } from "../src/shared/mineflayer_ext.js";

const load = createRequire(import.meta.url);

// Mineflayer unblocks a grid click on a result-slot update. Model the server's
// inventory separately so an older full window can arrive after that update.
it.each([
  ["1.21.4", "iron_ingot", "iron_block", 1],
  ["26.1", "gold_ingot", "gold_block", 8],
  ["26.1", "coal", "coal_block", "mixed"],
] as const)("waits for the carried stack on %s when crafting with %s", async (version, input, output, lagSlot) => {
  const registry = load("prismarine-registry")(version);
  const Item = load("prismarine-item")(registry);
  const windows = load("prismarine-windows")(registry);
  const makeWindow = () => windows.createWindow(3, "minecraft:crafting", "Workbench", 10);
  const table = makeWindow();
  const server = makeWindow();
  const source = registry.itemsByName[input].id;
  const resultId = registry.itemsByName[output].id;
  const client = new EventEmitter();
  const bot = Object.assign(new EventEmitter(), {
    version, registry, entity: {}, supportFeature: registry.supportFeature, _client: client,
    game: { gameMode: "survival" }, QUICK_BAR_START: 36, protocolVersion: registry.version.version,
  }) as unknown as Bot;
  const clicks: number[] = [];
  let stateId = 1;
  const snapshot = () => ({
    windowId: 3, stateId: stateId++, items: server.slots.map((item: unknown) => Item.toNotch(item)),
    carriedItem: Item.toNotch(server.selectedItem),
  });
  Object.assign(client, {
    write(name: string, click: { slot: number; mode: number; mouseButton: number }) {
      if (name !== "window_click") return;
      const { slot, mode } = click;
      clicks.push(slot);
      if (clicks.length > 35) throw new Error("Unexpected repeat");
      if (slot === 0 && mode === 1) {
        if (server.slots[0]) {
          for (let i = 0; i <= 9; i++) server.updateSlot(i, null);
          server.updateSlot(15, new Item(resultId, 1));
        }
      } else {
        server.acceptClick({ ...click, item: server.slots[slot] });
        const ready = server.slots.slice(1, 10).every((s: { type: number; count: number } | null) =>
          s?.type === source && s.count === 1);
        server.updateSlot(0, ready ? new Item(resultId, 1) : null);
      }
      const result = Item.toNotch(server.slots[0]);
      const data = snapshot();
      setTimeout(() => {
        const send = (index: number) => client.emit("set_slot", {
          windowId: 3, slot: index, stateId: stateId++, item: data.items[index],
        });
        if (lagSlot === "mixed" && slot !== 0) {
          // A pickup can be silent about the cursor. Later placements can emit
          // multiple previews, an input update and a trailing full correction.
          if (slot > 9) return send(slot);
          send(0);
          send(slot);
          send(0);
          if (slot >= 2) setTimeout(() => client.emit("window_items", data), 8);
          return;
        }
        if (slot >= 1 && slot <= 9) client.emit("set_slot", { windowId: 3, slot: 0, stateId: stateId++, item: result });
        if (slot !== lagSlot) client.emit("window_items", data);
        else setTimeout(() => client.emit("window_items", data), 8);
      }, 20);
    },
  });
  load("mineflayer/lib/plugins/inventory")(bot, { hideErrors: true });
  bot.currentWindow = table;
  installJava1214InventoryProtocolCompat(bot);
  server.updateSlot(14, new Item(source, 9));
  client.emit("window_items", snapshot());
  const batches = await assemblePlanBatchesInWindow(bot, table, {
    resultId, resultCount: 1, requiresTable: true,
    slotCandidates: Array.from({ length: 9 }, (_, i) => ({ slot: i + 1, acceptableIds: [source] })),
  }, 1, 3, () => false);
  expect(batches).toBe(1);
  expect(clicks).toEqual([14, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0]);
  expect(server.slots[15]).toMatchObject({ type: resultId, count: 1 });
  expect(table.selectedItem).toBeNull();
});

it("retains input evidence and does not repeat deposits after an unexplained loss", async () => {
  const registry = load("prismarine-registry")("26.1");
  const Item = load("prismarine-item")(registry);
  const table = load("prismarine-windows")(registry).createWindow(6, "minecraft:crafting", "Craft", 10);
  const source = registry.itemsByName.paper.id;
  table.updateSlot(11, new Item(source, 2));
  const clicks: number[] = [];
  const bot = {
    version: "26.1", registry, currentWindow: table, inventory: table,
    clickWindow: async (slot: number, mouseButton: number, mode: number) => {
      clicks.push(slot);
      table.acceptClick({ slot, mouseButton, mode, item: table.slots[slot] });
      if (slot === 2) table.updateSlot(1, null);
    },
  } as unknown as Bot;
  await expect(assemblePlanBatchesInWindow(bot, table, {
    resultId: registry.itemsByName.book.id, resultCount: 1, requiresTable: true,
    slotCandidates: [1, 2].map(slot => ({ slot, acceptableIds: [source] })),
  }, 1, 3, () => false)).rejects.toThrow(/slot 1 expected 1 × paper, saw empty.*cursor.*paper 2 → 1/);
  expect(clicks.filter(slot => slot === 11)).toHaveLength(1);
  expect(clicks).not.toContain(0);
});
