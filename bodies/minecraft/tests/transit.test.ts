import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { ObservationStore } from "../src/observation/record/store.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { executeAtomicAction } from "../src/action/space.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { mountVehicle, rideMountToTarget } from "../src/action/skills/mobility/vehicles.js";
import {
  handleEntityDestroyPacket,
  handlePositionPacket,
  handleSetPassengersPacket,
  handleWorldTransitionPacket,
} from "../src/observation/ingest/packet_world.js";
import { canSteer, passengerStatus } from "../src/observation/read/passenger.js";
import { attachPacketIngest } from "../src/observation/ingest/packets.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { createFakeBot } from "./fixtures/world.js";
import { OptionHistory } from "../src/policy/cerebellum/option_history.js";
import { assignment } from "./fixtures/activity.js";

function travel() {
  const bot = Object.assign(new EventEmitter(), createFakeBot());
  const store = new ObservationStore();
  const transit = store.mobility.transit;
  const snapshot = () => {
    const view = readWorldSnapshot({
      bot,
      store,
      sequence: 1,
      serverLabel: "test",
      assignmentParams: { partner: "Rider" },
    });
    if (!view.connected) throw Error("No connection");
    return view;
  };
  const relocated = vi.fn();
  const position = (x: number, flags: number | Record<string, boolean> = 0) =>
    handlePositionPacket(store, { x, y: 64, z: 0, flags }, undefined, bot, relocated);
  return { bot, store, transit, snapshot, relocated, position };
}

describe("Position, world and landing", () => {
  it.each([
    ["stone", 1, 0.94, 1.18],
    ["stone_slab", 0.5, -0.17, 1.18],
    ["red_carpet", 0.0625, 1.17, -0.15],
  ] as const)("accepts the actual footprint on a %s edge exactly once", (name, top, x, z) => {
    const { bot, transit, snapshot } = travel();
    const destination = new Vec3(0, 64, 3);
    const guard = assignment({ activity: "guard", destination, radius: 4 });
    const travelTask = assignment({ activity: "travel", destination, until: { distance: 4 } });
    bot.entity.onGround = true;
    bot.entity.position.set(0, 64, 10);
    guard.observe(snapshot(), null);
    bot.__setBlock(0, 64, 0, name, 15, 0, {}, [[0, 0, 0, 1, top, 1]]);
    bot.entity.position.set(x, 64 + top, z);
    transit.enter("login");
    transit.position(bot.entity.position);
    transit.sample(bot.entity.position);
    expect(travelTask.observe(snapshot(), null)).toBeUndefined();
    transit.sample(bot.entity.position);
    const atEdge = snapshot();
    expect(atEdge.mobility.landing).toMatchObject({ phase: "stable", supported: true });
    expect(travelTask.observe(atEdge, null)?.terminal).toBe(true);
    expect(guard.observe(atEdge, null)?.terminal).toBe(false);
    expect(guard.state?.phase).toBe("guarding");
    expect(guard.observe(snapshot(), null)).toBeUndefined();
    bot.entity.onGround = false;
    guard.observe(snapshot(), null);
    expect(guard.state?.phase).toBe("returning");
    expect(guard.state?.result).toBeUndefined();
    const history = new OptionHistory();
    const params = guard.current!.params;
    const airborne = snapshot();
    history.observeDestinationHold(params, airborne, 1);
    const later = airborne.nowMs + 16_000;
    history.observeDestinationHold(params, { ...airborne, nowMs: later }, 1);
    expect(history.getActiveStallNotice(1, later)).toContain("stable footing");
    history.observeDestinationHold(params, { ...atEdge, nowMs: later + 1 }, 1);
    expect(history.getActiveStallNotice(1, later + 1)).toBeUndefined();
  });

  it("requires actual contact with the top face, including across a chunk boundary", () => {
    const { bot, transit, snapshot } = travel();
    bot.entity.onGround = true;
    bot.entity.position.set(16.2, 64.5, 0.5);
    transit.enter("dimension");
    transit.position(bot.entity.position);
    transit.sample(bot.entity.position);
    transit.sample(bot.entity.position);
    const support = () => snapshot().mobility.landing;
    bot.__setBlock(15, 64, 0, "stone_stairs", 15, 0, {}, [[0, 0, 0, 0.9, 0.5, 1]]);
    expect(support()?.supported).toBe(false);
    bot.entity.position.x -= 0.01;
    expect(support()?.supported).toBe(true);
    bot.entity.position.y += 0.03;
    expect(support()?.supported).toBe(false);
    const read = bot.blockAt.bind(bot);
    bot.blockAt = (p) => p.x < 16 ? null : read(p);
    expect(support()).toMatchObject({ chunk_loaded: false, supported: undefined });
  });

  it("records relative corrections without moving the authority barrier or double adding offsets", () => {
    const { bot, store, position, relocated, transit } = travel();
    bot.entity.position.set(5, 64, 0);
    position(0.3, 1);
    position(0.1, { x: true });
    expect(relocated).not.toHaveBeenCalled();
    store.lastDimension = "minecraft:overworld";
    store.mobility.pendingPortalDeparture = {
      dimension: "minecraft:overworld",
      pos: new Vec3(4, 64, 0),
      atMs: Date.now(),
    };
    handleWorldTransitionPacket(bot, store, "respawn", { dimension: "minecraft:the_nether" });
    position(9, 1);
    expect(store.worldRecord.getLandmark("portal_the_nether")?.pos.x).toBe(14);
    expect(transit.landing(false, false)?.cause).toBe("dimension");
    expect(relocated).not.toHaveBeenCalled();
  });
  it("separates known position, unloaded support and late danger without fixed waits", async () => {
    const { bot, store, position, transit, relocated, snapshot } = travel();
    const task = assignment({ activity: "travel", destination: { x: 9, y: 64, z: 0 } });
    const old = { id: 72, name: "zombie", isValid: true, position: new Vec3(10, 64, 0) };
    Object.assign(bot.entities, { 72: old });
    position(9);
    bot.entity.position.set(9, 64, 0);
    expect(relocated).toHaveBeenCalledOnce();
    const loaded = bot.blockAt.bind(bot);
    bot.blockAt = () => null;
    const view = snapshot();
    expect(view.mobility.landing).toMatchObject({ chunk_loaded: false, phase: "position_received" });
    expect(view.mobility.site).toMatchObject({ companion: "unknown", danger: "unknown" });
    expect(task.observe(view, null)).toBeUndefined();
    expect(view.hostiles).toHaveLength(0);
    const attack = vi.fn();
    Object.assign(bot, { attack });
    const result = await executeAtomicAction(
      bot,
      { action: "melee", entity_id: 72 },
      {
        store,
        worldRecord: store.worldRecord,
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      },
    );
    expect(result.ok).toBe(false);
    expect(attack).not.toHaveBeenCalled();
    bot.blockAt = loaded;
    bot.entity.onGround = true;
    transit.sample(bot.entity.position);
    Object.assign(bot.entities, { 72: { ...old } });
    const danger = snapshot();
    expect(danger.hostiles.map((h) => h.id)).toContain(72);
    expect(danger.mobility.site?.danger).toBe("observed");
    expect(task.observe(danger, null)).toBeUndefined();
    transit.sample(bot.entity.position);
    expect(task.observe(snapshot(), null)).toMatchObject({ terminal: true });
  });
});

function ride(name = "boat", index = 0) {
  const { bot, store, transit } = travel();
  const write = vi.fn();
  const vehicle = { id: 9, name, position: new Vec3(0, 64, 0), isValid: true };
  Object.assign(bot, { vehicle, _client: { write } });
  Object.assign(bot.entities, { 9: vehicle });
  const passengers = (ids: number[]) =>
    handleSetPassengersPacket(bot, { entityId: 9, passengers: ids }, undefined, store);
  passengers(index ? [3, bot.entity.id] : [bot.entity.id]);
  const options = { store, timeoutMs: 300, isCancelled: () => false };
  const target = new Vec3(4, 64, 0);
  return { bot, store, transit, write, vehicle, passengers, options, target };
}

describe("An observed seat is not a destination", () => {
  it.each([
    ["minecart", 0],
    ["oak_boat", 1],
    ["armor_stand", 0],
  ] as const)(
    "observes %s seat %d without attempting to steer, jump or dismount",
    async (name, index) => {
      const { bot, store, vehicle, write, target, options, transit } = ride(name, index);
      expect(passengerStatus(bot, store, target)).toMatchObject({ phase: "attached", arrived: false });
      vehicle.position = target.clone();
      transit.moved(vehicle);
      expect((await rideMountToTarget(bot, target, options)).ok).toBe(false);
      expect(write).not.toHaveBeenCalled();
      transit.position(target, undefined, Date.now() + 100);
      bot.entity.position = target.clone();
      expect((await rideMountToTarget(bot, target, options)).ok).toBe(true);
      expect(write).not.toHaveBeenCalled();
    },
  );
  it("uses continuous passenger motion and stable evidence, never one passing sample", () => {
    const { bot, store, transit, vehicle, target } = ride("minecart");
    const start = Date.now();
    const offset = bot.entity.position.minus(vehicle.position);
    vehicle.position = target.minus(offset);
    const observed = transit.moved(vehicle, start + 90)!;
    expect(observed).toEqual(target);
    expect(passengerStatus(bot, store, target)).toMatchObject({ phase: "moving", arrived: false });
    vehicle.position.x += 3;
    transit.moved(vehicle, start + 220);
    transit.moved(vehicle, start + 340);
    expect(passengerStatus(bot, store, target)).toMatchObject({ settled: true, arrived: false });
    vehicle.position.x -= 3;
    transit.moved(vehicle, start + 500);
    expect(passengerStatus(bot, store, target)?.phase).toBe("moving");
    transit.moved(vehicle, start + 620);
    expect(passengerStatus(bot, store, target)).toMatchObject({
      arrived: true,
      position_source: "seat",
    });
  });

  it("pairs boarding poses and consumes the applied server position even when the game listener attaches late", () => {
    const { bot, store, transit } = travel();
    const client = Object.assign(new EventEmitter(), { write: vi.fn() });
    const vehicle = { id: 9, name: "oak_boat", position: new Vec3(0, 64, 0), isValid: true };
    Object.assign(bot, { vehicle, _client: client });
    Object.assign(bot.entities, { 9: vehicle });
    const detach = attachPacketIngest(bot, store, new SecretRedactor());
    const receive = (name: string, fields: Record<string, unknown>) => {
      client.emit("packet", fields, { name, state: "play" });
      client.emit(name, fields);
    };
    client.on("position", ({ x, y, z }) => bot.entity.position.set(x, y, z));
    client.on("sync_entity_position", ({ x, y, z }) => {
      vehicle.position.set(x, y, z);
      bot.emit("entityMoved" as never, vehicle as never);
    });
    receive("position", { x: 0, y: 63.1, z: 0 });
    receive("set_passengers", { entityId: 9, passengers: [bot.entity.id] });
    receive("sync_entity_position", { entityId: 9, x: 0, y: 63.5, z: 0 });
    expect(transit.journey).toMatchObject({
      phase: "attached",
      displacement_m: 0,
      server_motion: false,
    });
    transit.requestMotion(vehicle, new Vec3(1, 63.5, 0));
    receive("sync_entity_position", { entityId: 9, x: 1, y: 63.5, z: 0 });
    expect(bot.entity.position).toEqual(new Vec3(1, 63.1, 0));
    expect(transit.journey).toMatchObject({ phase: "moving", displacement_m: 1, server_motion: false });
    receive("sync_entity_position", { entityId: 9, x: 1, y: 64.5, z: 0 });
    expect(canSteer(bot, store, vehicle)).toBe(false);
    expect(bot.entity.position).toEqual(new Vec3(1, 64.1, 0));
    detach();
    receive("sync_entity_position", { entityId: 9, x: 2, y: 64.5, z: 0 });
    expect(bot.entity.position.x).toBe(1);
  });

  it("relies on a steering echo for progress and yields on an independent correction", () => {
    const { bot, store, transit, vehicle, target } = ride("oak_boat");
    transit.requestMotion(vehicle, target);
    expect(passengerStatus(bot, store, target)).toMatchObject({ displacement_m: 0, arrived: false });
    vehicle.position = target.clone();
    transit.moved(vehicle);
    expect(canSteer(bot, store, vehicle)).toBe(true);
    vehicle.position.z += 1;
    transit.moved(vehicle);
    expect(canSteer(bot, store, vehicle)).toBe(false);
  });

  it("stops driving when a server moves the vehicle or the seat is replaced", async () => {
    const { bot, store, transit, vehicle, options, target, write, passengers } = ride("oak_boat");
    expect(canSteer(bot, store, vehicle)).toBe(true);
    vehicle.position.x = 2;
    transit.moved(vehicle);
    expect(canSteer(bot, store, vehicle)).toBe(false);
    Object.assign(bot.entities, { 9: { ...vehicle } });
    expect(passengerStatus(bot, store)?.phase).toBe("unknown");
    expect((await rideMountToTarget(bot, target, options)).ok).toBe(false);
    expect(write).not.toHaveBeenCalled();
    passengers([]);
    expect(passengerStatus(bot, store)?.phase).toBe("detached");
    expect((await rideMountToTarget(bot, target, options)).ok).toBe(false);
  });
  it("does not promote an unloaded seat, missing entity or lost chunk to an arrival", async () => {
    const { bot, store, options, target } = ride();
    const loaded = bot.blockAt;
    bot.blockAt = () => null;
    expect(passengerStatus(bot, store, target)?.phase).toBe("unknown");
    bot.blockAt = loaded;
    handleEntityDestroyPacket(bot, store, { entityIds: [9] });
    expect(passengerStatus(bot, store, target)?.phase).toBe("unknown");
    expect(store.mobility.transit.takeSeatLoss()).toContain("passenger");
    expect(store.mobility.transit.takeSeatLoss()).toBeUndefined();
    const mount = vi.fn();
    Object.assign(bot, { mount });
    expect((await mountVehicle(bot, { ...options, entityId: 999, target: "boat" })).ok).toBe(false);
    expect(mount).not.toHaveBeenCalled();
  });
});
