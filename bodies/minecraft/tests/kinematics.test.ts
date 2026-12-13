import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";

import {
  computeIdleMicroSway,
  HeadKinematics,
  minimumJerk,
  normalizeAngle,
  smoothLookAngles,
  smoothLookAt,
} from "../src/action/kinematics.js";

function makeLookBot(yaw = 0, pitch = 0) {
  const entity = { position: new Vec3(0, 64, 0), yaw, pitch };
  const samples: Array<{ yaw: number; pitch: number; atMs: number }> = [];
  const started = Date.now();
  const bot = {
    entity,
    look: async (nextYaw: number, nextPitch: number) => {
      entity.yaw = nextYaw;
      entity.pitch = nextPitch;
      samples.push({ yaw: nextYaw, pitch: nextPitch, atMs: Date.now() - started });
    },
  } as unknown as Bot;
  return { bot, entity, samples };
}

describe("HeadKinematics and minimum-jerk smooth look", () => {
  it("evaluates quintic minimum-jerk curve monotonically with zero endpoint slopes", () => {
    expect(minimumJerk(0)).toBe(0);
    expect(minimumJerk(0.5)).toBeCloseTo(0.5, 5);
    expect(minimumJerk(1)).toBe(1);
    let prev = 0;
    for (let i = 1; i <= 20; i++) {
      const val = minimumJerk(i / 20);
      expect(val).toBeGreaterThanOrEqual(prev);
      prev = val;
    }
  });

  it("never executes a 1-tick >45deg aimbot snap even on a full 180deg snappy turn", async () => {
    for (const speed of ["relaxed", "purposeful", "snappy"] as const) {
      const { bot, entity, samples } = makeLookBot(0, 0);
      await smoothLookAngles(bot, Math.PI, 0, { speed });
      expect(samples.length).toBeGreaterThanOrEqual(3);
      let prevYaw = 0;
      for (const sample of samples) {
        const delta = Math.abs(normalizeAngle(sample.yaw - prevYaw));
        expect(delta).toBeLessThan(Math.PI / 4); // strictly < 45° per step
        prevYaw = sample.yaw;
      }
      // Also verify every 50ms Minecraft server-tick window stays strictly below 45°.
      const timeline = [{ yaw: 0, pitch: 0, atMs: 0 }, ...samples];
      for (let i = 0; i < timeline.length; i++) {
        const a = timeline[i]!;
        for (let j = i + 1; j < timeline.length; j++) {
          const b = timeline[j]!;
          if (b.atMs - a.atMs > 50) break;
          expect(Math.abs(normalizeAngle(b.yaw - a.yaw))).toBeLessThan(Math.PI / 4);
        }
      }
      expect(Math.abs(normalizeAngle(entity.yaw - Math.PI))).toBeLessThan(0.02);
    }
  });

  it("completes snappy underfoot downward look rapidly with smooth steps", async () => {
    const { bot, entity, samples } = makeLookBot(0, 0);
    const start = Date.now();
    await smoothLookAngles(bot, 0, -Math.PI / 2, { speed: "snappy" });
    const elapsed = Date.now() - start;
    expect(entity.pitch).toBeCloseTo(-Math.PI / 2, 2);
    expect(samples.length).toBeGreaterThanOrEqual(2);
    expect(elapsed).toBeLessThan(480);
  });

  it("smoothLookAt aims cleanly at target world coordinates and respects cancellation", async () => {
    const { bot, entity } = makeLookBot(0, 0);
    await smoothLookAt(bot, new Vec3(6, 65.62, 0), { speed: "purposeful" });
    // Target is +X (East), where Mineflayer yaw = -PI/2
    expect(Math.abs(normalizeAngle(entity.yaw - -Math.PI / 2))).toBeLessThan(0.05);

    const { bot: bot2, entity: entity2 } = makeLookBot(0, 0);
    await smoothLookAt(bot2, new Vec3(0, 65.62, 6), {
      speed: "relaxed",
      isCancelled: () => true,
    });
    expect(entity2.yaw).toBe(0);
  });

  it("HeadKinematics continuous stepper accelerates smoothly and bounds idle micro-sway", () => {
    const { bot, entity } = makeLookBot(0, 0);
    const kin = new HeadKinematics();
    let maxStep = 0;
    let prev = entity.yaw;
    for (let i = 0; i < 20; i++) {
      kin.step(bot, Math.PI / 2, 0, { speed: "relaxed", dtMs: 50, nowMs: i * 50 });
      maxStep = Math.max(maxStep, Math.abs(normalizeAngle(entity.yaw - prev)));
      prev = entity.yaw;
    }
    expect(maxStep).toBeLessThanOrEqual(0.25);
    expect(Math.abs(normalizeAngle(entity.yaw - Math.PI / 2))).toBeLessThan(0.08);

    const sway = computeIdleMicroSway(1_234);
    expect(Math.abs(sway.yawOffset)).toBeLessThan(0.03);
    expect(Math.abs(sway.pitchOffset)).toBeLessThan(0.015);
  });
});
