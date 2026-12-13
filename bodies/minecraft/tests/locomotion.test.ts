import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { afterEach, it, expect, vi } from "vitest";
import { AttentionController } from "../src/action/attention.js";
import { moveContinuously } from "../src/action/skills/mobility/locomotion.js";

afterEach(() => {
  vi.useRealTimers();
});

function swimmer(flowBelowBank = false) {
  const entity = {
    yaw: 0,
    pitch: 0,
    isInWater: true,
    onGround: false,
    position: new Vec3(0.5, 62, -9.5),
  };
  const held = new Map<string, boolean>();
  const bot = {
    entity,
    food: 20,
    blockAt({ y, z }: Vec3) {
      if (z === -11 && y === 64) return { name: "grass_block", boundingBox: "block" };
      return {
        name: (z >= -10 || flowBelowBank) && y <= 64 ? "water" : "air",
        boundingBox: "empty",
      };
    },
    look: async (yaw: number, pitch: number) => {
      Object.assign(entity, { yaw, pitch });
    },
    setControlState(key: string, value: boolean) {
      held.set(key, value);
    },
    clearControlStates() {
      held.clear();
    },
  } as unknown as Bot;
  return { bot, held, entity };
}

it.each(["follow", "exit"] as const)(
  "rises before steering under an overhang in %s",
  async (mode) => {
    vi.useFakeTimers();
    const { bot, held, entity } = swimmer(mode === "exit");
    let stopped = false;
    const attention = new AttentionController();
    const work = moveContinuously(
      bot,
      mode,
      () => ({ pos: new Vec3(0.5, 65, -14.5) }),
      () => ({ gait: "walk", spacing: "trail", attention }),
      () => stopped,
    );
    await vi.advanceTimersByTimeAsync(150);
    expect(held.get("forward")).toBe(false);
    expect(held.get("jump")).toBe(true);
    entity.position.y = 64.5;
    await vi.advanceTimersByTimeAsync(50);
    expect(held.get("forward")).toBe(true);
    expect(held.get("jump")).toBe(true);
    stopped = true;
    await vi.advanceTimersByTimeAsync(50);
    await work;
  },
);

it("slows near a view, then looks back without starting to walk", async () => {
  vi.useFakeTimers();
  const { bot, entity, held } = swimmer();
  entity.isInWater = false;
  let yaw = Math.PI / 2;
  let stopped = false;
  const attention = new AttentionController();
  attention.setExplicitGaze({ kind: "direction", yaw, pitch: 0 });
  const work = moveContinuously(
    bot,
    "hold",
    () => ({ pos: entity.position }),
    () => {
      attention.setExplicitGaze({ kind: "direction", yaw, pitch: 0 });
      return { gait: "walk", spacing: "loose", attention };
    },
    () => stopped,
  );
  const first = entity.yaw;
  expect(first).toBeGreaterThan(0);
  expect(first).toBeLessThan(0.25);
  await vi.advanceTimersByTimeAsync(900);
  const near = entity.yaw;
  await vi.advanceTimersByTimeAsync(50);
  expect(Math.abs(entity.yaw - near)).toBeLessThanOrEqual(Math.abs(first) + 0.02);
  expect(entity.yaw).toBeCloseTo(yaw, 1);
  yaw = 0;
  await vi.advanceTimersByTimeAsync(1200);
  expect(entity.yaw).toBeCloseTo(0, 1);
  expect([...held.values()].some(Boolean)).toBe(false);
  stopped = true;
  await vi.advanceTimersByTimeAsync(50);
  await work;
});

it("stays beside a resting partner when they turn to look at different things", async () => {
  vi.useFakeTimers();
  const { bot, entity, held } = swimmer();
  entity.isInWater = false;
  let stopped = false,
    yaw = 0;
  const attention = new AttentionController();
  attention.setExplicitGaze({ kind: "keep" });
  const work = moveContinuously(
    bot,
    "follow",
    () => ({ pos: entity.position.offset(2.6, 0, 0), yaw }),
    () => ({ gait: "walk", spacing: "right", attention }),
    () => stopped,
  );
  for (yaw = 0; yaw < 6.28; yaw += 0.25) {
    await vi.advanceTimersByTimeAsync(50);
    for (const key of ["forward", "back", "left", "right", "sprint"])
      expect(held.get(key)).toBe(false);
  }
  stopped = true;
  await vi.advanceTimersByTimeAsync(50);
  await work;
});
