import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";

import { assemblePlanBatchesInWindow } from "../src/action/skills/logistics/crafting_window.js";
import { analyzeDigSafety } from "../src/action/skills/primitives/dig_safety.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { ObservationStore } from "../src/observation/record/store.js";
import {
  computeProgressDigest,
  filterTabuOptions,
  OptionHistory,
} from "../src/policy/cerebellum/option_history.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import {
  buildProjectedWorldView,
  projectPerceptionFrame,
} from "../src/projection/perception_frame.js";
import { installJava1214InventoryProtocolCompat } from "../src/shared/mineflayer_ext.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { createFakeBot } from "./fixtures/world.js";

describe("Java 1.21.4 full-window inventory protocol compatibility", () => {
  it("isolates stateId per windowId, preserves stateId=-1 probes, handles set_cursor_item, and mirrors set_player_inventory", () => {
    const client = new EventEmitter() as EventEmitter & {
      write: (name: string, params: Record<string, unknown>) => void;
    };
    const sentPackets: Array<{ name: string; params: Record<string, unknown> }> = [];
    client.write = (name, params) => {
      sentPackets.push({ name, params });
    };

    const inventoryWindow = {
      id: 0,
      inventoryStart: 9,
      inventoryEnd: 45,
      selectedItem: null as unknown,
      slots: new Array(46).fill(null),
      updateSlot(slot: number, item: unknown) {
        this.slots[slot] = item;
      },
    };
    const craftingWindow = {
      id: 6,
      inventoryStart: 10,
      inventoryEnd: 46,
      selectedItem: null as unknown,
      slots: new Array(46).fill(null),
      updateSlot(slot: number, item: unknown) {
        this.slots[slot] = item;
      },
    };

    const mockBot = {
      _client: client,
      inventory: inventoryWindow,
      currentWindow: null as typeof craftingWindow | null,
      registry: {
        items: {
          280: { name: "stick", stackSize: 64 },
          304: { name: "torch", stackSize: 64 },
        },
      },
    } as unknown as Bot;

    installJava1214InventoryProtocolCompat(mockBot);

    // 1. Window 0 reaches stateId=47; opening chest window 5 sets stateId=2; closing window 5
    //    must NOT clobber window 0's tracked stateId=47.
    client.emit("window_items", { windowId: 0, stateId: 47, items: [] });
    client.emit("window_items", { windowId: 5, stateId: 2, items: [] });
    client.emit("close_window", { windowId: 5 });

    client.write("window_click", { windowId: 0, stateId: 2, slot: 36, mouseButton: 0, mode: 0 });
    expect(sentPackets.at(-1)?.params.stateId).toBe(47);

    // 2. Explicit `_syncWindow` probe with stateId=-1 MUST pass untouched.
    client.write("window_click", { windowId: 0, stateId: -1, slot: -999, mouseButton: 2, mode: 5 });
    expect(sentPackets.at(-1)?.params.stateId).toBe(-1);

    // 3. Open crafting table window 6 (stateId=3); background set_slot on window 0 (stateId=48)
    //    must NOT clobber window 6's stateId=3.
    mockBot.currentWindow = craftingWindow as unknown as Bot["currentWindow"];
    client.emit("window_items", { windowId: 6, stateId: 3, items: [] });
    client.emit("set_slot", { windowId: 0, stateId: 48, slot: 36, item: { itemCount: 0 } });
    client.write("window_click", { windowId: 6, stateId: 48, slot: 10, mouseButton: 0, mode: 0 });
    expect(sentPackets.at(-1)?.params.stateId).toBe(3);

    // 4. `set_cursor_item` populates and clears active window cursor (no ghost cursor residue).
    client.emit("set_cursor_item", { contents: { itemId: 280, itemCount: 4 } });
    expect((craftingWindow.selectedItem as { name?: string; count?: number })?.name).toBe("stick");
    expect((craftingWindow.selectedItem as { count?: number })?.count).toBe(4);
    client.emit("set_cursor_item", { contents: { itemCount: 0 } });
    expect(craftingWindow.selectedItem).toBeNull();
    expect(inventoryWindow.selectedItem).toBeNull();

    // 5. `set_player_inventory` while container window 6 is open mirrors hotbar slot 0 -> slot 37.
    client.emit("set_player_inventory", { slotId: 0, contents: { itemId: 304, itemCount: 16 } });
    expect((craftingWindow.slots[37] as { name?: string; count?: number })?.name).toBe("torch");
    expect((craftingWindow.slots[37] as { count?: number })?.count).toBe(16);
  });

  it("awaits WAN set_cursor_item putback echoes between ingredients so delayed empty-cursor packets never wipe the next pickup", async () => {
    const client = new EventEmitter() as EventEmitter & {
      write: (name: string, params: Record<string, unknown>) => void;
    };
    client.write = () => {};

    type SlotItem = { type: number; count: number; name: string; stackSize: number; slot: number } | null;
    const slots: SlotItem[] = new Array(46).fill(null);
    slots[10] = { type: 35, count: 3, name: "cobblestone", stackSize: 64, slot: 10 };
    slots[11] = { type: 879, count: 11, name: "stick", stackSize: 64, slot: 11 };

    const win = {
      id: 6,
      type: "minecraft:crafting",
      inventoryStart: 10,
      inventoryEnd: 46,
      selectedItem: null as SlotItem,
      slots,
      updateSlot(slot: number, item: SlotItem) {
        this.slots[slot] = item;
      },
    };

    const mockBot = {
      _client: client,
      inventory: win,
      currentWindow: win,
      registry: {
        items: {
          35: { name: "cobblestone", stackSize: 64 },
          879: { name: "stick", stackSize: 64 },
          854: { name: "stone_shovel", stackSize: 1 },
        },
      },
      async clickWindow(slot: number, mouseButton: number, mode: number) {
        if (mode === 1 && slot === 0) {
          // Shift-click result slot -> consume 1 cobble + 2 sticks, output stone_shovel.
          win.slots[0] = null;
          win.slots[2] = null;
          win.slots[5] = null;
          win.slots[8] = null;
          win.slots[12] = { type: 854, count: 1, name: "stone_shovel", stackSize: 1, slot: 12 };
          setTimeout(() => client.emit("window_items", { windowId: 6, stateId: 9, items: [] }), 10);
          return;
        }
        if (mode === 0 && mouseButton === 0) {
          const cur = win.selectedItem;
          const target = win.slots[slot];
          win.slots[slot] = cur ? { ...cur, slot } : null;
          win.selectedItem = target ? { ...target, slot: -1 } : null;
          const echoed = win.selectedItem;
          // Simulate Paper 1.21.4 WAN 25ms delayed `set_cursor_item` echo!
          setTimeout(() => {
            client.emit("set_cursor_item", {
              contents: echoed
                ? { itemId: echoed.type, itemCount: echoed.count }
                : { itemCount: 0 },
            });
          }, 25);
        } else if (mode === 0 && mouseButton === 1 && win.selectedItem) {
          const cur = win.selectedItem;
          const existing = win.slots[slot];
          win.slots[slot] = existing
            ? { ...existing, count: existing.count + 1 }
            : { ...cur, count: 1, slot };
          win.selectedItem = cur.count > 1 ? { ...cur, count: cur.count - 1 } : null;
          if (win.slots[2]?.type === 35 && win.slots[5]?.type === 879 && win.slots[8]?.type === 879) {
            win.slots[0] = { type: 854, count: 1, name: "stone_shovel", stackSize: 1, slot: 0 };
          }
        }
      },
    } as unknown as Bot;

    installJava1214InventoryProtocolCompat(mockBot);

    const crafted = await assemblePlanBatchesInWindow(
      mockBot,
      win as unknown as Bot["inventory"],
      {
        resultId: 854,
        resultCount: 1,
        requiresTable: true,
        slotCandidates: [
          { slot: 2, acceptableIds: [35] },
          { slot: 5, acceptableIds: [879] },
          { slot: 8, acceptableIds: [879] },
        ],
      },
      1,
      3,
      () => false,
    );

    expect(crafted).toBe(1);
    expect(win.slots[10]?.count).toBe(2); // 3 - 1 cobblestone intact!
    expect(win.slots[11]?.count).toBe(9); // 11 - 2 sticks intact (never wiped to 0)!
    expect(win.slots[12]?.name).toBe("stone_shovel");
    expect(win.selectedItem).toBeNull();
  });
});

describe("Menu de-noising, gather focus, landmark hysteresis, and social emote cooldown", () => {
  function buildView(
    setup: (bot: ReturnType<typeof createFakeBot>, store: ObservationStore) => void,
    options: { socialEmoteCoolingDown?: boolean } = {},
  ) {
    const bot = createFakeBot({
      pos: new Vec3(0, 64, 0),
      invItems: [
        { name: "stone_pickaxe", type: 274, count: 1 },
        { name: "torch", type: 304, count: 16 },
        { name: "iron_sword", type: 267, count: 1 },
        { name: "spyglass", type: 772, count: 1 },
        { name: "cooked_beef", type: 364, count: 4 },
      ],
    });
    const store = new ObservationStore();
    setup(bot, store);
    const snap = readWorldSnapshot({
      sequence: 1,
      bot: bot as unknown as Bot,
      serverLabel: "test",
      store,
    });
    if (!snap.connected) throw new Error("expected connected snapshot");
    return buildProjectedWorldView(snap, null, undefined, undefined, options.socialEmoteCoolingDown);
  }

  it("suppresses ambient equip:torch / equip:stone_pickaxe oscillation while keeping explicit and combat equips", () => {
    const view = buildView(() => {});
    const gatherMenu = buildDecisionMenu(view, {
      directive_revision: 1,
      intent: "Mine iron ore until carrying 16 raw iron.",
      rules: [],
      params: { until: { inventory: { raw_iron: 16 } } },
    });
    expect(gatherMenu.actions.has("equip:torch")).toBe(false);
    expect(gatherMenu.actions.has("equip:stone_pickaxe")).toBe(false);
    expect(gatherMenu.actions.has("equip:cooked_beef")).toBe(false);
    // ADR 0028: High-utility held tools (spyglass, water_bucket, ender_pearl, etc.) stay available across modes.
    expect(gatherMenu.actions.has("equip:spyglass")).toBe(true);

    // Free roam still allows held-usable items (spyglass), never ambient torch/pickaxe spam.
    const roamMenu = buildDecisionMenu(view);
    expect(roamMenu.actions.has("equip:spyglass")).toBe(true);
    expect(roamMenu.actions.has("equip:torch")).toBe(false);

    // Explicit directive request restores equip:torch.
    const explicitMenu = buildDecisionMenu(view, {
      directive_revision: 2,
      intent: "Hold a torch",
      rules: [],
      params: { allowed: ["equip"] },
    });
    expect(explicitMenu.actions.has("equip:torch")).toBe(true);

    // Combat danger exposes defend:<id> directly (which auto-equips optimal weapons/shield)
    // and keeps ambient equip:* noise out of the combat menu unless explicitly allowed.
    const combatView = buildView((bot) => {
      (bot.entities as Record<number, unknown>)[99] = {
        id: 99,
        name: "zombie",
        type: "mob",
        uuid: "z99",
        position: new Vec3(3, 64, 0),
      };
    });
    const combatMenu = buildDecisionMenu(combatView, {
      directive_revision: 3,
      intent: "Mine iron ore",
      rules: [],
      params: { until: { inventory: { raw_iron: 16 } } },
    });
    expect(combatMenu.actions.has("defend:99")).toBe(true);
    expect(combatMenu.actions.has("equip:iron_sword")).toBe(false);
    expect(combatMenu.actions.has("equip:torch")).toBe(false);
  });

  it("focuses until.inventory gathering onto matching ore routes and caps ambient surface clutter", () => {
    // Case A: 12 iron_ore blocks + nearby animals + nearby player + terracotta/coarse_dirt -> compact menu!
    const viewWithOre = buildView((bot) => {
      for (let i = 0; i < 6; i++) {
        bot.__setBlock(2 + i, 64, 0, "iron_ore");
        bot.__setBlock(2 + i, 65, 0, "iron_ore");
        bot.__setBlock(2 + i, 63, 2, "terracotta");
        bot.__setBlock(2 + i, 63, 3, "coarse_dirt");
        (bot.entities as Record<number, unknown>)[200 + i] = {
          id: 200 + i,
          name: "sheep",
          type: "mob",
          uuid: `sheep-${i}`,
          position: new Vec3(5 + i, 64, 5),
        };
      }
      (bot.players as Record<string, unknown>)["Eric"] = {
        username: "Eric",
        uuid: "eric-uuid",
        entity: { id: 5, name: "player", position: new Vec3(6, 64, 0) },
      };
    });
    const oreMenu = buildDecisionMenu(viewWithOre, {
      directive_revision: 1,
      intent: "Gather 16 raw iron",
      rules: [],
      params: { until: { inventory: { raw_iron: 16 } } },
    });
    const mineKeys = [...oreMenu.actions.keys()].filter((k) => k.startsWith("mine"));
    const singleOreMineKeys = mineKeys.filter((k) => k.startsWith("mine:iron_ore:"));
    expect(mineKeys.some((k) => k.startsWith("mine_vein:iron_ore:"))).toBe(true);
    expect(singleOreMineKeys.length).toBeLessThanOrEqual(2);
    expect(mineKeys.some((k) => k.includes("terracotta") || k.includes("coarse_dirt"))).toBe(false);
    expect([...oreMenu.actions.keys()].some((k) => k.startsWith("approach:e"))).toBe(false);
    expect([...oreMenu.actions.keys()].some((k) => k.startsWith("give:Eric:"))).toBe(false);
    expect(oreMenu.options.length).toBeLessThanOrEqual(25);

    // Case B: no iron_ore visible yet -> ambient non-matching mine options stay tightly capped (<= 6).
    const viewNoOre = buildView((bot) => {
      for (let i = 0; i < 8; i++) {
        bot.__setBlock(2 + i, 63, 2, "terracotta");
        bot.__setBlock(2 + i, 63, 3, "coarse_dirt");
        bot.__setBlock(2 + i, 63, 4, "granite");
      }
    });
    const noOreMenu = buildDecisionMenu(viewNoOre, {
      directive_revision: 1,
      intent: "Gather 16 raw iron",
      rules: [],
      params: { until: { inventory: { raw_iron: 16 } } },
    });
    const ambientMineKeys = [...noOreMenu.actions.keys()].filter((k) => k.startsWith("mine:"));
    expect(ambientMineKeys.length).toBeLessThanOrEqual(6);
  });

  it("applies 3.5m center-based landmark hysteresis and 30s social emote cooldown", () => {
    const view = buildView(
      (bot, store) => {
        (bot.players as Record<string, unknown>)["Eric"] = {
          username: "Eric",
          uuid: "eric-uuid",
          entity: { id: 5, name: "player", position: new Vec3(2, 64, 0) },
        };
        store.worldRecord.setLandmark("mine_entrance", new Vec3(2, 64, 0), "poi");
        store.worldRecord.setLandmark("far_camp", new Vec3(25, 64, 20), "home");
      },
      { socialEmoteCoolingDown: true },
    );
    const menu = buildDecisionMenu(view);
    // 2.5m from center of (2,64,0) -> within 3.5m hysteresis, MUST NOT emit visit ping-pong!
    expect(menu.actions.has("visit:2,64,0")).toBe(false);
    // Far landmark stays available.
    expect(menu.actions.has("visit:25,64,20")).toBe(true);
    // Social emotes suppressed during cooldown unless explicitly allowed.
    expect(menu.actions.has("wave")).toBe(false);
    expect(menu.actions.has("nod")).toBe(false);

    const explicitWaveMenu = buildDecisionMenu(view, {
      directive_revision: 1,
      intent: "Wave at Eric",
      rules: [],
      params: { allowed: ["wave"] },
    });
    expect(explicitWaveMenu.actions.has("wave")).toBe(true);
  });
});

describe("Universal no-progress loop detector in OptionHistory", () => {
  it("tabus repeating ok:true zero-progress loops after 5 iterations and surfaces topics.stalled", () => {
    const bot = createFakeBot({
      pos: new Vec3(-627, 153, -1659),
      invItems: [{ name: "stone_pickaxe", type: 274, count: 1 }],
    });
    const store = new ObservationStore();
    const snap = readWorldSnapshot({
      sequence: 1,
      bot: bot as unknown as Bot,
      serverLabel: "test",
      store,
    });
    if (!snap.connected) throw new Error("expected connected snapshot");

    const history = new OptionHistory();
    const digest = computeProgressDigest(snap, null);
    history.observeProgress(digest);

    const t0 = 100_000;
    history.recordOutcome("visit:-627,153,-1659", true, "Reached destination.", 86, t0);
    history.recordOutcome("explore:S", true, "Explored.", 86, t0 + 1000);
    history.recordOutcome("visit:-627,153,-1659", true, "Reached destination.", 86, t0 + 2000);
    history.recordOutcome("explore:S", true, "Explored.", 86, t0 + 3000);
    expect(history.isTabu("visit:-627,153,-1659", t0 + 3500)).toBe(false);
    expect(history.getActiveStallNotice(86, t0 + 3500)).toBeUndefined();

    // 5th zero-progress repetition triggers 30s tabu on BOTH looping options + stalled notice.
    history.recordOutcome("visit:-627,153,-1659", true, "Reached destination.", 86, t0 + 4000);
    expect(history.isTabu("visit:-627,153,-1659", t0 + 4100)).toBe(true);
    expect(history.isTabu("explore:S", t0 + 4100)).toBe(true);
    const stallNotice = history.getActiveStallNotice(86, t0 + 4100);
    expect(stallNotice).toContain("without measurable progress");

    const filtered = filterTabuOptions(
      [
        { id: "visit:-627,153,-1659", label: "Visit", tags: ["movement"] },
        { id: "explore:S", label: "Explore S", tags: ["movement"] },
        { id: "hold_position", label: "Hold", tags: ["movement"] },
      ],
      history,
      t0 + 4100,
    );
    expect(filtered.map((o) => o.id)).toEqual(["hold_position"]);

    // Verify `topics.stalled` is projected into the frame when stallNotice is present.
    const frame = projectPerceptionFrame({
      assignment: { directive_revision: 86, intent: "Mine iron", rules: [], params: {} },
      controlRevision: 1,
      snapshot: snap,
      blueprintProgress: null,
      activeExecution: null,
      redactor: new SecretRedactor(),
      stallNotice,
    });
    expect(frame.projection?.topics?.stalled?.summary).toContain("without measurable progress");

    // Real progress immediately clears stall notice.
    history.observeProgress(digest + "|iron_ore:1");
    expect(history.getActiveStallNotice(86, t0 + 4200)).toBeUndefined();
  });

  it("never flags real progress or survival/hold_position actions as loops", () => {
    const history = new OptionHistory();
    const t0 = 200_000;
    for (let i = 0; i < 6; i++) {
      history.observeProgress(`0,75,0|-|cobblestone:${i}`);
      history.recordOutcome("mine:stone:1,64,1", true, "Removed stone.", 10, t0 + i * 1000);
      history.recordOutcome("hold_position", true, "Holding.", 10, t0 + i * 1000 + 500);
    }
    expect(history.isTabu("mine:stone:1,64,1", t0 + 7000)).toBe(false);
    expect(history.isTabu("hold_position", t0 + 7000)).toBe(false);
    expect(history.getActiveStallNotice(10, t0 + 7000)).toBeUndefined();
  });
});

describe("Physics-causal underfoot dig safety (`dig_safety.ts`)", () => {
  it("allows mining underfoot ore/blocks when solid safe floor or water sits within 0-damage drop (<= 3 blocks)", () => {
    const bot = createFakeBot({ pos: new Vec3(0, 64, 0) });
    // Standing at y=64 -> underfoot target is (0, 63, 0).
    bot.__setBlock(0, 63, 0, "iron_ore");
    bot.__setBlock(0, 62, 0, "stone");
    expect(analyzeDigSafety(bot as unknown as Bot, new Vec3(0, 63, 0))).toEqual({ safe: true });

    // 2 air blocks below target + solid stone at y=60 -> total drop 3 blocks (0 fall damage) -> SAFE.
    bot.__setBlock(0, 62, 0, "air");
    bot.__setBlock(0, 61, 0, "air");
    bot.__setBlock(0, 60, 0, "stone");
    expect(analyzeDigSafety(bot as unknown as Bot, new Vec3(0, 63, 0))).toEqual({ safe: true });

    // Water at y=59 (4 blocks below) cushions fall -> SAFE.
    bot.__setBlock(0, 60, 0, "air");
    bot.__setBlock(0, 59, 0, "water");
    expect(analyzeDigSafety(bot as unknown as Bot, new Vec3(0, 63, 0))).toEqual({ safe: true });
  });

  it("blocks underfoot mining on real hazards (lava, magma, deep 4+ drop, adjacent landing lava, or unloaded void)", () => {
    const bot = createFakeBot({ pos: new Vec3(0, 64, 0) });
    bot.__setBlock(0, 63, 0, "iron_ore");

    // Case 1: lava beneath.
    bot.__setBlock(0, 62, 0, "lava");
    expect(analyzeDigSafety(bot as unknown as Bot, new Vec3(0, 63, 0)).hazard).toBe(
      "underfoot_hazard",
    );

    // Case 2: magma_block 2 blocks below.
    bot.__setBlock(0, 62, 0, "air");
    bot.__setBlock(0, 61, 0, "magma_block");
    expect(analyzeDigSafety(bot as unknown as Bot, new Vec3(0, 63, 0)).hazard).toBe(
      "underfoot_hazard",
    );

    // Case 3: deep 4+ block drop into a cave.
    bot.__setBlock(0, 61, 0, "air");
    bot.__setBlock(0, 60, 0, "air");
    bot.__setBlock(0, 59, 0, "air");
    expect(analyzeDigSafety(bot as unknown as Bot, new Vec3(0, 63, 0)).hazard).toBe("underfoot_drop");

    // Case 4: solid landing floor 1 block below, but lava sits horizontally adjacent to the landing spot.
    bot.__setBlock(0, 62, 0, "stone");
    bot.__setBlock(1, 62, 0, "lava");
    expect(analyzeDigSafety(bot as unknown as Bot, new Vec3(0, 63, 0)).hazard).toBe(
      "underfoot_hazard",
    );

    // Case 5: unloaded chunk / void directly below (`blockAt` returns null).
    const origBlockAt = bot.blockAt.bind(bot);
    bot.blockAt = (pos: Vec3) => (pos.y < 63 ? null : origBlockAt(pos));
    expect(analyzeDigSafety(bot as unknown as Bot, new Vec3(0, 63, 0)).hazard).toBe("underfoot_void");
  });
});
