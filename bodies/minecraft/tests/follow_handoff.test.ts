import { expect, it } from "vitest";
import { observeFootstep } from "../src/observation/ingest/footsteps.js";
import { projectBrainView } from "../src/projection/brain_view.js";
import { projectPerceptionFrame, type ProjectionContext } from "../src/projection/perception_frame.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { assignment } from "./fixtures/activity.js";
import { encounter } from "./fixtures/encounter.js";

function escort() {
  const { bot, store, sense } = encounter();
  const player = bot.entities[3]!;
  bot.entities[4]!.position.x = 80;
  const now = Date.now();
  const follow = { activity: "follow", partner: "Morgan" };
  const sample = (x: number, y = 64, time = now) => {
    player.position.set(x, y, 0);
    observeFootstep(bot, store, follow.partner, time);
  };
  const context = (params: Record<string, unknown> = follow) => ({
    assignment: assignment(params).current!,
    snapshot: sense(params),
    controlRevision: 5,
    blueprintProgress: null,
    activeExecution: null,
    redactor: new SecretRedactor(),
  });
  const request = (changes: Partial<ProjectionContext> = {}) =>
    projectPerceptionFrame({ ...context(), ...changes }).projection?.request_directive_resume;
  return { bot, player, now, follow, sample, request, context };
}

it.each([
  [4, 64, 5, 64],
  [2, 64, 2, 65.5],
  [-2, 64, -2, 62],
])("offers a fresh decision when a companion leaves range (%s, %s to %s, %s)", (x, y, endX, endY) => {
  const { sample, request, now, follow, context } = escort();
  sample(x, y, now - 150);
  expect(request()).toBeFalsy();
  sample(endX, endY);
  expect(request()).toBe(true);
  expect(request(context({ ...follow, protection: "self", allow_attacks: false }))).toBe(true);
  expect(request(context({ partner: "Morgan", allowed: ["follow"] }))).toBe(true);
  expect(projectBrainView(context(), null).projection?.request_directive_resume).toBeFalsy();
  sample(x, y);
  expect(request()).toBeFalsy();
});

it("does not confuse an intentional departure by the avatar or boundary drift with a moving partner", () => {
  const { sample, bot, request, now } = escort();
  sample(4.5, 64, now - 150);
  sample(4.7, 64, now - 100);
  expect(request()).toBeFalsy();
  bot.entity.position.x = -3;
  sample(4);
  expect(request()).toBeFalsy();
});

it("requires continuous observation of the same partner under this assignment", () => {
  const { sample, player, now, context, request } = escort();
  sample(6, 64, now - 10_000);
  expect(request()).toBeFalsy();
  sample(4, 64, now - 7_000);
  sample(5, 64, now - 200);
  expect(request()).toBeFalsy();
  sample(4, 64, now - 150);
  sample(5, 64, now - 50);
  const { assignment: active, snapshot } = context();
  expect(request()).toBe(true);
  expect(request({ assignment: { ...active, created_at_ms: now - 100 } })).toBeFalsy();
  expect(request({ assignment: { ...active, expires_at_ms: now } })).toBeFalsy();
  expect(request({ snapshot: { ...snapshot, players: [] } })).toBeFalsy();
  player.uuid = "replacement";
  expect(request()).toBeFalsy();
  sample(5);
  expect(request()).toBeFalsy();
  sample(4);
  sample(17);
  expect(request()).toBeFalsy();
});

it("requires a remaining follow choice and leaves unrelated agreements alone", () => {
  const { sample, now, request, context, follow } = escort();
  sample(4, 64, now - 150);
  sample(5);
  expect(request()).toBe(true);
  expect(request({ assignment: undefined })).toBeFalsy();
  expect(request({ filterOptions: options => options.filter(o => o.id !== "follow:Morgan") })).toBeFalsy();
  for (const params of [
    { partner: "Morgan" },
    { activity: "follow", partner: "Sam" },
    { ...follow, allowed: ["hold"] },
    { ...follow, quiet: true },
    { ...follow, once: true },
    { ...follow, activity: "guard" },
    { ...follow, activity: "travel", destination: { x: 12, y: 64, z: 8 } },
  ]) expect(request(context(params)), JSON.stringify(params)).toBeFalsy();
});

it("waits for a free body at a physical boundary, then evaluates the same live gap", () => {
  const { sample, now, context, request } = escort();
  sample(4, 64, now - 150);
  sample(5);
  const { snapshot } = context();
  for (const change of [
    { usingItem: true },
    { isSleeping: true },
    { window: { id: 15, slots: [] } },
  ]) expect(request({ snapshot: { ...snapshot, ...change } })).toBeFalsy();
  expect(request({
    activeExecution: { action_id: "act", elapsed_ms: 823, interruptible: true, stalled: false },
  })).toBeFalsy();
  expect(request({
    pendingEffects: [{ optionId: "act", detail: "inventory pending", submittedAtMs: now }],
  })).toBeFalsy();
  expect(request()).toBe(true);
});
