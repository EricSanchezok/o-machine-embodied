import { Vec3 } from "vec3";
import { expect, it } from "vitest";

import { assignment } from "./fixtures/activity.js";
import { encounter } from "./fixtures/encounter.js";

function journey() {
  const { bot, sense, store } = encounter();
  const params = { activity: "follow", partner: "Morgan" };
  const task = assignment(params, store.combat);
  delete bot.entities[4];
  let world = 1;
  let ref = "original";
  function sample(nowMs: number, x: number, lead: number | null, health = 20) {
    bot.entity.position = new Vec3(x, 64, 0);
    if (lead !== null) bot.entities[3]!.position = new Vec3(lead, 64, 0);
    const view = sense(params);
    const players = lead === null ? [] : view.players.map(p => ({ ...p, ref }));
    return task.observe({ ...view, nowMs, world, health, players }, null);
  }
  function settle(start: number, x: number) {
    for (let i = 0; i < 3; i++) expect(sample(start + 1000 * i, x, x + 2)).toBeUndefined();
    return sample(start + 3000, x, x + 2);
  }
  return {
    task, combat: store.combat, sample, settle,
    replacePlayer: () => { ref = "replacement"; },
    changeWorld: () => { world++; },
  };
}

it("reports a shared pause with the observed gap, health low and distinct contacts from just this leg", () => {
  const { combat, task, sample, settle } = journey();
  const hit = (targetRef: string, atMs: number) => combat.recordDamageDealt({
    targetId: 8, target: "mob", targetRef, via: "direct", atMs,
  });
  hit("earlier", 500);
  sample(1000, 0, 2);
  sample(1800, 0, 6, 17.25);
  hit("first", 1900);
  hit("first", 2200);
  combat.recordDeath({}, "first", 2300);
  hit("second", 2500);
  combat.recordSelfDamage({
    causeEntityId: null, causeName: null, sourcePos: null, directEntityId: null, atMs: 2650,
  });
  for (let t = 3000; t < 41000; t += 1000) expect(sample(t, 2, 4)).toBeUndefined();
  hit("future", 99000);
  const pause = settle(41000, 10);
  expect(combat.recentCombat(44000)).toEqual([]);
  expect(pause?.terminal).toBe(false);
  expect(pause?.evidence).toContain("both stopped near");
  expect(pause?.evidence).toContain("2.0m apart, within follow range");
  expect(pause?.evidence).toContain("peak gap 6.0m");
  expect(pause?.evidence).toContain("1.2s outside follow range");
  expect(pause?.evidence).toContain("lowest sampled health 17.3 HP");
  expect(pause?.evidence).toContain("2 targets hit");
  expect(pause?.evidence).toContain("1 observed dead");
  expect(pause?.evidence).toContain("1 damage event");
  expect(pause?.evidence).not.toMatch(/kill|work|reaction/i);
  expect(task.state?.result).toBeUndefined();
  const next = settle(45000, 20);
  expect(next?.evidence).toContain("peak gap 2.0m");
  expect(next?.evidence).not.toMatch(/17\.3|outside|damage|hit|dead/);
});

it("marks a saturated history and uses only the retained samples", () => {
  const { combat, sample, settle } = journey();
  sample(1000, 0, 1);
  for (let i = 0; i < 150; i++) {
    combat.recordDamageDealt({
      targetId: i, target: "mob", targetRef: String(i), via: "direct", atMs: 1001 + i,
    });
  }
  const pause = settle(2000, 8);
  expect(pause?.evidence).toContain("128 targets hit");
  expect(pause?.evidence).toContain("earlier contacts may be missing");
  expect(settle(6000, 15)?.evidence).not.toContain("earlier contacts");
});

it.each(["missing player", "clock reversal", "task change", "long gap", "new player", "new world"] as const)(
  "drops a partial leg on %s", (cause) => {
    const { task, sample, settle, replacePlayer, changeWorld } = journey();
    sample(2000, 0, 1, 7);
    sample(2500, 6, 12);
    if (cause === "new player") replacePlayer();
    if (cause === "new world") changeWorld();
    if (cause === "missing player") sample(2600, 6, null);
    if (cause === "task change") task.accept({ ...task.current!, directive_revision: 2 });
    const now = cause === "clock reversal" ? 500 : cause === "long gap" ? 6000 : 3000;
    expect(settle(now, 8)).toBeUndefined();
    const result = settle(now + 4000, 20);
    expect(result?.evidence).toContain("peak gap 2.0m");
    expect(result?.evidence).not.toContain("health 7");
  },
);
