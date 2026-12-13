import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AttentionController } from "../src/action/attention.js";
import { moveContinuously } from "../src/action/skills/mobility/locomotion.js";

afterEach(() => {
  vi.useRealTimers();
});

function makeFlatWorldBot(start = new Vec3(0.5, 64, 0.5), yaw = 0) {
  const entity = { position: start.clone(), yaw, pitch: 0, onGround: true, isInWater: false };
  const held = new Map<string, boolean>();
  const bot = {
    entity,
    food: 20,
    blockAt(pos: Vec3) {
      if (pos.y <= 63) return { name: "grass_block", boundingBox: "block" };
      return { name: "air", boundingBox: "empty" };
    },
    look: async (y: number, p: number) => {
      entity.yaw = y;
      entity.pitch = p;
    },
    setControlState(key: string, value: boolean) {
      held.set(key, value);
    },
    clearControlStates() {
      held.clear();
    },
  } as unknown as Bot;
  return { bot, entity, held };
}

describe("Elastic loose-tether companionship and zero crab-walk", () => {
  it("never springs backward like a magnet when a companion stands at 1.25m to talk or hand items", async () => {
    vi.useFakeTimers();
    const { bot, held } = makeFlatWorldBot(new Vec3(0.5, 64, 0.5));
    const attention = new AttentionController();
    let stopped = false;

    const work = moveContinuously(
      bot,
      "follow",
      () => ({ pos: new Vec3(0.5, 64, -0.75), yaw: 0, name: "Eric" }), // 1.25m away
      () => ({ gait: "walk", spacing: "loose", attention }),
      () => stopped,
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(held.get("back")).toBe(false);
    expect(held.get("forward")).toBe(false);
    expect(held.get("left")).toBe(false);
    expect(held.get("right")).toBe(false);

    stopped = true;
    await vi.advanceTimersByTimeAsync(50);
    await work;
  });

  it("stays relaxed inside the open-terrain loose comfort corridor (e.g. 6m) when partner pauses", async () => {
    vi.useFakeTimers();
    const { bot, held } = makeFlatWorldBot(new Vec3(0.5, 64, 0.5));
    const attention = new AttentionController();
    let stopped = false;

    const work = moveContinuously(
      bot,
      "follow",
      () => ({ pos: new Vec3(0.5, 64, -5.5), yaw: 0, name: "Eric" }), // 6m away in open field
      () => ({ gait: "walk", spacing: "loose", attention }),
      () => stopped,
    );
    await vi.advanceTimersByTimeAsync(400);
    expect(held.get("forward")).toBe(false);
    expect(held.get("back")).toBe(false);

    stopped = true;
    await vi.advanceTimersByTimeAsync(50);
    await work;
  });

  it("never presses back (crab-walk) during non-combat travel even while explicitly looking behind", async () => {
    vi.useFakeTimers();
    const { bot, held } = makeFlatWorldBot(new Vec3(0.5, 64, 0.5), Math.PI); // facing South (+Z)
    const attention = new AttentionController();
    attention.setExplicitGaze({ kind: "direction", yaw: Math.PI, pitch: 0 });
    let stopped = false;

    const work = moveContinuously(
      bot,
      "travel",
      () => ({ pos: new Vec3(0.5, 64, -12.5) }), // target North (-Z)
      () => ({ gait: "walk", spacing: "loose", attention }),
      () => stopped,
    );
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(50);
      expect(held.get("back")).toBe(false);
    }

    stopped = true;
    await vi.advanceTimersByTimeAsync(50);
    await work;
  });

  it("auto-promotes catch-up stride when a moving companion pulls >10.5m ahead", async () => {
    vi.useFakeTimers();
    const { bot, held } = makeFlatWorldBot(new Vec3(0.5, 64, 0.5), 0); // facing North (-Z)
    const attention = new AttentionController();
    let stopped = false;
    let partnerZ = -12.0;

    const work = moveContinuously(
      bot,
      "follow",
      () => ({ pos: new Vec3(0.5, 64, partnerZ), yaw: 0, name: "Eric" }),
      () => ({ gait: "walk", spacing: "loose", attention }),
      () => stopped,
    );
    await vi.advanceTimersByTimeAsync(100);
    partnerZ = -13.5; // partner actively moving farther away (>10.5m)
    await vi.advanceTimersByTimeAsync(200);
    expect(held.get("forward")).toBe(true);
    expect(held.get("sprint")).toBe(true);

    stopped = true;
    await vi.advanceTimersByTimeAsync(50);
    await work;
  });
});
