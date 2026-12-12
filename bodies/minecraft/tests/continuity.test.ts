import { EventEmitter } from "node:events";
import { Vec3 } from "vec3";
import { it, expect, vi } from "vitest";
import type { Bot } from "mineflayer";
import { ObservationStore } from "../src/observation/record/store.js";
import { attachWorldEventIngest } from "../src/observation/ingest/world_events.js";
import { BodyReporter } from "../src/interface/reporting.js";
import { BlueprintBuilder } from "../src/action/skills/building.js";

it("drains a correction beyond the first page without waiting for new speech", async () => {
  vi.useFakeTimers();
  const emitEvent = vi.fn();
  const reporter = new BodyReporter({
    getActiveSession: () => ({ emitEvent }),
    getBot: () => null,
    getActiveOptionId: () => null,
    log: () => {},
  });
  try {
    for (let i = 1; i <= 13; i++)
      reporter.queuePlayerChat({
        speaker: "Kai",
        sequence: i,
        received_at_ms: 12,
        text: i === 13 ? "wait" : "another",
        scene: {},
      });
    await vi.advanceTimersByTimeAsync(350);
    const pages = emitEvent.mock.calls.map(([page]) => page);
    expect(pages.map((p) => p.pending)).toEqual([true, false]);
    expect(pages.flatMap((p) => p.lines).at(-1).text).toBe("wait");
  } finally {
    reporter.clearPendingTimers();
    vi.useRealTimers();
  }
});

it("remembers the death scene across respawn without retaining live references", () => {
  const store = new ObservationStore();
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(7, 65, 2) },
    game: { dimension: "overworld" },
  }) as unknown as Bot;
  const detach = attachWorldEventIngest(bot, store);
  bot.emit("death");
  store.resetWorld();
  expect(store.lastDeath?.pos).toEqual(new Vec3(7, 65, 2));
  store.clearConnectionState();
  expect(store.lastDeath).toBeNull();
  detach();
});
it("keeps a declared air-level origin above the foundation", () => {
  const bot = { blockAt: (p: Vec3) => ({ name: p.y < 65 ? "stone" : "air" }) } as unknown as Bot;
  const plan = new BlueprintBuilder().registerBlueprint(bot, {
    kind: "custom",
    name: "platform",
    material: "oak_planks",
    originX: 2,
    originY: 65,
    originZ: 1,
    voxels: [{ dx: 0, dy: 0, dz: 0 }],
  });
  expect(plan.origin.y).toBe(65);
});
