import { Vec3 } from "vec3";
import { afterEach, expect, it, vi } from "vitest";
import { AttentionController } from "../src/action/attention.js";
import { moveContinuously } from "../src/action/skills/mobility/locomotion.js";
import { landingStride } from "../src/observation/read/clearance.js";
import { reachedLanding } from "../src/observation/read/destination.js";
import { makeVoxelBot } from "./fixtures/voxel_navigation.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([
  { cell: new Vec3(0, 64, 0), dx: 1, dz: 1, radius: 1 },
  { cell: new Vec3(-7, 11, -15), dx: -1, dz: 1, radius: 0.5 },
  { cell: new Vec3(3, 70, -4), dx: 1, dz: -1, radius: 0.6 },
  { cell: new Vec3(-2, -20, 5), dx: -1, dz: -1, radius: 1 },
])("takes the remaining step along two walls within $radius blocks", async ({ cell, dx, dz, radius }) => {
  vi.useFakeTimers();
  const corner = cell.offset(dx < 0 ? 0.98 : 0, 0, dz < 0 ? 0.98 : 0);
  const start = corner.offset(dx * 0.83, 0, dz * 0.7);
  const bot = makeVoxelBot({
    pos: start,
    attachRealPathfinder: true,
    blockAtName: (x, y, z) => y < cell.y || x === cell.x - dx || z === cell.z - dz ? "stone" : "air",
  });
  const attention = new AttentionController();
  bot.entity.yaw = Math.atan2(dx, dz);
  const controls = vi.spyOn(bot, "setControlState");
  let settled = false;
  const walk = moveContinuously(bot, "travel", () => ({ pos: corner }),
    () => ({ gait: "walk", spacing: "loose", attention }), () => false,
    { arrivalRange: radius }).then(result => { settled = true; return result; });
  await vi.advanceTimersByTimeAsync(500);
  const started = controls.mock.calls.some(([key, value]) => key === "forward" && value);
  const premature = settled;
  bot.entity.position = corner.offset(dx * 0.34, 0, dz * 0.34);
  await vi.advanceTimersByTimeAsync(500);
  expect(started).toBe(true);
  expect(premature).toBe(false);
  expect((await walk).reason).toBe("arrived");
  expect(reachedLanding(bot, corner, radius)).toBe(true);
});

it.each(["edge", "unloaded", "hazard", "unsupported", "airborne", "other floor"] as const)(
  "rejects an invalid final stride at the %s",
  reason => {
    const target = new Vec3(7, 64, -4);
    const bot = makeVoxelBot({
      pos: target.offset(0.85, reason === "other floor" ? 3 : 0, 0.8),
      blockAtName: (x, y, z) => {
        if (reason === "unloaded" && y === target.y + 1) return null;
        if (reason === "hazard" && y === target.y) return "fire";
        if (reason === "unsupported") return "air";
        if (reason === "other floor" && y === 66) return "stone";
        return y < target.y || x < target.x || z < target.z ? "stone" : "air";
      },
    });
    bot.entity.onGround = reason !== "airborne";
    // At an elevated edge even a legal horizontal centre can miss the 3D radius.
    const goal = reason === "edge" ? target.offset(0, 0.45, 0) : target;
    const radius = reason === "other floor" ? 6 : 0.5;
    expect(landingStride(bot, goal, radius)).toBeNull();
    expect(reachedLanding(bot, goal, radius)).toBe(false);
  },
);
