import { expect, it } from "vitest";
import { ObservationStore } from "../src/observation/record/store.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { OptionHistory } from "../src/policy/cerebellum/option_history.js";
import { projectPerceptionFrame } from "../src/projection/perception_frame.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { createFakeBot } from "./fixtures/world.js";

it("keeps an uncertain effect without asking about the same event on every cooldown", () => {
  const snapshot = readWorldSnapshot({
    bot: createFakeBot(),
    store: new ObservationStore(),
    sequence: 1,
    serverLabel: "river",
  });
  if (!snapshot.connected) throw Error("missing world");
  const history = new OptionHistory();
  const id = "mine:oak_log:7,65,6";
  history.markPending(id, "Check the riverside oak", snapshot.nowMs);
  history.recordOutcome("visit", false, "Route changed", 1, snapshot.nowMs);
  const read = (age: number, quiet = false, active = false) =>
    projectPerceptionFrame({
      snapshot: { ...snapshot, nowMs: snapshot.nowMs + age },
      controlRevision: 0,
      assignment: {
        directive_revision: 1,
        intent: "Enjoy the river",
        rules: [],
        params: { quiet },
      },
      activeExecution: active
        ? { action_id: id, elapsed_ms: age, interruptible: true, stalled: false }
        : null,
      redactor: new SecretRedactor(),
      pendingEffects: history.pendingEffects(),
      recentOutcomes: history.getRecentOutcomes(6, 1, 35000, snapshot.nowMs + age),
      blueprintProgress: null,
    });

  expect(read(500, false, true).projection?.topics).not.toHaveProperty("check");
  expect(read(1000).projection?.topics).toMatchObject({
    check: { summary: "Check the riverside oak", urgency: "normal", halt_cerebellum: false },
    blocked: { summary: "Route changed", urgency: "normal", halt_cerebellum: false },
  });
  for (const frame of [read(1500, true), read(15000), read(30000)]) {
    expect(frame.projection?.topics).not.toHaveProperty("check");
    expect(frame.projection?.topics).not.toHaveProperty("blocked");
    expect(frame.state).toMatchObject({ unconfirmed: ["Check the riverside oak"] });
  }
  expect(history.blocks(id)).toBe(true);
  history.markPending("give:Eric:apple", "Check the apple", snapshot.nowMs + 30000);
  expect(read(30500).projection?.topics.check).toEqual({
    summary: "Check the apple",
    urgency: "normal",
    halt_cerebellum: false,
  });
});
