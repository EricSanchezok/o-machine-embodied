import { simulatedNavigation } from "./fixtures/navigation.js";
import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { UnreachableBlocks } from "../src/action/reachability.js";
import {
  interactWithOpenWindow,
  isStyledDefaultContainerTitle,
  transferContainerItems,
} from "../src/action/skills/logistics/containers.js";
import { operateFurnace } from "../src/action/skills/logistics/furnace.js";
import { interactWithWorldTarget } from "../src/action/skills/logistics/interaction.js";
import { executeAtomicAction } from "../src/action/space.js";
import {
  emptyHandsSafe,
  equipSpecificItem,
} from "../src/action/skills/logistics/inventory_ops.js";
import { resolveCarriedItem } from "../src/observation/read/carried_item.js";
import { friendlyWave, hasAdvertisedEmoteCommand } from "../src/action/skills/social/social.js";
import { isVehicleOrMount } from "../src/knowledge/entities.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { decodeEntityDisplayedItem } from "../src/observation/decode/entities.js";
import { ChatIngest } from "../src/observation/ingest/chat.js";
import { readEntities } from "../src/observation/read/entities.js";
import { executeWorldQuery } from "../src/observation/read/query.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { findAttachedContainerLabels } from "../src/observation/read/warehouse.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { projectBrainView } from "../src/projection/brain_view.js";
import { projectPerceptionFrame } from "../src/projection/perception_frame.js";
import { SecretRedactor } from "../src/shared/redaction.js";

function makeMockBot(options: {
  pos?: Vec3;
  slots?: Array<Record<string, unknown> | null>;
  quickBarSlot?: number;
  entities?: Record<number, Record<string, unknown>>;
  blocks?: Record<string, { name: string; properties?: Record<string, unknown> }>;
} = {}) {
  const emitter = new EventEmitter();
  const pos = options.pos ?? new Vec3(0, 64, 0);
  const slots: Array<Record<string, unknown> | null> = options.slots
    ? [...options.slots]
    : new Array(46).fill(null);
  while (slots.length < 46) slots.push(null);

  const writtenPackets: Array<{ name: string; payload: Record<string, unknown> }> = [];
  const chats: string[] = [];
  const swungArms: string[] = [];
  const activatedBlocks: Array<{ name: string; pos: Vec3 }> = [];
  const activatedEntities: Array<{ id: number; name: string }> = [];
  let activateItemCalls = 0;
  let deactivateItemCalls = 0;
  let tossCalls = 0;
  let quickBarSlot = options.quickBarSlot ?? 0;

  const blockMap = new Map<string, { name: string; position: Vec3; boundingBox: string; getProperties: () => Record<string, unknown> }>();
  for (const [k, def] of Object.entries(options.blocks ?? {})) {
    const [x, y, z] = k.split(",").map(Number);
    const p = new Vec3(x!, y!, z!);
    blockMap.set(k, {
      name: def.name,
      position: p,
      boundingBox: def.name === "air" ? "empty" : "block",
      getProperties: () => def.properties ?? {},
    });
  }

  const clientEmitter = new EventEmitter();
  const bot = Object.assign(emitter, {
    username: "Emily",
    version: "1.21.4",
    registry: getMinecraftRegistry(undefined),
    health: 20,
    food: 20,
    foodSaturation: 5,
    thunderState: 0,
    isRaining: false,
    isSleeping: false,
    usingHeldItem: false,
    time: { timeOfDay: 6000, age: 100n },
    game: { dimension: "minecraft:overworld", difficulty: "normal", gameMode: "survival" },
    entity: {
      id: 1,
      uuid: "bot-uuid",
      username: "Emily",
      position: pos,
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      height: 1.8,
      width: 0.6,
      onGround: true,
      metadata: [],
      effects: {},
    },
    players: {
      Emily: { username: "Emily", uuid: "bot-uuid", listed: true, entity: { id: 1, position: pos } },
      Eric: {
        username: "Eric",
        uuid: "eric-uuid",
        listed: true,
        entity: { id: 2, uuid: "eric-uuid", username: "Eric", position: pos.offset(2, 0, 0), height: 1.8, yaw: 0, pitch: 0 },
      },
    },
    entities: {
      ...(options.entities ?? {}),
    },
    controlState: { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false },
    setControlState(ctrl: string, val: boolean) {
      (bot.controlState as Record<string, boolean>)[ctrl] = val;
    },
    setQuickBarSlot(slot: number) {
      quickBarSlot = slot;
    },
    inventory: {
      slots,
      items: () => slots.slice(9, 45).filter(Boolean),
    },
    currentWindow: null as Record<string, unknown> | null,
    _client: Object.assign(clientEmitter, {
      write: (name: string, payload: Record<string, unknown>) => {
        writtenPackets.push({ name, payload });
      },
    }),
    blockAt: (p: Vec3) => {
      const f = p.floored();
      return (
        blockMap.get(`${f.x},${f.y},${f.z}`) ?? {
          name: f.y < 64 ? "grass_block" : "air",
          position: f,
          boundingBox: f.y < 64 ? "block" : "empty",
          getProperties: () => ({}),
        }
      );
    },
    findBlock: () => null,
    findBlocks: () => [],
    look: async (yaw: number, pitch: number) => {
      bot.entity.yaw = yaw;
      bot.entity.pitch = pitch;
    },
    lookAt: async () => {},
    equip: async (item: Record<string, unknown>, dest: string) => {
      if (dest === "hand") {
        const idx = slots.indexOf(item);
        if (idx >= 36 && idx <= 44) {
          quickBarSlot = idx - 36;
        } else if (idx >= 9 && idx <= 35) {
          const prev = slots[36 + quickBarSlot];
          slots[36 + quickBarSlot] = item;
          slots[idx] = prev ?? null;
        }
      }
    },
    moveSlotItem: async (from: number, to: number) => {
      [slots[from], slots[to]] = [slots[to] ?? null, slots[from] ?? null];
    },
    clickWindow: async (slotIndex: number) => {
      // Minimal cursor swap simulator for inventory slot moves.
      const inv = bot.inventory as unknown as { selectedItem?: Record<string, unknown> | null };
      const prevCursor = inv.selectedItem ?? null;
      inv.selectedItem = slots[slotIndex] ?? null;
      slots[slotIndex] = prevCursor;
    },
    tossStack: async () => {
      tossCalls++;
    },
    activateBlock: async (blk: { name: string; position: Vec3 }) => {
      activatedBlocks.push({ name: blk.name, pos: blk.position.clone() });
    },
    activateEntity: async (ent: { id: number; name: string }) => {
      activatedEntities.push({ id: ent.id, name: ent.name });
    },
    activateItem: () => {
      activateItemCalls++;
    },
    deactivateItem: () => {
      deactivateItemCalls++;
    },
    swingArm: (arm = "right") => {
      swungArms.push(arm);
    },
    chat: (msg: string) => {
      chats.push(msg);
    },
    openContainer: vi.fn(),
    closeWindow: () => {
      bot.currentWindow = null;
    },
    pathfinder: {
      ...simulatedNavigation(async () => { throw new Error("Stationary fixture"); }, emitter).pathfinder,
      isMoving: () => false,
    },
  });

  Object.defineProperties(bot, {
    quickBarSlot: {
      get: () => quickBarSlot,
      set: (v: number) => {
        quickBarSlot = v;
      },
      enumerable: true,
    },
    heldItem: {
      get: () => slots[36 + quickBarSlot] ?? null,
      enumerable: true,
    },
  });

  // Auto-emit physicsTick so waitOnePhysicsTick resolves immediately in tests.
  const tickInterval = setInterval(() => bot.emit("physicsTick"), 5);
  const cleanup = () => clearInterval(tickInterval);

  return {
    bot: bot as unknown as Bot,
    writtenPackets,
    chats,
    swungArms,
    activatedBlocks,
    activatedEntities,
    getActivateItemCalls: () => activateItemCalls,
    getDeactivateItemCalls: () => deactivateItemCalls,
    getTossCalls: () => tossCalls,
    cleanup,
  };
}

describe("Generic Minecraft interaction, feedback, entity display & HUD steady-state (ADR 0036)", () => {
  it("isolates oscillating ActionBar HUD from 2Hz Cerebellum frame while preserving full Brain & query(hud) visibility", () => {
    const ctx = makeMockBot();
    try {
      const store = new ObservationStore();
      const redactor = new SecretRedactor();

      store.setActionBar("Spring · 15.1°C", Date.now());
      const snap1 = readWorldSnapshot({ sequence: 1, bot: ctx.bot, serverLabel: "smp", store });
      const frame1 = projectPerceptionFrame({ controlRevision: 1, snapshot: snap1, blueprintProgress: null, activeExecution: null, redactor });

      store.setActionBar("20/20 ♥  20/20 ✎ Mana", Date.now());
      const snap2 = readWorldSnapshot({ sequence: 2, bot: ctx.bot, serverLabel: "smp", store });
      const frame2 = projectPerceptionFrame({ controlRevision: 1, snapshot: snap2, blueprintProgress: null, activeExecution: null, redactor });

      expect(frame1.summary_text).toBe(frame2.summary_text);
      const hud = (state: unknown) => {
        if (!state || typeof state !== "object" || !("hud" in state)) throw new Error("Missing HUD");
        return state.hud;
      };
      expect(hud(frame1.state)).toEqual(hud(frame2.state));
      expect(hud(frame1.state)).not.toHaveProperty("action_bar");

      store.recordSystemMessage("generic_system", "Season changed to Summer in world.");
      const snap3 = readWorldSnapshot({ sequence: 3, bot: ctx.bot, serverLabel: "smp", store });
      const brainView = projectBrainView(
        { controlRevision: 1, snapshot: snap3, blueprintProgress: null, activeExecution: null, redactor },
        null,
      );
      expect(brainView.state).toMatchObject({
        hud: { action_bar: "20/20 ♥  20/20 ✎ Mana" },
        recent_system_messages: expect.arrayContaining([expect.objectContaining({
          text: "Season changed to Summer in world.",
        })]),
      });

      const hudQuery = executeWorldQuery({ kind: "hud" }, { bot: ctx.bot, store });
      expect(hudQuery.data["action_bar"]).toBe("20/20 ♥  20/20 ✎ Mana");
      expect(
        (hudQuery.data["recent_system_messages"] as Array<{ text: string }>).map((m) => m.text),
      ).toContain("Season changed to Summer in world.");
    } finally {
      ctx.cleanup();
    }
  });

  it("retains generic_system messages in bounded store without polluting eventLog or waking S1", () => {
    const store = new ObservationStore();
    const redactor = new SecretRedactor();
    const onSystemNotice = vi.fn();
    const ingest = new ChatIngest(store, redactor, { onSystemNotice });

    ingest.handleIncomingSystemMessage(null, "已加入食材: 熟鸡肉", "system");
    ingest.handleIncomingSystemMessage(null, "已加入食材: 熟鸡肉", "system"); // adjacent dedup
    ingest.handleIncomingSystemMessage(null, "切割进度: 1/3", "system");

    expect(store.getRecentSystemMessages().map((m) => m.text)).toEqual([
      "已加入食材: 熟鸡肉",
      "切割进度: 1/3",
    ]);
    expect(store.eventLog.list()).toEqual([]);
    expect(onSystemNotice).not.toHaveBeenCalled();
  });

  it("bypasses vanilla container inspect on sneak/held-item barrel interact and returns open window + server feedback", async () => {
    const slots: Array<Record<string, unknown> | null> = new Array(46).fill(null);
    slots[36] = { name: "coal", count: 8, slot: 36 };
    const ctx = makeMockBot({
      slots,
      blocks: { "2,64,0": { name: "barrel" } },
    });
    try {
      const store = new ObservationStore();
      const send = ctx.bot._client.write.bind(ctx.bot._client);
      ctx.bot._client.write = (name, packet) => {
        send(name, packet);
        if (name !== "block_place") return;
        expect(ctx.bot.controlState.sneak).toBe(true);
        const pos = packet.location;
        expect(pos).toEqual({ x: 2, y: 64, z: 0 });
        ctx.activatedBlocks.push({ name: "barrel", pos: new Vec3(pos.x, pos.y, pos.z) });
        store.recordSystemMessage("generic_system", "已加入燃料 煤炭，预计持续 80 秒。");
        ctx.bot.currentWindow = {
          id: 7,
          type: "minecraft:hopper",
          title: "蒸锅",
          inventoryStart: 5,
          slots: new Array(41).fill(null),
        } as unknown as Bot["currentWindow"];
      };

      const res = await interactWithWorldTarget(ctx.bot, {
        pos: { x: 2, y: 64, z: 0 },
        sneak: true,
        item: "coal",
        worldRecord: store.worldRecord,
        store,
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      });

      expect(res.ok).toBe(true);
      expect(ctx.bot.openContainer).not.toHaveBeenCalled();
      expect(ctx.activatedBlocks).toHaveLength(1);
      expect(ctx.bot.currentWindow).not.toBeNull();
      expect(res.data?.["server_messages"]).toEqual(["已加入燃料 煤炭，预计持续 80 秒。"]);
      expect((res.data?.["open_window"] as { title: string }).title).toBe("蒸锅");
      expect(res.summary).toContain("已加入燃料 煤炭");
    } finally {
      ctx.cleanup();
    }
  });

  it("safely clears both hands without tossing items when full, and supports sneak pig carry + single-packet entity interact", async () => {
    // 1. Full inventory must NEVER toss held items.
    const fullSlots = Array.from({ length: 46 }, (_, i) =>
      i >= 9 ? { name: "stone", count: 64, slot: i } : null,
    );
    const fullCtx = makeMockBot({ slots: fullSlots, quickBarSlot: 0 });
    try {
      const failRes = await emptyHandsSafe(fullCtx.bot, "both", () => false);
      expect(failRes.ok).toBe(false);
      expect(fullCtx.getTossCalls()).toBe(0);
    } finally {
      fullCtx.cleanup();
    }

    // 2. Carrying shield in off-hand + sword in main hand -> empty_both clears both & sneak-interacts pig (does NOT mount!) with single mouse=0 packet.
    const slots: Array<Record<string, unknown> | null> = new Array(46).fill(null);
    slots[36] = { name: "iron_sword", count: 1, slot: 36 };
    slots[45] = { name: "shield", count: 1, slot: 45 };
    const ctx = makeMockBot({
      slots,
      quickBarSlot: 0,
      entities: {
        42: { id: 42, name: "pig", position: new Vec3(2, 64, 0), height: 0.9 },
        43: { id: 43, name: "armor_stand", position: new Vec3(2, 64, 1), height: 1.9 },
        44: { id: 44, name: "chest_minecart", position: new Vec3(2, 64, 2), height: 0.7 },
      },
    });
    try {
      const store = new ObservationStore();
      const pigRes = await interactWithWorldTarget(ctx.bot, {
        entityId: 42,
        sneak: true,
        item: "empty_both",
        worldRecord: store.worldRecord,
        store,
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      });
      expect(pigRes.ok).toBe(true);
      expect(ctx.bot.heldItem).toBeNull();
      expect(ctx.bot.inventory.slots[45]).toBeNull();
      const pigPackets = ctx.writtenPackets.filter((p) => p.name === "use_entity" && p.payload["target"] === 42);
      expect(pigPackets).toHaveLength(1);
      expect(pigPackets[0]!.payload["mouse"]).toBe(0);
      expect(pigPackets[0]!.payload["sneaking"]).toBe(true);

      // Armor stand grave uses exact single mouse=2 packet.
      await interactWithWorldTarget(ctx.bot, {
        entityId: 43,
        sneak: true,
        worldRecord: store.worldRecord,
        store,
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      });
      const standPackets = ctx.writtenPackets.filter((p) => p.name === "use_entity" && p.payload["target"] === 43);
      expect(standPackets).toHaveLength(1);
      expect(standPackets[0]!.payload["mouse"]).toBe(2);

      // chest_minecart is non-rideable and interacts via direct use_entity (mouse=0) instead of mountVehicle.
      expect(isVehicleOrMount(ctx.bot, "chest_minecart")).toBe(false);
      const cartRes = await interactWithWorldTarget(ctx.bot, {
        entityId: 44,
        worldRecord: store.worldRecord,
        store,
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      });
      expect(cartRes.ok).toBe(true);
      const cartPackets = ctx.writtenPackets.filter(
        (p) => p.name === "use_entity" && p.payload["target"] === 44,
      );
      expect(cartPackets).toHaveLength(1);
      expect(cartPackets[0]!.payload["mouse"]).toBe(0);
      expect(cartPackets[0]!.payload["sneaking"]).toBe(false);
    } finally {
      ctx.cleanup();
    }
  });

  it("disambiguates duplicate-ID custom discs by exact slot and custom_name", async () => {
    const slots: Array<Record<string, unknown> | null> = new Array(46).fill(null);
    slots[36] = { name: "music_disc_cat", count: 1, slot: 36, customName: '{"text":"Song A"}' };
    slots[37] = { name: "music_disc_cat", count: 1, slot: 37, customName: '{"text":"Song B"}' };
    const ctx = makeMockBot({ slots, quickBarSlot: 0 });
    try {
      const store = new ObservationStore();
      const bySlot = resolveCarriedItem(ctx.bot, store, { slot: 37 });
      expect(bySlot?.slot).toBe(37);
      const byName = resolveCarriedItem(ctx.bot, store, { target: "Song B" });
      expect(byName?.slot).toBe(37);

      const equipRes = await equipSpecificItem(ctx.bot, {
        slot: 37,
        store,
        isCancelled: () => false,
      });
      expect(equipRes.ok).toBe(true);
      expect(ctx.bot.quickBarSlot).toBe(1);
    } finally {
      ctx.cleanup();
    }
  });

  it("performs stationary remote raycast_right and raycast_left clicks without walking", async () => {
    const ctx = makeMockBot({ pos: new Vec3(0, 64, 0) });
    try {
      const store = new ObservationStore();
      const rightRes = await interactWithWorldTarget(ctx.bot, {
        pos: { x: 12, y: 64, z: 0 },
        mode: "raycast_right",
        worldRecord: store.worldRecord,
        store,
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      });
      expect(rightRes.ok).toBe(true);
      expect(ctx.getActivateItemCalls()).toBe(1);
      expect(ctx.getDeactivateItemCalls()).toBe(1);
      expect(ctx.bot.entity.position.x).toBe(0);

      const leftRes = await interactWithWorldTarget(ctx.bot, {
        pos: { x: 12, y: 64, z: 0 },
        mode: "raycast_left",
        worldRecord: store.worldRecord,
        store,
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      });
      expect(leftRes.ok).toBe(true);
      expect(ctx.swungArms).toContain("right");
    } finally {
      ctx.cleanup();
    }
  });

  it("decodes Java 1.21.4 item_frame and item_display items uniformly across entities and warehouse labels", () => {
    const registry = getMinecraftRegistry(undefined);
    const elytraId = registry.itemsByName["elytra"]!.id;
    const carrotId = registry.itemsByName["carrot"]!.id;
    const frameMeta: unknown[] = [];
    frameMeta[8] = { itemId: elytraId, itemCount: 1, components: [] };
    const displayMeta: unknown[] = [];
    displayMeta[23] = { itemId: carrotId, itemCount: 1, components: [] };

    const ctx = makeMockBot({
      blocks: { "2,64,0": { name: "chest" } },
      entities: {
        50: { id: 50, name: "item_frame", type: "other", position: new Vec3(2.5, 64.5, -0.1), metadata: frameMeta },
        51: { id: 51, name: "item_display", type: "other", position: new Vec3(1.5, 65.0, 0.5), metadata: displayMeta },
      },
    });
    try {
      const store = new ObservationStore();
      expect(decodeEntityDisplayedItem(ctx.bot.entities[50], registry)?.name).toBe("elytra");
      expect(decodeEntityDisplayedItem(ctx.bot.entities[51], registry)?.name).toBe("carrot");

      const elytraHits = readEntities(ctx.bot, store, { radius: 10, query: "elytra" });
      expect(elytraHits).toHaveLength(1);
      expect(elytraHits[0]!.category).toBe("item_frame");
      expect((elytraHits[0]!.displayed_item as { name: string }).name).toBe("elytra");

      const labels = findAttachedContainerLabels(ctx.bot, new Vec3(2, 64, 0));
      expect(labels.framedItems).toEqual(["elytra"]);
    } finally {
      ctx.cleanup();
    }
  });

  it("detects styled instanced loot containers and avoids polluting shared WorldRecord", async () => {
    expect(isStyledDefaultContainerTitle("§6Chest")).toBe(true);
    expect(isStyledDefaultContainerTitle({ color: "gold", text: "Barrel" })).toBe(true);
    expect(isStyledDefaultContainerTitle({ translate: "container.chest" })).toBe(false);
    expect(isStyledDefaultContainerTitle("Tools Storage")).toBe(false);

    const slots: Array<Record<string, unknown> | null> = new Array(46).fill(null);
    slots[36] = { name: "cobblestone", count: 16, slot: 36 };
    const ctx = makeMockBot({
      slots,
      blocks: { "2,64,0": { name: "chest" } },
    });
    try {
      const store = new ObservationStore();
      const fakeWindow = {
        id: 11,
        title: "§6Chest",
        inventoryStart: 27,
        inventoryEnd: 63,
        slots: new Array(63).fill(null),
        containerItems: () => [{ name: "diamond", count: 2, type: 100 }],
        close: () => {
          ctx.bot.currentWindow = null;
        },
        deposit: vi.fn(),
        withdraw: vi.fn(),
      };
      (ctx.bot as unknown as { openContainer: () => Promise<typeof fakeWindow> }).openContainer = async () => {
        ctx.bot.currentWindow = fakeWindow as unknown as Bot["currentWindow"];
        return fakeWindow;
      };

      const res = await transferContainerItems(ctx.bot, {
        mode: "inspect",
        pos: { x: 2, y: 64, z: 0 },
        worldRecord: store.worldRecord,
        store,
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      });
      expect(res.ok).toBe(true);
      expect(res.data?.["instanced_loot"]).toBe(true);
      expect(store.worldRecord.getContainerAt(new Vec3(2, 64, 0))).toBeUndefined();
    } finally {
      ctx.cleanup();
    }
  });

  it("auto-upgrades friendlyWave to /emotes play when advertised, falling back to swingArm otherwise", async () => {
    const ctx = makeMockBot();
    try {
      const store = new ObservationStore();
      expect(hasAdvertisedEmoteCommand(store)).toBe(false);
      await friendlyWave(ctx.bot, () => false, undefined, store);
      expect(ctx.swungArms).toEqual(["right"]);
      expect(ctx.chats).toEqual([]);

      store.setAvailableCommands(["emotes play <emote>", "emotes stop"], 1);
      expect(hasAdvertisedEmoteCommand(store)).toBe(true);
      await friendlyWave(ctx.bot, () => false, undefined, store);
      expect(ctx.chats).toEqual(['/emotes play "Waving"']);
    } finally {
      ctx.cleanup();
    }
  });

  it("reports actual left and right turns across the yaw wrap and detects an ignored look", async () => {
    const ctx = makeMockBot();
    try {
      const store = new ObservationStore();
      const turn = (yaw: number) => executeAtomicAction(ctx.bot, { action: "look", yaw, pitch: 0 }, {
        worldRecord: store.worldRecord, unreachable: new UnreachableBlocks(), store, isCancelled: () => false,
      });
      ctx.bot.entity.yaw = -Math.PI + Math.PI / 12;
      const right = await turn(Math.PI - Math.PI / 12);
      expect(right.ok).toBe(true);
      expect(right.summary).toContain("30° right");
      expect((await turn(-Math.PI + Math.PI / 12)).summary).toContain("30° left");
      ctx.bot.look = async () => {};
      const missed = await turn(-Math.PI);
      expect(missed.ok).toBe(false);
      expect(missed.data?.["yaw"]).toBeCloseTo(ctx.bot.entity.yaw);
    } finally {
      ctx.cleanup();
    }
  });

  it("propagates server feedback across executeAtomicAction (ok, fail, and thrown error) without ambient HUD spam on look", async () => {
    const ctx = makeMockBot();
    try {
      const store = new ObservationStore();
      // Routine ok=true look must NOT append ambient ActionBar ticks.
      const lookRes = await executeAtomicAction(
        ctx.bot,
        { action: "look", yaw: 0.5, pitch: 0 },
        {
          worldRecord: store.worldRecord,
          unreachable: new UnreachableBlocks(),
          store,
          isCancelled: () => {
            // Emit ambient HUD tick mid-action to verify routine look ignores it.
            store.setActionBar("20/20❤ 20/20 Mana", Date.now());
            return false;
          },
        },
      );
      expect(lookRes.ok).toBe(true);
      expect(lookRes.summary).not.toContain("HUD:");
      expect(lookRes.data?.["action_bar"]).toBeUndefined();

      // Server chat message arriving during a failing action surfaces in BOTH summary and data.
      (ctx.bot as unknown as { openContainer: () => Promise<never> }).openContainer = async () => {
        store.recordSystemMessage("generic_system", "You cannot open this protected container.");
        throw new Error("Container open rejected");
      };
      const blockCtx = makeMockBot({ blocks: { "2,64,0": { name: "chest" } } });
      try {
        (blockCtx.bot as unknown as { openContainer: () => Promise<never> }).openContainer = async () => {
          store.recordSystemMessage("generic_system", "You cannot open this protected container.");
          throw new Error("Container open rejected");
        };
        await expect(
          executeAtomicAction(
            blockCtx.bot,
            { action: "chest", mode: "inspect", pos: { x: 2, y: 64, z: 0 } },
            {
              worldRecord: store.worldRecord,
              unreachable: new UnreachableBlocks(),
              store,
              isCancelled: () => false,
            },
          ),
        ).rejects.toThrow("You cannot open this protected container.");
      } finally {
        blockCtx.cleanup();
      }
    } finally {
      ctx.cleanup();
    }
  });

  it("detects locked/server-managed furnace click rejection (including already-burning furnaces), parks cursor, and short-circuits batch_smelt", async () => {
    const slots: Array<Record<string, unknown> | null> = new Array(46).fill(null);
    slots[36] = { name: "raw_iron", count: 16, slot: 36 };
    slots[37] = { name: "coal", count: 8, slot: 37 };
    const ctx = makeMockBot({
      slots,
      blocks: {
        "2,64,0": { name: "furnace", properties: { lit: true } },
        "3,64,0": { name: "furnace", properties: { lit: true } },
        "4,64,0": { name: "furnace", properties: { lit: true } },
      },
    });
    try {
      const store = new ObservationStore();
      let openedCount = 0;
      let cursorParked = false;
      const makeLockedFurnace = () => {
        const wSlots: Array<Record<string, unknown> | null> = new Array(39).fill(null);
        // Already burning raw_iron (the exact false-positive case!)
        wSlots[0] = { name: "raw_iron", count: 4, slot: 0 };
        wSlots[1] = { name: "coal", count: 2, slot: 1 };
        wSlots[2] = { name: "iron_ingot", count: 2, slot: 2 };
        // Mirror player inventory slots inside the open furnace window (`inventoryStart=3..38`).
        wSlots[30] = { name: "raw_iron", count: 16, slot: 30 };
        wSlots[31] = { name: "coal", count: 8, slot: 31 };
        const f = {
          id: 20 + openedCount,
          inventoryStart: 3,
          inventoryEnd: 39,
          slots: wSlots,
          selectedItem: null as Record<string, unknown> | null,
          fuel: 0.7,
          inputItem: () => wSlots[0],
          fuelItem: () => wSlots[1],
          outputItem: () => wSlots[2],
          putFuel: async () => {
            store.recordSystemMessage("generic_system", "这批实物正在交接，暂时保留。");
          },
          putInput: async () => {
            // Simulate server cancelling click and bouncing raw_iron back onto cursor.
            f.selectedItem = { name: "raw_iron", count: 8, slot: -1 };
            store.recordSystemMessage("generic_system", "这批实物正在交接，暂时保留。");
          },
          takeOutput: async () => {
            store.recordSystemMessage("generic_system", "这批实物正在交接，暂时保留。");
          },
          close: () => {
            ctx.bot.currentWindow = null;
          },
        };
        return f;
      };

      (ctx.bot as unknown as { openFurnace: () => Promise<ReturnType<typeof makeLockedFurnace>> }).openFurnace =
        async () => {
          openedCount++;
          const f = makeLockedFurnace();
          ctx.bot.currentWindow = f as unknown as Bot["currentWindow"];
          return f;
        };
      (ctx.bot as unknown as { clickWindow: (slot: number) => Promise<void> }).clickWindow = async (slot) => {
        const w = ctx.bot.currentWindow as unknown as ReturnType<typeof makeLockedFurnace> | null;
        if (w && w.selectedItem && slot >= w.inventoryStart) {
          w.slots[slot] = w.selectedItem;
          w.selectedItem = null;
          cursorParked = true;
        }
      };
      (ctx.bot as unknown as { findBlocks: () => Vec3[] }).findBlocks = () => [
        new Vec3(2, 64, 0),
        new Vec3(3, 64, 0),
        new Vec3(4, 64, 0),
      ];

      // 1. Single furnace start on already-burning locked furnace must return ok=false + server message + parked cursor.
      const startRes = await operateFurnace(
        ctx.bot,
        { action: "smelt", mode: "start", pos: { x: 2, y: 64, z: 0 }, target: "raw_iron", count: 8 },
        { isCancelled: () => false, worldRecord: store.worldRecord, store },
      );
      expect(startRes.ok).toBe(false);
      expect(startRes.data?.["rejected"]).toBe(true);
      expect(startRes.summary).toContain("这批实物正在交接，暂时保留。");
      expect(cursorParked).toBe(true);

      // 2. Single furnace collect on locked furnace surfaces server refusal in summary & data.
      const collectRes = await operateFurnace(
        ctx.bot,
        { action: "smelt", mode: "collect", pos: { x: 2, y: 64, z: 0 }, target: "iron_ingot" },
        { isCancelled: () => false, worldRecord: store.worldRecord, store },
      );
      expect(collectRes.ok).toBe(false);
      expect(collectRes.summary).toContain("这批实物正在交接，暂时保留。");

      // 3. batch_smelt across 3 locked furnaces short-circuits after 2 consecutive server rejections.
      openedCount = 0;
      const batchRes = await operateFurnace(
        ctx.bot,
        { action: "smelt", mode: "batch_smelt", target: "raw_iron", count: 16 },
        { isCancelled: () => false, worldRecord: store.worldRecord, store },
      );
      expect(batchRes.ok).toBe(false);
      expect(batchRes.summary).toContain("这批实物正在交接，暂时保留。");
      expect(openedCount).toBe(2);
    } finally {
      ctx.cleanup();
    }
  });

  it("handles deferred-tick Paper plugin GUI transitions (cancel set_slot -> next-tick open_window / close_window)", async () => {
    const ctx = makeMockBot();
    try {
      const store = new ObservationStore();
      const page1Slots: Array<Record<string, unknown> | null> = new Array(90).fill(null);
      page1Slots[1] = { name: "book", count: 1, slot: 1, customName: '{"text":"按用途领料"}' };
      const page1 = {
        id: 30,
        type: "minecraft:generic_9x6",
        title: "§108 · 全镇调度 1",
        inventoryStart: 54,
        inventoryEnd: 90,
        slots: page1Slots,
        selectedItem: null,
      };
      const page2Slots: Array<Record<string, unknown> | null> = new Array(90).fill(null);
      page2Slots[0] = { name: "bread", count: 1, slot: 0, customName: '{"text":"面包 · 可调 105"}' };
      const page2 = {
        id: 31,
        type: "minecraft:generic_9x6",
        title: "§108 · 领料 1",
        inventoryStart: 54,
        inventoryEnd: 90,
        slots: page2Slots,
        selectedItem: null,
      };

      ctx.bot.currentWindow = page1 as unknown as Bot["currentWindow"];
      const client = ctx.bot._client as unknown as EventEmitter;

      // Click 1: Paper cancels click on page1 (t+10ms set_slot), then opens page2 next tick (t+55ms open_window + window_items).
      (ctx.bot as unknown as { clickWindow: () => Promise<void> }).clickWindow = async () => {
        setTimeout(() => {
          client.emit("set_slot", { windowId: 30, slot: 1 });
        }, 10);
        setTimeout(() => {
          ctx.bot.currentWindow = page2 as unknown as Bot["currentWindow"];
          client.emit("open_window", { windowId: 31 });
          client.emit("window_items", { windowId: 31, items: page2Slots });
        }, 55);
      };

      const res1 = await interactWithOpenWindow(ctx.bot, {
        mode: "click",
        slot: 1,
        store,
        isCancelled: () => false,
      });
      expect(res1.ok).toBe(true);
      expect(res1.data?.["window_transition"]).toBe("opened");
      expect((res1.data?.["open_window"] as { title: string }).title).toBe("08 · 领料 1");
      expect(res1.summary).toContain("opened '08 · 领料 1'");

      // Click 2: Paper cancels click on page2 (t+10ms), then sends chat confirmation + closes menu next tick (t+55ms).
      (ctx.bot as unknown as { clickWindow: () => Promise<void> }).clickWindow = async () => {
        setTimeout(() => {
          client.emit("set_slot", { windowId: 31, slot: 0 });
        }, 10);
        setTimeout(() => {
          store.recordSystemMessage("generic_system", "#1 面包 本单 32 已发 32。");
          ctx.bot.currentWindow = null;
          client.emit("close_window", { windowId: 31 });
        }, 55);
      };

      const res2 = await interactWithOpenWindow(ctx.bot, {
        mode: "click",
        slot: 0,
        store,
        isCancelled: () => false,
      });
      expect(res2.ok).toBe(true);
      expect(res2.data?.["window_transition"]).toBe("closed");
      expect(res2.data?.["window_still_open"]).toBe(false);
      expect(res2.data?.["server_messages"]).toEqual(["#1 面包 本单 32 已发 32。"]);
      expect(res2.summary).toContain("window closed");
      expect(res2.summary).toContain("#1 面包 本单 32 已发 32。");
    } finally {
      ctx.cleanup();
    }
  });

  it("surfaces server refusal message in summary and parks cursor on rejected container withdraw", async () => {
    const slots: Array<Record<string, unknown> | null> = new Array(46).fill(null);
    const ctx = makeMockBot({
      slots,
      blocks: { "2,64,0": { name: "chest" } },
    });
    try {
      const store = new ObservationStore();
      const cSlots: Array<Record<string, unknown> | null> = new Array(63).fill(null);
      cSlots[0] = { name: "bread", count: 16, slot: 0, type: 100 };
      let cursorParked = false;
      const fakeContainer = {
        id: 40,
        title: "08 · 出门补给",
        inventoryStart: 27,
        inventoryEnd: 63,
        slots: cSlots,
        selectedItem: null as Record<string, unknown> | null,
        containerItems: () => [cSlots[0]!],
        close: () => {
          ctx.bot.currentWindow = null;
        },
        deposit: vi.fn(),
        withdraw: vi.fn(),
      };
      (ctx.bot as unknown as { openContainer: () => Promise<typeof fakeContainer> }).openContainer = async () => {
        ctx.bot.currentWindow = fakeContainer as unknown as Bot["currentWindow"];
        return fakeContainer;
      };
      (ctx.bot as unknown as { clickWindow: (slot: number) => Promise<void> }).clickWindow = async (slot) => {
        if (slot < 27) {
          // Server rejects withdraw and bounces stack to cursor.
          fakeContainer.selectedItem = { name: "bread", count: 16, slot: -1 };
          store.recordSystemMessage("generic_system", "这批实物正在交接，暂时保留。");
        } else if (fakeContainer.selectedItem) {
          fakeContainer.slots[slot] = fakeContainer.selectedItem;
          fakeContainer.selectedItem = null;
          cursorParked = true;
        }
      };

      const res = await transferContainerItems(ctx.bot, {
        mode: "take",
        target: "bread",
        count: 16,
        pos: { x: 2, y: 64, z: 0 },
        worldRecord: store.worldRecord,
        store,
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      });
      expect(res.ok).toBe(false);
      expect(res.summary).toContain("这批实物正在交接，暂时保留。");
      expect(res.data?.["server_messages"]).toEqual(["这批实物正在交接，暂时保留。"]);
      expect(cursorParked).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });
});
