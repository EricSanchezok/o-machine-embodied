import { Vec3 } from "vec3";
import { expect, it } from "vitest";

import { assignment } from "./fixtures/activity.js";
import { encounter } from "./fixtures/encounter.js";

function trial(params: Record<string, unknown> = { activity: "follow", partner: "Morgan" }) {
  const { store, sense } = encounter();
  const task = assignment(params, store.combat);
  const initial = sense(params);
  const player = initial.players.find(p => p.username === "Morgan")!;
  const sample = (nowMs: number, {
    exposed = false, ref = player.ref, x = 0, gap = 2, rise = 0, health = 20, food = 16, world = 1, busy = false,
  }: { exposed?: boolean; ref?: string | null; x?: number; gap?: number; rise?: number; health?: number; food?: number; world?: number; busy?: boolean } = {}) =>
    task.observe({
      ...initial, nowMs, world, health, food,
      position: new Vec3(x, 64, 0), players: ref ? [{ ...player, pos: new Vec3(x + gap, 64 + rise, 0), ref }] : [],
      hostiles: exposed ? initial.hostiles : [],
    }, null, { canAdvance: !busy });
  const hit = (atMs: number, targetRef = "original") => store.combat.recordDamageDealt({
    target: "zombie", targetId: 4, targetRef, atMs, via: "direct",
  });
  return { task, combat: store.combat, player, sample, hit };
}

it("returns evidence once after exposure and late contact settle, even without a shared stop", () => {
  const { task, combat, player, sample, hit } = trial();
  hit(900, "older");
  sample(1000);
  sample(1200, { exposed: true });
  hit(1220);
  hit(1650);
  combat.recordDeath({}, "original", 1800);
  combat.recordShieldSignal("status", 1830);
  combat.recordShieldSignal("sound", 1840);
  combat.recordSelfDamage({ atMs: 1850, causeEntityId: null, causeName: null, directEntityId: null, sourcePos: null });
  combat.recordCompanionAttack({
    atMs: 1860, playerUsername: "Morgan", victimRef: player.ref, playerPos: player.pos,
    attackerEntityId: 4, attackerName: "zombie",
  });
  sample(2000, { health: 13, busy: true });
  expect(sample(4000, { exposed: true })).toBeUndefined();
  hit(4100, "next");
  sample(5000);
  hit(6700, "next");
  expect(sample(7000)).toBeUndefined();
  expect(sample(8000)).toBeUndefined();
  expect(sample(10000, { busy: true })).toBeUndefined();
  const notice = sample(10100);
  expect(notice?.terminal).toBe(false);
  expect(notice?.evidence).toContain("2 targets");
  expect(notice?.evidence).toContain("1 observed dead");
  expect(notice?.evidence).toContain("lowest 13");
  expect(notice?.evidence).toContain("shield signal");
  expect(notice?.evidence).toContain("Morgan");
  expect(notice?.evidence).toContain("last from zombie #4 at 1860");
  expect(notice?.evidence).not.toMatch(/killed|safe|blocked|saved/i);
  expect(task.progress()?.last_encounter?.evidence).toBe(notice?.evidence);
  expect(task.state?.result).toBeUndefined();
  expect(sample(11000)).toBeUndefined();
  task.cancel();
  expect(task.progress()).toBeUndefined();
});

it("identifies the last incoming source independently from the partner's injuries", () => {
  const { combat, sample } = trial();
  sample(1000, { exposed: true });
  combat.recordSelfDamage({ atMs: 1120, causeEntityId: 7, causeName: "skeleton", directEntityId: 12, sourcePos: null });
  sample(2000);
  const notice = sample(5000);
  expect(notice?.evidence).toContain("latest from skeleton #7 at 1120");
  expect(notice?.evidence).not.toContain("#12");
});

it("separates contact distance, food change and actual hit type across two encounters on one leg", () => {
  const { sample, hit, combat } = trial();
  sample(1000, { exposed: true });
  hit(1100);
  combat.recordDamageDealt({ target: "zombie", targetId: 4, targetRef: "original", atMs: 1200, via: "indirect" });
  sample(2000, { exposed: true, gap: 9, busy: true });
  sample(3000, { gap: 7, busy: true });
  sample(4000);
  const first = sample(6000)?.evidence;
  expect(first).toContain("1 direct");
  expect(first).toContain("1 indirect");
  expect(first).toContain("peak gap 9.0m");
  expect(first).toContain("2.0s outside follow range");
  expect(first).toContain("food 16 at start and end");
  sample(7000, { exposed: true, gap: 3 });
  hit(7100, "next");
  sample(8000, { food: 15 });
  const second = sample(11000, { food: 15 })?.evidence;
  expect(second).toContain("peak gap 3.0m");
  expect(second).not.toMatch(/9\.0m|outside follow range|indirect/);
  expect(second).toContain("food 16 → 15");
});

it.each([
  { gap: 4.5, rise: 0, expected: "within" },
  { gap: 4.5, rise: 2, expected: "outside" },
  { gap: 1, rise: 2, expected: "outside" },
])("reports follow range at contact end with a $gap block gap and $rise block rise", ({ gap, rise, expected }) => {
  const { sample, hit } = trial();
  sample(1000, { exposed: true });
  hit(1100);
  sample(1500, { gap, rise });
  expect(sample(4500, { gap, rise })?.evidence).toContain("away, " + expected + " follow range");
});

it("does not count an absence as time outside follow range", () => {
  const { sample, hit } = trial();
  sample(1000, { exposed: true, gap: 8 });
  hit(1100);
  sample(1500, { exposed: true, gap: 6 });
  sample(2100, { ref: null });
  sample(4300, { gap: 3 });
  const report = sample(5100)?.evidence;
  expect(report).toContain("peak gap 8.0m");
  expect(report).toContain("0.5s outside follow range");
  expect(report).toContain("coverage incomplete");
});

it("merges a coincident shared stop with the outcome and keeps the journey active", () => {
  const { sample, task, hit } = trial();
  sample(1);
  sample(501, { exposed: true });
  hit(701);
  sample(1001, { x: 9 });
  sample(2101, { x: 9 });
  const notice = sample(4001, { x: 9 });
  expect(notice?.evidence).toContain("both stopped");
  expect(notice?.evidence).toContain("zombie");
  expect(notice?.terminal).toBe(false);
  expect(task.progress()?.active).toBe(true);
  expect(sample(4300, { x: 9 })).toBeUndefined();
});

it("keeps quiet work readable without requesting a turn, even on a lost companion", () => {
  const { sample, task, hit } = trial({ activity: "follow", partner: "Morgan", quiet: true });
  sample(1000, { exposed: true });
  hit(1300);
  sample(2000, { ref: null });
  sample(3200, { ref: "new" });
  expect(sample(5000, { ref: "new" })).toBeUndefined();
  expect(task.progress()?.last_encounter?.evidence).toContain("coverage incomplete");
  expect(task.progress()?.last_encounter?.evidence).not.toContain("unharmed");
  task.accept({ ...task.current!, directive_revision: 2 });
  expect(task.progress()?.last_encounter).toBeUndefined();
});

it.each(["sighting", "new task", "gap", "reversal", "new world"] as const)(
  "does not report a resolved fight after %s", (cause) => {
    const { task, sample, hit } = trial();
    sample(1000, { exposed: true });
    if (cause !== "sighting") hit(1200);
    if (cause === "new task") task.accept({ ...task.current!, directive_revision: 2 });
    const t = cause === "gap" ? 5100 : cause === "reversal" ? 500 : 1500;
    const world = cause === "new world" ? 2 : 1;
    expect(sample(t, { world })).toBeUndefined();
    expect(sample(t + 2000, { world })).toBeUndefined();
    expect(sample(t + 3000, { world })).toBeUndefined();
    expect(task.progress()?.last_encounter).toBeUndefined();
  },
);

it("preserves a witnessed injury when the partner leaves, and never assigns a later instance that injury", () => {
  const { sample, combat, player } = trial();
  sample(1000, { exposed: true });
  combat.recordCompanionAttack({
    atMs: 1200, playerUsername: "Morgan", victimRef: player.ref, playerPos: player.pos,
    attackerEntityId: 4, attackerName: null,
  });
  sample(2000, { ref: null });
  sample(3400, { ref: null });
  const message = sample(5000, { ref: null })?.evidence;
  expect(message).toContain("Morgan out of sight");
  expect(message).toContain("1 injury observed, last from unknown source");
  expect(message).not.toContain("unknown source #");
  expect(message).toContain("coverage incomplete");
  sample(6000, { ref: "successor", exposed: true });
  sample(7000, { ref: "successor" });
  expect(sample(10000, { ref: "successor" })).toBeUndefined();
});

it("does not infer an uninterrupted injury history after old partner receipts expire", () => {
  const { sample, combat, player, hit } = trial();
  sample(1000, { exposed: true });
  combat.recordCompanionAttack({
    atMs: 1100, playerUsername: "Morgan", victimRef: player.ref, playerPos: player.pos,
    attackerEntityId: 4, attackerName: "zombie",
  });
  for (let t = 3000; t <= 33000; t += 2000) {
    combat.getActiveCompanionAttacks(t);
    sample(t, { exposed: true });
  }
  hit(33050);
  sample(34000);
  const message = sample(37000)?.evidence;
  expect(message).toContain("injury history uncertain");
  expect(message).toContain("coverage incomplete");
  expect(message).not.toContain("no injury observed");
});

it("never attaches an injury from another instance to the original companion", () => {
  const { sample, combat, player, hit } = trial();
  sample(1000, { exposed: true });
  hit(1200);
  combat.recordCompanionAttack({
    atMs: 1300, playerUsername: "Morgan", victimRef: "successor", playerPos: player.pos,
    attackerEntityId: 7, attackerName: "skeleton",
  });
  sample(2000, { ref: "successor" });
  const message = sample(5000, { ref: "successor" })?.evidence;
  expect(message).toContain("coverage incomplete");
  expect(message).not.toMatch(/skeleton|away/);
});

it("keeps the post as the goal and reports its return together with the encounter", () => {
  const { sample, hit, task } = trial({ activity: "guard", partner: "Morgan" });
  sample(1);
  sample(500, { x: 8, exposed: true });
  hit(800);
  sample(1000, { x: 7 });
  sample(3000, { x: 5 });
  const message = sample(4000);
  expect(message?.evidence).toContain("guard post");
  expect(message?.evidence).toContain("zombie");
  expect(task.state?.phase).toBe("guarding");
  expect(sample(5100)).toBeUndefined();
});

it("does not let a nonterminal outcome hide completion or reactivate a stopped task", () => {
  const { sample, hit, task } = trial({ activity: "travel", destination: { x: 9, y: 64, z: 0 } });
  sample(1, { exposed: true });
  hit(350);
  sample(1000);
  sample(2300);
  const message = sample(4000, { x: 9 });
  expect(message?.terminal).toBe(true);
  expect(task.progress()?.last_encounter?.evidence).toContain("zombie");
  expect(task.progress()?.active).toBe(false);
  expect(sample(4700, { x: 9 })).toBeUndefined();
  task.cancel();
  expect(sample(6100, { x: 9 })).toBeUndefined();
});
