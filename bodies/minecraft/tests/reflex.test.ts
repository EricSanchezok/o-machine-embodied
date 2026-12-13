import { BodyArbiter } from "../src/action/arbiter.js";
import { BreathingReflex } from "../src/policy/reflex/reflex.js";
import { describe, expect, it } from "vitest";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { ObservationStore } from "../src/observation/record/store.js";
import { readBodyVolume, readBreathing } from "../src/observation/read/self.js";
import { projectReflexInput } from "../src/projection/reflex.js";

function submerged(roof: string | null, x = 0.5) {
  const store = new ObservationStore();
  store.previousAir = {
    positionCorrection: store.positionCorrection,
    revision: 1,
    observedAtMs: 100,
    ticks: 13,
  };
  store.air = {
    positionCorrection: store.positionCorrection,
    revision: 2,
    observedAtMs: 150,
    ticks: 12,
  };
  const bot = {
    entity: { position: new Vec3(x, 64, 0.5), width: 0.6, height: 1.8 },
    blockAt(p: Vec3) {
      const name = p.y < 66 ? "water" : p.x < 1 && roof === "side" ? "air" : roof;
      if (name === null) return null;
      return {
        name,
        shapes: ["water", "air"].includes(name) ? [] : [[0, 0, 0, 1, 0.5, 1]],
        getProperties: () => ({ waterlogged: name === "slab" }),
      };
    },
  } as unknown as Bot;
  return { store, bot };
}

describe("local body volume", () => {
  it.each([
    ["air", 0.5, "clear"],
    ["ice", 0.5, "blocked"],
    ["slab", 0.5, "blocked"],
    ["side", 0.85, "blocked"],
    [null, 0.5, "unknown"],
    ["water", 0.5, "blocked"],
  ] as const)("checks the entire swept volume under %s", (roof, x, expected) => {
    const { store, bot } = submerged(roof, x);
    const version = store.revision;
    const input = projectReflexInput(readBreathing(bot, store), readBodyVolume(bot), store, 170);
    expect(input).toMatchObject({
      submerged: true,
      airTicks: 12,
      fallingAir: true,
      clearance: expected,
    });
    expect(store.revision).toBe(version);
  });
});

function immersed() {
  const { store, bot } = submerged("air");
  const keys: boolean[] = [];
  Object.assign(bot, {
    health: 20,
    clearControlStates() {
      keys.push(false);
    },
    setControlState(key: string, held: boolean) {
      expect(key).toBe("jump");
      keys.push(held);
    },
  });
  const arbiter = new BodyArbiter();
  const reflex = new BreathingReflex(arbiter, store);
  const sample = (now: number, ticks: number) => {
    store.previousAir = store.air;
    store.air = {
      positionCorrection: store.positionCorrection,
      revision: store.air!.revision + 1,
      observedAtMs: now,
      ticks,
    };
    reflex.update(bot, now);
  };
  return { store, bot, keys, arbiter, reflex, sample };
}

describe("bounded breathing reflex", () => {
  it("requires recent self evidence (<= 1500ms) and yields to upward progress", () => {
    const { store, bot, keys, reflex, sample } = immersed();
    store.lastMotion = { y: 64, observedAtMs: 160, rising: true };
    // Rising motion yields before activating.
    reflex.update(bot, 170);
    expect(keys).toEqual([]);
    // Stale air evidence (> 1500ms since air.observedAtMs = 150) does not trigger reflex.
    reflex.update(bot, 1750);
    expect(keys).toEqual([]);
    // Fresh falling air triggers ascent immediately.
    sample(1800, 11);
    expect(keys.at(-1)).toBe(true);
    // Bounded burst releases after max hold without progress.
    reflex.update(bot, 2400);
    expect(keys.at(-1)).toBe(false);
  });
  it("releases before recovery and waits for an actual increase", () => {
    const { bot, reflex, sample, keys, arbiter } = immersed();
    reflex.update(bot, 170);
    bot.entity.position.y += 0.4;
    reflex.update(bot, 210);
    expect(keys.at(-1)).toBe(false);
    expect(arbiter.lastInterruption?.outcome).toBe("surfaced");
    sample(230, 16);
    expect(arbiter.lastInterruption?.outcome).toBe("recovered");
  });
  it("does not reclaim a stalled escape until the obstruction clears", () => {
    const { bot, reflex, sample, keys, arbiter } = immersed();
    reflex.update(bot, 170);
    sample(450, 10);
    sample(680, 8);
    sample(740, 7);
    expect(arbiter.lastInterruption?.outcome).toBe("no_progress");
    expect(keys.filter(Boolean)).toHaveLength(1);
    const blocks = bot.blockAt;
    bot.blockAt = submerged("ice").bot.blockAt;
    sample(800, 6);
    bot.blockAt = blocks;
    sample(850, 5);
    expect(keys.filter(Boolean)).toHaveLength(2);
    bot.blockAt = submerged("side", 0.85).bot.blockAt;
    bot.entity.position.x = 0.85;
    sample(900, 4);
    expect(arbiter.lastInterruption?.outcome).toBe("blocked");
    expect(keys.at(-1)).toBe(false);
  });
  it("ends on reset, correction and missing terrain", () => {
    for (const event of ["reset", "correction", "unknown"]) {
      const { bot, reflex, store, keys, arbiter } = immersed();
      reflex.update(bot, 170);
      if (event === "reset") store.resetBody();
      if (event === "correction") store.positionCorrection++;
      if (event === "unknown") bot.blockAt = submerged(null).bot.blockAt;
      reflex.update(bot, 180);
      expect(keys.at(-1)).toBe(false);
      expect(arbiter.isReflexActive()).toBe(false);
    }
  });
  it("keeps manual control independent from a soft pause and ignores a stale release", () => {
    const { bot, reflex, arbiter, keys } = immersed();
    const release = arbiter.startReflex(bot, "audit", () => () => keys.push(false));
    arbiter.control.apply({ mode: "manual", directive_revision: 1, reason: "takeover" });
    arbiter.stopAll(bot);
    arbiter.control.apply({ mode: "soft_pause", directive_revision: 1, reason: "wait" });
    reflex.update(bot, 170);
    expect(arbiter.isReflexActive()).toBe(false);
    arbiter.control.apply({ mode: "release", directive_revision: 2, reason: "ready" });
    reflex.update(bot, 180);
    release?.("expired");
    expect(keys.at(-1)).toBe(true);
    expect(arbiter.isReflexActive()).toBe(true);
  });
  it("rejects the late result of preempted work without clearing new inputs", async () => {
    const { bot, reflex, arbiter, keys } = immersed();
    let complete!: () => void;
    const action = arbiter.runBrainAction(
      bot,
      "inspect",
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    reflex.update(bot, 170);
    expect(arbiter.lastInterruption).toMatchObject({
      interrupted_action: "brain:inspect",
      effects: "unconfirmed",
    });
    expect(arbiter.startCerebellumTask(bot, "test", async () => {}, { onFinished: () => {} })).toBe(
      "deferred",
    );
    complete();
    await expect(action).rejects.toThrow(/interrupted/);
    expect(keys.at(-1)).toBe(true);
  });
});
