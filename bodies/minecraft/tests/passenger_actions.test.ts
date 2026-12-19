import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import minecraftData from "minecraft-data";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { BodyArbiter } from "../src/action/arbiter.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { interactWithWorldTarget } from "../src/action/skills/logistics/interaction.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { installPassengerLook } from "../src/shared/passenger_look.js";

const load = createRequire(import.meta.url);

// Exercise the actual driver event dependencies. Mocking lookAt with a resolved
// promise would hide the suspended physics loop and the delayed click.
function transport(version: string, seat: string | null, name: string, confirmPower = true) {
  const registry = minecraftData(version);
  const packets: string[] = [];
  const pos = new Vec3(1, 78, 0);
  const block = {
    name, position: pos, type: registry.blocksByName[name]!.id,
    getProperties: () => ({ powered: confirmPower && packets.includes("block_place") }),
    shapes: [[0, 0, 0, 1, 1, 1]],
  };
  const client = Object.assign(new EventEmitter(), {
    state: "play", write: (packet: string) => packets.push(packet),
  });
  const bot = Object.assign(new EventEmitter(), {
    version, registry, supportFeature: registry.supportFeature, _client: client,
    username: "Rider", isAlive: true, health: 20, food: 20,
    game: { gameMode: "survival", dimension: "overworld", minY: -64 },
    entities: {}, players: {}, swingArm() {},
    blockAt: (p: Vec3) => p.floored().equals(pos)
      ? block : { name: "air", type: 0, position: p.floored(), getProperties: () => ({}), shapes: [] },
    entity: {
      id: 1, position: new Vec3(0.51, 76.65, 0.5), velocity: new Vec3(0, 0, 0),
      eyeHeight: 1.62, height: 1.8, yaw: 0, pitch: 0, onGround: true,
      effects: {}, attributes: {}, equipment: [], metadata: [],
    },
  }) as unknown as Bot;
  load("mineflayer/lib/plugins/physics")(bot, { physicsEnabled: false });
  load("mineflayer/lib/plugins/inventory")(bot, {});
  installPassengerLook(bot);
  installPassengerLook(bot);
  bot.emit("login");
  client.emit("position", { x: 0.51, y: 76.65, z: 0.5, flags: {}, yaw: 180, pitch: 0, teleportId: 1 });
  if (seat) {
    Object.assign(bot, { vehicle: { id: 2, name: seat } });
    bot.emit("mount");
  }
  packets.length = 0;
  const arbiter = new BodyArbiter();
  const store = new ObservationStore();
  const submitted = vi.fn();
  const click = (mode = "toggle") => arbiter.runBrainAction(bot, "interact", isCancelled =>
    interactWithWorldTarget(bot, {
      pos, mode, worldRecord: store.worldRecord, store, unreachable: new UnreachableBlocks(),
      isCancelled, onSubmitted: submitted,
    }),
  );
  return { bot, packets, arbiter, click, submitted, end: () => bot.emit("end", "done") };
}

describe.each(["1.21.4", "26.1"])("passenger actions on %s", version => {
  it.each([
    [null, "stone_button"], ["minecart", "stone_button"], ["boat", "lever"],
  ] as const)("clicks once and releases ownership with seat %s and target %s", async (seat, name) => {
    const { bot, packets, click, arbiter, submitted, end } = transport(version, seat, name);
    try {
      const result = await click();
      expect(result.data).toMatchObject({ powered_before: false, powered: true });
      expect(submitted).toHaveBeenCalledTimes(1);
      expect(packets.filter(p => p === "block_place")).toHaveLength(1);
      expect(packets.indexOf("look")).toBeGreaterThanOrEqual(0);
      expect(packets.indexOf("look")).toBeLessThan(packets.indexOf("block_place"));
      await arbiter.runBrainAction(bot, "look", () => bot.look(0.7, 0, false));
      expect(arbiter.isBrainActionActive()).toBe(false);
      if (seat) expect(packets).not.toContain("position");
    } finally { end(); }
  });

  it("does not report a confirmed toggle from the outbound packet alone", async () => {
    const { packets, click, end } = transport(version, "boat", "lever", false);
    try {
      const result = await click();
      expect(result.ok).toBe(false);
      expect(result.data).toMatchObject({ powered_before: false, powered: false });
      expect(packets.filter(p => p === "block_place")).toHaveLength(1);
    } finally { end(); }
  });

  it("sends rotation without a passenger position for precise raycasts", async () => {
    const { packets, click, end } = transport(version, "boat", "lever");
    try {
      expect((await click("raycast_right")).ok).toBe(true);
      expect(packets).toContain("look");
      expect(packets).not.toContain("position");
      expect(packets.filter(p => p === "block_place")).toHaveLength(1);
    } finally { end(); }
  });

  it("cannot click after an interrupted turn, even when the next look wakes the driver", async () => {
    const { bot, packets, arbiter, click, submitted, end } = transport(version, "minecart", "lever");
    try {
      const active = click();
      const interrupted = expect(active).rejects.toThrow(/interrupt/i);
      await vi.waitFor(() => expect(packets).toContain("look"), { interval: 5 });
      arbiter.stopAll(bot);
      await interrupted;
      await arbiter.runBrainAction(bot, "look", () => bot.look(1.3, 0, true));
      expect(submitted).not.toHaveBeenCalled();
      expect(packets).not.toContain("block_place");
    } finally { end(); }
  });
});
