import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { BodyArbiter } from "../src/action/arbiter.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { recoverCorpse } from "../src/action/skills/logistics/recovery.js";
import { interactWithWorldTarget } from "../src/action/skills/logistics/interaction.js";
import { attachPacketIngest } from "../src/observation/ingest/packets.js";
import { summarizeOpenWindow } from "../src/observation/read/scans.js";
import { readInventory } from "../src/observation/read/inventory.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { WorldRecord } from "../src/observation/record/world_record.js";
import { installJava1214InventoryProtocolCompat } from "../src/shared/mineflayer_ext.js";
import { SecretRedactor } from "../src/shared/redaction.js";

const require = createRequire(import.meta.url);
const registry1214 = require("prismarine-registry")("1.21.4");

describe("Post-chest-close inventory sync, window arbiter preservation, explicit grave recovery & sneak-interact", () => {
  it.each(["1.21.4", "26.1"])(
    "shows the sent click in both grids but yields to corrections on %s",
    (version) => {
      const registry = require("prismarine-registry")(version);
      const serializer = require("minecraft-protocol").createSerializer({
        state: "play",
        version,
        isServer: false,
      });
      const client = Object.assign(new EventEmitter(), { state: "play", serializer });
      const window = { id: 11, inventoryStart: 18, inventoryEnd: 54, slots: Array(54).fill(null) };
      const bot = Object.assign(new EventEmitter(), {
        registry,
        version,
        _client: client,
        currentWindow: window,
        inventory: { id: 0, inventoryStart: 9, slots: Array(46).fill(null) },
      }) as unknown as Bot;
      const store = new ObservationStore();
      const detach = attachPacketIngest(bot, store, new SecretRedactor());
      const receive = (name: string, packet: object) =>
        client.emit("packet", { windowId: 11, ...packet }, { name, state: "play" });
      const ore = {
        itemId: registry.itemsByName.raw_iron.id,
        itemCount: 6,
        components: [],
        removeComponents: [],
      };
      const empty = { itemCount: 0 };
      const items = Array(54).fill(empty);
      items[2] = ore;
      receive("open_window", { inventoryType: 1, windowTitle: "Items" });
      receive("window_items", { items, stateId: 1 });
      window.slots[53] = { name: "raw_iron", count: 6, slot: 53, type: ore.itemId };
      window.slots[19] = { name: "raw_iron", count: 34, slot: 19, type: ore.itemId }; // never sent
      const send = (windowId: number) => {
        const clear = version === "26.1" ? null : empty;
        serializer.emit(
          "data",
          serializer.createPacketBuffer({
            name: "window_click",
            params: {
              windowId,
              stateId: 1,
              slot: 2,
              mouseButton: 0,
              mode: 1,
              changedSlots: [
                { location: 2, item: clear },
                { location: 53, item: ore },
              ],
              cursorItem: clear,
            },
          }),
        );
      };
      const read = () => readInventory(bot, store.inventory, undefined, "preview");
      send(10);
      expect(read().totals).toEqual({});
      send(11);
      expect(read()).toMatchObject({ totals: { raw_iron: 6 }, predictedSlots: [44] });
      expect(summarizeOpenWindow(bot, { store })).toMatchObject({ slots: [], predicted_slots: [2] });
      expect(readInventory(bot, store.inventory).totals).toEqual({});
      receive("set_slot", { slot: 53, item: empty, stateId: 2 });
      receive("set_slot", { slot: 2, item: ore, stateId: 2 });
      expect(read().totals).toEqual({});
      expect(summarizeOpenWindow(bot, { store })?.slots[0]?.item.name).toBe("raw_iron");
      send(11);
      receive("set_player_inventory", { slotId: 8, contents: empty });
      expect(read().totals).toEqual({});
      receive("open_window", { inventoryType: 1, windowTitle: "Next" });
      receive("window_items", { items, stateId: 0 });
      expect(read().totals).toEqual({});
      detach();
    },
  );
  it.each(["1.21.4", "26.1"])(
    "retains a newer window-zero change and the cursor on server close in %s",
    (version) => {
      const registry = require("prismarine-registry")(version);
      const client = Object.assign(new EventEmitter(), { write: vi.fn() });
      const slots = Array(46).fill(null);
      const currentWindow = {
        id: 4,
        inventoryStart: 9,
        inventoryEnd: 45,
        slots: Array(45).fill(null),
        selectedItem: null,
      };
      const inventory = {
        slots,
        inventoryStart: 9,
        selectedItem: null,
        updateSlot: (n: number, it: unknown) => {
          slots[n] = it;
        },
      };
      const bot = {
        registry,
        version,
        _client: client,
        currentWindow,
        inventory,
      } as unknown as Bot;
      client.on("close_window", () => {
        bot.currentWindow = null;
      });
      installJava1214InventoryProtocolCompat(bot);
      const helmet = {
        itemId: registry.itemsByName.iron_helmet.id,
        itemCount: 1,
        components: [],
        removeComponents: [],
      };
      client.emit("window_items", {
        windowId: 4,
        items: Array(45).fill({ itemCount: 0 }),
        carriedItem: helmet,
      });
      client.emit("set_slot", { windowId: 0, slot: 12, item: helmet });
      client.emit("close_window", { windowId: 4 });
      expect(bot.currentWindow).toBeNull();
      expect(slots[12]?.name).toBe("iron_helmet");
      expect(bot.inventory.selectedItem?.name).toBe("iron_helmet");
    },
  );
  it.each([
    [0, 38],
    [1, 45],
  ])("captures only the pages visible in hand %i at open time", (hand, slot) => {
    const client = new EventEmitter();
    const slots = Array(46).fill(null);
    const bot = Object.assign(new EventEmitter(), {
      _client: client,
      quickBarSlot: 2,
      registry: registry1214,
      inventory: Object.assign(new EventEmitter(), { slots }),
    }) as unknown as Bot;
    const store = new ObservationStore();
    const detach = attachPacketIngest(bot, store, new SecretRedactor());
    const show = () => client.emit("packet", { hand }, { name: "open_book", state: "play" });
    slots[slot] = {
      name: "written_book",
      components: [
        {
          type: "written_book_content",
          data: {
            pages: [
              { content: { type: "string", value: "A temporary page" } },
              { content: "hidden", filteredContent: "filtered" },
            ],
          },
        },
      ],
    };
    show();
    slots[slot] = null;
    show();
    const events = store.history.read(0).events.filter((e) => e.kind === "open_book");
    expect(events[0]?.data).toMatchObject({ slot, pages: ["A temporary page", "filtered"] });
    expect(events[1]?.data).toMatchObject({ slot, pages: [], missing: true });
    expect(JSON.stringify(events)).not.toContain("hidden");
    detach();
  });
  it.each(["1.21.4", "26.1"])(
    "keeps confirmed container transfers across server close on %s",
    (version) => {
      const client = new EventEmitter();
      const registry = require("prismarine-registry")(version);
      const slots = Array(46).fill(null);
      const bot = Object.assign(new EventEmitter(), {
        _client: client,
        registry,
        version,
        quickBarSlot: 0,
        inventory: Object.assign(new EventEmitter(), {
          id: 0,
          slots,
          inventoryStart: 9,
          items: () => slots.filter(Boolean),
        }),
        currentWindow: { id: 8, inventoryStart: 9, inventoryEnd: 45, slots: Array(45).fill(null) },
      }) as unknown as Bot;
      const store = new ObservationStore();
      attachPacketIngest(bot, store, new SecretRedactor());
      const receive = (name: string, packet: object) =>
        client.emit("packet", { windowId: 8, ...packet }, { name, state: "play" });
      receive("open_window", { inventoryType: 0, windowTitle: "Box" });
      const items = Array(45).fill({ itemCount: 0 });
      items[9] = {
        itemId: registry.itemsByName.iron_helmet.id,
        itemCount: 1,
        components: [],
        removeComponents: [],
      };
      receive("window_items", { items, stateId: 2 });
      expect(readInventory(bot, store.inventory).totals.iron_helmet).toBe(1);
      const old = bot.currentWindow;
      receive("close_window", {});
      bot.currentWindow = null;
      bot.emit("windowClose", old!);
      expect(readInventory(bot, store.inventory).totals.iron_helmet).toBe(1);
      receive("set_slot", { windowId: 0, stateId: 3, slot: 9, item: { itemCount: 0 } });
      expect(readInventory(bot, store.inventory).totals.iron_helmet).toBeUndefined();
    },
  );

  it("immediately reconciles withdrawn and deposited slots on windowClose even when Paper sends zero set_slot packets, while preserving untouched custom item metadata", () => {
    const client = new EventEmitter();
    const botEmitter = new EventEmitter();
    const invEmitter = new EventEmitter();
    const liveSlots: Array<Record<string, unknown> | null> = Array(46).fill(null);

    const bot = Object.assign(botEmitter, {
      _client: client,
      registry: registry1214,
      quickBarSlot: 0,
      currentWindow: null as unknown,
      inventory: Object.assign(invEmitter, {
        id: 0,
        inventoryStart: 9,
        slots: liveSlots,
        items: () => liveSlots.slice(9, 45).filter(Boolean),
      }),
    }) as unknown as Bot;

    const store = new ObservationStore();
    attachPacketIngest(bot, store, new SecretRedactor());

    // Pre-chest player inventory snapshot from server: slot 36 has custom-named diamond_sword,
    // slot 9 has cobblestone x32 (will be deposited), slot 10 is empty (will receive oak_planks x64).
    liveSlots[36] = { name: "diamond_sword", count: 1, slot: 36 };
    liveSlots[9] = { name: "cobblestone", count: 32, slot: 9 };
    store.inventory.player.set(36, {
      name: "diamond_sword",
      count: 1,
      slot: 36,
      custom_name: "Starlight Blade",
      is_custom: true,
    });
    store.inventory.player.set(9, { name: "cobblestone", count: 32, slot: 9 });
    store.inventory.player.set(10, null);

    // Simulate chest open -> predicted withdraw (slot 10 = oak_planks x64) + deposit (slot 9 = null)
    // -> Mineflayer closeWindow() runs copyInventory() into liveSlots and emits windowClose WITHOUT server set_slot.
    store.inventory.open(2, "Chest");
    liveSlots[10] = { name: "oak_planks", count: 64, slot: 10 };
    liveSlots[9] = null;
    botEmitter.emit("windowClose", { id: 2 });

    const after = readInventory(bot, store.inventory);
    expect(after.totals["oak_planks"]).toBe(64);
    expect(after.totals["cobblestone"]).toBeUndefined();
    // Untouched slot 36 retains its rich 1.21.4 custom_name metadata!
    expect(after.slots[36]?.custom_name).toBe("Starlight Blade");

    // Also verify direct 2x2 inventory updateSlot mutations reconcile without windowClose.
    liveSlots[11] = { name: "stick", count: 8, slot: 11 };
    store.inventory.player.set(11, null);
    invEmitter.emit("updateSlot", 11, null, liveSlots[11]);
    expect(readInventory(bot, store.inventory).totals["stick"]).toBe(8);
  });

  it("keeps open grave/server GUI windows alive when Brain runs act(action='window'), while closing orphaned windows for non-window actions", async () => {
    const closeWindow = vi.fn(() => {
      bot.currentWindow = null;
    });
    const bot = {
      entity: { position: new Vec3(0, 64, 0) },
      currentWindow: { id: 7, title: "Emily's Grave", slots: [] } as unknown,
      closeWindow,
      stopDigging: vi.fn(),
      deactivateItem: vi.fn(),
      clearControlStates: vi.fn(),
    } as unknown as Bot;

    const arbiter = new BodyArbiter();

    // Brain `window` and `window:<target>` must NOT close bot.currentWindow on begin().
    const seenWindow = await arbiter.runBrainAction(bot, "window", async () => bot.currentWindow);
    expect(seenWindow).not.toBeNull();
    expect(closeWindow).not.toHaveBeenCalled();

    const seenTargetedWindow = await arbiter.runBrainAction(
      bot,
      "window:iron_pickaxe",
      async () => bot.currentWindow,
    );
    expect(seenTargetedWindow).not.toBeNull();
    expect(closeWindow).not.toHaveBeenCalled();

    // Non-window Brain action (`mine`) DOES close the orphaned GUI window cleanly.
    await arbiter.runBrainAction(bot, "mine:stone", async () => "ok");
    expect(closeWindow).toHaveBeenCalledTimes(1);
    expect(bot.currentWindow).toBeNull();
  });

  it("recovers an explicit grave entity by entity_id even when store.lastDeath is absent and sweeps the opened grave GUI", async () => {
    const writes: Array<{ name: string; params: Record<string, unknown> }> = [];
    const graveWindow = {
      id: 9,
      title: "Emily's Grave",
      inventoryStart: 27,
      slots: [
        { name: "diamond_pickaxe", count: 1 },
        null,
        { name: "iron_chestplate", count: 1 },
        ...Array(60).fill(null),
      ],
    };
    const lootedItems: Array<{ name: string; count: number }> = [];
    const playerSlots: Array<{ name: string; count: number; slot: number } | null> =
      Array(46).fill(null);
    const closeWindow = vi.fn(() => {
      bot.currentWindow = null;
    });

    const graveEntity = {
      id: 263974,
      name: "armor_stand",
      isValid: true,
      position: new Vec3(1, 64, 0),
    };

    const bot = {
      username: "Emily",
      registry: registry1214,
      entity: {
        id: 1,
        position: new Vec3(0, 64, 0),
        yaw: 0,
        pitch: 0,
      },
      entities: { 263974: graveEntity },
      blockAt: (position: Vec3) => ({ name: "air", position, shapes: [], boundingBox: "empty" }),
      currentWindow: null as unknown,
      controlState: {},
      setControlState: vi.fn(),
      lookAt: vi.fn(async () => {}),
      look: vi.fn(async () => {}),
      closeWindow,
      clickWindow: vi.fn(async (slot: number) => {
        const item = graveWindow.slots[slot];
        if (item) {
          const invSlot = 9 + lootedItems.length;
          lootedItems.push(item);
          playerSlots[invSlot] = { ...item, slot: invSlot };
          graveWindow.slots[slot] = null;
        }
      }),
      inventory: {
        slots: playerSlots,
        items: () => lootedItems,
      },
      _client: {
        write: (name: string, params: Record<string, unknown>) => {
          writes.push({ name, params });
          if (name === "use_entity" && params.target === 263974 && params.sneaking === true) {
            bot.currentWindow = graveWindow;
          }
        },
      },
    } as unknown as Bot;

    const store = new ObservationStore();
    expect(store.lastDeath).toBeNull();

    const outcome = await recoverCorpse(bot, {
      store,
      entityId: 263974,
      isCancelled: () => false,
    });
    expect(outcome.ok).toBe(true);
    expect(writes.some((w) => w.name === "use_entity" && w.params.target === 263974 && w.params.sneaking === true)).toBe(true);
    expect(lootedItems.map((i) => i.name)).toEqual(["diamond_pickaxe", "iron_chestplate"]);
    expect(closeWindow).toHaveBeenCalledTimes(1);
  });

  it("holds sneak during act(action='interact', sneak=true) and guarantees sneak release even if activation throws", async () => {
    const controlEvents: Array<[string, boolean]> = [];
    const writes: Array<{ name: string; params: Record<string, unknown> }> = [];
    const bot = {
      entity: { id: 1, position: new Vec3(0, 64, 0) },
      entities: {
        42: { id: 42, name: "armor_stand", position: new Vec3(1, 64, 0) },
      },
      currentWindow: null,
      controlState: { sneak: false } as Record<string, boolean>,
      setControlState: vi.fn((k: string, v: boolean) => {
        controlEvents.push([k, v]);
        bot.controlState[k] = v;
      }),
      activateEntity: vi.fn(async () => {}),
      blockAt: (p: Vec3) => ({ name: "lever", position: p.floored(), boundingBox: "empty" }),
      inventory: { items: () => [] },
      _client: {
        write: (name: string, params: Record<string, unknown>) => {
          writes.push({ name, params });
          if (name === "block_place") {
            expect(bot.controlState.sneak).toBe(true);
            throw new Error("boom");
          }
        },
      },
    } as unknown as Bot;

    const res = await interactWithWorldTarget(bot, {
      entityId: 42,
      sneak: true,
      worldRecord: new WorldRecord(),
      unreachable: new UnreachableBlocks(),
      isCancelled: () => false,
    });
    expect(res.ok).toBe(true);
    expect(writes.some((w) => w.name === "use_entity" && w.params.target === 42 && w.params.sneaking === true)).toBe(true);
    expect(bot.controlState.sneak).toBe(false);

    // Block throw path must STILL release sneak in finally!
    await expect(
      interactWithWorldTarget(bot, {
        pos: { x: 1, y: 64, z: 0 },
        sneak: true,
        worldRecord: new WorldRecord(),
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      }),
    ).rejects.toThrow("boom");
    expect(bot.controlState.sneak).toBe(false);
    expect(controlEvents.at(-1)).toEqual(["sneak", false]);
  });
});
