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
it("bounds handoff evidence by world, age and submission, independent of the current task", () => {
  const { bot, open } = setup();
  const { work } = open();
  for (const player of ["Sky", "Lee", "Alex", "Elliot"]) {
    const finish = work.submit(bot, { action: "give", player, target: "torch", count: 1 });
    finish(false, "Picked it up again.", "no_effect");
  }
  const current = work.recentHandoffs();
  expect(current.map(h => h.player)).toEqual(["Lee", "Alex", "Elliot"]);
  expect(current.every(h => h.effect === "no_effect" && !h.activity_at_submission)).toBe(true);
  expect(work.recentHandoffs(0)).toEqual([]);
  work.flushSync();
  expect(open("other").work.recentHandoffs()).toEqual([]);
  expect(open().work.recentHandoffs()).toEqual(current);
});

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

it.each([
  { receipt_confirmed: true, unconfirmed: false, pending: false },
  { receipt_confirmed: true, unconfirmed: true, pending: true },
  { receipt_confirmed: false, unconfirmed: false, pending: true },
])(
  "keeps a partial outcome distinct from a pending receipt after restart ($pending)",
  ({ receipt_confirmed, unconfirmed, pending }) => {
    const { open, bot } = setup();
    const { work } = open();
    const request = { action: "hunt", target: "leather", entity_id: 73 } as const;
    const finish = work.submit(bot, request);
    finish(false, "No leather recovered.", "partial", { receipt_confirmed, unconfirmed });
    work.flushSync();
    const next = open().work;
    const record = next.summary();
    expect(record.pending).toHaveLength(pending ? 1 : 0);
    expect(record.recent).toHaveLength(pending ? 0 : 1);
    expect((pending ? record.pending : record.recent)[0]).toMatchObject({
      effect: "partial",
      attempt_id: finish.attemptId,
    });
    expect(!!next.conflict(request, bot)).toBe(pending);
  },
);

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
  work.reconcilePending(Date.now() + 60_000);
  work.flushSync();
  const next = open().work;
  expect(() => next.submit(bot, { ...place, properties: { facing: "north" } })).toThrow(
    /uncertain/,
  );
  next.update("Inventory and frame site inspected.", finish.attemptId);
  next.submit(bot, place)(true, "Observed new entity", "confirmed");
  expect(next.summary().pending).toHaveLength(0);
});

it.each(["consume", "use"] as const)("blocks a second use of the same food after an uncertain %s", (action) => {
  const { open, bot } = setup();
  const apple = { name: "apple", count: 3, slot: 36 };
  Object.assign(bot, { heldItem: apple });
  Object.assign(bot.inventory, { items: () => [apple] });
  Object.assign(bot.inventory.slots, { 36: apple });
  const { work } = open();
  const pending = work.submit(bot, { action, target: "apple" });
  pending(false, "Still waiting for inventory.", "unknown");
  const next = open().work;
  for (const use of [
    { action: "consume", target: "apple" },
    { action: "use", slot: 36 },
    { action: "use" },
    { action: "use", mode: "inspect", target: "apple" },
    { action: "drop", target: "apple" },
  ] as const) {
    expect(next.conflict(use, bot)?.attemptId).toBe(next.summary().pending[0]!.attempt_id);
  }
  expect(next.conflict({ action: "consume", target: "bread" }, bot)).toBeUndefined();
});

it("never evicts unresolved effects to make room for a new packet", () => {
  const { open, bot } = setup();
  const { work } = open();
  const op = (x: number) => ({ action: "mine" as const, mode: "clear", pos: new Vec3(x, 63, 1) });
  for (let i = 0; i < 32; i++) work.submit(bot, op(i))(false, "No confirmation", "unknown");
  work.reconcilePending(Date.now() + 90_000);
  expect(() => work.submit(bot, op(50))).toThrow(/full/);
  expect(work.conflict(op(0))?.attemptId).toBeDefined();
  expect(work.conflict({ action: "look", pos: op(0).pos })).toBeUndefined();
  const next = open().work;
  expect(next.summary().pending).toHaveLength(32);
  bot.__setBlock(0, 63, 1, "air");
  next.reconcilePending();
  expect(next.summary().pending).toHaveLength(31);
  expect(next.summary().recent[0]?.outcome).toMatch(/Source of change and drops unknown/);
  next.submit(bot, op(50))(true, "Verified", "confirmed");
  expect(next.conflict(op(1))).toBeDefined();
});

it("locks both halves of a double chest even when the request and direction change", () => {
  const { open, bot } = setup();
  const { work } = open();
  bot.__setBlock(6, 64, 5, "chest", 15, 0, { facing: "north", type: "left" });
  bot.__setBlock(7, 64, 5, "chest", 15, 0, { facing: "north", type: "right" });
  const finish = work.submit(bot, {
    action: "chest",
    mode: "store",
    pos: new Vec3(6, 64, 5),
    target: "coal",
    count: 4,
  });
  finish(false, "Cursor changed", "partial");
  expect(
    work.conflict({ action: "chest", mode: "take", pos: new Vec3(7, 64, 5), target: "wood" })?.attemptId,
  ).toBe(finish.attemptId);
  expect(work.conflict({ action: "chest", mode: "inspect", pos: new Vec3(7, 64, 5) })).toBeUndefined();
  expect(
    work.conflict({ action: "chest", mode: "take", pos: new Vec3(12, 64, 5), target: "wood" }),
  ).toBeUndefined();
});

it("reconciles late single-cell removal without inventing provenance, loot or a finished vein", () => {
  const { open, bot } = setup();
  const { work } = open();
  for (const [i, mode] of [undefined, "harvest", "vein"].entries()) {
    const pos = new Vec3(i, 63, 1);
    bot.__setBlock(i, 63, 1, "coal_ore");
    const finish = work.submit(bot, { action: "mine", target: "coal_ore", pos, mode });
    finish(false, "dig timed out", "unknown");
    bot.__setBlock(i, 63, 1, "air");
  }
  const summary = work.summary();
  expect(summary.pending.map((entry) => entry.operation.mode)).toEqual(["vein"]);
  expect(summary.recent).toHaveLength(2);
  for (const entry of summary.recent) expect(entry.outcome).toMatch(/drops unknown/);
});

it("shares one recovery across manual and delegated targeting but not distinct death records", () => {
  const { open, bot } = setup();
  const { work, store } = open();
  const pos = new Vec3(2, 64, 3);
  store.lastDeath = { at: 1000, dimension: "overworld", inventory: { apple: 7 }, pos };
  work.remember(store);
  const first = work.submit(bot, { action: "recover_corpse" });
  first(false, "Only one stack came back.", "partial");
  expect(work.conflict({ action: "recover_corpse", pos })?.attemptId).toBe(first.attemptId);
  expect(work.conflict({ action: "recover_corpse", entity_id: 42 })?.attemptId).toBe(first.attemptId);
  const reloaded = open();
  expect(reloaded.work.conflict({ action: "recover_corpse", pos })?.attemptId).toBe(first.attemptId);
  reloaded.store.lastDeath = { at: 2000, dimension: "overworld", inventory: { apple: 1 }, pos };
  reloaded.work.remember(reloaded.store);
  expect(reloaded.work.conflict({ action: "recover_corpse" })).toBeUndefined();
  const second = reloaded.work.submit(bot, { action: "recover_corpse", pos });
  second(false, "Waiting for contents.", "unknown");
  reloaded.store.lastDeath.recovered = true;
  reloaded.work.remember(reloaded.store);
  expect(reloaded.work.summary().pending.map((entry) => entry.attempt_id)).toEqual([first.attemptId]);
  expect(reloaded.work.summary().recent.at(-1)?.effect).toBe("unknown");
});
