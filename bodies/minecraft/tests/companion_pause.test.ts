import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AmbientPresenceController } from "../src/action/ambient.js";
import { AttentionController } from "../src/action/attention.js";
import * as terrain from "../src/action/eqs.js";
import { CompanionMotion } from "../src/action/skills/mobility/companion_motion.js";

// Supply one proposed stand, leaving movement, collision and attention decisions real.
function pause(stand: Vec3) {
  const feet = new Vec3(0.5, 64, 0.5);
  const blocked = new Set<string>();
  const bot = {
    entity: { id: 1, position: feet, width: 0.6, height: 1.8, onGround: true, yaw: 0, pitch: 0 },
    time: { timeOfDay: 18_000 },
    game: { dimension: "minecraft:overworld" },
    entities: {},
    players: {},
    blockAt(pos: Vec3) {
      const cell = pos.floored();
      if (cell.equals(new Vec3(4, 64, -1))) {
        return { name: "campfire", boundingBox: "empty", getProperties: () => ({ lit: true }) };
      }
      if (cell.y < 64 || cell.equals(stand.floored().offset(0, -1, 0)) || blocked.has(cell.toString()))
        return { name: "stone", boundingBox: "block" };
      return { name: "air", boundingBox: "empty", light: 15, skyLight: 15 };
    },
  } as unknown as Bot;
  const motion = new CompanionMotion();
  const ambient = new AmbientPresenceController();
  const controls = {
    gait: "walk",
    spacing: "trail",
    ambient,
    attention: new AttentionController(),
    allowAmbientDrift: true,
  };
  const peer = { pos: new Vec3(-1.5, 64, 0.5), yaw: Math.PI / 2 };
  vi.spyOn(terrain, "evaluateAffordanceStandSpot").mockReturnValue(stand);
  const tick = (now: number) => motion.step(bot, peer, controls, now);
  tick(10_000);
  return { bot, blocked, ambient, peer, tick };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("A pause in a shared journey", () => {
  it.each([
    ["a different level", new Vec3(2.5, 65, 0.5)],
    ["outside the current formation", new Vec3(3.5, 64, 1.5)],
  ] as const)("looks without walking to %s and does not trigger its own return", (_, stand) => {
    const { tick, ambient } = pause(stand);
    const step = tick(14_000);
    expect(ambient.getActiveSummary(14_000)?.mode).toBe("glance");
    expect(step.delta.norm()).toBe(0);
    expect(tick(14_100).delta.norm()).toBe(0);
  });

  it("inspects the whole optional walk, even past the first few strides", () => {
    const { bot, ambient, blocked } = pause(new Vec3(5.5, 64, 0.5));
    blocked.add(new Vec3(4, 64, 0).toString());
    const glance = ambient.update({
      bot,
      mode: "hold",
      anchorPos: bot.entity.position,
      allowAmbientDrift: true,
      hasDanger: false,
      gazeIsNatural: true,
      nowMs: 14_000,
    });
    expect(glance.moveTo).toBeNull();
    expect(glance.lookTarget?.pos).toBeDefined();
  });

  it("rechecks sheltered positions and leaves the assigned companion in charge of distance", () => {
    const { bot, tick, ambient } = pause(new Vec3(2.5, 64, 0.5));
    Object.assign(bot, { isRaining: true });
    vi.spyOn(terrain, "evaluateShelterEqs").mockReturnValue(new Vec3(4.5, 64, 0.5));
    expect(tick(10_450).delta.x).toBeLessThan(3);
    expect(ambient.getActiveSummary(10_450)?.mode).not.toBe("shelter");
  });

  it("does not immediately retry a drift interrupted by another action", () => {
    const { ambient, tick } = pause(new Vec3(2.5, 64, 0.5));
    expect(tick(14_000).delta.norm()).toBeGreaterThan(1);
    ambient.clearActive(14_050);
    expect(tick(15_600).delta.norm()).toBe(0);
  });

  it("checks access from the proposed position back to the companion", () => {
    const { blocked, tick } = pause(new Vec3(1.5, 64, 2.5));
    blocked.add(new Vec3(-1, 64, 1).toString());
    expect(tick(14_000).delta.norm()).toBe(0);
  });

  it("keeps reachable interests, rechecks a closing route and follows a real departure", () => {
    const { blocked, peer, tick } = pause(new Vec3(2.5, 64, 0.5));
    expect(tick(14_000).delta.x).toBeGreaterThan(1);
    blocked.add(new Vec3(1, 64, 0).toString());
    expect(tick(14_100).delta.norm()).toBe(0);
    peer.pos = new Vec3(-7.5, 64, 0.5);
    const next = tick(14_200);
    expect(next.purpose).toBe("rejoin");
    expect(next.delta.x).toBeLessThan(0);
  });
});
