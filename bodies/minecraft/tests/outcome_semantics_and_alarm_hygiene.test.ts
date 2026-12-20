import { pickupEvents } from "./fixtures/pickups.js";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Vec3 } from "vec3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { UnreachableBlocks } from "../src/action/reachability.js";
import { BlueprintBuilder } from "../src/action/skills/building/building.js";
import { executeBlueprintAdvance } from "../src/action/skills/building/builder_runner.js";
import { consumeSurvivalItem } from "../src/action/skills/combat/consume.js";
import { escapeSuffocation } from "../src/action/skills/mobility/entrapment.js";
import { executeAtomicAction } from "../src/action/space.js";
import { WorldProject } from "../src/interface/project.js";
import { BodyReporter } from "../src/interface/reporting.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { WorldRecord } from "../src/observation/record/world_record.js";
import { CerebellumExecutor } from "../src/policy/cerebellum/executor.js";
import { OptionHistory } from "../src/policy/cerebellum/option_history.js";
import { buildDecisionMenu, type ActionChoice } from "../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView, projectPerceptionFrame } from "../src/projection/perception_frame.js";
import { type ActionOutcomeDisposition } from "../src/shared/actions.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { createFakeBot } from "./fixtures/world.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function makeProject(bot: ReturnType<typeof createFakeBot>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mc-hygiene-"));
  tempDirs.push(dir);
  const project = new WorldProject(dir, "emily");
  const store = new ObservationStore();
  const blueprints = new BlueprintBuilder();
  store.worldIdentity = "test-world";
  project.open(bot, "local", store, blueprints);
  return { project, store, blueprints };
}

describe("Area macro continuity and verified harvests", () => {
  it("omits volatile single-block target_ref on positionless area macros so they never self-interrupt", () => {
    const bot = createFakeBot({
      invItems: [{ name: "cobblestone", count: 32, slot: 9 }],
    });
    bot.__setBlock(2, 64, 0, "wheat", 15, 7, { age: 7 });
    bot.__setBlock(3, 64, 0, "wheat", 15, 7, { age: 7 });
    bot.__setBlock(2, 64, 2, "chest", 15);
    bot.__setBlock(-2, 64, 2, "furnace", 15);

    const store = new ObservationStore();
    store.worldRecord.recordActiveBrewingStand({
      pos: new Vec3(1, 64, -2),
      targetPotion: "healing",
      containerKind: "potion",
      remainingSteps: [],
      currentIngredient: null,
      bottleCount: 3,
      fuelRemaining: 10,
      brewSecondsRemaining: 0,
    });
    const snapshot = readWorldSnapshot({ bot, store, sequence: 1, serverLabel: "farm" });
    if (!snapshot.connected) throw new Error("expected connected snapshot");
    const view = buildProjectedWorldView(snapshot, null);
    const menu = buildDecisionMenu(view, {
      directive_revision: 3,
      intent: "Harvest crops and organize warehouse",
      rules: [],
      params: { allowed: ["farm", "chest", "smelt", "station"] },
    });

    for (const macroId of [
      "farm:harvest_mature",
      "collect_all_furnaces",
      "brew:collect_ready",
    ]) {
      const choice = menu.actions.get(macroId);
      expect(choice, `${macroId} should be offered`).toBeDefined();
      expect(choice?.target, `${macroId} must not bind volatile target`).toBeUndefined();
      const option = menu.options.find((o) => o.id === macroId);
      expect(option?.target_ref, `${macroId} option must omit target_ref`).toBeUndefined();
    }
  });

  it("keeps an active farm:harvest_mature running when re-selected after >2200ms as crops disappear", () => {
    vi.useFakeTimers();
    try {
      const bot = createFakeBot();
      bot.__setBlock(1, 64, 0, "wheat", 15, 7, { age: 7 });
      bot.__setBlock(2, 64, 0, "wheat", 15, 7, { age: 7 });
      const executor = new CerebellumExecutor();
      let starts = 0;
      const origStart = executor.arbiter.startCerebellumTask.bind(executor.arbiter);
      executor.arbiter.startCerebellumTask = (...args) => {
        starts++;
        return origStart(...args);
      };

      const choice: ActionChoice = {
        id: "farm:harvest_mature",
        operation: { kind: "act", params: { action: "farm", mode: "harvest", replant: false } },
      };
      const runtime = {
        worldRecord: new WorldRecord(),
        unreachable: new UnreachableBlocks(),
        matches: () => true,
        onActionFinished: () => {},
        onCue: () => {},
      };

      expect(executor.executeOption(bot, choice, {}, 5, runtime)).toBe("executed");
      expect(starts).toBe(1);

      // Advance well past the old 2200ms guard while harvesting crop #1, then re-select the macro.
      vi.advanceTimersByTime(3_000);
      bot.__setBlock(1, 64, 0, "air", 15);
      expect(executor.executeOption(bot, { ...choice }, {}, 5, runtime)).toBe("executed");
      // Must recognize `same === true` without cancelling/restarting the active task!
      expect(starts).toBe(1);
      executor.stop(bot);
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks an unconfirmed harvest but permits a verified no-op and a different cell", () => {
    const bot = createFakeBot();
    const { project } = makeProject(bot);
    const crop = { action: "farm" as const, mode: "harvest", pos: { x: 3, y: 64, z: 0 } };
    project.submit(bot, crop)(false, "cancelled before use", "not_submitted");
    project.submit(bot, crop)(false, "interrupted", "unknown");
    expect(() => project.submit(bot, crop)).toThrow(/uncertain/);
    expect(project.conflict({ ...crop, pos: { ...crop.pos, x: 4 } })).toBeUndefined();
  });

  it("settles the world receipt after a verified farming operation", async () => {
    const bot = createFakeBot();
    bot.__setBlock(1, 64, 0, "wheat", 15, 7, { age: 7 });
    bot.dig = async () => {
      bot.__setBlock(1, 64, 0, "air");
    };
    const executor = new CerebellumExecutor();
    const { project } = makeProject(bot);
    const finished: Array<{ ok: boolean; detail: string; disposition: ActionOutcomeDisposition }> = [];

    let submitCalled = false;
    let sawPendingDuringSubmit = false;
    const choice: ActionChoice = {
      id: "farm:harvest_mature",
      operation: { kind: "act", params: { action: "farm", mode: "harvest", replant: false } },
    };

    const status = executor.executeOption(bot, choice, {}, 2, {
      worldRecord: new WorldRecord(),
      unreachable: new UnreachableBlocks(),
      matches: () => true,
      submit: () => {
        submitCalled = true;
        sawPendingDuringSubmit = project.pendingEffects().length > 0;
        return project.submit(bot, choice.operation.params, choice.id);
      },
      onActionFinished: (_id, ok, detail, _rev, disposition) => {
        finished.push({ ok, detail, disposition });
      },
      onCue: () => {},
    });
    expect(status).toBe("executed");
    await vi.waitFor(() => expect(finished.length).toBe(1), { timeout: 3_000 });
    expect(submitCalled).toBe(true);
    expect(sawPendingDuringSubmit).toBe(false);
    expect(finished, JSON.stringify(finished)).toMatchObject([{ ok: true }]);
    expect(project.pendingEffects()).toHaveLength(0);
  });
});

describe("Collect pickup verification & farm-cell unreachable hygiene", () => {
  it("treats mid-stride drop disappearance as benign without poisoning UnreachableBlocks or topics.blocked", async () => {
    const bot = createFakeBot();
    const dropPos = new Vec3(4, 64, 0);
    bot.entities[806] = {
      id: 806,
      name: "item",
      type: "object",
      position: dropPos.clone(),
      velocity: new Vec3(0, 0, 0),
      isValid: true,
    } as never;

    const executor = new CerebellumExecutor();
    const unreachable = new UnreachableBlocks();
    const outcomes: Array<{ ok: boolean; detail: string; disposition: ActionOutcomeDisposition }> =
      [];
    let matchCalls = 0;

    const choice: ActionChoice = {
      id: "collect:806",
      operation: { kind: "move", mode: "collect", target: { entity: 806, ref: "e806", pos: dropPos } },
      target: { entity: 806, ref: "e806", pos: dropPos },
    };

    executor.executeOption(bot, choice, { gait: "walk", gaze: "natural" }, 4, {
      worldRecord: new WorldRecord(),
      unreachable,
      matches: () => {
        matchCalls++;
        // Valid at launch, disappears on first locomotion tick (absorbed mid-stride).
        if (matchCalls >= 2) {
          delete bot.entities[806];
          return false;
        }
        return true;
      },
      onActionFinished: (_id, ok, detail, _rev, disposition) => {
        outcomes.push({ ok, detail, disposition });
      },
      onCue: () => {},
    });

    await vi.waitFor(() => expect(outcomes.length).toBe(1), { timeout: 2_000 });
    expect(outcomes[0]?.disposition).toBe("benign");
    expect(unreachable.isUnreachable(dropPos.floored())).toBe(false);

    const snapshot = readWorldSnapshot({
      bot,
      store: new ObservationStore(),
      sequence: 2,
      serverLabel: "farm",
    });
    if (!snapshot.connected) throw new Error("expected connected snapshot");
    const frame = projectPerceptionFrame({
      snapshot,
      controlRevision: 0,
      assignment: { directive_revision: 4, intent: "Harvest wheat", rules: [], params: {} },
      activeExecution: null,
      redactor: new SecretRedactor(),
      recentOutcomes: executor.history.getRecentOutcomes(6, 4),
      blueprintProgress: null,
    });
    expect(frame.projection?.topics).not.toHaveProperty("blocked");
  });

  it.each(["self", "other", "lost", "partial"])(
    "settles at a selected drop only for a measured self pickup (%s)",
    async (scenario) => {
      const bot = createFakeBot();
      const take = pickupEvents(bot);
      const pos = bot.entity.position.clone();
      const item = {
        id: 84,
        name: "item",
        type: "object",
        position: pos,
        isValid: true,
        getDroppedItem: () => ({ name: "copper_ingot", count: 5 }),
      };
      bot.entities[84] = item as never;
      const target = { entity: 84, ref: "e84", pos };
      const executor = new CerebellumExecutor();
      const unreachable = new UnreachableBlocks();
      const finished = vi.fn();
      executor.executeOption(
        bot,
        { id: "collect:84", operation: { kind: "move", mode: "collect", target }, target },
        { gait: "walk", gaze: "natural" },
        5,
        {
          worldRecord: new WorldRecord(),
          unreachable,
          matches: () => bot.entities[84]?.id === item.id,
          onActionFinished: finished,
          onCue: () => {},
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (scenario !== "lost")
        take(item, scenario === "partial" ? 2 : 5, scenario === "other" ? 21 : bot.entity.id);
      item.isValid = false;
      delete bot.entities[84];
      await vi.waitFor(() => expect(finished).toHaveBeenCalledTimes(1));
      const [, ok, detail, , disposition] = finished.mock.calls[0]!;
      expect(ok).toBe(scenario === "self");
      expect(detail).toContain(
        scenario === "self"
          ? "5 copper_ingot"
          : scenario === "partial"
            ? "2 copper_ingot"
            : "unconfirmed",
      );
      expect(disposition).toBe(scenario === "self" ? "ok" : "benign");
      expect(unreachable.isUnreachable(pos.floored())).toBe(false);
    },
  );

  it("marks lingering unpickable drops unreachable on first reach instead of looping 5 times", async () => {
    const bot = createFakeBot();
    // Place drop right at bot feet (<= 0.45m) and keep it valid (simulating full bag / fence clip).
    const dropPos = bot.entity.position.clone();
    bot.entities[3243] = {
      id: 3243,
      name: "item",
      type: "object",
      position: dropPos.clone(),
      velocity: new Vec3(0, 0, 0),
      isValid: true,
    } as never;

    const executor = new CerebellumExecutor();
    const unreachable = new UnreachableBlocks();
    const outcomes: Array<{ ok: boolean; detail: string; disposition: ActionOutcomeDisposition }> =
      [];

    const choice: ActionChoice = {
      id: "collect:3243",
      operation: {
        kind: "move",
        mode: "collect",
        target: { entity: 3243, ref: "e3243", pos: dropPos },
      },
      target: { entity: 3243, ref: "e3243", pos: dropPos },
    };

    executor.executeOption(bot, choice, { gait: "walk", gaze: "natural" }, 4, {
      worldRecord: new WorldRecord(),
      unreachable,
      matches: () => true,
      onActionFinished: (_id, ok, detail, _rev, disposition) => {
        outcomes.push({ ok, detail, disposition });
      },
      onCue: () => {},
    });

    await vi.waitFor(() => expect(outcomes.length).toBe(1), { timeout: 2_000 });
    expect(outcomes[0]?.ok).toBe(false);
    expect(outcomes[0]?.disposition).toBe("transient");
    expect(unreachable.isUnreachable(dropPos.floored())).toBe(true);
  });
});

describe("Typed disposition filtering, social emote immunity, and deduplicated rich stalls", () => {
  it("classifies already-satisfied consume, entrapment, and missing combat targets as benign", async () => {
    const bot = createFakeBot({
      invItems: [{ name: "cooked_mutton", count: 4, slot: 36 }],
    });
    bot.food = 20;

    const eatRes = await consumeSurvivalItem(bot, "cooked_mutton", { isCancelled: () => false });
    expect(eatRes.ok).toBe(false);
    expect(eatRes.disposition).toBe("benign");

    const freeRes = await escapeSuffocation(bot, { isCancelled: () => false });
    expect(freeRes.ok).toBe(false);
    expect(freeRes.disposition).toBe("benign");

    const meleeGone = await executeAtomicAction(
      bot,
      { action: "melee", entity_id: 99999, target: "phantom" },
      {
        worldRecord: new WorldRecord(),
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      },
    );
    expect(meleeGone.ok).toBe(false);
    expect(meleeGone.disposition).toBe("benign");

    const shootGone = await executeAtomicAction(
      bot,
      { action: "shoot", entity_id: 99999, target: "phantom" },
      {
        worldRecord: new WorldRecord(),
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      },
    );
    expect(shootGone.ok).toBe(false);
    expect(shootGone.disposition).toBe("benign");
  });

  it("suppresses topics.blocked for benign/transient outcomes while preserving genuine blockers", () => {
    const bot = createFakeBot();
    const snapshot = readWorldSnapshot({
      bot,
      store: new ObservationStore(),
      sequence: 1,
      serverLabel: "smp",
    });
    if (!snapshot.connected) throw new Error("expected connected snapshot");

    const makeFrame = (history: OptionHistory) =>
      projectPerceptionFrame({
        snapshot: { ...snapshot, nowMs: snapshot.nowMs + 500 },
        controlRevision: 0,
        assignment: { directive_revision: 7, intent: "Explore and guard", rules: [], params: {} },
        activeExecution: null,
        redactor: new SecretRedactor(),
        recentOutcomes: history.getRecentOutcomes(6, 7, 35_000, snapshot.nowMs + 500),
        blueprintProgress: null,
      });

    // Transient aerial phantom miss -> visible in recent_outcomes, NO topics.blocked.
    const transientHist = new OptionHistory();
    transientHist.recordOutcome(
      "shoot:1315",
      false,
      "Could not shoot phantom (id=1315).",
      7,
      snapshot.nowMs,
      undefined,
      "transient",
    );
    const transientFrame = makeFrame(transientHist);
    expect(transientFrame.projection?.topics).not.toHaveProperty("blocked");
    expect((transientFrame.state.recent_outcomes as unknown[]).length).toBe(1);

    // Benign full-hunger exit -> NO topics.blocked, NO failure tracking.
    const benignHist = new OptionHistory();
    benignHist.recordOutcome(
      "eat:cooked_mutton",
      false,
      "Hunger is full (20/20); cannot eat cooked_mutton.",
      7,
      snapshot.nowMs,
      undefined,
      "benign",
    );
    expect(makeFrame(benignHist).projection?.topics).not.toHaveProperty("blocked");

    // Genuine blocker -> still escalates topics.blocked immediately.
    const blockedHist = new OptionHistory();
    blockedHist.recordOutcome(
      "craft:iron_pickaxe",
      false,
      "No craftable recipe for 'iron_pickaxe' with current inventory.",
      7,
      snapshot.nowMs,
      undefined,
      "blocked",
    );
    expect(makeFrame(blockedHist).projection?.topics.blocked?.summary).toContain("iron_pickaxe");
  });

  it("never flags social gestures (wave/nod) as stalled work loops", () => {
    const history = new OptionHistory();
    history.observeProgress("1,32,1|-|wheat:10");
    for (let i = 0; i < 6; i++) {
      history.recordOutcome("wave", true, "Waved.", 5, 1_000 + i * 1_000);
      history.recordOutcome("nod", true, "Nodded.", 5, 1_500 + i * 1_000);
    }
    expect(history.getActiveStallNotice(5, 10_000)).toBeUndefined();
    expect(history.takeStallAlert(5, 10_000)).toBe(false);
  });

  it("emits ONE rich activity_stalled with concrete reason and suppresses duplicate topics.stalled", () => {
    const history = new OptionHistory();
    history.observeProgress("10,32,-5|-|stick:4");
    history.recordOutcome(
      "approach:Eric",
      false,
      "Route blocked. Try another approach.",
      8,
      1_000,
      "player:Eric",
      "transient",
    );
    expect(history.getActiveStallNotice(8, 1_100)).toBeUndefined();

    history.recordOutcome(
      "approach:Eric",
      false,
      "Route blocked. Try another approach.",
      8,
      2_000,
      "player:Eric",
      "transient",
    );
    const activeSummary = history.getActiveStallNotice(8, 2_000);
    expect(activeSummary).toContain("approach:Eric");
    expect(activeSummary).toContain("Route blocked");
    expect(history.getUnreportedStallNotice(8, 2_000)).toBe(activeSummary);

    // Emit activity_stalled via BodyReporter and verify concrete summary is forwarded.
    const emitted: Array<{ code: string; summary: string }> = [];
    const reporter = new BodyReporter({
      getBot: () => null,
      getActiveSession: () => ({
        emitEvent: async (ev) => {
          emitted.push({ code: ev.code, summary: ev.summary });
        },
      }),
      getActiveOptionId: () => null,
      log: () => {},
    });
    expect(history.takeStallAlert(8, 2_000)).toBe(true);
    reporter.reportStall(activeSummary);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.code).toBe("activity_stalled");
    expect(emitted[0]?.summary).toContain("approach:Eric");
    expect(emitted[0]?.summary).toContain("Route blocked");

    // Once activity_stalled has been pushed for this state, topics.stalled is suppressed.
    expect(history.getUnreportedStallNotice(8, 2_500)).toBeUndefined();
  });

  it("reports clear scaffold cleanup context when 100% of blueprint blocks are placed but a scaffold is unreachable", async () => {
    const bot = createFakeBot();
    bot.__setBlock(1, 64, 0, "cobblestone", 15);
    // Place a scaffold cell at y=90 (unreachable) and mark it unreachable so cleanup cannot run.
    const scaffoldPos = new Vec3(1, 90, 0);
    bot.__setBlock(1, 90, 0, "dirt", 15);
    const blueprints = new BlueprintBuilder();
    const store = new ObservationStore();
    const unreachable = new UnreachableBlocks();
    unreachable.mark(scaffoldPos, 60_000);
    blueprints.registerBlueprint(bot, {
      name: "done_floor",
      originX: 1,
      originY: 64,
      originZ: 0,
      voxels: [{ dx: 0, dy: 0, dz: 0, block: "cobblestone" }],
    });
    blueprints.recordScaffoldCell(scaffoldPos);

    const outcome = await executeBlueprintAdvance(bot, {
      blueprints,
      store,
      unreachable,
      isCancelled: () => false,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.summary).toContain("temporary scaffold");
    expect(outcome.summary).toContain("1,90,0");
    expect(outcome.summary).not.toContain("No reachable blueprint action available");
  });
});
