import { EventEmitter } from "node:events";

import minecraftData from "minecraft-data";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { searchAllRecipes } from "../src/knowledge/recipes.js";
import { prepareStationHand } from "../src/action/skills/primitives/loadout.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { bindTerrain, withTerrainAction } from "../src/action/terrain.js";
import { TerrainJournal } from "../src/action/terrain_journal.js";
import { BlueprintBuilder } from "../src/action/skills/building/building.js";
import { executeBlueprintAdvance } from "../src/action/skills/building/builder_runner.js";
import { findScaffoldBaseColumn, isScaffoldColumnClear } from "../src/action/skills/building/scaffolding.js";
import { transferContainerItems } from "../src/action/skills/logistics/containers.js";
import { craftBatchPlan, craftRecipeBatches } from "../src/action/skills/logistics/crafting.js";
import { escapeSuffocation } from "../src/action/skills/mobility/entrapment.js";
import { placeBlockAtPositionDetailed } from "../src/action/skills/primitives/blocks.js";
import { isSuffocatingHeadBlock } from "../src/knowledge/mobility.js";
import { isScaffoldMaterial } from "../src/knowledge/placement.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView } from "../src/projection/perception_frame.js";
import { getBlockInteractionRange } from "../src/shared/mineflayer_ext.js";

const mcData = minecraftData("1.21.4");

interface MockItem {
  type: number;
  name: string;
  count: number;
  slot: number;
  metadata?: number;
  stackSize?: number;
}

function makeItem(name: string, count: number, slot: number): MockItem {
  const def = mcData.itemsByName[name];
  if (!def) throw new Error(`Unknown item ${name}`);
  return {
    type: def.id,
    name,
    count,
    slot,
    metadata: 0,
    stackSize: def.stackSize ?? 64,
  };
}

/**
 * Simulates a Paper 1.21.4 (`stateIdUsed=true`) inventory/crafting window where client
 * predictions update `window.slots` synchronously and Paper emits NO redundant `set_slot`
 * echoes on matching input clicks, while emitting `window_items` on Shift-Click slot 0.
 */
function createCraftingSimBot(
  initialInventory: Array<{ name: string; count: number }>,
  outputLimit = Infinity,
) {
  const emitter = new EventEmitter();
  const invSlots: Array<MockItem | null> = new Array(46).fill(null);
  let nextSlot = 9;
  for (const entry of initialInventory) {
    let left = entry.count;
    while (left > 0) {
      const take = Math.min(64, left);
      invSlots[nextSlot] = makeItem(entry.name, take, nextSlot);
      nextSlot++;
      left -= take;
    }
  }

  let clickCount = 0;
  let shiftClickOutputCount = 0;
  let injectCursorDesyncOnce = false;

  const inventory = Object.assign(new EventEmitter(), {
    slots: invSlots,
    selectedItem: null as MockItem | null,
    inventoryStart: 9,
    inventoryEnd: 45,
    items: () => invSlots.filter((s): s is MockItem => s !== null),
    emptySlotCount: () => invSlots.slice(9, 45).filter((s) => s === null).length,
  });

  // Compute live crafting output in slot 0 for acacia_planks (1 log -> 4) & acacia_stairs (6 planks -> 4) & stick (2 planks -> 4).
  const refreshCraftOutput = (win: {
    slots: Array<MockItem | null>;
    inventoryStart: number;
  }) => {
    const gridSize = win.inventoryStart === 10 ? 9 : 4;
    const grid = win.slots.slice(1, 1 + gridSize);
    const nonEmpty = grid
      .map((s, idx) => (s ? { idx, s } : null))
      .filter((x): x is { idx: number; s: MockItem } => x !== null);
    if (nonEmpty.length === 0) {
      win.slots[0] = null;
      return;
    }
    if (nonEmpty.length === 1 && nonEmpty[0]!.s.name === "acacia_log") {
      win.slots[0] = makeItem("acacia_planks", 4, 0);
      return;
    }
    // 3x3 stairs pattern: 6 acacia_planks in stairs L-shape (slots 1, 4,5, 7,8,9 or mirrored).
    if (
      gridSize === 9 &&
      nonEmpty.length === 6 &&
      nonEmpty.every((x) => x.s.name === "acacia_planks")
    ) {
      win.slots[0] = makeItem("acacia_stairs", 4, 0);
      return;
    }
    if (nonEmpty.length === 2 && nonEmpty.every((x) => x.s.name === "acacia_planks")) {
      win.slots[0] = makeItem("stick", 4, 0);
      return;
    }
    win.slots[0] = null;
  };

  const addItemToWindowInv = (
    win: { slots: Array<MockItem | null>; inventoryStart: number; inventoryEnd: number },
    name: string,
    count: number,
  ) => {
    let remaining = count;
    for (let i = win.inventoryStart; i < win.inventoryEnd && remaining > 0; i++) {
      const slot = win.slots[i];
      if (slot && slot.name === name && slot.count < 64) {
        const add = Math.min(remaining, 64 - slot.count);
        slot.count += add;
        remaining -= add;
      }
    }
    for (let i = win.inventoryStart; i < win.inventoryEnd && remaining > 0; i++) {
      if (!win.slots[i]) {
        const add = Math.min(remaining, 64);
        win.slots[i] = makeItem(name, add, i);
        remaining -= add;
      }
    }
  };

  const syncWindowBackToInventory = (win: {
    slots: Array<MockItem | null>;
    inventoryStart: number;
  }) => {
    if (win === inventory) return;
    for (let i = 0; i < 36; i++) {
      const item = win.slots[win.inventoryStart + i] ?? null;
      invSlots[9 + i] = item ? { ...item, slot: 9 + i } : null;
    }
  };

  const craftingTablePos = new Vec3(2, 64, 0);

  const bot: Record<string, unknown> = Object.assign(emitter, {
    username: "CraftBot",
    version: "1.21.4",
    game: { dimension: "overworld", minY: -64, height: 384 },
    entity: {
      id: 1,
      position: new Vec3(0.5, 64, 0.5),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      height: 1.8,
      isValid: true,
    },
    entities: {},
    players: {},
    inventory,
    currentWindow: null as null | (EventEmitter & {
      id: number;
      type: string;
      slots: Array<MockItem | null>;
      selectedItem: MockItem | null;
      inventoryStart: number;
      inventoryEnd: number;
      close: () => void;
    }),
    heldItem: null,
    registry: mcData,
    clearControlStates: vi.fn(),
    recipesFor: (itemId: number, _meta: unknown, _minCount: unknown, table: unknown) => {
      const logId = mcData.itemsByName["acacia_log"]!.id;
      const plankId = mcData.itemsByName["acacia_planks"]!.id;
      const stairId = mcData.itemsByName["acacia_stairs"]!.id;
      const countOf = (id: number) =>
        invSlots.reduce((s, it) => s + (it?.type === id ? it.count : 0), 0);
      if (itemId === plankId && countOf(logId) >= 1) {
        return [
          {
            result: { id: plankId, count: 4, metadata: null },
            ingredients: [{ id: logId, count: 1, metadata: null }],
            delta: [
              { id: logId, count: -1, metadata: null },
              { id: plankId, count: 4, metadata: null },
            ],
            requiresTable: false,
          },
        ];
      }
      if (itemId === stairId && table && countOf(plankId) >= 6) {
        const p = { id: plankId, count: 1, metadata: null };
        const e = { id: -1, count: 0, metadata: null };
        return [
          {
            result: { id: stairId, count: 4, metadata: null },
            inShape: [
              [p, e, e],
              [p, p, e],
              [p, p, p],
            ],
            ingredients: [],
            delta: [
              { id: plankId, count: -6, metadata: null },
              { id: stairId, count: 4, metadata: null },
            ],
            requiresTable: true,
          },
        ];
      }
      return [];
    },
    _client: Object.assign(new EventEmitter(), { write: vi.fn() }),
    blockAt: (p: Vec3) => {
      const cell = p.floored();
      if (cell.equals(craftingTablePos)) {
        return {
          name: "crafting_table",
          position: cell,
          boundingBox: "block",
          shapes: [[0, 0, 0, 1, 1, 1]],
          getProperties: () => ({}),
        };
      }
      return {
        name: cell.y < 64 ? "grass_block" : "air",
        position: cell,
        boundingBox: cell.y < 64 ? "block" : "empty",
        shapes: cell.y < 64 ? [[0, 0, 0, 1, 1, 1]] : [],
        getProperties: () => ({}),
      };
    },
    findBlock: (opts: { matching?: number | number[] | ((b: { name: string }) => boolean) }) => {
      const ctId = mcData.blocksByName["crafting_table"]!.id;
      const matches =
        typeof opts.matching === "function"
          ? opts.matching({ name: "crafting_table" })
          : Array.isArray(opts.matching)
            ? opts.matching.includes(ctId)
            : opts.matching === ctId;
      return matches
        ? {
            name: "crafting_table",
            position: craftingTablePos,
            boundingBox: "block",
            getProperties: () => ({}),
          }
        : null;
    },
    findBlocks: () => [],
    lookAt: vi.fn(async () => {}),
    openBlock: vi.fn(async () => {
      const slots: Array<MockItem | null> = new Array(46).fill(null);
      for (let i = 0; i < 36; i++) {
        const item = invSlots[9 + i];
        slots[10 + i] = item ? { ...item, slot: 10 + i } : null;
      }
      const win = Object.assign(new EventEmitter(), {
        id: 2,
        type: "minecraft:crafting",
        slots,
        selectedItem: null as MockItem | null,
        inventoryStart: 10,
        inventoryEnd: 46,
        close: () => {
          syncWindowBackToInventory(win);
          bot.currentWindow = null;
        },
      });
      bot.currentWindow = win;
      return win;
    }),
    activateBlock: vi.fn(async () => {
      const slots: Array<MockItem | null> = new Array(46).fill(null);
      for (let i = 0; i < 36; i++) {
        const item = invSlots[9 + i];
        slots[10 + i] = item ? { ...item, slot: 10 + i } : null;
      }
      const win = Object.assign(new EventEmitter(), {
        id: 2,
        type: "minecraft:crafting",
        slots,
        selectedItem: null as MockItem | null,
        inventoryStart: 10,
        inventoryEnd: 46,
        close: () => {
          syncWindowBackToInventory(win);
          bot.currentWindow = null;
        },
      });
      bot.currentWindow = win;
      setTimeout(() => emitter.emit("windowOpen", win), 1);
    }),
    closeWindow: (win: { close?: () => void }) => {
      win.close?.();
      bot.currentWindow = null;
    },
    clickWindow: vi.fn(async (slot: number, mouseButton: number, mode: number) => {
      clickCount++;
      const win = (bot.currentWindow ?? inventory) as {
        slots: Array<MockItem | null>;
        selectedItem: MockItem | null;
        inventoryStart: number;
        inventoryEnd: number;
      };
      // Optional simulated WAN cursor desync injected once on first deposit click:
      // Server returns the cursor stack back to inventory while client briefly holds a stale item.
      if (injectCursorDesyncOnce && win.selectedItem && slot >= 1 && slot < win.inventoryStart) {
        injectCursorDesyncOnce = false;
        addItemToWindowInv(win, win.selectedItem.name, win.selectedItem.count);
        syncWindowBackToInventory(win);
        win.selectedItem = makeItem("dirt", 1, -1);
        return;
      }

      if (mode === 1 && slot === 0) {
        // Shift-Click output slot: craft minCount across all non-empty grid slots in ONE packet!
        shiftClickOutputCount++;
        refreshCraftOutput(win);
        const out = win.slots[0];
        if (!out) return;
        const gridEnd = win.inventoryStart;
        let crafts = Infinity;
        for (let g = 1; g < gridEnd; g++) {
          const item = win.slots[g];
          if (item) crafts = Math.min(crafts, item.count);
        }
        if (!Number.isFinite(crafts) || crafts <= 0) return;
        for (let g = 1; g < gridEnd; g++) {
          const item = win.slots[g];
          if (!item) continue;
          item.count -= crafts;
          if (item.count <= 0) win.slots[g] = null;
        }
        win.slots[0] = null;
        addItemToWindowInv(win, out.name, Math.min(outputLimit, out.count * crafts));
        syncWindowBackToInventory(win);
        refreshCraftOutput(win);
        (bot._client as EventEmitter).emit("window_items", { windowId: 2 });
        return;
      }

      if (mode === 0 && mouseButton === 0) {
        // Left-click: pick up, place all, merge, or swap.
        const cur = win.slots[slot] ?? null;
        const sel = win.selectedItem;
        if (!sel) {
          win.selectedItem = cur ? { ...cur, slot: -1 } : null;
          win.slots[slot] = null;
        } else if (!cur) {
          win.slots[slot] = { ...sel, slot };
          win.selectedItem = null;
        } else if (cur.name === sel.name) {
          const space = 64 - cur.count;
          const move = Math.min(space, sel.count);
          cur.count += move;
          sel.count -= move;
          if (sel.count <= 0) win.selectedItem = null;
        } else {
          win.slots[slot] = { ...sel, slot };
          win.selectedItem = { ...cur, slot: -1 };
        }
      } else if (mode === 0 && mouseButton === 1) {
        // Right-click: split half on pickup (ceil), or place 1 when holding cursor.
        const cur = win.slots[slot] ?? null;
        const sel = win.selectedItem;
        if (!sel && cur) {
          const half = Math.ceil(cur.count / 2);
          win.selectedItem = { ...cur, count: half, slot: -1 };
          cur.count -= half;
          if (cur.count <= 0) win.slots[slot] = null;
        } else if (sel) {
          if (!cur) {
            win.slots[slot] = { ...sel, count: 1, slot };
            sel.count -= 1;
            if (sel.count <= 0) win.selectedItem = null;
          } else if (cur.name === sel.name && cur.count < 64) {
            cur.count += 1;
            sel.count -= 1;
            if (sel.count <= 0) win.selectedItem = null;
          }
        }
      }
      syncWindowBackToInventory(win);
      refreshCraftOutput(win);
    }),
  });

  return {
    bot: bot as unknown as Bot,
    getClickCount: () => clickCount,
    getShiftClickOutputCount: () => shiftClickOutputCount,
    triggerDesyncOnce: () => {
      injectCursorDesyncOnce = true;
    },
    countItem: (name: string) =>
      invSlots.reduce((sum, s) => sum + (s?.name === name ? s.count : 0), 0),
  };
}

describe("Fast stack-batch crafting, multi-item chest transfers, focused builder & bug closures", () => {
  it("distinguishes a carried station from a usable one in recipe search and execution", async () => {
    const sim = createCraftingSimBot([
      { name: "acacia_planks", count: 12 }, { name: "crafting_table", count: 1 },
    ]);
    sim.bot.findBlock = vi.fn(() => null);
    sim.bot.placeBlock = vi.fn();
    const ready = (nearby: boolean) => searchAllRecipes(sim.bot, [], {
      query: "acacia_stairs", craftableOnly: true, hasNearbyCraftingTable: nearby,
    }).totalMatched;
    expect(ready(false)).toBe(0);
    expect(ready(true)).toBeGreaterThan(0);
    const submitted = vi.fn();
    await expect(craftRecipeBatches(sim.bot, "acacia_stairs", 1, () => false, submitted))
      .rejects.toThrow(/reachable crafting_table/);
    expect(submitted).not.toHaveBeenCalled();
    expect(sim.bot.placeBlock).not.toHaveBeenCalled();
    expect(sim.countItem("crafting_table")).toBe(1);
    expect(sim.countItem("acacia_planks")).toBe(12);
  });

  it("checks recursive station prerequisites before converting logs", async () => {
    const sim = createCraftingSimBot([{ name: "acacia_log", count: 4 }]);
    sim.bot.findBlock = vi.fn(() => null);
    await expect(craftRecipeBatches(sim.bot, "acacia_stairs", 1, () => false, undefined, undefined,
      { recursive: true })).rejects.toThrow(/crafting_table/);
    expect(sim.countItem("acacia_log")).toBe(4);
    expect(sim.getClickCount()).toBe(0);
  });

  it("keeps evidence of an inventory batch completed before a station-dependent step", async () => {
    const sim = createCraftingSimBot([{ name: "acacia_log", count: 6 }]);
    sim.bot.findBlock = vi.fn(() => null);
    const result = await craftBatchPlan(sim.bot, { acacia_planks: 4, acacia_stairs: 4 },
      { isCancelled: () => false });
    expect(result.ok).toBe(false);
    expect(result.summary).toMatch(/Partially crafted.*crafting_table/);
    expect(result.data.steps_executed.length).toBeGreaterThan(0);
    expect(sim.countItem("acacia_stairs")).toBe(0);
    expect(sim.countItem("crafting_table")).toBe(0);
  });

  it("uses a safe hotbar slot for UI opens and refuses when every slot can place", () => {
    const slots = Array.from({ length: 46 }, (_, i) => makeItem("anvil", 1, i));
    let held = 36;
    const bot = {
      registry: mcData, inventory: { slots },
      get heldItem() { return slots[held]; },
      setQuickBarSlot(slot: number) { held = slot + 36; },
    } as unknown as Bot;
    expect(() => prepareStationHand(bot)).toThrow(/hotbar/);
    slots[39] = makeItem("stick", 1, 39);
    prepareStationHand(bot);
    expect(held).toBe(39);
    expect(slots[36]!.name).toBe("anvil");
  });

  it("does not credit missing batches or take output again when the grid empties", async () => {
    const sim = createCraftingSimBot([{ name: "acacia_log", count: 4 }], 4);
    const firstWrites: number[] = [];
    const submitted = () => {
      firstWrites.push(sim.getClickCount());
    };
    await expect(
      craftRecipeBatches(sim.bot, "acacia_planks", 4, () => false, submitted),
    ).rejects.toThrow(/output|account/i);
    expect(sim.getShiftClickOutputCount()).toBe(1);
    expect(firstWrites).toEqual([0]);
    expect(sim.countItem("acacia_planks")).toBe(4);
  });
  it("crafts 56 acacia_planks and 28 acacia_stairs via whole-stack Shift-Click in <1s with WAN cursor-desync recovery", async () => {
    const sim = createCraftingSimBot([{ name: "acacia_log", count: 32 }]);
    const started = Date.now();
    const res = await craftRecipeBatches(sim.bot, "acacia_planks", 14, () => false);
    const elapsedMs = Date.now() - started;

    expect(res.crafted).toBe(14);
    expect(sim.countItem("acacia_planks")).toBe(56); // 14 * 4 = 56 planks
    expect(sim.getShiftClickOutputCount()).toBe(1); // ONE Shift-Click batch!
    expect(elapsedMs).toBeLessThan(1_000);

    // Trigger a single WAN cursor desync during stairs assembly — must self-recover and succeed!
    sim.triggerDesyncOnce();
    const stairsStart = Date.now();
    const stairsRes = await craftRecipeBatches(sim.bot, "acacia_stairs", 7, () => false);
    expect(stairsRes.crafted).toBe(7);
    expect(sim.countItem("acacia_stairs")).toBe(28); // 7 crafts * 4 = 28 stairs (uses 42 planks)
    expect(sim.countItem("acacia_planks")).toBe(14);
    expect(Date.now() - stairsStart).toBeLessThan(2_500);
  });

  it("crafts multiple recipes in ONE craftBatchPlan call with automatic recursive prerequisites", async () => {
    const sim = createCraftingSimBot([{ name: "acacia_log", count: 32 }]);
    const res = await craftBatchPlan(
      sim.bot,
      { acacia_planks: 40, acacia_stairs: 12 },
      { isCancelled: () => false },
    );
    expect(res.ok).toBe(true);
    expect(sim.countItem("acacia_stairs")).toBeGreaterThanOrEqual(12);
    expect(sim.countItem("acacia_planks")).toBeGreaterThanOrEqual(22);
    expect(res.summary).toMatch(/acacia_planks/);
    expect(res.summary).toMatch(/acacia_stairs/);
  });

  it("stores and withdraws multiple items & >64 stacks in ONE chest open/close cycle", async () => {
    const chestPos = new Vec3(2, 64, 0);
    const chestStock: Record<string, number> = { acacia_log: 20, acacia_planks: 10 };
    const invStock: Record<string, number> = { acacia_log: 96, oak_log: 34 };
    let openCalls = 0;
    let closeCalls = 0;

    const rebuildItems = (stock: Record<string, number>) => {
      const list: MockItem[] = [];
      let slot = 0;
      for (const [name, qty] of Object.entries(stock)) {
        let left = qty;
        while (left > 0) {
          const c = Math.min(64, left);
          list.push(makeItem(name, c, slot++));
          left -= c;
        }
      }
      return list;
    };

    const bot: Record<string, unknown> = {
      username: "ChestBot",
      version: "1.21.4",
      entity: { position: new Vec3(0.5, 64, 0.5) },
      registry: mcData,
      currentWindow: null,
      inventory: {
        slots: new Array(46).fill(null),
        items: () => rebuildItems(invStock),
        emptySlotCount: () => 20,
      },
      blockAt: (p: Vec3) =>
        p.floored().equals(chestPos)
          ? { name: "chest", position: chestPos, boundingBox: "block", getProperties: () => ({}) }
          : { name: p.y < 64 ? "grass_block" : "air", position: p.floored(), boundingBox: p.y < 64 ? "block" : "empty", getProperties: () => ({}) },
      openContainer: vi.fn(async () => {
        openCalls++;
        const win = {
          id: 5,
          containerItems: () => rebuildItems(chestStock),
          slots: new Array(63).fill(null),
          deposit: async (type: number, _meta: unknown, count: number) => {
            const name = mcData.items[type]!.name;
            const take = Math.min(count, invStock[name] ?? 0);
            invStock[name] = (invStock[name] ?? 0) - take;
            chestStock[name] = (chestStock[name] ?? 0) + take;
          },
          withdraw: async (type: number, _meta: unknown, count: number) => {
            const name = mcData.items[type]!.name;
            const take = Math.min(count, chestStock[name] ?? 0);
            chestStock[name] = (chestStock[name] ?? 0) - take;
            invStock[name] = (invStock[name] ?? 0) + take;
          },
          close: () => {
            closeCalls++;
            bot.currentWindow = null;
          },
        };
        bot.currentWindow = win;
        return win;
      }),
    };

    const store = new ObservationStore();
    const storeRes = await transferContainerItems(bot as unknown as Bot, {
      mode: "store",
      pos: { x: 2, y: 64, z: 0 },
      items: { acacia_log: 96, oak_log: 34 },
      worldRecord: store.worldRecord,
      isCancelled: () => false,
    });
    expect(storeRes.ok).toBe(true);
    expect(openCalls).toBe(1);
    expect(closeCalls).toBe(1);
    expect(chestStock.acacia_log).toBe(116);
    expect(chestStock.oak_log).toBe(34);

    const takeRes = await transferContainerItems(bot as unknown as Bot, {
      mode: "take",
      pos: { x: 2, y: 64, z: 0 },
      items: { acacia_log: 80, acacia_planks: 15 },
      worldRecord: store.worldRecord,
      isCancelled: () => false,
    });
    expect(takeRes.ok).toBe(true);
    expect(openCalls).toBe(2);
    expect(closeCalls).toBe(2);
    expect(invStock.acacia_log).toBe(80);
    expect(invStock.acacia_planks).toBe(10);
    expect(takeRes.summary).toMatch(/short: acacia_planks×5/);
  });

  it("focuses active blueprint menus to <=15 options with build:advance while preserving non-blueprint fine-grained placement", () => {
    const store = new ObservationStore();
    const chestPos = new Vec3(-2, 64, 0);
    const furnacePos = new Vec3(-3, 64, 0);
    const doorPos = new Vec3(-2, 64, 2);
    store.worldRecord.recordContainerContents(chestPos, { cobblestone: 64 });

    const slots: Array<unknown> = new Array(46).fill(null);
    const inv = [
      makeItem("acacia_planks", 64, 36),
      makeItem("acacia_stairs", 64, 37),
      makeItem("iron_chestplate", 1, 38),
      makeItem("cooked_beef", 16, 39),
    ];
    for (const item of inv) slots[item.slot] = item;

    const bot = {
      username: "Emily",
      version: "1.21.4",
      game: { dimension: "overworld", minY: -64, height: 384 },
      time: { timeOfDay: 6000 },
      health: 20,
      food: 20,
      foodSaturation: 5,
      oxygenLevel: 20,
      isRaining: false,
      thunderState: 0,
      isSleeping: false,
      entity: {
        id: 1,
        position: new Vec3(0.5, 64, 0.5),
        velocity: new Vec3(0, 0, 0),
        yaw: 0,
        pitch: 0,
        height: 1.8,
        isValid: true,
      },
      entities: {},
      players: {},
      inventory: { slots, items: () => inv },
      heldItem: null,
      currentWindow: null,
      registry: mcData,
      recipesFor: () => [],
      blockAt: (p: Vec3) => {
        const cell = p.floored();
        if (cell.equals(chestPos)) return { name: "chest", position: cell, boundingBox: "block", shapes: [[0, 0, 0, 1, 1, 1]], getProperties: () => ({}) };
        if (cell.equals(furnacePos)) return { name: "furnace", position: cell, boundingBox: "block", shapes: [[0, 0, 0, 1, 1, 1]], getProperties: () => ({}) };
        if (cell.equals(doorPos)) return { name: "acacia_door", position: cell, boundingBox: "block", shapes: [[0, 0, 0, 1, 1, 1]], getProperties: () => ({ open: false }) };
        return {
          name: cell.y < 64 ? "grass_block" : "air",
          position: cell,
          boundingBox: cell.y < 64 ? "block" : "empty",
          shapes: cell.y < 64 ? [[0, 0, 0, 1, 1, 1]] : [],
          getProperties: () => ({}),
        };
      },
      findBlock: () => null,
      findBlocks: () => [],
    } as unknown as Bot;

    const builder = new BlueprintBuilder();
    builder.registerBlueprint(bot, {
      name: "temp_camp_roof_v1",
      originX: 1,
      originY: 64,
      originZ: -2,
      shapes: [
        { shape: "walls", from: [0, 0, 0], to: [6, 1, 6], block: "acacia_planks" },
        { shape: "pitched_roof", from: [0, 2, 0], to: [6, 4, 6], block: "acacia_stairs", gable_block: "acacia_planks" },
      ],
    });
    const progress = builder.evaluateProgress(bot, store)!;
    const snap = readWorldSnapshot({ sequence: 1, bot, serverLabel: "test", store });
    if (!snap.connected) throw new Error("expected connected");

    const activeMenu = buildDecisionMenu(buildProjectedWorldView(snap, progress), {
      directive_revision: 1,
      intent: "Build roof",
      rules: [],
      params: { build_revision: 1, until: { built: true } },
    });
    expect(activeMenu.actions.has("build:advance")).toBe(true);
    expect(activeMenu.options.length).toBeLessThanOrEqual(15);
    expect([...activeMenu.actions.keys()].some((k) => k.startsWith("explore:"))).toBe(false);
    expect([...activeMenu.actions.keys()].some((k) => k.startsWith("place:") || k.startsWith("row:"))).toBe(false);
    expect([...activeMenu.actions.keys()].some((k) => k.startsWith("inspect:"))).toBe(false);
    expect([...activeMenu.actions.keys()].some((k) => k.startsWith("equip:"))).toBe(false);

    // Outside active build_revision, fine-grained placement stays 100% available!
    const freeView = buildProjectedWorldView(snap, null);
    freeView.airSpaces = [
      { pos: new Vec3(1, 64, 0), ref: "b:1,64,0", distance_m: 1.0, supports: ["down"] },
      { pos: new Vec3(2, 64, 0), ref: "b:2,64,0", distance_m: 2.0, supports: ["down"] },
    ];
    const freeMenu = buildDecisionMenu(freeView, {
      directive_revision: 2,
      intent: "Place a single acacia_planks block precisely",
      rules: [],
      params: { allowed: ["place"], material: "acacia_planks" },
    });
    expect([...freeMenu.actions.keys()].some((k) => k.startsWith("place:acacia_planks:"))).toBe(true);
    expect(freeMenu.actions.has("build:advance")).toBe(false);
  });

  it("executeBlueprintAdvance rapid-places reachable blocks, auto-backs overhanging stairs with acacia_planks, and dismantles scaffolds top-down", async () => {
    const worldBlocks = new Map<string, { name: string; props: Record<string, unknown> }>();
    const keyOf = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
    // Base wall at x=2, y=64, z=0..2 (existing live wall)
    for (let z = 0; z <= 2; z++) {
      worldBlocks.set(`2,64,${z}`, { name: "acacia_planks", props: {} });
    }
    const inv: MockItem[] = [
      makeItem("acacia_stairs", 16, 36),
      makeItem("acacia_planks", 32, 37),
    ];
    const slots: Array<unknown> = new Array(46).fill(null);
    slots[36] = inv[0];
    slots[37] = inv[1];

    const bot = {
      username: "BuildBot",
      version: "1.21.4",
      health: 20,
      game: { dimension: "overworld", minY: -64, height: 384 },
      entity: {
        id: 1,
        position: new Vec3(0.5, 64, 1.5),
        onGround: true,
        velocity: new Vec3(0, 0, 0),
        yaw: 0,
        pitch: 0,
        height: 1.8,
        isValid: true,
      },
      entities: {},
      players: {},
      heldItem: inv[0],
      inventory: {
        slots,
        items: () => inv.filter((i) => i.count > 0),
      },
      registry: mcData,
      setControlState: vi.fn(),
      clearControlStates: vi.fn(),
      lookAt: vi.fn(async () => {}),
      look: vi.fn(async () => {}),
      equip: vi.fn(async (item: MockItem) => {
        (bot as { heldItem: MockItem }).heldItem = item;
      }),
      blockAt: (p: Vec3) => {
        const cell = p.floored();
        const saved = worldBlocks.get(keyOf(cell));
        const name = saved ? saved.name : cell.y < 64 ? "grass_block" : "air";
        const isAir = name === "air";
        return {
          name,
          position: cell,
          boundingBox: isAir ? "empty" : "block",
          shapes: isAir ? [] : [[0, 0, 0, 1, 1, 1]],
          getProperties: () => saved?.props ?? {},
        };
      },
      placeBlock: vi.fn(async (refBlock: { position: Vec3 }, faceVec: Vec3) => {
        const target = refBlock.position.plus(faceVec).floored();
        const held = (bot as { heldItem: MockItem | null }).heldItem;
        if (!held || held.count <= 0) throw new Error("No held item");
        held.count -= 1;
        const support = bot.blockAt(refBlock.position)!.name;
        observed(refBlock.position, support, support);
        worldBlocks.set(keyOf(target), { name: held.name, props: {} });
        observed(target, "air", held.name);
      }),
      _placeBlockWithOptions: vi.fn(async (refBlock: { position: Vec3 }, faceVec: Vec3) => {
        const target = refBlock.position.plus(faceVec).floored();
        const held = (bot as { heldItem: MockItem | null }).heldItem;
        if (!held || held.count <= 0) throw new Error("No held item");
        held.count -= 1;
        const support = bot.blockAt(refBlock.position)!.name;
        observed(refBlock.position, support, support);
        worldBlocks.set(keyOf(target), { name: held.name, props: { facing: "west", half: "bottom" } });
        observed(target, "air", held.name);
      }),
      dig: vi.fn(async (block: { position: Vec3 }) => {
        const old = bot.blockAt(block.position)!.name;
        worldBlocks.delete(keyOf(block.position));
        observed(block.position, old, "air");
      }),
      findBlocks: () => [],
      canDigBlock: () => true,
      digTime: () => 50,
    } as unknown as Bot;

    const store = new ObservationStore();
    const blueprints = new BlueprintBuilder();
    const journal = new TerrainJournal(
      bot,
      store,
      { grants: [], cells: {} },
      (submit) => submit(),
      () => {},
    );
    bindTerrain(bot, { journal, current: () => undefined, planned: () => false });
    let revision = 0;
    function observed(pos: Vec3, before: string, after: string) {
      journal.observe(pos, before, after);
      store.markBlockReplacement(pos, ++revision);
      const held = bot.heldItem;
      if (held && held.name === after)
        store.inventory.confirmPlayerSlot(held.slot, {
          name: held.name,
          count: held.count,
          is_custom: false,
        });
    }
    const advance = () =>
      withTerrainAction(bot, { role: "blueprint", cancelled: () => false }, () =>
        executeBlueprintAdvance(bot, {
          blueprints,
          store,
          unreachable: new UnreachableBlocks(),
          isCancelled: () => false,
        }),
      );
    // Includes 1 directly supported roof stair (2,65,1) AND 1 diagonal overhang stair (3,66,1) with no 6-neighbor!
    blueprints.registerBlueprint(bot, {
      name: "overhang_eave",
      originX: 2,
      originY: 65,
      originZ: 0,
      voxels: [
        { dx: 0, dy: 0, dz: 0, block: "acacia_stairs", properties: { facing: "west", half: "bottom" } },
        { dx: 0, dy: 0, dz: 1, block: "acacia_stairs", properties: { facing: "west", half: "bottom" } },
        { dx: 0, dy: 0, dz: 2, block: "acacia_stairs", properties: { facing: "west", half: "bottom" } },
        // Diagonal pitched-roof stair 1 block up & out — needs temporary acacia_planks backing at (3,65,1) or (2,66,1)!
        { dx: 1, dy: 1, dz: 1, block: "acacia_stairs", properties: { facing: "west", half: "bottom" } },
      ],
    });

    // Run 1: places the 3 supported stairs + auto-places 1 temporary acacia_planks backing + places the overhang stair!
    const run1 = await advance();
    expect(run1.ok).toBe(true);
    expect(worldBlocks.get("2,65,0")?.name).toBe("acacia_stairs");
    expect(worldBlocks.get("2,65,1")?.name).toBe("acacia_stairs");
    expect(worldBlocks.get("2,65,2")?.name).toBe("acacia_stairs");
    expect(worldBlocks.get("3,66,1")?.name).toBe("acacia_stairs");

    // Run 2 (if scaffold remains): dismantles tracked temporary scaffold backing so scaffoldCount becomes 0!
    if (blueprints.getScaffoldCells().size > 0) {
      const run2 = await advance();
      expect(run2.ok).toBe(true);
    }
    const finalProgress = blueprints.evaluateProgress(bot, store)!;
    expect(finalProgress.placed).toBe(4);
    expect(finalProgress.scaffoldCount).toBe(0);
    expect(finalProgress.complete).toBe(true);
    const retry = await advance();
    expect(retry).toMatchObject({ ok: true, data: { complete: true, ops_done: 0 } });
  });

  it("eliminates false suffocation in open doors/stairs, accepts all *_planks as scaffold, and surfaces structured place diagnostics", async () => {
    // 1. Unified isSuffocatingHeadBlock predicate
    expect(isSuffocatingHeadBlock("acacia_door", "block")).toBe(false);
    expect(isSuffocatingHeadBlock("acacia_stairs", "block")).toBe(false);
    expect(isSuffocatingHeadBlock("oak_slab", "block")).toBe(false);
    expect(isSuffocatingHeadBlock("oak_fence", "block")).toBe(false);
    expect(isSuffocatingHeadBlock("glass", "block")).toBe(false);
    expect(isSuffocatingHeadBlock("air", "empty")).toBe(false);
    expect(isSuffocatingHeadBlock("gravel", "block")).toBe(true);
    expect(isSuffocatingHeadBlock("stone", "block")).toBe(true);
    expect(isSuffocatingHeadBlock("cobweb", "empty")).toBe(true);

    // 2. Snapshot trapped.blocked is FALSE when standing in an open acacia_door or under acacia_stairs!
    const store = new ObservationStore();
    const doorBot = {
      username: "DoorBot",
      version: "1.21.4",
      game: { dimension: "overworld", minY: -64, height: 384 },
      time: { timeOfDay: 6000 },
      health: 20,
      food: 20,
      foodSaturation: 5,
      oxygenLevel: 20,
      isRaining: false,
      thunderState: 0,
      isSleeping: false,
      entity: {
        id: 1,
        position: new Vec3(0.5, 64, 0.5),
        velocity: new Vec3(0, 0, 0),
        yaw: 0,
        pitch: 0,
        height: 1.8,
        isValid: true,
      },
      entities: {},
      players: {},
      inventory: { slots: new Array(46).fill(null), items: () => [] },
      heldItem: null,
      currentWindow: null,
      registry: mcData,
      recipesFor: () => [],
      blockAt: (p: Vec3) => {
        const cell = p.floored();
        if (cell.x === 0 && cell.z === 0 && (cell.y === 64 || cell.y === 65)) {
          return { name: "acacia_door", position: cell, boundingBox: "block", shapes: [[0, 0, 0, 0.18, 1, 1]], getProperties: () => ({ open: true }) };
        }
        return { name: cell.y < 64 ? "grass_block" : "air", position: cell, boundingBox: cell.y < 64 ? "block" : "empty", shapes: [], getProperties: () => ({}) };
      },
      findBlock: () => null,
      findBlocks: () => [],
    } as unknown as Bot;

    const snap = readWorldSnapshot({ sequence: 1, bot: doorBot, serverLabel: "test", store });
    if (!snap.connected) throw new Error("expected connected");
    expect(snap.mobility.suffocating_or_trapped.blocked).toBe(false);
    const escNoop = await escapeSuffocation(doorBot, { isCancelled: () => false });
    expect(escNoop.ok).toBe(false);
    expect(escNoop.summary).toMatch(/not suffocating or entangled/i);

    // 3. All wood planks are valid scaffold materials.
    expect(isScaffoldMaterial("acacia_planks")).toBe(true);
    expect(isScaffoldMaterial("cherry_planks")).toBe(true);
    expect(isScaffoldMaterial("bamboo_planks")).toBe(true);
    expect(isScaffoldMaterial("dirt")).toBe(true);
    expect(isScaffoldMaterial("diamond_block")).toBe(false);

    // 4. placeBlockAtPositionDetailed returns exact structured codes (`no_support`, `out_of_reach`, `no_item`).
    const planks = makeItem("acacia_planks", 8, 36);
    const placeBot = {
      ...doorBot,
      inventory: { slots: Object.assign(new Array(46).fill(null), { 36: planks }), items: () => [planks] },
      blockAt: (p: Vec3) => ({
        name: p.y < 64 ? "grass_block" : "air",
        position: p.floored(),
        boundingBox: p.y < 64 ? "block" : "empty",
        shapes: p.y < 64 ? [[0, 0, 0, 1, 1, 1]] : [],
        getProperties: () => ({}),
      }),
    } as unknown as Bot;

    const noSupport = await placeBlockAtPositionDetailed(
      placeBot,
      new Vec3(1, 68, 0), // midair, zero 6-neighbors
      "acacia_planks",
      () => false,
    );
    expect(noSupport.ok).toBe(false);
    if (!noSupport.ok) expect(noSupport.code).toBe("no_support");

    const outOfReach = await placeBlockAtPositionDetailed(
      placeBot,
      new Vec3(10, 64, 0), // >4.5m away
      "acacia_planks",
      () => false,
    );
    expect(outOfReach.ok).toBe(false);
    if (!outOfReach.ok) expect(outOfReach.code).toBe("out_of_reach");

    const noItem = await placeBlockAtPositionDetailed(
      placeBot,
      new Vec3(2, 64, 0),
      "stone_bricks",
      () => false,
    );
    expect(noItem.ok).toBe(false);
    if (!noItem.ok) expect(noItem.code).toBe("no_item");
  });

  it("dynamically honors server block_interaction_range=12 and enforces unified overhead clearance in scaffolding", async () => {
    // 1. Default 4.5, Java 1.21.4 `player.block_interaction_range`, modifiers, and [2, 64] clamp.
    expect(getBlockInteractionRange({ entity: {} } as unknown as Bot)).toBe(4.5);
    expect(
      getBlockInteractionRange({
        entity: { attributes: { "player.block_interaction_range": { value: 12, modifiers: [] } } },
      } as unknown as Bot),
    ).toBe(12);
    expect(
      getBlockInteractionRange({
        entity: {
          attributes: {
            "minecraft:block_interaction_range": {
              value: 4.5,
              modifiers: [{ amount: 3.5, operation: 0 }, { amount: 0.5, operation: 1 }],
            },
          },
        },
      } as unknown as Bot),
    ).toBe(12);
    expect(
      getBlockInteractionRange({
        entity: { attributes: { "player.block_interaction_range": { value: 200, modifiers: [] } } },
      } as unknown as Bot),
    ).toBe(64);

    // 2. With block_interaction_range=12, bot places a block 10m away directly without out_of_reach!
    const worldBlocks = new Map<string, string>();
    const keyOf = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
    const planks = makeItem("acacia_planks", 16, 36);
    const reach12Bot = {
      username: "Emily",
      version: "1.21.4",
      health: 20,
      game: { dimension: "overworld", minY: -64, height: 384 },
      entity: {
        id: 1,
        position: new Vec3(0.5, 64, 0.5),
        velocity: new Vec3(0, 0, 0),
        yaw: 0,
        pitch: 0,
        height: 1.8,
        isValid: true,
        attributes: { "player.block_interaction_range": { value: 12, modifiers: [] } },
      },
      entities: {},
      players: {},
      heldItem: planks,
      inventory: {
        slots: Object.assign(new Array(46).fill(null), { 36: planks }),
        items: () => [planks],
      },
      registry: mcData,
      setControlState: vi.fn(),
      clearControlStates: vi.fn(),
      lookAt: vi.fn(async () => {}),
      look: vi.fn(async () => {}),
      equip: vi.fn(async () => {}),
      blockAt: (p: Vec3) => {
        const cell = p.floored();
        const saved = worldBlocks.get(keyOf(cell));
        const name = saved ?? (cell.y < 64 ? "grass_block" : "air");
        return {
          name,
          position: cell,
          boundingBox: name === "air" ? "empty" : "block",
          shapes: name === "air" ? [] : [[0, 0, 0, 1, 1, 1]],
          getProperties: () => ({}),
        };
      },
      placeBlock: vi.fn(async (refBlock: { position: Vec3 }, faceVec: Vec3) => {
        const target = refBlock.position.plus(faceVec).floored();
        worldBlocks.set(keyOf(target), "acacia_planks");
      }),
      findBlocks: () => [],
    } as unknown as Bot;

    const placedFar = await placeBlockAtPositionDetailed(
      reach12Bot,
      new Vec3(10, 64, 0), // 9.5m away — succeeds under reach=12!
      "acacia_planks",
      () => false,
    );
    expect(placedFar.ok).toBe(true);
    expect(worldBlocks.get("10,64,0")).toBe("acacia_planks");

    // 3. Unified overhead clearance: solid block at y=66 directly above (0,64,0) marks column blocked
    // and causes findScaffoldBaseColumn to pick an open-sky adjacent column instead!
    worldBlocks.set("0,66,0", "acacia_stairs");
    const footprint = new Set<string>();
    expect(isScaffoldColumnClear(reach12Bot, 0, 0, 65, 67, footprint)).toBe(false);
    const chosen = findScaffoldBaseColumn(reach12Bot, new Vec3(0, 68, 0), footprint, 67);
    expect(chosen).not.toBeNull();
    expect(chosen!.x !== 0 || chosen!.z !== 0).toBe(true);
  });
});
