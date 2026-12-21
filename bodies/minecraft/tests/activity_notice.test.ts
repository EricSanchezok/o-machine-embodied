import { afterEach, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { SecretRedactor } from "../src/shared/redaction.js";
import { BodyReporter } from "../src/interface/reporting.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { describeActivityObservation } from "../src/projection/activity_observation.js";
import { issued } from "./fixtures/decision.js";

afterEach(() => vi.restoreAllMocks());

it("ties consecutive notices to their own task and observation, including negative cells", async () => {
  const { adapter, activity, bot, sense, emitEvent } = await issued();
  const now = Date.UTC(2026, 5, 7, 8, 9, 10);
  vi.spyOn(Date, "now").mockReturnValue(now);
  bot.entity.onGround = true;
  bot.food = 20;
  bot.entity.position = new Vec3(-4.125, 64, 2.75);
  bot.__setBlock(-5, 63, 2, "stone");
  const destination = bot.entity.position.clone();
  const update = (revision: number, minimum: number) => adapter.onProjectionContext({
    ...activity, directive_revision: revision,
    params: { destination, until: { inventory: { cooked_beef: minimum } } },
  });
  await update(2, 10);
  bot.health = 16;
  bot.entity.position = destination.offset(0.25, 0, 0);
  bot.__setBlock(-4, 63, 2, "oak_planks");
  await update(3, 1);
  bot.entity.position = new Vec3(23, 71, 31);
  await sense();
  const notices = emitEvent.mock.calls.map(([e]) => e as { code: string; summary: string })
    .filter(e => e.code === "activity_threshold").map(e => e.summary);
  expect(notices).toHaveLength(2);
  expect(notices[0]).toContain("revision 2");
  expect(notices[0]).toContain("2026-06-07T08:09:10.000Z");
  expect(notices[0]).toContain("task is still active");
  expect(notices[0]).toContain("-4.125,64,2.75");
  expect(notices[0]).toContain("feet cell (-5,64,2)");
  expect(notices[0]).toContain("below stone");
  expect(notices[0]).toContain("HP 20/20");
  expect(notices[1]).toContain("revision 3");
  expect(notices[1]).toContain("task is complete");
  expect(notices[1]).toContain("-3.875,64,2.75");
  expect(notices[1]).toContain("feet cell (-4,64,2)");
  expect(notices[1]).toContain("below oak_planks");
  expect(notices[1]).toContain("HP 16/20");
  expect(notices[1]).not.toContain("23,71,31");
});

it("keeps unknown terrain, unobserved sight and omitted contacts distinct", async () => {
  const { bot, adapter } = await issued();
  const entity = { id: 41, uuid: "other", name: "zombie", position: bot.entity.position.offset(3, 0, 0) };
  Object.assign(bot, { entities: { 41: entity } });
  const snapshot = readWorldSnapshot({
    bot, sequence: 4, store: adapter.getObservationStore(), serverLabel: "test",
  });
  if (!snapshot.connected || !snapshot.hostiles[0]) throw new Error("missing test contact");
  const hostile = snapshot.hostiles[0];
  const summary = describeActivityObservation({
    ...snapshot,
    blocksBelowFeet: [null, "stone"],
    lightLevel: null,
    hazards: ["in_water", "low_oxygen"],
    hostiles: [
      { ...hostile, has_los: null, access: "unknown" },
      { ...hostile, id: 42, has_los: false, access: "unknown", height_diff: -11 },
      { ...hostile, id: 43, has_los: false, access: "open_path" },
      { ...hostile, id: 44 },
    ],
  }).join(" ");
  expect(summary).toContain("block below unknown");
  expect(summary).toContain("light unknown");
  expect(summary).toContain("in_water, low_oxygen");
  expect(summary).toContain("sight unknown, access unknown");
  expect(summary).toContain("11m below, sight blocked, access unknown");
  expect(summary).toContain("sight blocked, access open path");
  expect(summary).toContain("hostile contacts 4");
  expect(summary).toContain("+1 more");
});

function recordNotices() {
  const notices: string[] = [];
  const redactor = new SecretRedactor();
  const reporter = new BodyReporter({
    getBot: () => null,
    getActiveSession: () => ({
      async emitEvent(event) {
        if (event.event_kind === "alert") notices.push(event.summary);
      },
    }),
    getActiveOptionId: () => null,
    log: vi.fn(),
  }, redactor);
  return { reporter, notices, redactor };
}

it("reports a confirmed action without borrowing a later view or exposing private text", () => {
  const { reporter, notices, redactor } = recordNotices();
  redactor.register("private-test-label");
  reporter.reportMilestone(7, { evidence: "Confirmed private-test-label", terminal: true });
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("revision 7");
  expect(notices[0]).toContain("Confirmed [REDACTED]");
  expect(notices[0]).not.toContain("private-test-label");
  expect(notices[0]).not.toContain("feet cell");
});

it("fits whole optional observations by byte size and keeps the original result", async () => {
  const { reporter, notices } = recordNotices();
  const { bot, adapter } = await issued();
  const view = readWorldSnapshot({
    bot, sequence: 5, store: adapter.getObservationStore(), serverLabel: "test",
  });
  if (!view.connected) throw new Error("disconnected");
  const report = (evidence: string) => {
    reporter.reportMilestone(8, { evidence, terminal: false }, view);
    return notices.at(-1)!;
  };
  const padding = 640 - Buffer.byteLength(report("界"));
  const full = report("界" + "x".repeat(padding));
  expect(full).toContain("feet cell");
  expect(Buffer.byteLength(full)).toBe(640);
  const longer = report("界" + "x".repeat(padding + 1));
  expect(longer).not.toContain("feet cell");
  expect(longer).toContain("task is still active");
  const longOutcome = "观察".repeat(87);
  expect(report(longOutcome)).toContain(longOutcome);
});
