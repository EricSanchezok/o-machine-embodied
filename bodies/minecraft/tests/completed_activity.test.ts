import { afterEach, expect, it, vi } from "vitest";
import { command, issued } from "./fixtures/decision.js";

afterEach(() => vi.restoreAllMocks());

async function land() {
  const session = await issued();
  const { adapter, bot, activity } = session;
  bot.entity.onGround = true;
  bot.food = 20;
  Object.assign(bot, { setControlState: vi.fn() });
  const destination = bot.entity.position.clone();
  await adapter.onProjectionContext({
    ...activity, directive_revision: 2, params: { activity: "travel", destination },
  });
  return { ...session, destination };
}

it("keeps reporting after completion without asking for repeated holds", async () => {
  const { sense, adapter, bot, emitEvent } = await land();
  for (const health of [20, 19, 20]) {
    bot.health = health;
    const frame = await sense();
    expect(frame.state).toMatchObject({
      self: { health }, activity_progress: { phase: "complete", active: false },
    });
    expect(frame.projection).toMatchObject({ directive_revision: 2, decision_axes: [] });
    expect(frame.options).toEqual([]);
    expect((await adapter.onExecute(command(frame.sequence, "hold_position", 2))).status)
      .toBe("stale_dropped");
  }
  expect(emitEvent.mock.calls.filter(([event]) => event.code === "activity_threshold")).toHaveLength(1);
});

it("reopens on danger, retires the response on clearance and honors a new guard", async () => {
  const { sense, adapter, bot, activity, destination } = await land();
  const threat = { id: 41, uuid: "other", name: "zombie", position: destination.offset(3, 0, 0) };
  Object.assign(bot, { entities: { 41: threat } });
  const exposure = await sense();
  expect(exposure.projection?.topics).toHaveProperty("danger");
  expect(exposure.options?.map(o => o.id)).toContain("hold_position");
  const delayed = await sense();
  try {
    expect((await adapter.onExecute(command(exposure.sequence, "hold_position", 2))).status)
      .toBe("accepted");
    expect(adapter.getArbiter().getActiveOptionId()).toBe("hold_position");
    delete bot.entities[41];
    const clear = await sense();
    expect(clear.options).toEqual([]);
    expect(adapter.getArbiter().getActiveOptionId()).toBeNull();
    expect((await adapter.onExecute({ ...command(delayed.sequence, "hold_position", 2), sequence: 2 }))
      .status).toBe("stale_dropped");
    await adapter.onProjectionContext({
      ...activity, directive_revision: 3, params: { activity: "guard", destination, allowed: ["hold"] },
    });
    const guard = await sense();
    expect(guard.options?.map(o => o.id)).toEqual(["hold_position"]);
    expect(guard.state).toMatchObject({ activity_progress: { phase: "guarding", active: true } });
  } finally {
    await adapter.onControl({ mode: "stop", reason: "done", directive_revision: 3 });
  }
});

it("leaves a real self-care choice open even without a combat alert", async () => {
  const { bot, sense } = await land();
  bot.food = 6;
  const frame = await sense();
  expect(frame.projection?.topics).not.toHaveProperty("danger");
  expect(frame.options?.map(o => o.id)).toEqual(expect.arrayContaining(["eat:cooked_beef", "hold_position"]));
});

it("distinguishes an intermediate arrival from an inventory milestone", async () => {
  const { adapter, sense, destination, activity } = await land();
  for (const [revision, minimum, phase] of [[3, 10, "arrived"], [4, 1, "complete"]] as const) {
    await adapter.onProjectionContext({
      ...activity,
      directive_revision: revision,
      params: { destination, allowed: ["hold"], until: { inventory: { cooked_beef: minimum } } },
    });
    const frame = await sense();
    expect(frame.state).toMatchObject({ activity_progress: { phase } });
    expect(frame.options?.map(o => o.id)).toEqual(phase === "complete" ? [] : ["hold_position"]);
  }
});

it("preserves active and queued Brain actions while observing a settled assignment", async () => {
  const { bot, sense, adapter } = await land();
  const arbiter = adapter.getArbiter();
  const order: string[] = [];
  let release!: () => void;
  const first = arbiter.runBrainAction(bot, "inspect", async () => {
    order.push("inspect");
    await new Promise<void>(resolve => { release = resolve; });
  });
  const second = arbiter.runBrainAction(bot, "equip", async () => { order.push("equip"); });
  const frame = await sense();
  release();
  await Promise.all([first, second]);
  expect(frame.options).toEqual([]);
  expect(frame.active_execution?.action_id).toBe("brain:inspect");
  expect(order).toEqual(["inspect", "equip"]);
});

it("does not hide the choice to stop an interruptible withdrawal", async () => {
  const { bot, sense, adapter } = await land();
  const arbiter = adapter.getArbiter();
  arbiter.startCerebellumTask(bot, "retreat", async ({ signal }) => {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve()));
  }, { onFinished: vi.fn() });
  try {
    const frame = await sense();
    expect(frame.active_execution).toMatchObject({ action_id: "retreat", interruptible: true });
    expect(frame.options?.map(o => o.id)).toContain("hold_position");
  } finally {
    arbiter.stopAll(bot);
  }
});
