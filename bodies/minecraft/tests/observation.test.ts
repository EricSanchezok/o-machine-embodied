import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { applyInventoryPacket } from "../src/observation/ingest/inventory.js";
import { attachPacketIngest } from "../src/observation/ingest/packets.js";
import { attachWorldEventIngest } from "../src/observation/ingest/world_events.js";
import { readChanges } from "../src/observation/read/changes.js";
import { readEntities, readPlayers } from "../src/observation/read/entities.js";
import { readCommandNodes, readServer, readWorld } from "../src/observation/read/server.js";
import { ChangeHistory } from "../src/observation/record/changes.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { readBreathing, readSelf, readSelfCombatVitals } from "../src/observation/read/self.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { executeWorldQuery } from "../src/observation/read/query.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { syncInventoryWithServer } from "../src/action/inventory_resync.js";

const require = createRequire(import.meta.url);
const version = "1.21.4";
const registry = require("prismarine-registry")(version);
const protocol = require("minecraft-protocol");
const writer = protocol.createSerializer({ state: "play", version, isServer: true });
const reader = protocol.createDeserializer({ state: "play", version, isServer: false });

function fixture() {
  const client = Object.assign(new EventEmitter(), { username: "Emily", write: vi.fn() });
  const bot = Object.assign(new EventEmitter(), {
    version,
    registry,
    supportFeature: (key: string) => registry.supportFeature(key),
    _client: client,
    username: "Emily",
    health: 20,
    food: 20,
    QUICK_BAR_START: 36,
    findBlocks: () => [],
    findBlock: () => null,
    blockAt: () => null,
  }) as unknown as Bot;
  require("mineflayer/lib/plugins/entities.js")(bot);
  require("mineflayer/lib/plugins/inventory.js")(bot, { hideErrors: true });
  client.emit("login", { entityId: 5 });
  bot.entity.position = new Vec3(0, 64, 0);
  const store = new ObservationStore();
  function receive(name: string, params: unknown) {
    const data = reader.parsePacketBuffer(writer.createPacketBuffer({ name, params })).data;
    client.emit("packet", data.params, { name, state: "play" });
    client.emit(name, data.params);
  }
  return { bot, store, client, receive };
}

describe("server timing for active effects", () => {
  function effectTrial() {
    const { bot, store, client } = fixture();
    const detach = attachWorldEventIngest(bot, store);
    const tick = (age: number) => {
      Object.assign(bot, { time: { age, timeOfDay: 6000 } });
      bot.emit("time");
    };
    const apply = (duration: number, effectId = 1) =>
      client.emit("entity_effect", { entityId: bot.entity.id, effectId, duration, amplifier: 0 });
    const raw = () => readSelf(bot, store).effects as Record<string, Record<string, unknown>>;
    const active = () => readSelfCombatVitals(bot, store.effectClock).active_effects;
    return { bot, store, client, tick, apply, detach, raw, active };
  }

  it("preserves server durations and estimates only elapsed world ticks for the last update", () => {
    const { bot, client, tick, apply, detach, raw, active } = effectTrial();
    tick(900);
    apply(72);
    tick(925);
    expect(raw()[1]).toMatchObject({ duration: 72, estimated_remaining_ticks: 47 });
    expect(active()[0]).toMatchObject({
      duration_s: 4, reported_ticks: 72, estimated_remaining_ticks: 47, estimate_at_ms: expect.any(Number),
    });
    expect(bot.entity.effects[1]).not.toHaveProperty("estimated_remaining_ticks");
    apply(72);
    expect(raw()[1]?.estimated_remaining_ticks).toBe(72);
    tick(1000);
    expect(active()[0]).toMatchObject({ estimated_remaining_ticks: 0 });
    client.emit("remove_entity_effect", { entityId: bot.entity.id, effectId: 1 });
    expect(active()).toEqual([]);
    expect(raw()[1]).toBeUndefined();
    detach();
  });

  it("never borrows timing across an unobserved start, reset or reversed clock", () => {
    const { tick, apply, raw, active, store, detach } = effectTrial();
    apply(280);
    tick(30);
    expect(active()[0]).not.toHaveProperty("estimated_remaining_ticks");
    apply(321);
    apply(-1, 5);
    tick(42);
    expect(raw()[5]).toMatchObject({ indefinite: true, duration: -1 });
    expect(raw()[5]).not.toHaveProperty("estimated_remaining_ticks");
    expect(raw()[1]?.estimated_remaining_ticks).toBe(309);
    tick(10);
    tick(94);
    expect(raw()[1]).not.toHaveProperty("estimated_remaining_ticks");
    apply(120);
    store.resetWorld();
    tick(110);
    expect(raw()[1]).not.toHaveProperty("estimated_remaining_ticks");
    detach();
    apply(240);
    expect(raw()[1]).not.toHaveProperty("estimated_remaining_ticks");
  });
});

describe("Minecraft observation fidelity", () => {
  it.each([true, false])(
    "forgets aggression, active effects and death on a new spawn (explicit removal %s)",
    (removed) => {
      const { bot, store, client } = fixture();
      const detach = attachPacketIngest(bot, store, new SecretRedactor());
      const entity = { ...bot.entity, id: 24, uuid: "one", isValid: true, name: "wolf" };
      bot.entities[24] = entity;
      const spawn = () =>
        client.emit("packet", { entityId: 24 }, { name: "spawn_entity", state: "play" });
      spawn();
      const ref = store.entityRef(24)!;
      store.combat.markProvokedNeutral(24);
      store.combat.updateEntityCombatMeta(24, { handActive: true });
      store.combat.recordDamageDealt({
        targetId: 24,
        targetRef: ref,
        target: "wolf",
        via: "direct",
        atMs: Date.now(),
      });
      store.combat.recordDeath(entity, ref, Date.now());
      if (removed)
        client.emit("packet", { entityIds: [24] }, { name: "entity_destroy", state: "play" });
      spawn();
      const next = store.entityRef(24)!;
      expect(next).not.toBe(ref);
      expect(store.combat.isNeutralProvoked(24)).toBe(false);
      expect(store.combat.getEntityCombatMeta(24)).toBeUndefined();
      expect(store.combat.observedDeath(entity, next)).toBe(false);
      expect(store.combat.observedDeath(entity, ref)).toBe(true);
      expect(store.combat.recentCombat(Date.now())).toMatchObject([
        { target_ref: ref, death_observed_at_ms: expect.any(Number) },
      ]);
      detach();
    },
  );

  it("attributes air to the current player, including recovery above water", () => {
    const { bot, receive, store } = fixture();
    const detach = attachPacketIngest(bot, store, new SecretRedactor());
    const self = bot.entity;
    Object.assign(self, { isInWater: true });
    Object.assign(bot, { blockAt: (p: Vec3) => ({ name: p.y >= 65 ? "air" : "water" }) });
    Object.assign(bot.entities, { 25: { id: 25, name: "cow", metadata: [] } });
    const key = registry.entitiesByName.player.metadataKeys.indexOf("air_supply");
    const air = (entityId: number, value: number) =>
      receive("entity_metadata", { entityId, metadata: [{ key, type: "int", value }] });
    air(5, 300);
    air(25, 75);
    expect(readBreathing(bot, store)).toMatchObject({ oxygen: 20, isSubmerged: false });
    air(5, 135);
    const observed = store.air;
    air(25, 300);
    expect(store.air).toBe(observed);
    expect(store.previousAir?.ticks).toBe(300);
    expect(readBreathing(bot, store).oxygen).toBe(9);
    Object.assign(self, { isInWater: false });
    bot._client.emit("packet", {}, { name: "position", state: "play" });
    expect(store.air).toBe(observed);
    air(5, 120);
    expect(store.previousAir).toBeNull();
    expect(readBreathing(bot, store).oxygen).toBe(8);
    store.resetWorld();
    expect(readBreathing(bot, store).airTicks).toBeNull();
    expect(store.previousAir).toBeNull();
    detach();
  });

  it("does not refresh last seen or retain mutable coordinates when reading", () => {
    const { bot, store } = fixture();
    Object.assign(bot.players, {
      Guest: { entity: { position: new Vec3(1, 64, 2), yaw: 0, pitch: 0, metadata: [] } },
    });
    const snapshot = readWorldSnapshot({ bot, store, sequence: 1, serverLabel: null });
    expect(store.worldRecord.getLandmark("player_guest")).toBeUndefined();
    bot.entity.position.x = 8;
    expect(snapshot.connected && snapshot.position.x).toBe(0);
  });

  it("never requests a server click to read inventory", async () => {
    const { bot, store, client } = fixture();
    await executeWorldQuery({ kind: "inventory" }, { bot, store });
    expect(client.write).not.toHaveBeenCalled();
  });

  it("does not accept an unrelated reply or turn a timeout into success", async () => {
    const { bot, client } = fixture();
    const first = syncInventoryWithServer(bot, 30);
    client.emit("window_items", { windowId: 13, stateId: 1, items: [] });
    expect(await first).toBe(false);
    expect(await syncInventoryWithServer(bot, 30)).toBe(false);
  });

  it("counts the same 441 matches across different page sizes", async () => {
    const { bot, store } = fixture();
    const positions = Array.from(
      { length: 441 },
      (_, i) => new Vec3((i % 21) - 10, 64, Math.floor(i / 21) - 10),
    );
    Object.assign(bot, {
      findBlocks: ({ count }: { count: number }) => positions.slice(0, count),
      blockAt: (position: Vec3) => ({
        position,
        name:
          position.y === 64 && Math.abs(position.x) <= 10 && Math.abs(position.z) <= 10
            ? "chest"
            : "air",
        getProperties: () => ({}),
      }),
    });
    for (const limit of [5, 40, 150]) {
      const { data } = await executeWorldQuery(
        { kind: "blocks", query: "chest", radius: 16, limit },
        { bot, store },
      );
      expect(data.total_matched).toBe(441);
    }
  });
});

it("uses the current player's slots in a shared window exactly once", async () => {
  const { bot, store } = fixture();
  const inventory = bot.inventory.slots;
  Object.assign(inventory, { 36: { slot: 36, name: "apple", count: 3 } });
  const slots = Array(63).fill(null);
  slots[54] = { slot: 54, name: "apple", count: 11 };
  slots[0] = { slot: 0, name: "apple", count: 18 };
  Object.assign(bot, { currentWindow: { id: 3, inventoryStart: 27, slots } });
  const { data } = await executeWorldQuery({ kind: "inventory" }, { bot, store });
  expect(data.totals).toEqual({ apple: 11 });
});

it("keeps repeated ingredients and recognizes recipe display ids", async () => {
  const { bot, store } = fixture();
  const dye = {
    type: "composite",
    data: [{ type: "item", data: registry.itemsByName.blue_dye.id }],
  };
  const result = {
    type: "item_stack",
    data: { itemId: registry.itemsByName.diamond.id, itemCount: 3 },
  };
  const recipe = {
    displayId: 92,
    display: { type: "crafting_shapeless", data: { ingredients: [dye, dye], result } },
  };
  store.serverRecipes.ingestPacket("recipe_book_add", { entries: [{ recipe }] }, registry);
  const { data } = await executeWorldQuery(
    { kind: "recipes", query: "diamond", limit: 150 },
    { bot, store },
  );
  expect(data.results).toContainEqual(
    expect.objectContaining({
      source: "server",
      item: "diamond",
      result_count: 3,
      ingredients: { blue_dye: 2 },
    }),
  );
  store.serverRecipes.ingestPacket("recipe_book_remove", { recipeIds: [92] }, registry);
  expect(store.serverRecipes.size()).toBe(0);
});

it("invalidates a removed container across a replacement, unload and respawn", async () => {
  const { bot, store, client } = fixture();
  const detachWorld = attachWorldEventIngest(bot, store);
  const detachPackets = attachPacketIngest(bot, store, new SecretRedactor());
  const position = new Vec3(-1, 65, 8);
  const world = store.worldRecord;
  world.recordContainerContents(position, { apple: 7 });
  const ref=store.blockRef(position);
  const chest={name:"chest",position,stateId:3010};
  bot.emit("blockUpdate",chest,chest);
  expect(store.blockRef(position)).not.toBe(ref);
  expect(world.getContainerAt(position)).toBeUndefined();
  world.recordContainerContents(position, { apple: 7 });
  bot.emit("blockUpdate", { name: "chest", position }, { name: "air", position });
  expect(world.getContainerAt(position)).toBeUndefined();
  world.recordContainerContents(position, { carrot: 5 });
  bot.emit("chunkColumnUnload", new Vec3(-16, 0, 0));
  expect(world.getContainerAt(position)).toBeUndefined();
  world.recordContainerContents(position, { apple: 2 });
  client.emit("packet", { dimension: "the_nether" }, { name: "respawn", state: "play" });
  expect(world.getContainerAt(position)).toBeUndefined();
  detachPackets();
  detachWorld();
});

it("keeps the last root, nested arguments, namespaces and explicit clear messages", async () => {
  const { bot, client, store } = fixture();
  const detach = attachPacketIngest(bot, store, new SecretRedactor());
  const node = (name: string, children: number[] = [], flags = 5) => ({
    flags,
    children,
    extraNodeData: { name },
  });
  const roots = Array.from({ length: 250 }, (_, i) => node("alpha" + i));
  const nodes = [
    node(
      "",
      Array.from({ length: 252 }, (_, i) => i + 1),
      0,
    ),
    ...roots,
    node("zmarket", [253], 1),
    node("test:zmarket"),
    node("buy", [254], 1),
    node("item", [], 6),
  ];
  client.emit("declare_commands", { rootIndex: 0, nodes });
  const { data } = await executeWorldQuery({ kind: "commands", query: "zmarket" }, { bot, store });
  expect(data.advertised_roots).toBe(252);
  expect(data.commands).toContain("zmarket buy <item>");
  expect(data.commands).toContain("test:zmarket");
  client.emit("action_bar", { text: "open" });
  expect(store.getLastActionBar()?.text).toBe("open");
  client.emit("action_bar", { text: "" });
  expect(store.getLastActionBar()).toBeNull();
  detach();
});

it("retains two identical messages across cue pruning and reports an expired interval", async () => {
  const history = new ChangeHistory();
  const message = { text: "price 5" };
  history.record("chat", message, 100);
  history.record("chat", message, 101);
  message.text = "price 9";
  const first = history.read(0, 102);
  expect(first.events.map((e) => e.data.text)).toEqual(["price 5", "price 5"]);
  expect(first.continuous).toBe(true);
  const expired = history.read(0, 61_000);
  expect(expired.continuous).toBe(false);
  expect(expired.events).toHaveLength(0);
  expect(expired.earliest_revision).toBe(3);
});

it("does not treat an unlisted profile as a listed user", async () => {
  const { bot, store, receive } = fixture();
  const uuid = "00000000-0000-4000-8000-000000000123";
  receive("player_info", {
    action: { add_player: true, update_listed: true },
    data: [{ uuid, player: { name: "Guest", properties: [] }, listed: 1 }],
  });
  const snapshot = () => readWorldSnapshot({ bot, store, sequence: 1, serverLabel: null });
  expect(snapshot()).toMatchObject({ onlinePlayers: ["Guest"] });
  receive("player_info", { action: { update_listed: true }, data: [{ uuid, listed: 0 }] });
  expect(snapshot()).toMatchObject({ onlinePlayers: [] });
  expect(bot.players.Guest).toBeDefined();
});

it("isolates menu generations, stale updates and cursor packets from the player slots", async () => {
  const { bot, store } = fixture();
  const apply = (kind: string, p: Record<string, unknown>) =>
    applyInventoryPacket(bot, store, kind, p);
  const slots = Array(63).fill(null);
  const apple = (itemCount: number) => ({ itemId: registry.itemsByName.apple.id, itemCount });
  Object.assign(bot, { currentWindow: { id: 4, inventoryStart: 27, slots } });
  apply("open_window", { windowId: 4, windowTitle: "A" });
  const generation = store.inventory.window?.instance;
  const items = Array(63).fill({ itemCount: 0 });
  items[54] = apple(11);
  apply("window_items", { windowId: 4, stateId: 12, items });
  apply("set_slot", { windowId: 4, stateId: 11, slot: 54, item: apple(1) });
  apply("set_cursor_item", { contents: apple(2) });
  expect(store.inventory.cursor?.count).toBe(2);
  expect(store.inventory.player.get(36)?.count).toBe(11);
  // Mineflayer can keep the delayed window delta. The accepted state is authoritative.
  slots[54] = { name: "apple", count: 1, slot: 54 };
  Object.assign(bot, { quickBarSlot: 0 });
  expect((await executeWorldQuery({ kind: "inventory" }, { bot, store })).data).toMatchObject({
    totals: { apple: 11 },
    held_item: { slot: 36, count: 11 },
    items: [{ slot: 36, count: 11 }],
  });
  const snapshot = readWorldSnapshot({ bot, store, sequence: 2, serverLabel: null });
  expect(snapshot).toMatchObject({ inventoryCounts: { apple: 11 }, heldItem: "apple" });
  apply("close_window", { windowId: 4 });
  apply("open_window", { windowId: 4, windowTitle: "B" });
  apply("set_slot", { windowId: 4, stateId: 13, slot: 54, item: apple(2) });
  expect(store.inventory.window?.instance).not.toBe(generation);
  expect(store.inventory.player.get(36)?.count).toBe(11);
  expect(store.inventory.window?.slots).toHaveLength(0);
  expect(store.history.read(0).events.at(-1)?.data.reason).toBe("reused_window");
});

it("tracks an update followed by a clear and records duplicate sounds while excluding private data", async () => {
  const { bot, client, store } = fixture();
  const secret = new SecretRedactor();
  secret.register("ExamplePrivate");
  const detach = attachPacketIngest(bot, store, secret);
  const take = (name: string, data: unknown) =>
    client.emit("packet", data, { name, state: "play" });
  take("set_title_text", { text: "A" });
  expect(store.server.has("set_title_text")).toBe(true);
  take("clear_titles", {});
  expect(store.server.has("set_title_text")).toBe(false);
  take("sound_effect", { sound: "ding" });
  take("sound_effect", { sound: "ding" });
  take("store_cookie", { value: "hidden" });
  take("custom_payload", { channel: "test:unknown", data: Buffer.from("hidden") });
  take("player_chat", { plainMessage: "ExamplePrivate", signature: "hidden" });
  const { events } = store.history.read(0);
  expect(events.filter((e) => e.kind === "sound_effect")).toHaveLength(2);
  expect(JSON.stringify(events)).not.toMatch(/hidden|ExamplePrivate/);
  expect(events.find((e) => e.kind === "custom_payload")?.data).toMatchObject({
    channel: "test:unknown",
    bytes: 6,
  });
  detach();
  const previous = store.revision;
  take("sound_effect", { sound: "ding" });
  expect(store.revision).toBe(previous);
});

it("does not leak old commands, entity identities or pricing between connections", async () => {
  const { bot, client, store } = fixture();
  const detach = attachPacketIngest(bot, store, new SecretRedactor());
  const take = (name: string, params: unknown) =>
    client.emit("packet", params, { name, state: "play" });
  take("spawn_entity", { entityId: 12 });
  const old = store.trackedEntities.get(12);
  take("entity_destroy", { entityIds: [12] });
  take("spawn_entity", { entityId: 12 });
  expect(store.trackedEntities.get(12)).not.toBe(old);
  store.setAvailableCommands(["market"], 1);
  take("set_title_text", { text: "20 coins" });
  const before = store.revision;
  take("start_configuration", {});
  expect(store.trackedEntities.has(12)).toBe(false);
  expect(store.getAvailableCommands().commands).toEqual([]);
  expect(store.history.read(before).continuous).toBe(false);
  expect(store.server.size).toBe(0);
  detach();
});

it("checks current roster and tracked player counts separately", async () => {
  const { bot, store } = fixture();
  for (let i = 0; i < 30; i++) {
    const username = i === 0 ? bot.username : "player" + i;
    const uuid = String(i);
    const entity = i > 0 && i <= 3 ? { uuid, id: i + 30, position: new Vec3(i / 7, 65, 2) } : null;
    if (entity) Object.assign(bot.entities, { [entity.id]: entity });
    Object.assign(bot.players, { [username]: { username, uuid, entity, listed: true } });
  }
  const seen = readPlayers(bot, store);
  expect(seen.filter((row) => row.listed)).toHaveLength(30);
  expect(seen.filter((row) => !row.self && row.listed)).toHaveLength(29);
  expect(seen.filter((row) => !row.self && row.tracked)).toHaveLength(3);
});

it("reads, replaces and clears sidebar scores from real 1.21.4 packets", async () => {
  const { bot, store, receive } = fixture();
  const detach = attachPacketIngest(bot, store, new SecretRedactor());
  const sidebar = async () =>
    (await executeWorldQuery({ kind: "hud" }, { bot, store })).data.scoreboard;
  const score = { scoreName: "coins", itemName: "Guest", value: 13 };
  receive("scoreboard_objective", {
    action: 0,
    name: "coins",
    type: 0,
    displayText: { type: "string", value: "Coins" },
  });
  receive("scoreboard_display_objective", { position: 1, name: "coins" });
  receive("scoreboard_score", score);
  expect(await sidebar()).toEqual({ title: "Coins", lines: ["Guest 13"] });
  receive("scoreboard_score", {
    ...score,
    value: 0,
    display_name: { type: "string", value: "Visitor" },
  });
  expect(await sidebar()).toEqual({ title: "Coins", lines: ["Visitor 0"] });
  receive("reset_score", { entity_name: "Guest", objective_name: "coins" });
  expect(await sidebar()).toEqual({ title: "Coins", lines: [] });
  receive("scoreboard_objective", { action: 1, name: "coins" });
  expect(await sidebar()).toBeNull();
  detach();
});

it("counts all matching containers and returns a detached inspection", async () => {
  const { bot, store } = fixture();
  const positions = Array.from({ length: 100 }, (_, i) => new Vec3(i % 10, 64, Math.floor(i / 10)));
  Object.assign(bot, {
    findBlocks: ({ count }: { count: number }) => positions.slice(0, count),
    blockAt: (position: Vec3) => ({
      position,
      name: positions.some((pos) => pos.equals(position)) ? "chest" : "air",
    }),
  });
  const first = positions[0]!;
  store.worldRecord.recordContainerContents(first, { apple: 7 });
  const { data } = await executeWorldQuery(
    { kind: "containers", radius: 16, limit: 5 },
    { bot, store },
  );
  expect(data.total_matched).toBe(100);
  const [nearest] = data.containers as { known_items: Record<string, number> }[];
  nearest!.known_items.apple = 0;
  expect(store.worldRecord.getContainerAt(first)?.items.apple).toBe(7);
});

it("keeps the constraints of command arguments without exposing profile properties", async () => {
  const { bot, store, client } = fixture();
  const detach = attachPacketIngest(bot, store, new SecretRedactor());
  const nodes = [
    { flags: 0, children: [1] },
    { flags: 1, extraNodeData: { name: "market" }, children: [2] },
    {
      flags: 6,
      extraNodeData: {
        name: "quantity",
        parser: "brigadier:integer",
        properties: { min: 1, max: 3 },
      },
      children: [],
    },
  ];
  client.emit("declare_commands", { rootIndex: 0, nodes });
  const tree = readCommandNodes(store, "market");
  expect(tree[2]?.extraNodeData).toMatchObject(nodes[2]!.extraNodeData!);
  client.emit(
    "packet",
    { data: [{ player: { name: "Test", properties: [{ value: "private texture" }] } }] },
    { name: "player_info", state: "play" },
  );
  expect(JSON.stringify(store.history.read(0))).not.toContain("private texture");
  detach();
});

it("does not give an unloaded cell a biome, maximum light or a darkness warning", () => {
  const { bot, store } = fixture();
  Object.assign(bot, { world: { getBiome: () => 0 } });
  const snapshot = readWorldSnapshot({ bot, store, sequence: 14, serverLabel: null });
  expect(snapshot).toMatchObject({ biome: "unknown", lightLevel: null });
  if (snapshot.connected) expect(snapshot.hazards).not.toContain("dark_area_needs_torch");
});

it("keeps previous inspection data and menu reads detached from mutable live objects", async () => {
  const { bot, store } = fixture();
  const slots = Array(63).fill(null);
  const item = {
    itemId: registry.itemsByName.paper.id,
    itemCount: 1,
    components: [{ type: "custom_name", data: { type: "string", value: "ticket" } }],
  };
  const items = Array(63).fill({ itemCount: 0 });
  items[4] = item;
  Object.assign(bot, { currentWindow: { id: 1, title: "store", inventoryStart: 27, slots } });
  applyInventoryPacket(bot, store, "open_window", { windowId: 1, windowTitle: "store" });
  applyInventoryPacket(bot, store, "window_items", { windowId: 1, stateId: 3, items });
  slots[4] = { name: "stone", count: 2 };
  applyInventoryPacket(bot, store, "set_slot", {
    windowId: 1,
    stateId: 2,
    slot: 4,
    item: { itemId: 1, itemCount: 2 },
  });
  const menu = async () => (await executeWorldQuery({ kind: "window" }, { bot, store })).data;
  const first = await menu();
  expect(first.slots).toMatchObject([{ slot: 4, item: { name: "paper", custom_name: "ticket" } }]);
  const returned = (first.slots as { item: { custom_name: string } }[])[0]!;
  returned.item.custom_name = "changed by reader";
  expect((await menu()).slots).toMatchObject([{ slot: 4, item: { custom_name: "ticket" } }]);
});

it("attributes damage to the actual entity lifetime and counts position-filtered sounds in blocks", async () => {
  const { bot, store, client } = fixture();
  const detach = attachPacketIngest(bot, store, new SecretRedactor());
  const take = (name: string, packet: unknown) =>
    client.emit("packet", packet, { name, state: "play" });
  Object.assign(bot.entities, {
    7: { id: 7, position: new Vec3(1, 64, 0), name: "cow", type: "animal" },
  });
  take("spawn_entity", { entityId: 7 });
  const current = readEntities(bot, store, { query: "cow" })[0]!;
  const position = bot.entity.position;
  expect(readChanges(store, 0, { query: "damage_event" }, position).events).toEqual([]);
  take("damage_event", { entityId: 7, sourceCauseId: 10, sourceDirectId: 0 });
  take("sound_effect", { x: 8, y: 512, z: 0 });
  const sounds = readChanges(store, 0, { query: "sound_effect", radius: 2 }, position);
  expect(sounds.events).toHaveLength(1);
  const hits = readChanges(store, 0, { query: "damage_event", ref: current.ref }, position);
  expect(hits.events[0]?.data).toMatchObject({ caused_by: 9, direct_source: null });
  take("entity_destroy", { entityIds: [7] });
  take("spawn_entity", { entityId: 7 });
  expect(readEntities(bot, store, { ref: current.ref })).toEqual([]);
  detach();
});

it("does not present superseded border, title, map or resource pack evidence as current", async () => {
  const { bot, store, client } = fixture();
  const detach = attachPacketIngest(bot, store, new SecretRedactor());
  const take = (name: string, packet: unknown) =>
    client.emit("packet", packet, { name, state: "play" });
  take("initialize_world_border", { x: 0, z: 0, newDiameter: 500 });
  take("world_border_center", { x: 15, z: -17 });
  take("world_border_size", { diameter: 350 });
  expect(readWorld(bot, store).border).toMatchObject({ x: 15, z: -17, newDiameter: 350 });
  take("add_resource_pack", { uuid: "optional", url: "https://localhost/private" });
  expect(readServer(bot, store, "pack:optional")[0]?.value).toMatchObject({
    requested: true,
    applied: null,
  });
  take("remove_resource_pack", { uuid: "optional" });
  expect(readServer(bot, store, "pack:optional")).toEqual([]);
  take("map", { itemDamage: 5, columns: 2, x: 1, y: 2, data: Buffer.from([11, 12]) });
  take("map", { itemDamage: 5, columns: 1, x: 2, y: 2, data: Buffer.from([0]) });
  expect(store.maps.get("5")?.slice(256, 259)).toEqual([null, 11, 0]);
  take("set_title_text", { text: "Sample" });
  take("respawn", {});
  expect(readWorld(bot, store).border).toBeNull();
  expect(store.server.has("set_title_text")).toBe(false);
  expect(JSON.stringify(store.history.read(0))).not.toContain("/private");
  detach();
});

it("distinguishes standard channel declarations from private or invalid plugin messages", async () => {
  const { bot, client, store } = fixture();
  const detach = attachPacketIngest(bot, store, new SecretRedactor());
  const payload = (channel: string, data: Buffer) =>
    client.emit("packet", { channel, data }, { name: "custom_payload", state: "configuration" });
  payload("minecraft:register", Buffer.from("shop:prices\u0000shop:orders\u0000"));
  payload("shop:prices", Buffer.from("opaque vendor data"));
  payload("minecraft:register", Buffer.from([255, 1, 3]));
  payload("minecraft:unregister", Buffer.from("shop:orders"));
  expect(store.server.get("registered_channels")).toEqual(["shop:prices"]);
  const events = store.history.read(0).events;
  expect(events[2]?.data.reason).toBe("invalid_channel_list");
  expect(JSON.stringify(events)).not.toContain("opaque vendor data");
  client.emit("packet", { x: 3, z: -1 }, { name: "map_chunk", state: "play" });
  client.emit(
    "packet",
    { biomes: [{ position: { x: 3, z: -1 }, data: Buffer.from([1]) }] },
    { name: "chunk_biomes", state: "play" },
  );
  expect(store.columns.get("3,-1")?.biomes).toBe(false);
  detach();
});

it("links out-of-order replies to their input and previous tree without requesting completions", () => {
  const { bot, client, store } = fixture();
  const serializer = protocol.createSerializer({ state: "play", version, isServer: false });
  Object.assign(client, { state: "play", serializer });
  const detach = attachPacketIngest(bot, store, new SecretRedactor());
  const tree = (name: string) =>
    client.emit("declare_commands", {
      rootIndex: 0,
      nodes: [
        { flags: 0, children: [1, 2] },
        { flags: 5, children: [], extraNodeData: { name } },
        { flags: 9, children: [], redirectNode: 1, extraNodeData: { name: "alias" } },
      ],
    });
  const send = (name: string, params: unknown) =>
    serializer.emit("data", serializer.createPacketBuffer({ name, params }));
  const reply = (transactionId: number) =>
    client.emit(
      "packet",
      { transactionId, start: 4, length: 1, matches: [{ match: "apple" }] },
      { name: "tab_complete", state: "play" },
    );
  tree("market");
  const treeRevision = store.revision;
  send("tab_complete", { transactionId: 8, text: "/market a" });
  send("tab_complete", { transactionId: 9, text: "/market b" });
  reply(9);
  tree("shop");
  reply(8);
  send("tab_complete", { transactionId: 10, text: "/login PrivateValue" });
  reply(10);
  send("tab_complete", { transactionId: 11, text: "/shop c" });
  store.completions.get(11)!.expires = 0;
  reply(11);
  const events = store.history.read(0).events;
  const replies = events.filter((e) => e.kind === "tab_complete").map((e) => e.data);
  expect(replies).toMatchObject([
    { transactionId: 9, input: "/market b", tree_revision: treeRevision, tree_changed: false },
    { transactionId: 8, input: "/market a", tree_revision: treeRevision, tree_changed: true },
    { request_unknown: true },
    { request_unknown: true },
  ]);
  expect(JSON.stringify(events)).not.toContain("PrivateValue");
  expect(events[0]?.data.tree).toMatchObject({
    nodes: [{}, { extraNodeData: { name: "market" } }, { redirectNode: 1 }],
  });
  expect(readCommandNodes(store, "alias")).toMatchObject([
    { index: 0 },
    { index: 2, redirectNode: 1 },
    { index: 1, extraNodeData: { name: "shop" } },
  ]);
  const uuid = "12345678-1234-4123-b123-123456789000";
  client.emit(
    "packet",
    { uuid, url: "https://localhost/private" },
    { name: "add_resource_pack", state: "play" },
  );
  send("resource_pack_receive", { uuid, result: 0 });
  expect(store.server.get("pack:" + uuid)).toMatchObject({ client_response: 0, applied: null });
  expect(client.write).not.toHaveBeenCalled();
  detach();
  expect(serializer.listenerCount("data")).toBe(0);
});

it("continues a frozen public result across updates and invalidates it on a world change", () => {
  const { bot, store } = fixture();
  const query = (args: unknown) => executeWorldQuery(args, { bot, store }).data;
  store.setAvailableCommands(["a", "b", "c"], 3);
  const first = query({ kind: "commands", limit: 1 });
  store.setAvailableCommands(["d"], 1);
  store.record("declare_commands", { commands: ["d"] });
  const second = query({ kind: "commands", cursor: first.next_cursor, limit: 1 });
  expect(second).toMatchObject({ commands: ["b"], revision: first.revision, total_matched: 3 });
  expect(query({ kind: "commands" })).toMatchObject({ commands: ["d"] });
  expect(() => query({ kind: "commands", cursor: first.next_cursor })).toThrow(/unavailable/);
  store.resetWorld();
  expect(() => query({ kind: "commands", cursor: second.next_cursor })).toThrow(/unavailable/);
  for (const invalid of [
    { kind: "entities", shape: "surface" },
    { kind: "blocks", shape: "ray" },
    { kind: "self", radius: 3 },
    { kind: "commands", cursor: "old", query: "a" },
    { kind: "world", center: { x: 1, y: 2, z: 3 } },
    { kind: "players", bogus: true },
  ]) {
    expect(() => query(invalid)).toThrow();
  }
});

it("separates the observed interruption from the current inventory and expires it", () => {
  const { bot, store } = fixture();
  const event = {
    target_ref: store.entityRef(24, "wolf"),
    weapon: "stone_sword",
    held_item: null,
    at_ms: Date.now(),
  };
  const inventory = () => executeWorldQuery({ kind: "inventory" }, { bot, store }).data;
  store.combat.recordMeleeInterruption(event);
  expect(inventory()).toMatchObject({ recent_melee_interruption: event });
  store.combat.recordMeleeInterruption({ ...event, at_ms: event.at_ms - 30_001 });
  expect(inventory()).not.toHaveProperty("recent_melee_interruption");
});

it("keeps observation rows private and keeps block states visible", () => {
  const { bot, store } = fixture();
  store.inventory.player.set(36, {
    name: "paper",
    count: 1,
    slot: 36,
    custom_name: "/login TestSecret",
    is_custom: true,
  });
  const inventory = executeWorldQuery({ kind: "inventory" }, { bot, store }).data;
  expect(JSON.stringify(inventory)).not.toContain("TestSecret");
  Object.assign(bot, {
    blockAt: () => ({ name: "oak_door", shapes: [], getProperties: () => ({ open: false }) }),
  });
  expect(
    executeWorldQuery({ kind: "blocks", shape: "point" }, { bot, store }).data.blocks,
  ).toMatchObject([{ properties: { open: false } }]);
});

it("distinguishes an empty light section from one the server has not sent", () => {
  const { bot, store, client } = fixture();
  Object.assign(bot, {
    game: { minY: -64, height: 384, dimension: "overworld" },
    blockAt: () => ({ name: "air", shapes: [], light: 0, skyLight: 15 }),
  });
  const detach = attachPacketIngest(bot, store, new SecretRedactor());
  const point = () =>
    (
      executeWorldQuery({ kind: "blocks", shape: "point" }, { bot, store }).data.blocks as unknown[]
    )[0];
  client.emit(
    "packet",
    { x: 0, z: 0, skyLightMask: [[0, 512]], blockLightMask: [], blockLight: [] },
    { name: "map_chunk", state: "play" },
  );
  expect(point()).toMatchObject({ light: null, sky_light: 15 });
  client.emit(
    "packet",
    { chunkX: 0, chunkZ: 0, emptyBlockLightMask: [512n] },
    { name: "update_light", state: "play" },
  );
  expect(point()).toMatchObject({ light: 0, sky_light: 15 });
  client.emit("packet", { x: 0, z: 0 }, { name: "unload_chunk", state: "play" });
  expect(point()).toMatchObject({ light: null, sky_light: null });
  detach();
});

it("preserves previous registry meanings across reconfiguration but discards them on reconnect", () => {
  const { bot, store, client } = fixture();
  const detach = attachPacketIngest(bot, store, new SecretRedactor());
  const take = (name: string, data: unknown) =>
    client.emit("packet", data, { name, state: "configuration" });
  const apply = (key: string) => {
    take("registry_data", { id: "sample", entries: [{ key }] });
    take("tags", { tags: [{ tagType: "test", tags: [{ tagName: key, entries: [0] }] }] });
    take("finish_configuration", {});
  };
  apply("one");
  const seen = store.registryVersion;
  take("start_configuration", {});
  apply("two");
  const history = store.history.read(0);
  expect(history.gap).toBe("configuration_changed");
  expect(
    history.events.filter((e) => e.kind === "registry_data").map((e) => e.data.registry_version),
  ).toEqual([seen, seen + 1]);
  expect(JSON.stringify(readServer(bot, store, "registry:sample", true))).not.toContain('"one"');
  expect(JSON.stringify(readServer(bot, store, "tags", true))).toContain('"two"');
  expect(JSON.stringify(history.events)).toContain('"one"');
  store.clearConnectionState();
  expect(store.history.read(0).events).toHaveLength(0);
  detach();
});

it("uses each item once across alternative slots and exposes every catalog layout", () => {
  const { bot, store } = fixture();
  const recipe = {
    displayId: 1001,
    display: {
      type: "crafting_shapeless",
      data: {
        ingredients: [["apple", "carrot"], ["apple"]],
        result: { item: "example_product", count: 2 },
      },
    },
  };
  store.serverRecipes.ingestPacket("recipe_book_add", { entries: [{ recipe }] }, registry);
  const read = () =>
    executeWorldQuery({ kind: "recipes", query: "example_product" }, { bot, store }).data.results;
  store.inventory.player.set(12, { slot: 12, name: "apple", count: 1, is_custom: false });
  expect(read()).toMatchObject([{ craftable_now: false }]);
  store.inventory.player.set(13, { slot: 13, name: "carrot", count: 1, is_custom: false });
  expect(read()).toMatchObject([
    { craftable_now: true, needs_table: false, ingredients: { apple: 1, carrot: 1 } },
  ]);
  const details = executeWorldQuery(
    { kind: "recipes", query: "stick", detail: true },
    { bot, store },
  ).data;
  expect(details.total_matched as number).toBeGreaterThan(1);
});

it("reconstructs motion, window replacements and unloads from an ordered delayed read", () => {
  const { bot, store, client } = fixture();
  const off = attachWorldEventIngest(bot, store);
  const disconnect = attachPacketIngest(bot, store, new SecretRedactor());
  const take = (name: string, data: unknown) =>
    client.emit("packet", data, { name, state: "play" });
  const start = store.revision;
  take("map_chunk", { x: 0, z: 0 });
  const slots = Array(63).fill(null);
  for (let i = 0; i < 8; i++) {
    bot.entity.position.set(i + 0.25, 64, 2.5);
    bot.emit("move");
    const windowId = (i % 2) + 1;
    Object.assign(bot, {
      currentWindow: { id: windowId, inventoryStart: 27, slots, title: String(i) },
    });
    take("open_window", { windowId, windowTitle: String(i) });
    const items = Array(63).fill({ itemCount: 0 });
    items[0] = { itemId: registry.itemsByName.apple.id, itemCount: i + 1 };
    take("window_items", { windowId, stateId: 1, items });
    if (i !== 7) take("close_window", { windowId });
  }
  take("unload_chunk", { x: 0, z: 0 });
  const events = [];
  let page = executeWorldQuery(
    { kind: "changes", since_revision: start, limit: 3 },
    { bot, store },
  ).data;
  for (;;) {
    expect(page.continuous).toBe(true);
    events.push(
      ...(page.events as { kind: string; data: Record<string, unknown>; revision: number }[]),
    );
    if (!page.next_cursor) break;
    page = executeWorldQuery(
      { kind: "changes", cursor: page.next_cursor, limit: 3 },
      { bot, store },
    ).data;
  }
  expect(events.map((e) => e.revision)).toEqual(
    Array.from({ length: store.revision - start }, (_, i) => start + i + 1),
  );
  const motions = events.filter((e) => e.kind === "player_motion");
  expect(motions).toHaveLength(8);
  expect(motions.at(-1)?.data.pos).toEqual(
    executeWorldQuery({ kind: "self" }, { bot, store }).data.pos,
  );
  const opens = events.filter((e) => e.kind === "open_window");
  expect(new Set(opens.map((e) => e.data.instance)).size).toBe(8);
  const last = events.filter((e) => e.kind === "window_items").at(-1)!;
  const current = executeWorldQuery({ kind: "window" }, { bot, store }).data;
  expect(current).toMatchObject({
    instance: last.data.instance,
    title: "7",
    slots: [{ slot: 0, item: { name: "apple", count: 8 } }],
  });
  expect(events.at(-1)?.kind).toBe("unload_chunk");
  expect(readWorld(bot, store).columns).toHaveLength(0);
  off();
  disconnect();
});

it("retains advertised syntax when only a denial arrived, with separate player and system evidence", async () => {
  const { ChatIngest } = await import("../src/observation/ingest/chat.js");
  const { bot, store, client } = fixture();
  const redactor = new SecretRedactor();
  const off = attachPacketIngest(bot, store, redactor);
  const notice = vi.fn();
  const chat = new ChatIngest(store, redactor, { onSystemNotice: notice });
  const msg = "You do not have permission";
  const commands = () => executeWorldQuery({ kind: "commands" }, { bot, store }).data;
  client.emit("declare_commands", {
    rootIndex: 0,
    nodes: [
      { flags: 0, children: [1] },
      { flags: 5, children: [], extraNodeData: { name: "market" } },
    ],
  });
  const original = commands();
  client.emit(
    "packet",
    { senderUuid: "guest", plainMessage: msg },
    { name: "player_chat", state: "play" },
  );
  chat.handleIncomingSystemMessage(bot, msg, "chat");
  expect(notice).not.toHaveBeenCalled();
  client.emit("packet", { content: msg }, { name: "system_chat", state: "play" });
  chat.handleIncomingSystemMessage(bot, msg, "system");
  expect(notice).toHaveBeenCalledOnce();
  expect(commands()).toMatchObject({
    commands: ["market"],
    tree_revision: original.tree_revision,
    advertised_at: original.advertised_at,
  });
  expect(store.history.read(Number(original.revision)).events.map((e) => e.kind)).toEqual([
    "player_chat",
    "system_chat",
  ]);
  expect(client.write).not.toHaveBeenCalled();
  off();
});

it("keeps a player profile distinct from tracking, display name, team, and list state", () => {
  const { bot, store, receive } = fixture();
  const uuid = "00000000-0000-4000-8000-000000000123";
  receive("player_info", {
    action: { add_player: true, update_listed: true },
    data: [{ uuid, player: { name: "Guest", properties: [] }, listed: 1 }],
  });
  const profile = bot.players.Guest!;
  const entity = { id: 8, uuid, position: new Vec3(1, 64, 0) };
  Object.assign(bot.entities, { 8: entity });
  Object.assign(profile, { entity, displayName: "Welcome" });
  Object.assign(bot, { teamMap: { Guest: { name: "red" } } });
  expect(readPlayers(bot, store)).toMatchObject([
    { display_name: "Welcome", team: "red", listed: true, tracked: true },
  ]);
  Object.assign(profile, { displayName: "New name" });
  Object.assign(bot, { teamMap: { Guest: { name: "blue" } } });
  delete bot.entities[8];
  expect(readPlayers(bot, store)).toMatchObject([
    { display_name: "New name", team: "blue", listed: true, tracked: false, pos: null },
  ]);
  receive("player_info", { action: { update_listed: true }, data: [{ uuid, listed: 0 }] });
  expect(readPlayers(bot, store)).toMatchObject([{ listed: false }]);
  receive("player_remove", { players: [uuid] });
  expect(readPlayers(bot, store)).toHaveLength(0);
});

it("preserves an unknown state id without turning it into air or a known opening", () => {
  const { bot, store } = fixture();
  Object.assign(bot, {
    blockAt: () => ({ name: "", stateId: 987654, shapes: [], boundingBox: "empty" }),
  });
  const read = executeWorldQuery(
    { kind: "blocks", shape: "point", include_air: true },
    { bot, store },
  ).data;
  expect(read).toMatchObject({
    blocks: [],
    total_matched: null,
    coverage: {
      complete: false,
      unrecognized_cells: 1,
      unrecognized_states: [{ state_id: 987654, pos: { x: 0, y: 64, z: 0 } }],
    },
  });
  expect(
    executeWorldQuery({ kind: "world", shape: "slice", radius: 1 }, { bot, store }).data,
  ).toMatchObject({ unavailable_cells: 9 });
});

it("expires a timed title without deleting its history or inventing an observation", () => {
  vi.useFakeTimers();
  try {
    const { bot, store, client } = fixture();
    const detach = attachPacketIngest(bot, store, new SecretRedactor());
    const hud = () => executeWorldQuery({ kind: "hud" }, { bot, store }).data;
    client.emit(
      "packet",
      { fadeIn: 0, stay: 10, fadeOut: 0 },
      { name: "set_title_time", state: "play" },
    );
    client.emit("packet", { text: "Arrival" }, { name: "set_title_text", state: "play" });
    const shown = hud();
    expect(shown.title).toMatchObject({ text: "Arrival" });
    vi.advanceTimersByTime(501);
    expect(hud()).toMatchObject({ title: null, revision: shown.revision });
    expect(store.history.read(0).events.at(-1)?.data.text).toBe("Arrival");
    client.emit("packet", { reset: true }, { name: "clear_titles", state: "play" });
    expect(store.server.has("set_title_time")).toBe(false);
    detach();
  } finally {
    vi.useRealTimers();
  }
});

it("measures a steady view across motion, wraparound, a slow pan and a world reset", () => {
  const { bot, store } = fixture();
  const off = attachWorldEventIngest(bot, store);
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  const observe = (time: number, yaw: number) => {
    now.mockReturnValue(time);
    bot.entity.yaw = yaw;
    bot.entity.pitch = 0;
    bot.entity.position.x++;
    bot.emit("move");
    const snapshot = readWorldSnapshot({ bot, store, sequence: 1, serverLabel: "bank" });
    if (!snapshot.connected) throw Error("missing world");
    return snapshot.steadyViewMs;
  };
  try {
    expect(observe(1_000, Math.PI - 0.05)).toBe(0);
    expect(observe(3_000, -Math.PI + 0.04)).toBe(2_000);
    expect(observe(6_000, -Math.PI + 0.13)).toBe(5_000);
    expect(observe(6_500, -Math.PI + 0.23)).toBe(0);
    store.resetWorld();
    expect(observe(8_000, -Math.PI + 0.23)).toBe(0);
  } finally {
    now.mockRestore();
    off();
  }
});
