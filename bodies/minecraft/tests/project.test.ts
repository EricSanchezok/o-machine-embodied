import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Vec3 } from "vec3";
import { WorldProject } from "../src/interface/project.js";
import { BlueprintBuilder } from "../src/action/skills/building/building.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { createFakeBot } from "./fixtures/world.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});
function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mc-work-"));
  dirs.push(dir);
  const bot = createFakeBot();
  function open(seed = "one", body = "emily", server = "local") {
    const work = new WorldProject(dir, body),
      plan = new BlueprintBuilder(),
      store = new ObservationStore();
    store.worldIdentity = seed;
    work.open(bot, server, store, plan);
    return { work, store, plan };
  }
  return { open, bot };
}
it("binds to the logged-in identity independently of tab-list timing", () => {
  const { bot, open } = setup();
  Object.assign(bot, { _client: { uuid: "player-one" } });
  const { work } = open();
  work.update("Saved before player info arrived.");
  Object.assign(bot, { player: { uuid: "player-one" } });
  expect(open().work.summary().note).toBe("Saved before player info arrived.");
  Object.assign(bot, { _client: { uuid: "player-two" } });
  expect(open().work.summary().note).toBeUndefined();
});

it("reopens authored geometry and evidence for that identity only", () => {
  const { bot, open } = setup();
  const { work, store, plan } = open();
  plan.registerBlueprint(bot, {
    name: "landing",
    originX: 1,
    originY: 64,
    originZ: -1,
    voxels: [{ dx: 0, dy: 0, dz: 0, block: "oak_log", properties: { axis: "x" } }],
  });
  work.saveDesign(plan);
  store.lastDeath = {
    at: 123,
    dimension: "overworld",
    pos: new Vec3(2020, 67, 3),
    inventory: { oak_planks: 8 },
  };
  store.worldRecord.setLandmark("pier", new Vec3(14, 73, 0), "waypoint", "Survey", 1234);
  work.remember(store);
  work.update("Waiting for a decision.");
  for (const other of [open("two"), open("one", "friend"), open("one", "emily", "elsewhere")]) {
    expect(other.work.summary().note).toBeUndefined();
    expect(other.plan.getActive()).toBeNull();
    expect(other.store.lastDeath).toBeNull();
  }
  const later = open();
  expect(later.plan.getActive()).toEqual(plan.getActive());
  expect(later.store.lastDeath).toEqual(store.lastDeath);
  expect(later.store.worldRecord.getLandmark("pier")?.pos).toEqual(new Vec3(14, 73, 0));
  expect(later.store.worldRecord.getLandmark("pier")).toMatchObject({
    note: "Survey",
    updatedAtMs: 1234,
  });
  expect(later.work.summary().note).toContain("Waiting");
});
it("interrupted effects require review and old callbacks cannot clear current work", () => {
  const { bot, open } = setup();
  const { work } = open();
  const effect = {
    action: "chest" as const,
    mode: "store",
    pos: { x: 2, y: 64, z: 0 },
    target: "apple",
    count: 1,
  };
  const finish = work.submit(bot, effect);
  const next = open();
  expect(() => next.work.submit(bot, effect)).toThrow(/uncertain/);
  expect(() => next.work.update("Looking", "unrelated")).toThrow();
  const key = next.work.summary().pending[0]!.key;
  next.work.update("Confirmed inventory unchanged.", key);
  const confirmed = next.work.submit(bot, effect);
  confirmed(true, "Confirmed");
  expect(open().work.summary().pending).toHaveLength(0);
  const other = open("two");
  work.open(bot, "local", other.store, other.plan);
  finish(false, "Late submission");
  expect(other.work.summary().recent).toHaveLength(0);
});

it("retains unresolved outcomes through cooldown, reload and facing changes until reviewed", () => {
  const { open, bot } = setup();
  const { work } = open();
  const place = {
    action: "place" as const,
    pos: { x: 3, y: 65, z: 1 },
    target: "item_frame",
    properties: { facing: "east" },
  };
  const finish = work.submit(bot, place);
  finish(false, "Unverified frame placement", "unknown");
  work.reconcileAndExpire(Date.now() + 60_000);
  work.flushSync();
  const next = open().work;
  expect(() => next.submit(bot, { ...place, properties: { facing: "north" } })).toThrow(
    /uncertain/,
  );
  next.update("Inventory and frame site inspected.", finish.attemptId);
  next.submit(bot, place)(true, "Observed new entity", "confirmed");
  expect(next.summary().pending).toHaveLength(0);
});
