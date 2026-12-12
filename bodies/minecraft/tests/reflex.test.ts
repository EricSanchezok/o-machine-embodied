import { describe, expect, it } from "vitest";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { ObservationStore } from "../src/observation/record/store.js";
import { readBodyVolume, readBreathing } from "../src/observation/read/self.js";
import { projectReflexInput } from "../src/projection/reflex.js";

function submerged(roof: string | null, x = 0.5) {
  const store = new ObservationStore();
  store.previousAir = { revision: 1, observedAtMs: 100, ticks: 13 };
  store.air = { revision: 2, observedAtMs: 150, ticks: 12 };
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
