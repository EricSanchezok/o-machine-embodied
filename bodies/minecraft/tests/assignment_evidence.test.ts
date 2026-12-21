import { DiscreteOptionSchema } from "@omachine/body-sdk";
import { describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { TerrainGrants } from "../src/action/terrain_grants.js";
import { projectBrainView } from "../src/projection/brain_view.js";
import { ActionAttempt } from "../src/action/evidence.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { availableChoices } from "../src/interface/choices.js";
import { WorldProject } from "../src/interface/project.js";
import { BodyReporter } from "../src/interface/reporting.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { CerebellumExecutor } from "../src/policy/cerebellum/executor.js";
import { OptionHistory, computeProgressDigest } from "../src/policy/cerebellum/option_history.js";
import { projectPerceptionFrame } from "../src/projection/perception_frame.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { assignment } from "./fixtures/activity.js";
import { createFakeBot } from "./fixtures/world.js";

function setup() {
  const bot = createFakeBot();
  bot.entity.onGround = true;
  const pos = new Vec3(1, 64, 0);
  bot.__setBlock(1, 64, 0, "iron_ore");
  const store = new ObservationStore();
  const work = new WorldProject("", "test");
  const task = assignment({ material: "raw_iron", allowed: ["mine", "travel"] });
  const snapshot = readWorldSnapshot({ bot, store, sequence: 1, serverLabel: "test" });
  if (!snapshot.connected) throw new Error("Missing fixture");
  const history = new OptionHistory();
  history.observeProgress(computeProgressDigest(snapshot, null, task.current?.params));
  const events: unknown[] = [];
  const reporter = new BodyReporter({
    getBot: () => bot,
    getActiveOptionId: () => null,
    getActiveSession: () => ({
      emitEvent: async (e) => {
        events.push(e);
      },
    }),
    log: () => {},
  });
  return { bot, pos, store, work, task, snapshot, history, events, reporter };
}

describe("world evidence and policy progress", () => {
  it("carries a budget across live revisions but requires its reference after a stop", () => {
    const {task} = setup();
    const grants = new TerrainGrants([]);
    const temporary_passage = {materials:["dirt"],max_placements:2};
    const issue = (revision:number,reference?:string) => task.accept({
      directive_revision: revision, created_at_ms: 0, intent: "Travel", rules: [],
      params:{activity:"travel",destination:{x:24,y:46,z:15},temporary_passage:{...temporary_passage,reference}},
    },grants);
    issue(2);
    const allowance = grants.available(task.activeParams,"temporary_passage","dirt")!;
    allowance.used = 1;
    issue(3);
    expect(grants.remaining(task.activeParams,"temporary_passage")).toBe(1);
    task.cancel();
    issue(4);
    expect(grants.remaining(task.activeParams,"temporary_passage")).toBe(0);
    issue(5,allowance.reference);
    expect(grants.remaining(task.activeParams,"temporary_passage")).toBe(1);
  });

  it("keeps task intent and readable progress distinct, sharing only active authority", () => {
    const { snapshot } = setup();
    const task = assignment({
      activity: "travel",
      destination: snapshot.position,
      temporary_passage: { materials: ["dirt"], max_placements: 2 },
    });
    const grants = new TerrainGrants([]);
    grants.accept({ mining_supplies: { materials: ["torch"], max_placements: 1 } });
    grants.accept(task.activeParams!);
    const context = () => ({
      assignment: task.projection,
      activityProgress: task.progress(grants),
      snapshot,
      controlRevision: 1,
      activeExecution: null,
      redactor: new SecretRedactor(),
      blueprintProgress: null,
    });
    const brain = projectBrainView(context(), null);
    const realtime = projectPerceptionFrame(context());
    const progress = {
      phase: "working",
      active: true,
      terrain: { grants: [{ purpose: "temporary_passage", limit: 2, active: true }] },
    };
    expect(brain.state).toMatchObject({ activity: "Work", activity_progress: progress });
    expect(realtime.state).toMatchObject({ activity_progress: progress });
    expect(task.observe(snapshot, null)).toMatchObject({ terminal: true });
    expect(projectBrainView(context(), null).state).toMatchObject({
      activity: "Work",
      activity_progress: { phase: "complete", active: false, result: { terminal: true } },
    });
    expect(task.progress(grants)?.terrain).toBeUndefined();
    task.accept({ ...task.current!, directive_revision: 2, expires_at_ms: 1 });
    grants.accept(task.current!.params);
    expect(task.progress(grants)?.active).toBe(false);
    expect(task.progress(grants)?.terrain).toBeUndefined();
    task.cancel();
    expect(task.progress(grants)).toBeUndefined();
  });

  it("keeps a queued warning historical after review and a new attempt at the same transfer", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { bot, events, reporter, work, history, task } = setup();
      const gift = { action: "give" as const, target: "bread", player: "Morgan" };
      const earlier = work.submit(bot, gift);
      earlier(false, "Pickup unconfirmed.", "partial");
      vi.setSystemTime(Date.now() + 16_000);
      const observedAt = Date.now();
      availableChoices([], new Map(), observedAt, bot, task, history, work, null,
        reason => reporter.reportStall(task.revision, reason, observedAt));
      expect(events).toHaveLength(1);

      // The Brain finishes a review before the old warning can be read.
      vi.setSystemTime(observedAt + 500);
      work.update("Items recovered. No pickup by Morgan.", earlier.attemptId);
      const later = work.submit(bot, gift);
      later(false, "No pickup yet.", "unknown");
      expect(() => work.update("Delayed review.", earlier.attemptId)).toThrow("no longer pending");
      expect(work.summary().pending.map(item => item.attempt_id)).toEqual([later.attemptId]);
      const delayed = (events[0] as { summary: string }).summary;
      expect(delayed).toContain(String(observedAt));
      expect(delayed).toContain(earlier.attemptId);
      expect(delayed).toContain("server_status.project.pending");
      expect(delayed).not.toContain(later.attemptId);
      expect(delayed).not.toContain("still active");
      expect(work.recentHandoffs()).toMatchObject([
        { attempt_id: earlier.attemptId, effect: "partial", reviewed: true },
        { attempt_id: later.attemptId, effect: "unknown" },
      ]);
      expect(work.recentHandoffs().at(-1)).not.toHaveProperty("reviewed");
      expect(work.takeReviewNotice(new Set(), observedAt + 16_000)).toContain(later.attemptId);
      expect(work.takeReviewNotice(new Set(), observedAt + 17_000)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cannot use an interrupted posture to clear a world write", () => {
    const { bot, pos, work } = setup();
    const params = { action: "mine", target: "iron_ore", pos } as const;
    const attempt = new ActionAttempt(params, (p, id) => work.submit(bot, p, undefined, id));
    const progress = vi.fn(() => ({ summary: "Reached the line." }));
    attempt.submit(() => false, params, progress);
    attempt.interrupt();
    expect(progress).not.toHaveBeenCalled();
    expect(work.summary().pending).toMatchObject([{ attempt_id: attempt.id, effect: "unknown" }]);
  });

  it("settles only once if the observer is unavailable during revocation", () => {
    const settle = vi.fn();
    const params = { action: "shield", player: "Morgan", entity_id: 5 } as const;
    const attempt = new ActionAttempt(params, () => settle);
    attempt.submit(() => false, params, () => { throw new Error("Disconnected"); });
    attempt.interrupt();
    attempt.interrupt();
    expect(settle).toHaveBeenCalledExactlyOnceWith(false, expect.any(String), "unknown", undefined);
    expect(() => attempt.submit(() => false)).toThrow(/cancelled/);
  });

  it("admits one physical write across 4,611 frames, unrelated changes and revised goals", async () => {
    const { bot, pos, work, task, snapshot, history, events, reporter } = setup();
    const params = { action: "mine" as const, mode: "vein", target: "iron_ore", pos };
    const submit = vi.fn((operation) => work.submit(bot, operation));
    const attempt = new ActionAttempt(params, submit);
    const { effect } = await attempt.run(async () => {
      attempt.submit(() => false);
      attempt.submit(() => false);
      return { ok: false, summary: "No server receipt." };
    });
    expect(effect).toBe("unknown");
    const redactor = new SecretRedactor();
    let blocked = 0;
    for (let i = 0; i < 4611; i++) {
      if (i === 40)
        task.accept({
          ...task.current!,
          directive_revision: 2,
          params: { ...task.current!.params, count: 16 },
        });
      const now = snapshot.nowMs + 200 * i;
      const current = {
        ...snapshot,
        nowMs: now,
        inventoryCounts: { ...snapshot.inventoryCounts, feathers: i },
      };
      history.observeProgress(computeProgressDigest(current, null, task.current?.params));
      work.reconcilePending(now);
      const frame = projectPerceptionFrame({
        assignment: task.current,
        snapshot: current,
        controlRevision: 1,
        activeExecution: null,
        redactor,
        pendingEffects: work.pendingEffects(),
        blueprintProgress: null,
        filterOptions: (options, at, actions) => {
          if (options.some((o) => o.id.startsWith("mine_vein:iron_ore:"))) blocked++;
          return availableChoices(options, actions, at, bot, task, history, work, null, (message) =>
            reporter.reportStall(task.revision, message, at),
          );
        },
        onMenu: (menu) => {
          if ([...menu.actions.keys()].some((id) => id.startsWith("mine_vein:iron_ore:")))
            throw new Error("Uncertain target visible in an executable menu");
        },
      });
      if (i === 0) expect(frame.options?.some((o) => o.id.startsWith("explore:"))).toBe(true);
    }
    expect(blocked).toBe(4611);
    expect(events).toMatchObject([{ code: "activity_stalled", halt_cerebellum: false }]);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(work.summary().pending).toHaveLength(1);
    expect(work.duplicateReason({ ...params, mode: "clear", count: 2 })).toContain("uncertain");
    work.update("Reviewed inventory and vein", attempt.attemptId);
    expect(work.duplicateReason(params)).toBeUndefined();
  });

  it("keeps one melee hand per burst while leaving target changes and retreat available", () => {
    const { bot, store, work, history } = setup();
    const task = assignment({ allowed: ["melee", "retreat"] });
    const executor = new CerebellumExecutor(undefined, history);
    const melee = (entity: number, ref: string, item?: string) => ({
      id: "melee:" + entity + (item ? ":" + item : ""),
      operation: {
        kind: "act" as const,
        params: { action: "melee" as const, entity_id: entity, held_item: item },
      },
      target: { entity, ref, pos: new Vec3(entity, 64, 0) },
      urgent: true,
    });
    const unarmed = melee(2, "first");
    const tool = melee(2, "first", "iron_pickaxe");
    const replacement = melee(2, "second");
    const other = melee(3, "third");
    const retreat = {
      id: "retreat",
      operation: { kind: "act" as const, params: { action: "retreat" as const } },
      urgent: true,
    };
    const runtime = {
      worldRecord: store.worldRecord,
      unreachable: new UnreachableBlocks(),
      matches: () => true,
      onActionFinished: () => {},
      onCue: () => {},
    };
    const choose = (choice: typeof tool | typeof retreat) =>
      executor.executeOption(bot, choice, {}, task.revision, runtime);
    const actions = new Map([tool, unarmed, other, retreat].map((c) => [c.id, c]));
    const candidates = [...actions.keys()].map((id) => DiscreteOptionSchema.parse({ id, label: id }));
    const available = () =>
      availableChoices(
        candidates,
        actions,
        Date.now(),
        bot,
        task,
        history,
        work,
        executor.activeChoice,
        () => {},
      ).map((o) => o.id);
    expect(available()).toContain(unarmed.id);
    expect(choose(tool)).toBe("executed");
    expect(available()).not.toContain(unarmed.id);
    expect(available()).toEqual(expect.arrayContaining([tool.id, other.id, retreat.id]));
    expect(choose(unarmed)).toBe("deferred");
    expect(choose(tool)).toBe("executed");
    expect(choose(replacement)).toBe("executed");
    expect(choose(other)).toBe("executed");
    expect(choose(retreat)).toBe("executed");
    expect(available()).toContain(unarmed.id);
    executor.arbiter.stopAll(bot);
  });

  it("records a stable refusal once and a different precondition separately", () => {
    const { bot, pos, history, store } = setup();
    const executor = new CerebellumExecutor(undefined, history);
    const rejected = vi.fn();
    const choice = {
      id: "mine_vein:iron_ore:1,64,0",
      urgent: false,
      operation: {
        kind: "act" as const,
        params: { action: "mine" as const, mode: "vein", pos, target: "iron_ore" },
      },
    };
    for (let i = 0; i < 100; i++)
      executor.executeOption(bot, choice, {}, 1, {
        worldRecord: store.worldRecord,
        unreachable: new UnreachableBlocks(),
        matches: () => true,
        duplicateReason: () => "Missing receipt",
        onActionFinished: rejected,
        onCue: () => {},
      });
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(history.getRecentOutcomes()).toHaveLength(1);
    expect(history.takeStallAlert(1)).toBe(true);
    expect(history.takeStallAlert(1)).toBe(false);
    expect(history.isTabu(choice.id)).toBe(true);
    history.admit(choice.id);
    expect(history.isTabu(choice.id)).toBe(false);
  });

  it("reopens an encounter when danger changes, without weakening a denied action", () => {
    const {history, snapshot} = setup();
    for (let i = 0; i < 3; i++) {
      history.recordOutcome("melee:9", false, "out of reach", 1, i, "enemy", "transient","encounter");
    }
    history.recordRejection("shoot:9","cannot shoot",1,4,"enemy");
    expect(history.isTabu("melee:9", 5,"enemy")).toBe(true);
    history.observeProgress(computeProgressDigest({...snapshot,health:12},null));
    expect(history.isTabu("melee:9", 6,"enemy")).toBe(false);
    expect(history.isTabu("shoot:9", 6,"enemy")).toBe(true);
    for (let i = 0; i < 8; i++) {
      history.recordOutcome("melee:9", true,"confirmed",1,7+i,"enemy","ok","encounter");
    }
    expect(history.isTabu("melee:9", 30,"enemy")).toBe(false);
  });

  it("suppresses a fruitless escape route without suppressing other survival actions", () => {
    const { history, snapshot } = setup();
    for (let i = 0; i < 57; i++) {
      history.recordOutcome(
        "reposition",
        false,
        "No reachable step",
        1,
        Date.now(),
        undefined,
        "transient",
      );
      history.observeProgress(
        computeProgressDigest(
          { ...snapshot, inventoryCounts: { ...snapshot.inventoryCounts, dirt: i } },
          null,
        ),
      );
    }
    expect(history.takeStallAlert(1)).toBe(true);
    expect(history.isTabu("reposition")).toBe(true);
    expect(history.isTabu("retreat")).toBe(false);
    expect(history.isTabu("surface")).toBe(false);
    history.observeProgress(computeProgressDigest({ ...snapshot, health: 3 }, null));
    expect(history.isTabu("reposition")).toBe(false);
  });

  it("uses the next stable observation for once with a destination, even if movement reports success", () => {
    const { snapshot } = setup();
    for (const params of [
      { destination: snapshot.position, once: true },
      { destination: snapshot.position, once: true, activity: "travel" },
    ]) {
      const task = assignment(params);
      const target = { ref: null, pos: snapshot.position, arrivalRange: 1.05 };
      const step = {
        id: "visit:0,64,0", primary: true, urgent: false, target,
        operation: { kind: "move" as const, mode: "travel" as const, target },
      };
      expect(task.confirmed(step, "Reached destination.")).toBeUndefined();
      expect(task.observe({ ...snapshot, destinationSeparated: true }, null)).toBeUndefined();
      expect(task.observe({ ...snapshot, destinationUnverified: true }, null)).toBeUndefined();
      expect(task.observe(snapshot, null)?.terminal).toBe(true);
      expect(task.observe(snapshot, null)).toBeUndefined();
    }
  });

  it("never treats an incidental action or stale revision as a terminal observation", () => {
    const { snapshot } = setup();
    const task = assignment({ once: true, until: { inventory: { stone: 2 } } });
    const snack = {
      id: "eat", primary: false, urgent: false,
      operation: { kind: "act" as const, params: { action: "consume" as const, target: "bread" } },
    };
    expect(task.confirmed(snack, "Ate")).toBeUndefined();
    const first = task.current!;
    task.cancel();
    expect(task.accept(first)).toBe(false);
    expect(
      task.accept({
        ...first,
        directive_revision: 2,
        params: {
          activity: "travel",
          destination: snapshot.position,
        },
      }),
    ).toBe(true);
    expect(task.accepts(first)).toBe(false);
    expect(task.observe({ ...snapshot, destinationUnverified: true }, null)).toBeUndefined();
    expect(task.observe(snapshot, null)?.terminal).toBe(true);
    expect(task.observe(snapshot, null)).toBeUndefined();
    const legacy = assignment({ destination: snapshot.position });
    expect(legacy.observe(snapshot, null)?.terminal).toBe(false);
    expect(legacy.observe(snapshot, null)).toBeUndefined();
    expect(legacy.completed).toBe(false);
  });
});
