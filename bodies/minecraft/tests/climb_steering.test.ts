import pathfinder from "mineflayer-pathfinder";
import loadBlock from "prismarine-block";
import { Vec3 } from "vec3";
import { afterEach, expect, it, vi } from "vitest";
import { AttentionController } from "../src/action/attention.js";
import { moveContinuously } from "../src/action/skills/mobility/locomotion.js";
import {
  attachNativeRouteControls,
  buildDoorAwareMovements,
} from "../src/action/skills/primitives/navigation.js";
import { installTestPhysics } from "./fixtures/navigation.js";
import { makeVoxelBot } from "./fixtures/voxel_navigation.js";

const blocks = loadBlock("1.21.4");

function verticalPassage(pos: Vec3, direction: number, bottom: number) {
  const bot = makeVoxelBot({
    pos,
    attachRealPathfinder: true,
    blockAtName: (x, y, z) => {
      if (x === 0 && z === 0 && y >= bottom && y <= 70) return y < 68 ? "ladder" : "air";
      if (x > 0 && x <= 7 && z === 0 && y >= 64 && y <= 66) return "air";
      if (x === 0 && z * direction > 0 && z * direction <= 7 && y >= 68 && y <= 70) return "air";
      return "stone";
    },
  });
  const facing = direction === 1 ? "north" : "south";
  const { shapes } = blocks.fromProperties("ladder", { facing, waterlogged: "false" }, 0);
  const read = bot.blockAt;
  bot.blockAt = point => {
    const block = read(point);
    if (block?.name === "ladder") block.shapes = shapes;
    return block;
  };
  bot.entity.onGround = pos.y === bottom;
  bot.entity.yaw = Math.PI / 2;
  const tick = installTestPhysics(bot);
  const detach = attachNativeRouteControls(bot);
  return { bot, tick, detach };
}

afterEach(() => vi.useRealTimers());

async function traverse(
  mode: "follow" | "move",
  start: Vec3,
  target: Vec3,
  direction: number,
  bottom = 64,
) {
  vi.useFakeTimers({ now: 100_000 });
  const { bot, tick, detach } = verticalPassage(start, direction, bottom);
  let cancelled = false;
  const attention = new AttentionController();
  const follow = mode === "follow" && moveContinuously(
    bot, "follow", () => ({ pos: target, name: "Companion" }),
    () => ({ gait: "walk", spacing: "trail", attention }), () => cancelled,
  );
  let climbed = 0;
  let lowest = start.y;
  try {
    if (!follow) {
      bot.pathfinder.setMovements(buildDoorAwareMovements(bot, "cautious"));
      bot.pathfinder.setGoal(new pathfinder.goals.GoalBlock(target.x, target.y, target.z));
    }
    for (let i = 0; i < 120; i++) {
      await vi.advanceTimersByTimeAsync(50);
      bot.emit("physicsTick");
      const before = bot.entity.position.y;
      tick();
      const here = bot.entity.position;
      lowest = Math.min(lowest, here.y);
      climbed += Math.max(here.y - before, 0);
      if (bot.entity.onGround && here.distanceTo(target) <= 3) break;
    }
    expect(bot.entity.position.y).toBe(target.y);
    expect(bot.entity.onGround).toBe(true);
    expect(bot.entity.position.distanceTo(target)).toBeLessThanOrEqual(3);
    expect(bot.dig).not.toHaveBeenCalled();
    expect(bot.placeBlock).not.toHaveBeenCalled();
    return { climbed, lowest };
  } finally {
    cancelled = true;
    await vi.advanceTimersByTimeAsync(150);
    detach();
    if (follow) expect((await follow).reason).toBe("interrupted");
  }
}

for (const mode of ["follow", "move"] as const) {
  it.each([
    [6.5, 64, 1], [0.31, 64, -1], [0.31, 65.33, 1],
    [0.31, 66.6, -1], [0.31, 67.1, 1], [0.31, 67.8, -1],
  ])(`${mode} climbs from (%f, %f) and lands beyond the lip facing %i`, async (x, y, direction) => {
    await traverse(mode, new Vec3(x, y, 0.5), new Vec3(0.5, 68, 0.5 + 5 * direction), direction);
  });

  it.each([1, -1])(`${mode} descends and leaves the shaft without climbing the wall (%i)`, async direction => {
    const start = new Vec3(0.5, 67.65, 0.5);
    const target = new Vec3(6.5, 64, 0.5);
    const { climbed } = await traverse(mode, start, target, direction);
    expect(climbed).toBeCloseTo(0);
  });

  it.each([1, -1])(`${mode} takes a lateral exit above the shaft floor (%i)`, async direction => {
    const start = new Vec3(0.5, 67.65, 0.5);
    const target = new Vec3(6.5, 64, 0.5);
    const { lowest } = await traverse(mode, start, target, direction, 59);
    expect(lowest).toBeGreaterThanOrEqual(target.y - 0.6);
  });
}
