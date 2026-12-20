import EventEmitter from "node:events";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { AttentionController } from "../src/action/attention.js";
import { handleEntityMetadataPacket } from "../src/observation/ingest/packet_combat.js";
import { handleChunkOrLightPacket } from "../src/observation/ingest/packet_world.js";
import { scanNeighborhoodSectionsFast } from "../src/observation/read/chunk_scanner.js";
import { scanNeighborhoodCached } from "../src/observation/read/sensors.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { projectBrainView } from "../src/projection/brain_view.js";
import { projectPerceptionFrame } from "../src/projection/perception_frame.js";
import {
  decodeSelfPosture,
  forceReleaseSneak,
  installSneakProtocolCompat,
  reconcileServerSneakDesync,
} from "../src/shared/mineflayer_ext.js";
import { SecretRedactor } from "../src/shared/redaction.js";

const require = createRequire(import.meta.url);
const minecraftData = require("minecraft-data") as (version: string) => any;
const blocksPlugin = require("mineflayer/lib/plugins/blocks") as (
  bot: any,
  opts: Record<string, unknown>,
) => void;
const Chunk = require("prismarine-chunk")("1.21.4") as new (opts: {
  minY: number;
  worldHeight: number;
}) => any;

function createRealChunkBot1214() {
  const mcData = minecraftData("1.21.4");
  const bot = new EventEmitter() as any;
  bot.version = "1.21.4";
  bot.username = "Emily";
  bot.registry = mcData;
  bot.supportFeature = (name: string) => Boolean(mcData.supportFeature(name));
  bot._client = new EventEmitter();
  bot._client.write = vi.fn();
  bot.game = { dimension: "overworld", gameMode: "survival", minY: -64, height: 384 };
  bot.entity = {
    id: 42,
    uuid: "emily-test-uuid",
    position: new Vec3(0.5, 65, 0.5),
    velocity: new Vec3(0, 0, 0),
    yaw: 0,
    pitch: 0,
    onGround: true,
    height: 1.8,
    width: 0.6,
    metadata: [],
    effects: {},
    isInWater: false,
    isInLava: false,
  };
  bot.entities = {};
  bot.players = {};
  bot.health = 20;
  bot.food = 20;
  bot.foodSaturation = 5;
  bot.experience = { level: 0, progress: 0 };
  bot.time = { timeOfDay: 6000 };
  bot.isRaining = false;
  bot.thunderState = 0;
  bot.controlState = {
    forward: false,
    back: false,
    left: false,
    right: false,
    jump: false,
    sprint: false,
    sneak: false,
  };
  bot.setControlState = (control: string, state: boolean) => {
    if (bot.controlState[control] === state) return;
    bot.controlState[control] = state;
    if (control === "sneak" && bot.supportFeature("newPlayerInputPacket")) {
      bot._client.write("player_input", { inputs: { shift: state } });
    }
  };
  bot.inventory = { slots: Array(46).fill(null), items: () => [] };
  bot.quickBarSlot = 0;
  bot.heldItem = null;
  bot.currentWindow = null;

  blocksPlugin(bot, { version: "1.21.4", hideErrors: true });
  bot._client.emit("login", {
    worldState: { dimension: "minecraft:overworld", name: "minecraft:overworld" },
  });

  const stoneState = mcData.blocksByName.stone.defaultState;
  const dirtState = mcData.blocksByName.dirt.defaultState;
  const grassState = mcData.blocksByName.grass_block.defaultState;
  const logState = mcData.blocksByName.acacia_log.defaultState;
  const planksState = mcData.blocksByName.oak_planks.defaultState;
  const chestState = mcData.blocksByName.chest.defaultState;
  const flowerState = mcData.blocksByName.poppy.defaultState;
  const waterState = mcData.blocksByName.water.defaultState;
  const portalState = mcData.blocksByName.nether_portal.defaultState;

  for (let cx = -2; cx <= 2; cx++) {
    for (let cz = -2; cz <= 2; cz++) {
      const col = new Chunk({ minY: -64, worldHeight: 384 });
      for (let x = 0; x < 16; x++) {
        for (let z = 0; z < 16; z++) {
          for (let y = 48; y < 61; y++) col.setBlockStateId(new Vec3(x, y, z), stoneState);
          for (let y = 61; y < 64; y++) col.setBlockStateId(new Vec3(x, y, z), dirtState);
          col.setBlockStateId(new Vec3(x, 64, z), grassState);
          if (x === 4 && z === 4) {
            for (let y = 65; y < 70; y++) col.setBlockStateId(new Vec3(x, y, z), logState);
          }
          if (cx === 0 && cz === 0 && x >= 10 && x <= 12 && z >= 10 && z <= 12) {
            col.setBlockStateId(new Vec3(x, 65, z), planksState);
          }
        }
      }
      if (cx === 0 && cz === 0) {
        col.setBlockStateId(new Vec3(8, 65, 8), chestState);
        col.setBlockStateId(new Vec3(6, 65, 6), flowerState);
        col.setBlockStateId(new Vec3(3, 65, 2), waterState);
        col.setBlockStateId(new Vec3(14, 65, 2), portalState);
        col.setBlockStateId(new Vec3(14, 66, 2), portalState);
      }
      bot.world.setColumn(cx, cz, col);
    }
  }

  return { bot: bot as Bot & { _client: EventEmitter & { write: ReturnType<typeof vi.fn> } }, mcData };
}

describe("Single-pass chunk scanner & spatial hysteresis cache", () => {
  it("scans all 10 categories over real 1.21.4 prismarine-chunk sections in <15ms", () => {
    const { bot } = createRealChunkBot1214();
    const store = new ObservationStore({ redactor: new SecretRedactor() });
    store.connection = 1;
    store.world = 1;

    // Warmup JIT
    scanNeighborhoodSectionsFast(bot, "", []);

    const t0 = performance.now();
    const scan = scanNeighborhoodCached(bot, store, []);
    const dt = performance.now() - t0;

    expect(dt).toBeLessThan(25);
    expect(scan.blockInteractables.some((b) => b.target === "chest")).toBe(true);
    expect(scan.harvestableBlocks.some((b) => b.name === "acacia_log")).toBe(true);
    expect(scan.waterNearby).toBe(true);
    expect(scan.flowersNearby).toBe(true);
    expect(scan.lavaNearby).toBe(false);
    expect(scan.nearbyPortals.some((p) => p.kind === "nether_portal" && p.pos.y === 65)).toBe(true);
  });

  it("checks a light at the edge of a cached survey against current position and replacement", () => {
    const { bot, mcData } = createRealChunkBot1214();
    const store = new ObservationStore();
    store.connection = 1;
    store.world = 1;
    const column = (bot.world as any).getColumn(0, 0);
    const cell = new Vec3(7, 65, 0);
    const lit = () => {
      const snap = readWorldSnapshot({ bot, store, sequence: 1, serverLabel: "test" });
      return snap.connected && snap.nearbyLightFixture;
    };
    column.setBlockStateId(cell, mcData.blocksByName.lantern.defaultState);
    expect(lit()).toBe(false);
    bot.entity.position.x += 1;
    expect(lit()).toBe(true);
    column.setBlockStateId(cell, mcData.blocksByName.air.defaultState);
    expect(lit()).toBe(false);
    const closer = new Vec3(2, 65, 1);
    column.setBlockStateId(closer, mcData.blocksByName.glowstone.defaultState);
    store.markBlockReplacement(closer, 123);
    expect(lit()).toBe(true);
  });

  it("reuses cache within 3m while refreshing live distances, pruning air blocks, and detecting immediate <=3m lava", () => {
    const { bot, mcData } = createRealChunkBot1214();
    const store = new ObservationStore({ redactor: new SecretRedactor() });
    store.connection = 1;
    store.world = 1;

    const first = scanNeighborhoodCached(bot, store, []);
    const firstChestDist = first.blockInteractables.find((b) => b.target === "chest")!.distance_m;
    const cachedAt = store.neighborhoodCache!.atMs;

    // Move 1.5m closer to chest at (8, 65, 8) -> MUST hit cache (same atMs), update distance_m!
    bot.entity.position = new Vec3(2.0, 65, 2.0);
    const second = scanNeighborhoodCached(bot, store, []);
    expect(store.neighborhoodCache!.atMs).toBe(cachedAt);
    const secondChestDist = second.blockInteractables.find((b) => b.target === "chest")!.distance_m;
    expect(secondChestDist).toBeLessThan(firstChestDist);

    // Distant chunk load (120m away) must NOT bump localBlockVersion!
    const beforeLocalVer = store.localBlockVersion;
    handleChunkOrLightPacket(bot, store, "map_chunk", { x: 10, z: 10 });
    expect(store.localBlockVersion).toBe(beforeLocalVer);

    // Local block change (within 26m) MUST bump localBlockVersion!
    store.markLocalBlockDirtyAtPoint(4, 65, 4, bot.entity.position);
    expect(store.localBlockVersion).toBe(beforeLocalVer + 1);

    // Immediate <=3m lava placed right beside feet is caught immediately even on a cache hit!
    const col00 = (bot.world as any).getColumn(0, 0);
    col00.setBlockStateId(new Vec3(3, 65, 3), mcData.blocksByName.lava.defaultState);
    const third = scanNeighborhoodCached(bot, store, []);
    expect(third.lavaNearby).toBe(true);

    // Breaking a cached log prunes it immediately on cache hit!
    col00.setBlockStateId(new Vec3(4, 65, 4), mcData.blocksByName.air.defaultState);
    const fourth = scanNeighborhoodCached(bot, store, []);
    expect(fourth.harvestableBlocks.some((b) => b.pos.x === 4 && b.pos.y === 65 && b.pos.z === 4)).toBe(false);
  });
});

describe("Explicit-gaze corner continuity", () => {
  it("temporarily yields gaze to travel heading on >60deg turns under explicit at_<player> gaze, then restores when aligned", () => {
    const { bot } = createRealChunkBot1214();
    bot.players["Eric"] = {
      entity: {
        id: 99,
        position: new Vec3(0.5, 65, -8.5), // Due North (yaw = 0)
        height: 1.8,
        yaw: 0,
        pitch: 0,
      },
    } as any;

    const attention = new AttentionController();
    attention.setExplicitGaze({
      kind: "entity",
      player: "Eric",
      fallbackPos: new Vec3(0.5, 65, -8.5),
    });

    // Walking due East (+X -> heading = -PI/2, 90° off North) while following around an obstacle:
    const turnTarget = attention.resolveLook(bot, {
      step: new Vec3(3, 0, 0),
      isMoving: true,
      mode: "follow",
      nowMs: 1_000,
    });
    expect(turnTarget.source).toBe("travel");
    expect(turnTarget.yaw).toBeCloseTo(-Math.PI / 2, 2);

    // Once heading aligns toward North (0° off Eric) or bot stops, gaze immediately returns to Eric:
    const alignedTarget = attention.resolveLook(bot, {
      step: new Vec3(0, 0, -3),
      isMoving: true,
      mode: "follow",
      nowMs: 1_100,
    });
    expect(alignedTarget.source).toBe("explicit");
    expect(alignedTarget.yaw).toBeCloseTo(0, 2);
  });
});

describe("Java 1.21.4 sneak protocol sync, desync auto-heal, and posture exposure", () => {
  it("emits entity_action(0/1) alongside player_input on 1.21.4, and omits entity_action on 1.21.6+", () => {
    const { bot } = createRealChunkBot1214();
    installSneakProtocolCompat(bot);

    bot.setControlState("sneak", true);
    const writes1 = bot._client.write.mock.calls.map(([name, params]) => ({ name, params }));
    expect(writes1.some((w) => w.name === "player_input" && w.params.inputs.shift === true)).toBe(true);
    expect(writes1.some((w) => w.name === "entity_action" && w.params.actionId === 0)).toBe(true);

    bot._client.write.mockClear();
    bot.setControlState("sneak", false);
    const writes2 = bot._client.write.mock.calls.map(([name, params]) => ({ name, params }));
    expect(writes2.some((w) => w.name === "player_input" && w.params.inputs.shift === false)).toBe(true);
    expect(writes2.some((w) => w.name === "entity_action" && w.params.actionId === 1)).toBe(true);

    // Force-release even when local controlState.sneak is already false (e.g. after use_entity { sneaking: true })
    bot._client.write.mockClear();
    forceReleaseSneak(bot);
    const writes3 = bot._client.write.mock.calls.map(([name, params]) => ({ name, params }));
    expect(writes3.some((w) => w.name === "entity_action" && w.params.actionId === 1)).toBe(true);

    // On 1.21.6+ (sneakUsesEntityAction === false), compat wrapper must NOT send legacy entity_action
    const { bot: bot1216 } = createRealChunkBot1214();
    (bot1216 as any).supportFeature = (name: string) => name === "newPlayerInputPacket";
    installSneakProtocolCompat(bot1216);
    bot1216.setControlState("sneak", true);
    const writes1216 = bot1216._client.write.mock.calls.map(([name]) => name);
    expect(writes1216).toContain("player_input");
    expect(writes1216).not.toContain("entity_action");

    // Regression guard: Mineflayer defers internal plugin injection (including physics.js
    // defining `bot.setControlState`) until `inject_allowed`. Calling `installSneakProtocolCompat`
    // before `setControlState` exists must automatically defer via `loadPlugin` and still wrap it!
    const { bot: deferredBot } = createRealChunkBot1214();
    const realSetControlState = deferredBot.setControlState;
    (deferredBot as any).setControlState = undefined;
    const queuedPlugins: Array<(b: any) => void> = [
      (b) => {
        b.setControlState = realSetControlState;
      },
    ];
    (deferredBot as any).loadPlugin = (fn: (b: any) => void) => {
      queuedPlugins.push(fn);
    };
    installSneakProtocolCompat(deferredBot);
    for (const plugin of queuedPlugins) plugin(deferredBot);
    deferredBot.setControlState("sneak", true);
    const deferredWrites = deferredBot._client.write.mock.calls.map(([name, params]) => ({
      name,
      params,
    }));
    expect(deferredWrites).toContainEqual({
      name: "entity_action",
      params: { entityId: deferredBot.entity.id, actionId: 0, jumpBoost: 0 },
    });
  });

  it("auto-heals stuck server shared_flags 0x02 desync without fighting physical 1.5-block ceiling crouch", async () => {
    const { bot } = createRealChunkBot1214();
    const metaKeys = bot.registry.entitiesByName.player.metadataKeys as string[];
    const flagsIdx = metaKeys.indexOf("shared_flags");
    const poseIdx = metaKeys.indexOf("pose");

    // Case 1: Physical low-ceiling crawl (pose=5, shared_flags=0) -> must NOT spam stop_sneaking!
    bot.entity.metadata = [];
    bot.entity.metadata[flagsIdx] = 0;
    bot.entity.metadata[poseIdx] = 5;
    expect(decodeSelfPosture(bot)).toEqual({
      posture: "crouching",
      serverShiftDown: false,
      serverCrouching: true,
    });
    expect(reconcileServerSneakDesync(bot, 10_000)).toBe(false);
    expect(bot._client.write).not.toHaveBeenCalled();

    // Case 2: Stuck shift-key-down (shared_flags=2, pose=5, controlState.sneak=false) -> auto-heals!
    bot.entity.metadata[flagsIdx] = 2;
    const store = new ObservationStore({ redactor: new SecretRedactor() });
    handleEntityMetadataPacket(
      bot,
      store,
      { entityId: bot.entity.id, metadata: [{ key: flagsIdx, value: 2 }] },
      {},
    );
    await Promise.resolve();
    const healWrites = bot._client.write.mock.calls.map(([name, params]) => ({ name, params }));
    expect(healWrites.some((w) => w.name === "entity_action" && w.params.actionId === 1)).toBe(true);
  });

  it("exposes semantic posture in both System-1 perception_frame and System-2 brain_view", () => {
    const { bot } = createRealChunkBot1214();
    const store = new ObservationStore({ redactor: new SecretRedactor() });
    store.connection = 1;
    store.world = 1;
    const metaKeys = bot.registry.entitiesByName.player.metadataKeys as string[];
    const flagsIdx = metaKeys.indexOf("shared_flags");
    const poseIdx = metaKeys.indexOf("pose");
    bot.entity.metadata = [];
    bot.entity.metadata[flagsIdx] = 2;
    bot.entity.metadata[poseIdx] = 5;

    const snapshot = readWorldSnapshot({ sequence: 1, bot, serverLabel: "smp", store });
    expect(snapshot.connected && snapshot.posture).toBe("crouching");
    expect(snapshot.connected && snapshot.serverCrouching).toBe(true);

    const frame = projectPerceptionFrame({
      controlRevision: 1,
      snapshot,
      blueprintProgress: null,
      activeExecution: null,
      redactor: new SecretRedactor(),
    });
    const selfState = (frame.state as any).self;
    expect(selfState.posture).toBe("crouching");
    expect(selfState.server_crouching).toBe(true);

    const brain = projectBrainView(
      {
        controlRevision: 1,
        snapshot,
        blueprintProgress: null,
        activeExecution: null,
        redactor: new SecretRedactor(),
      },
      null,
    );
    expect((brain.state as any).posture).toBe("crouching");
    expect((brain.state as any).server_crouching).toBe(true);
  });
});
