import { rejectAction } from "../src/action/evidence.js";
import { writeBlockPlacePacket } from "../src/shared/mineflayer_ext.js";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";
import { Client, states } from "minecraft-protocol";
import minecraftData from "minecraft-data";
import type { Bot } from "mineflayer";
import {
  installJava1214InventoryProtocolCompat,
  writeUseEntityPacket,
} from "../src/shared/mineflayer_ext.js";
import { sendProtocolWindowClick } from "../src/action/skills/stations/window_protocol.js";

function loopback(version: string, compressed: boolean) {
  const registry = minecraftData(version);
  const outgoing = new Client(false, version);
  const receiver = new Client(true, version);
  outgoing.state = receiver.state = states.PLAY;
  if (compressed) outgoing.compressionThreshold = receiver.compressionThreshold = 1;
  const frames: { name: string; params: any }[] = [];
  const errors: Error[] = [];
  outgoing.on("error", (e) => errors.push(e));
  receiver.on("error", (e) => errors.push(e));
  receiver.on("packet", (params, meta) => frames.push({ name: meta.name, params }));
  outgoing.framer.pipe(receiver.splitter);
  const bot = {
    _client: outgoing,
    version,
    registry,
    supportFeature: registry.supportFeature,
  } as unknown as Bot;
  installJava1214InventoryProtocolCompat(bot);
  return { outgoing, bot, frames, errors };
}

for (const version of ["1.21.4", "26.1"]) {
  describe.each([false, true])(`real ${version} compression=%s`, (compressed) => {
    it("emits a single interaction per intent and preserves the heartbeat after station clicks", async () => {
      const { outgoing, bot, frames, errors } = loopback(version, compressed);
      const modern = version === "26.1";
      outgoing.write("keep_alive", { keepAliveId: 31n });
      writeUseEntityPacket(bot, 17, {
        mouse: 2,
        targetOffset: { x: 0, y: 1.4, z: 0 },
        hand: 1,
        sneaking: true,
      });
      writeUseEntityPacket(bot, 18, { mouse: 0 });
      writeUseEntityPacket(bot, 19, { mouse: 1 });
      await sendProtocolWindowClick(
        { bot, windowId: 5, stateId: 8, waitFor: async () => true } as any,
        2,
      );
      outgoing.write("keep_alive", { keepAliveId: 32n });
      await expect.poll(() => frames.length, { timeout: 1200 }).toBe(6);
      expect(errors).toEqual([]);
      expect(frames.map((f) => f.name)).toEqual([
        "keep_alive",
        "use_entity",
        "use_entity",
        modern ? "attack" : "use_entity",
        "window_click",
        "keep_alive",
      ]);
      expect(frames[1].params).toMatchObject({
        target: 17,
        hand: modern ? "off_hand" : 1,
        sneaking: true,
      });
      expect((frames[1].params.location ?? frames[1].params).y).toBeCloseTo(1.4, 3);
      expect(frames[3].params).toMatchObject(modern ? { entityId: 19 } : { target: 19, mouse: 1 });
      expect(frames[4].params.cursorItem?.itemCount ?? 0).toBe(0);
      expect(String(frames[5].params.keepAliveId)).toBe("32");
    });
  });
}

it("handles stack components and empty predictions without inventing component hashes", async () => {
  const { outgoing, frames, errors } = loopback("26.1", false);
  const stack = {
    itemId: 5,
    itemCount: 2,
    components: [{ type: "damage", data: 5 }],
    removeComponents: [],
  };
  outgoing.write("window_click", {
    windowId: 0,
    stateId: 4,
    slot: 8,
    mouseButton: 0,
    mode: 0,
    changedSlots: [{ location: 8, item: { itemCount: 0 } }],
    cursorItem: stack,
  });
  outgoing.write("keep_alive", { keepAliveId: 35n });
  await expect.poll(() => frames.length, { timeout: 800 }).toBe(2);
  expect(errors).toEqual([]);
  expect(frames[0].params.cursorItem == null).toBe(true);
  expect(frames[0].params.changedSlots[0].item == null).toBe(true);
});

for (const version of ["1.21.4", "26.1"]) {
  it.each([false, true])(
    `round trips manual writes on ${version}, compression=%s`,
    async (compressed) => {
      const { outgoing, frames, bot, errors } = loopback(version, compressed);
      const location = new Vec3(4, 70, -2);
      const flags = { onGround: true, hasHorizontalCollision: false };
      const cases: [string, Record<string, unknown>][] = [
        ["position", { x: 1, y: 64, z: 2, flags }],
        ["look", { yaw: 30, pitch: -15, flags }],
        ["entity_action", { entityId: 3, actionId: 8, jumpBoost: 0 }],
        ["entity_action", { entityId: 3, actionId: 3, jumpBoost: 0 }],
        ["player_input", { inputs: { jump: true, sprint: true, shift: false } }],
        ["block_dig", { location, face: 1, status: 0, sequence: 2 }],
        ["enchant_item", { windowId: 2, enchantment: 1 }],
        ["name_item", { name: "Tool" }],
        ["select_trade", { slot: 3 }],
        ["set_beacon_effect", { primary_effect: 1, secondary_effect: null }],
        ["edit_book", { hand: 7, pages: ["one", "two"], title: "Notebook" }],
        [
          "update_sign",
          { location, isFrontText: true, text1: "entry", text2: "", text3: "", text4: "" },
        ],
        ["arm_animation", { hand: 1 }],
        ["use_item", { hand: 0, sequence: 4, rotation: { x: 0, y: 0 } }],
        ["close_window", { windowId: 1 }],
      ];
      for (const [name, fields] of cases) outgoing.write(name, fields);
      writeBlockPlacePacket(bot, location, 1, { x: 0.25, y: 1, z: 0.5 });
      outgoing.write("keep_alive", { keepAliveId: 41n });
      await expect.poll(() => frames.length, { timeout: 1200 }).toBe(cases.length + 2);
      expect(errors).toEqual([]);
      expect(frames.map((f) => f.name)).toEqual([
        ...cases.map(([n]) => n),
        "block_place",
        "keep_alive",
      ]);
      expect(frames[2].params.actionId).toBe("start_fall_flying");
      expect(frames[3].params.actionId).toBe("start_sprinting");
      expect(frames[4].params.inputs.jump).toBe(true);
      expect(frames[10].params).toMatchObject({ hand: 7, pages: ["one", "two"] });
      expect(frames[11].params.text1).toBe("entry");
      expect(frames.at(-2)!.params.location).toMatchObject(location);
      expect(String(frames.at(-1)!.params.keepAliveId)).toBe("41");
    },
  );
}

it("gates only actions that need an unverified schema before window takeover", () => {
  const data = minecraftData("26.1");
  const protocol = structuredClone((data as any).protocol);
  protocol.play.toServer.types.packet_window_click[1].push({ name: "extension", type: "i32" });
  const currentWindow = { id: 7 };
  const bot = {
    registry: { protocol },
    supportFeature: data.supportFeature,
    currentWindow,
  } as unknown as Bot;
  expect(
    rejectAction(bot, { action: "station", mode: "anvil:repair", target: "iron_helmet" }),
  ).toContain("window_click");
  expect(rejectAction(bot, { action: "look", yaw: 0, pitch: 0 })).toBeUndefined();
  expect(bot.currentWindow).toBe(currentWindow);
});

it("does not advertise a click when the named slot format has changed", () => {
  const registry = minecraftData("26.1");
  const protocol = structuredClone((registry as any).protocol);
  protocol.types.HashedSlot[1].push({ name: "revision", type: "i32" });
  const bot = { registry: { protocol }, supportFeature: registry.supportFeature } as unknown as Bot;
  expect(rejectAction(bot, { action: "chest", mode: "store" })).toContain("window_click");
  expect(rejectAction(bot, { action: "window", mode: "inspect" })).toBeUndefined();
  expect(rejectAction(bot, { action: "interact", entity_id: 4 })).toBeUndefined();
});

it("keeps reads available when the negotiated connection lacks a serverbound schema", () => {
  const bot = { protocolVersion: "775", registry: {} } as unknown as Bot;
  expect(rejectAction(bot, { action: "window", mode: "inspect" })).toBeUndefined();
  expect(rejectAction(bot, { action: "window", mode: "click" })).toContain("window_click");
});

it("checks only requested packets and never falls back to interaction on a distinct attack layout", () => {
  const data = minecraftData("26.1");
  const protocol = structuredClone((data as any).protocol);
  const packets = protocol.play.toServer.types;
  const attack = packets.packet_attack;
  let attackReads = 0;
  Object.defineProperty(packets, "packet_attack", {
    get() {
      attackReads++;
      return [attack[0], [...attack[1], { name: "extension", type: "i32" }]];
    },
  });
  const bot = { registry: { protocol } } as unknown as Bot;
  expect(rejectAction(bot, { action: "look", yaw: 0 })).toBeUndefined();
  Object.assign(bot, { inventory: { items: () => [{ name: "bucket", count: 1 }] } });
  expect(rejectAction(bot, { action: "hunt", target: "milk_bucket" })).toBeUndefined();
  expect(attackReads).toBe(0);
  expect(rejectAction(bot, { action: "hunt", target: "leather" })).toContain("attack");
  expect(rejectAction(bot, { action: "melee", entity_id: 5 })).toContain("attack");
  expect(attackReads).toBeGreaterThan(0);
  expect(rejectAction(bot, { action: "look", yaw: 1 })).toBeUndefined();
});
