import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { BodyArbiter } from "../src/action/arbiter.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { harvestFarmArea } from "../src/action/skills/life/farming.js";
import { transferContainerItems } from "../src/action/skills/logistics/containers.js";
import { craftRecipeBatches } from "../src/action/skills/logistics/crafting.js";
import { interactWithWorldTarget } from "../src/action/skills/logistics/interaction.js";
import { equipSpecificItem } from "../src/action/skills/logistics/inventory_ops.js";
import {
  CHAT_BUCKET_CAPACITY,
  getChatRateLimitTokens,
  sendChatMessage,
  trySendSidebandCommand,
} from "../src/action/skills/social/chat.js";
import { executeAtomicAction } from "../src/action/space.js";
import { ThoughtBubbleController } from "../src/interface/thought_bubble.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { ChatIngest } from "../src/observation/ingest/chat.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { WorldRecord } from "../src/observation/record/world_record.js";
import { dispatchMinecraftTool, type MinecraftToolHost } from "../src/policy/brain/tools.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView } from "../src/projection/perception_frame.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { createFakeBot } from "./fixtures/world.js";

function makeMineChessBot(options: {
  pos: Vec3;
  blockReach: number;
  blockNameAt: (x: number, y: number, z: number) => string;
}) {
  const registry = getMinecraftRegistry(null);
  const client = new EventEmitter() as EventEmitter & {
    write: ReturnType<typeof vi.fn>;
  };
  client.write = vi.fn();
  const swingSpy = vi.fn();
  const activateBlockSpy = vi.fn(async () => {});
  const activateItemSpy = vi.fn();
  const deactivateItemSpy = vi.fn();

  const emitter = new EventEmitter();
  const bot = Object.assign(emitter, {
    username: "Emily",
    version: "1.21.4",
    registry,
    _client: client,
    physics: { gravity: 0 },
    entity: {
      id: 1,
      position: options.pos.clone(),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      onGround: false,
      height: 1.8,
      attributes: {
        "player.block_interaction_range": { value: options.blockReach, modifiers: [] },
      },
    },
    health: 24,
    food: 20,
    foodSaturation: 5,
    inventory: {
      slots: new Array(46).fill(null),
      items: () => [],
    },
    entities: {},
    players: {},
    look: async (yaw: number, pitch: number) => {
      bot.entity.yaw = yaw;
      bot.entity.pitch = pitch;
    },
    swingArm: swingSpy,
    activateBlock: activateBlockSpy,
    activateItem: activateItemSpy,
    deactivateItem: deactivateItemSpy,
    setControlState: () => {},
    clearControlStates: () => {},
    blockAt: (p: Vec3) => {
      const x = Math.floor(p.x);
      const y = Math.floor(p.y);
      const z = Math.floor(p.z);
      const name = options.blockNameAt(x, y, z);
      const isEmpty = name === "air";
      return {
        name,
        type: registry.blocksByName[name]?.id ?? (isEmpty ? 0 : 1),
        boundingBox: isEmpty ? "empty" : "block",
        position: new Vec3(x, y, z),
        shapes: isEmpty ? [] : [[0, 0, 0, 1, 1, 1]],
        getProperties: () => ({}),
      };
    },
  });

  // Auto-fire a physicsTick every 10ms so waitOnePhysicsTick settles briskly in tests.
  const tickTimer = setInterval(() => emitter.emit("physicsTick"), 10);
  return {
    bot: bot as unknown as Bot,
    client,
    swingSpy,
    activateBlockSpy,
    activateItemSpy,
    dispose: () => clearInterval(tickTimer),
  };
}

describe("9-item regression suite: reach raycast, 3D flight, WAN craft, anti-spam, dialogue yield, sorters, trapdoors & equip", () => {
  it("#1: honors server player.block_interaction_range=12 so raycast_left emits block_dig in (4.5m, 12m] instead of air-only swing", async () => {
    const pawnPos = { x: -2353, y: 72, z: -2489 };
    const reach12 = makeMineChessBot({
      pos: new Vec3(-2354, 76, -2490),
      blockReach: 12,
      blockNameAt: (x, y, z) =>
        x === -2353 && z === -2489 && (y === 72 || y === 71)
          ? y === 72
            ? "player_head"
            : "coal_block"
          : y === 70
            ? "white_wool"
            : "air",
    });
    const reach45 = makeMineChessBot({
      pos: new Vec3(-2354, 76, -2490),
      blockReach: 4.5,
      blockNameAt: (x, y, z) =>
        x === -2353 && z === -2489 && (y === 72 || y === 71)
          ? y === 72
            ? "player_head"
            : "coal_block"
          : y === 70
            ? "white_wool"
            : "air",
    });

    try {
      // Distance is 5.54m: within 12m reach -> MUST send block_dig (LEFT_CLICK_BLOCK) + swingArm!
      const res12 = await interactWithWorldTarget(reach12.bot, {
        mode: "raycast_left",
        pos: pawnPos,
        worldRecord: new WorldRecord(),
        unreachable: new UnreachableBlocks(),
        store: new ObservationStore(),
        isCancelled: () => false,
      });
      expect(res12.ok).toBe(true);
      expect(res12.data?.block_reach_m).toBe(12);
      const digCalls12 = reach12.client.write.mock.calls.filter(([pkt]) => pkt === "block_dig");
      expect(digCalls12.length).toBe(2);
      expect(digCalls12[0]?.[1]).toMatchObject({
        status: 0,
        location: new Vec3(-2353, 72, -2489),
      });
      expect(reach12.swingSpy).toHaveBeenCalledTimes(1);

      // Same 5.54m target with vanilla 4.5m reach -> outside reach -> MUST send air-only swingArm!
      const res45 = await interactWithWorldTarget(reach45.bot, {
        mode: "raycast_left",
        pos: pawnPos,
        worldRecord: new WorldRecord(),
        unreachable: new UnreachableBlocks(),
        store: new ObservationStore(),
        isCancelled: () => false,
      });
      expect(res45.ok).toBe(true);
      expect(res45.data?.block_reach_m).toBe(4.5);
      const digCalls45 = reach45.client.write.mock.calls.filter(([pkt]) => pkt === "block_dig");
      expect(digCalls45.length).toBe(0);
      expect(reach45.swingSpy).toHaveBeenCalledTimes(1);
    } finally {
      reach12.dispose();
      reach45.dispose();
    }
  });

  it("#2: flies directly in 3D when store.serverFlying=true instead of rejecting mid-air targets with no solid floor", async () => {
    const sim = makeMineChessBot({
      pos: new Vec3(-2341, 76, -2483),
      blockReach: 12,
      blockNameAt: (_x, y) => (y <= 70 ? "white_wool" : "air"),
    });
    const store = new ObservationStore();
    store.serverFlying = true;

    try {
      const res = await executeAtomicAction(
        sim.bot,
        { action: "move_to", pos: { x: -2354, y: 76, z: -2490 } },
        {
          worldRecord: new WorldRecord(),
          unreachable: new UnreachableBlocks(),
          store,
          isCancelled: () => false,
        },
      );
      expect(res.ok).toBe(true);
      expect(res.data?.flying).toBe(true);
      expect(res.data?.arrived).toBe(true);
      expect(sim.bot.entity.position.distanceTo(new Vec3(-2354, 76, -2490))).toBeLessThanOrEqual(
        1.5,
      );
    } finally {
      sim.dispose();
    }
  });

  it("#3: crafts 53 bread cleanly using binary stack pre-splitting without 21-click rem loops", async () => {
    const registry = getMinecraftRegistry(null);
    const wheatDef = registry.itemsByName["wheat"]!;
    const breadDef = registry.itemsByName["bread"]!;
    const client = new EventEmitter();
    const invSlots: Array<{ type: number; name: string; count: number; stackSize: number; slot: number } | null> =
      new Array(46).fill(null);
    // Five full 64-stacks + one 33-stack of wheat (353 wheat, matching the exact session scenario!)
    const counts = [64, 64, 64, 64, 64, 33];
    counts.forEach((c, idx) => {
      invSlots[9 + idx] = {
        type: wheatDef.id,
        name: "wheat",
        count: c,
        stackSize: 64,
        slot: 9 + idx,
      };
    });

    const tableWindow = {
      id: 2,
      type: "minecraft:crafting",
      inventoryStart: 10,
      inventoryEnd: 46,
      selectedItem: null as { type: number; name: string; count: number; stackSize: number; slot: number } | null,
      slots: new Array(46).fill(null) as Array<{
        type: number;
        name: string;
        count: number;
        stackSize: number;
        slot: number;
      } | null>,
    };
    const syncPlayerToTable = () => {
      for (let i = 0; i < 36; i++) {
        const it = invSlots[9 + i];
        tableWindow.slots[10 + i] = it ? { ...it, slot: 10 + i } : null;
      }
    };
    const syncTableToPlayer = () => {
      for (let i = 0; i < 36; i++) {
        const it = tableWindow.slots[10 + i];
        invSlots[9 + i] = it ? { ...it, slot: 9 + i } : null;
      }
    };
    const recomputeOutput = () => {
      const s1 = tableWindow.slots[1];
      const s2 = tableWindow.slots[2];
      const s3 = tableWindow.slots[3];
      const othersEmpty = [4, 5, 6, 7, 8, 9].every((s) => !tableWindow.slots[s]);
      if (
        othersEmpty &&
        s1?.type === wheatDef.id &&
        s2?.type === wheatDef.id &&
        s3?.type === wheatDef.id
      ) {
        tableWindow.slots[0] = {
          type: breadDef.id,
          name: "bread",
          count: 1,
          stackSize: 64,
          slot: 0,
        };
      } else {
        tableWindow.slots[0] = null;
      }
    };

    const tableBlock = {
      name: "crafting_table",
      position: new Vec3(1, 64, 0),
      boundingBox: "block",
    };
    const breadRecipe = {
      result: { id: breadDef.id, count: 1 },
      inShape: [[{ id: wheatDef.id }, { id: wheatDef.id }, { id: wheatDef.id }]],
      requiresTable: true,
    };
    let rightClickDeposits = 0;
    const bot = {
      version: "1.21.4",
      registry,
      _client: client,
      recipesFor: (_id: number, _meta: unknown, _min: number, table: unknown) =>
        table ? [breadRecipe] : [],
      entity: { position: new Vec3(0.5, 64, 0.5) },
      currentWindow: null as typeof tableWindow | null,
      clearControlStates: () => {},
      inventory: {
        id: 0,
        inventoryStart: 9,
        inventoryEnd: 45,
        slots: invSlots,
        items: () => invSlots.filter(Boolean),
      },
      findBlock: () => tableBlock,
      findBlocks: () => [new Vec3(1, 64, 0)],
      blockAt: (p: Vec3) =>
        p.floored().equals(new Vec3(1, 64, 0))
          ? tableBlock
          : { name: "air", position: p.floored(), boundingBox: "empty" },
      openBlock: async () => {
        syncPlayerToTable();
        bot.currentWindow = tableWindow;
        setTimeout(() => client.emit("window_items", { windowId: tableWindow.id }), 5);
        return tableWindow;
      },
      closeWindow: () => {
        syncTableToPlayer();
        bot.currentWindow = null;
      },
      clickWindow: async (slot: number, button: number, mode: number) => {
        const w = bot.currentWindow!;
        if (slot === 0 && mode === 1 && w.slots[0]) {
          const batches = Math.min(
            w.slots[1]?.count ?? 0,
            w.slots[2]?.count ?? 0,
            w.slots[3]?.count ?? 0,
          );
          for (const g of [1, 2, 3]) {
            const it = w.slots[g]!;
            it.count -= batches;
            if (it.count <= 0) w.slots[g] = null;
          }
          let left = batches;
          for (let i = 10; i < 46 && left > 0; i++) {
            const cur = w.slots[i];
            if (cur && cur.type === breadDef.id && cur.count < 64) {
              const add = Math.min(left, 64 - cur.count);
              cur.count += add;
              left -= add;
            }
          }
          for (let i = 10; i < 46 && left > 0; i++) {
            if (!w.slots[i]) {
              const add = Math.min(left, 64);
              w.slots[i] = { type: breadDef.id, name: "bread", count: add, stackSize: 64, slot: i };
              left -= add;
            }
          }
          recomputeOutput();
          syncTableToPlayer();
          client.emit("window_items", { windowId: w.id });
          return;
        }
        const cur = w.slots[slot];
        if (button === 0 && mode === 0) {
          if (!w.selectedItem && cur) {
            w.selectedItem = { ...cur };
            w.slots[slot] = null;
          } else if (w.selectedItem && !cur) {
            w.slots[slot] = { ...w.selectedItem, slot };
            w.selectedItem = null;
          } else if (w.selectedItem && cur && cur.type === w.selectedItem.type) {
            const add = Math.min(w.selectedItem.count, cur.stackSize - cur.count);
            cur.count += add;
            w.selectedItem.count -= add;
            if (w.selectedItem.count <= 0) w.selectedItem = null;
          }
        } else if (button === 1 && mode === 0) {
          if (!w.selectedItem && cur) {
            const take = Math.ceil(cur.count / 2);
            w.selectedItem = { ...cur, count: take };
            cur.count -= take;
            if (cur.count <= 0) w.slots[slot] = null;
          } else if (w.selectedItem) {
            if (slot >= 1 && slot <= 9) rightClickDeposits++;
            if (!cur) {
              w.slots[slot] = { ...w.selectedItem, count: 1, slot };
              w.selectedItem.count -= 1;
              if (w.selectedItem.count <= 0) w.selectedItem = null;
            } else if (cur.type === w.selectedItem.type && cur.count < cur.stackSize) {
              cur.count += 1;
              w.selectedItem.count -= 1;
              if (w.selectedItem.count <= 0) w.selectedItem = null;
            }
          }
        }
        recomputeOutput();
        syncTableToPlayer();
        // Simulate real Paper 1.21.4 WAN packet order: container `set_slot` arrives FIRST (+12ms),
        // followed by authoritative `set_cursor_item` (+25ms) which overwrites `selectedItem`!
        const echoedCursor = w.selectedItem ? { ...w.selectedItem } : null;
        setTimeout(() => {
          client.emit("set_slot", { windowId: w.id, slot });
        }, 12);
        setTimeout(() => {
          w.selectedItem = echoedCursor;
          client.emit("set_cursor_item", {
            contents: echoedCursor
              ? { itemId: echoedCursor.type, itemCount: echoedCursor.count }
              : { itemCount: 0 },
          });
        }, 25);
      },
    } as unknown as Bot;

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    try {
      const res = await craftRecipeBatches(bot, "bread", 53, () => false);
      expect(res.crafted).toBe(53);
      const breadTotal = invSlots.reduce((s, it) => s + (it?.name === "bread" ? it.count : 0), 0);
      expect(breadTotal).toBe(53);
      const wheatLeft = invSlots.reduce(
        (s, it) => s + (it?.type === wheatDef.id ? it.count : 0),
        0,
      );
      expect(wheatLeft).toBe(counts.reduce((s, n) => s + n, 0) - 53 * 3);
      expect(tableWindow.selectedItem).toBeNull();
      // Binary pre-split keeps per-slot 1-by-1 right-clicks tiny instead of 21x3 = 63!
      expect(rightClickDeposits).toBeLessThanOrEqual(20);
      // Zero WAN cursor-echo race retries when `set_slot` precedes `set_cursor_item(empty)`!
      expect(warnings.filter((w) => w.includes("craft deposit retry"))).toEqual([]);
    } finally {
      console.warn = origWarn;
    }
  });

  it("#4: shared per-bot token bucket throttles sideband /om-bubble cleanly when chat/command budget is low", () => {
    const sent: string[] = [];
    const bot = {
      entity: { position: new Vec3(0, 64, 0) },
      chat: (m: string) => sent.push(m),
    } as unknown as Bot;
    const store = {
      getAvailableCommands: () => ({ commands: ["om-bubble set <stage> <text>"], totalCount: 1 }),
    } as unknown as ObservationStore;

    let clock = 50_000;
    // Drain 3 tokens via sideband at minimum 350ms gap -> tokens drop below SIDEBAND_MIN_TOKENS=4.
    expect(trySendSidebandCommand(bot, "/om-bubble set thinking a", { nowMs: clock })).toBe(true);
    clock += 350;
    expect(trySendSidebandCommand(bot, "/om-bubble set thinking b", { nowMs: clock })).toBe(true);
    clock += 350;
    expect(trySendSidebandCommand(bot, "/om-bubble set thinking c", { nowMs: clock })).toBe(true);
    clock += 350;
    // Next non-clear sideband MUST defer rather than consuming the reserved chat/command headroom!
    expect(trySendSidebandCommand(bot, "/om-bubble set thinking d", { nowMs: clock })).toBe(false);
    expect(getChatRateLimitTokens(bot, clock)).toBeGreaterThanOrEqual(3);

    // Meanwhile ThoughtBubbleController stays non-throwing and defers cleanly under low budget.
    const ctrl = new ThoughtBubbleController({
      getBot: () => bot,
      getStore: () => store,
      isAuthInProgress: () => false,
      nowMs: () => clock,
      minEmitIntervalMs: 300,
      keepaliveMs: 0,
      thinkingRotateMs: 0,
    });
    ctrl.onBrainActivity({ phase: "thinking", turn_id: 9, timestamp_ms: clock });
    expect(sent).toHaveLength(3);
    ctrl.reset();

    // High-priority chat still succeeds immediately using the reserved headroom.
    sendChatMessage(bot, "hello");
    expect(sent.at(-1)).toBe("hello");
    expect(CHAT_BUCKET_CAPACITY).toBe(6);
  });

  it("#5: keeps recently conversing players relevant (>24m + STT typos) and yields synchronous act(farm) cleanly on new dialogue", async () => {
    const store = new ObservationStore();
    const bot = createFakeBot();
    (bot as unknown as { players: Record<string, unknown> }).players = {
      Emily: { username: "Emily", entity: { id: 1, position: new Vec3(0, 76, 0) } },
      Eric: { username: "Eric", entity: { id: 2, position: new Vec3(0, 70, 5) } },
      IceCream: { username: "IceCream", entity: { id: 3, position: new Vec3(10, 70, 5) } },
    };
    const ingest = new ChatIngest(store, new SecretRedactor(), {
      getActivePartner: () => null,
    });

    // Eric chats nearby -> becomes a recently relevant speaker.
    ingest.handleIncomingPlayerChat(bot, "Eric", "你在上面等着我", "chat");
    expect(store.dialogue.latestRelevantSeq).toBe(1);

    // Eric drops 35m down into the Trial Chamber and voice STT writes "艾薇儿" instead of "Emily".
    (bot.players["Eric"]!.entity as { position: Vec3 }).position = new Vec3(0, 35, 5);
    ingest.handleIncomingPlayerChat(bot, "Eric", "艾薇儿，宝箱在哪？", "chat");
    expect(store.dialogue.latestRelevantSeq).toBe(2);

    // Synchronous harvestFarmArea yields cleanly between crops when new dialogue arrives.
    const cropMap = new Map<string, string>([
      ["1,64,0", "wheat"],
      ["2,64,0", "wheat"],
      ["3,64,0", "wheat"],
    ]);
    let dugCount = 0;
    const farmBot = {
      username: "Emily",
      version: "1.21.4",
      registry: getMinecraftRegistry(null),
      entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0 },
      inventory: { slots: new Array(46).fill(null), items: () => [] },
      entities: {},
      look: async () => {},
      dig: async (blk: { position: Vec3 }) => {
        dugCount++;
        cropMap.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, "air");
      },
      blockAt: (p: Vec3) => {
        const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
        if (Math.floor(p.y) === 63) {
          return {
            name: "farmland",
            position: p.floored(),
            boundingBox: "block",
            shapes: [[0, 0, 0, 1, 0.9375, 1]],
            getProperties: () => ({ moisture: 7 }),
          };
        }
        const name = cropMap.get(key) ?? "air";
        return {
          name,
          position: p.floored(),
          boundingBox: "empty",
          shapes: [],
          getProperties: () => (name === "wheat" ? { age: 7 } : {}),
        };
      },
    } as unknown as Bot;

    const yieldRes = await harvestFarmArea(farmBot, {
      target: "wheat",
      replant: false,
      unreachable: new UnreachableBlocks(),
      isCancelled: () => false,
      shouldYieldForDialogue: () => dugCount >= 1,
    });
    expect(yieldRes.ok).toBe(true);
    expect(yieldRes.data?.yielded_for_dialogue).toBe(true);
    expect(yieldRes.data?.harvested_total).toBe(1);
    expect(dugCount).toBe(1);
  });

  it("#6: a hopper minecart plus a player slot packet cannot prove a delivery", async () => {
    const registry = getMinecraftRegistry(null);
    const breadDef = registry.itemsByName["bread"]!;
    const client = new EventEmitter();
    const chestPos = new Vec3(2, 64, 0);
    const invSlots: Array<{ type: number; name: string; count: number; stackSize: number; slot: number } | null> =
      new Array(46).fill(null);
    invSlots[9] = { type: breadDef.id, name: "bread", count: 32, stackSize: 64, slot: 9 };

    const openWindow = {
      id: 4,
      title: "Chest",
      inventoryStart: 27,
      inventoryEnd: 63,
      selectedItem: null,
      slots: new Array(63).fill(null) as Array<{
        type: number;
        name: string;
        count: number;
        stackSize: number;
        slot: number;
      } | null>,
      containerItems: () => [],
    };
    openWindow.slots[27] = { type: breadDef.id, name: "bread", count: 32, stackSize: 64, slot: 27 };

    const bot = {
      version: "1.21.4",
      registry,
      _client: client,
      recipesFor: () => [],
      entity: { position: new Vec3(0.5, 64, 0.5) },
      currentWindow: null as typeof openWindow | null,
      inventory: {
        id: 0,
        slots: invSlots,
        items: () => invSlots.filter(Boolean),
      },
      entities: {
        // Hopper minecart directly beneath the input chest!
        99: { id: 99, name: "hopper_minecart", position: new Vec3(2.5, 63.1, 0.5) },
      },
      blockAt: (p: Vec3) => {
        const f = p.floored();
        if (f.equals(chestPos)) {
          return {
            name: "chest",
            position: chestPos,
            boundingBox: "block",
            getProperties: () => ({ type: "single", facing: "north" }),
          };
        }
        return { name: f.y < 64 ? "stone" : "air", position: f, boundingBox: f.y < 64 ? "block" : "empty", getProperties: () => ({}) };
      },
      openContainer: async () => {
        bot.currentWindow = openWindow;
        return openWindow;
      },
      closeWindow: () => {
        bot.currentWindow = null;
      },
      clickWindow: async (slot: number) => {
        if (slot === 27) {
          // Simulate instant auto-sorter drain: inventory loses 32, chest stays 0, server sends set_slot!
          openWindow.slots[27] = null;
          invSlots[9] = null;
          setTimeout(() => client.emit("set_slot", { windowId: openWindow.id, slot: 27 }), 10);
        }
      },
    } as unknown as Bot;

    const res = await transferContainerItems(bot, {
      mode: "store",
      pos: { x: 2, y: 64, z: 0 },
      target: "bread",
      count: 32,
      worldRecord: new WorldRecord(),
      unreachable: new UnreachableBlocks(),
      store: new ObservationStore(),
      isCancelled: () => false,
    });
    expect(res.ok).toBe(false);
    expect(res.data).toMatchObject({
      unconfirmed: true,
      possible_drain: true,
      inventory_change: -32,
      container_change: 0,
    });
  });

  it("#7: suppresses unsolicited spruce_trapdoor toggles from Cerebellum menu unless explicitly targeted", () => {
    const bot = createFakeBot();
    const store = new ObservationStore();
    const trapPos = new Vec3(2, 64, 0);
    (bot as unknown as { blockAt: (p: Vec3) => unknown }).blockAt = (p: Vec3) => {
      const f = p.floored();
      if (f.equals(trapPos)) {
        return {
          name: "spruce_trapdoor",
          position: trapPos,
          boundingBox: "block",
          shapes: [[0, 0, 0, 1, 0.1875, 1]],
          getProperties: () => ({ open: false, half: "bottom", facing: "north" }),
        };
      }
      return {
        name: f.y < 64 ? "spruce_planks" : "air",
        position: f,
        boundingBox: f.y < 64 ? "block" : "empty",
        shapes: f.y < 64 ? [[0, 0, 0, 1, 1, 1]] : [],
        getProperties: () => ({}),
      };
    };

    const snap = readWorldSnapshot({
      sequence: 1,
      bot: bot as unknown as Bot,
      serverLabel: "smp",
      store,
    });
    if (!snap.connected) throw new Error("expected connected snapshot");
    const assignment = {
      directive_revision: 1,
      intent: "Follow Eric downstairs",
      rules: [],
      params: { partner: "Eric" },
    };
    const view = buildProjectedWorldView(snap, null);
    const menu = buildDecisionMenu(view, assignment);
    expect(menu.options.some((o) => o.id.includes("spruce_trapdoor"))).toBe(false);
  });

  it("#9: accepts numeric string slot='36' in equipSpecificItem and Brain act(equip)", async () => {
    const registry = getMinecraftRegistry(null);
    const tagDef = registry.itemsByName["name_tag"]!;
    const tagItem = { type: tagDef.id, name: "name_tag", count: 1, slot: 36, stackSize: 64 };
    const equipped: Array<{ item: unknown; dest: string }> = [];
    const bot = {
      username: "Emily",
      version: "1.21.4",
      registry,
      entity: { position: new Vec3(0, 64, 0) },
      health: 20,
      inventory: {
        slots: (() => {
          const s = new Array(46).fill(null);
          s[36] = tagItem;
          return s;
        })(),
        items: () => [tagItem],
      },
      quickBarSlot: 1,
      heldItem: null,
      equip: async (item: unknown, dest: string) => {
        equipped.push({ item, dest });
        Object.assign(bot, { quickBarSlot: 0, heldItem: item });
      },
    } as unknown as Bot;

    const directRes = await equipSpecificItem(bot, {
      slot: "36",
      isCancelled: () => false,
    });
    expect(directRes.ok).toBe(true);
    expect(directRes.data).toMatchObject({ item: "name_tag", slot: "hand", source_slot: 36 });
    expect(equipped).toHaveLength(1);
    expect(bot.heldItem).toBe(tagItem);
    Object.assign(bot, { quickBarSlot: 1, heldItem: null });

    const store = new ObservationStore();
    const host = {
      project: {
        summary: () => ({}),
        recentHandoffs: () => [],
        update: () => {},
        submit: () => () => {},
        saveDesign: () => {},
        remember: () => {},
      },
      getBot: () => bot,
      getServerLabel: () => "smp",
      getObservationStore: () => store,
      getArbiter: () => new BodyArbiter(),
      getUnreachableBlocks: () => new UnreachableBlocks(),
      getBlueprints: () => ({ getActive: () => null, evaluateProgress: () => null }) as never,
      listSavedProfiles: () => [],
      getRedactor: () => new SecretRedactor(),
      getOnlinePlayers: () => ["Emily"],
      isVisionReady: () => false,
      getLastDisconnectReason: () => null,
      sendCommandAndCapture: async () => [],
      flushPendingDialogue: async () => {},
      prunePlayerChatCues: () => {},
      pushCue: () => {},
      notifyGiftTossed: () => {},
      joinServer: async () => ({}),
      leaveServer: async () => "",
    } as unknown as MinecraftToolHost;

    const { result } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "c_equip_str",
        tool_name: "act",
        args: { action: "equip", slot: "36" },
        blobs: {},
        timeout_ms: 5000,
      },
      host,
      {} as never,
      { isCancelled: false, onCancel: () => () => {} } as never,
    );
    expect(result.is_error).toBe(false);
    expect(equipped).toHaveLength(2);
  });
});
