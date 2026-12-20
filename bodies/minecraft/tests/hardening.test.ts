/**
 * Regression suite covering the 26 embodied hardening fixes across S0, S1, S2,
 * observation, connection, arbitration, skills, and project persistence.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BodyArbiter } from "../src/action/arbiter.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { BlueprintBuilder } from "../src/action/skills/building/building.js";
import { escapeLava } from "../src/action/skills/combat/survival.js";
import { interactWithWorldTarget } from "../src/action/skills/logistics/interaction.js";
import { companionOffset } from "../src/action/skills/mobility/companion_motion.js";
import { performAuthMeHandshake } from "../src/connection/authme.js";
import { ProfileStore } from "../src/connection/profiles.js";
import { MinecraftBodyAdapter } from "../src/interface/adapter.js";
import { WorldProject } from "../src/interface/project.js";
import { BodyReporter } from "../src/interface/reporting.js";
import { classifyInteractableBlock } from "../src/knowledge/blocks.js";
import { getReverseSmeltingMap } from "../src/knowledge/items.js";
import { estimateMaterials } from "../src/knowledge/materials.js";
import { searchAllRecipes } from "../src/knowledge/recipes.js";
import { extractComponentPlainText } from "../src/observation/decode/text.js";
import { readBodyVolume, readBreathing } from "../src/observation/read/self.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { OptionHistory } from "../src/policy/cerebellum/option_history.js";
import { BreathingReflex } from "../src/policy/reflex/reflex.js";
import { projectBrainView } from "../src/projection/brain_view.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import {
  buildProjectedWorldView,
  projectPerceptionFrame,
} from "../src/projection/perception_frame.js";
import { projectReflexInput } from "../src/projection/reflex.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { createFakeBot } from "./fixtures/world.js";

const tempDirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("hardening regressions", () => {
  it("arbiter stopAll clears goal without invoking pathfinder.stop() deadlock and closes active-task windows", async () => {
    const setGoal = vi.fn();
    const stop = vi.fn();
    const closeWindow = vi.fn();
    const bot = {
      pathfinder: { setGoal, stop },
      currentWindow: { id: 3 },
      closeWindow,
      clearControlStates: vi.fn(),
      stopDigging: vi.fn(),
      deactivateItem: vi.fn(),
      entity: { position: new Vec3(0, 64, 0) },
    } as unknown as Bot;

    const arbiter = new BodyArbiter();
    let resolveWork!: () => void;
    const pending = arbiter.runBrainAction(
      bot,
      "chest_store",
      () => new Promise<void>((resolve) => (resolveWork = resolve)),
    );
    arbiter.stopAll(bot);
    expect(setGoal).toHaveBeenCalledWith(null);
    expect(stop).not.toHaveBeenCalled();
    expect(closeWindow).toHaveBeenCalledWith(bot.currentWindow);
    resolveWork();
    await expect(pending).rejects.toThrow(/interrupted/i);
  });

  it("S0 breathing reflex handles 4-block deep water, swimming pose, airTicks<=0 drowning, and 1.5s retry cooldown", () => {
    const store = new ObservationStore();
    store.previousAir = { positionCorrection: 0, revision: 1, observedAtMs: 100, ticks: 35 };
    store.air = { positionCorrection: 0, revision: 2, observedAtMs: 150, ticks: 30 };

    // 4-block water column (y=64..67 water, y=68 air) with swimming height 0.6!
    const keys: boolean[] = [];
    const bot = {
      health: 20,
      entity: { position: new Vec3(0.5, 64, 0.5), width: 0.6, height: 0.6 },
      blockAt(p: Vec3) {
        const name = p.y <= 67 ? "water" : "air";
        return { name, shapes: [], getProperties: () => ({}) };
      },
      clearControlStates() {
        keys.push(false);
      },
      setControlState(_key: string, held: boolean) {
        keys.push(held);
      },
    } as unknown as Bot;

    const input = projectReflexInput(readBreathing(bot, store), readBodyVolume(bot), store, 200);
    expect(input.clearance).toBe("clear");
    expect(input.submerged).toBe(true);

    // airTicks <= 0 (already drowning at 0 ticks, steady 0 -> 0) still triggers reflex!
    store.previousAir = { positionCorrection: 0, revision: 3, observedAtMs: 1000, ticks: 0 };
    store.air = { positionCorrection: 0, revision: 4, observedAtMs: 1200, ticks: 0 };
    const arbiter = new BodyArbiter();
    const reflex = new BreathingReflex(arbiter, store);
    reflex.update(bot, 1250);
    expect(keys.at(-1)).toBe(true);
    expect(arbiter.isReflexActive()).toBe(true);

    // Stall for >500ms -> releases with no_progress, then retries after 1.5s cooldown!
    store.previousAir = store.air;
    store.air = { positionCorrection: 0, revision: 5, observedAtMs: 1850, ticks: 0 };
    reflex.update(bot, 1860);
    expect(arbiter.lastInterruption?.outcome).toBe("no_progress");
    expect(arbiter.isReflexActive()).toBe(false);

    // Still inside 1.5s cooldown -> does not re-trigger yet.
    store.previousAir = store.air;
    store.air = { positionCorrection: 0, revision: 6, observedAtMs: 2500, ticks: 0 };
    reflex.update(bot, 2510);
    expect(arbiter.isReflexActive()).toBe(false);

    // After 1.5s cooldown -> retries surfacing!
    store.previousAir = store.air;
    store.air = { positionCorrection: 0, revision: 7, observedAtMs: 3500, ticks: 0 };
    reflex.update(bot, 3510);
    expect(arbiter.isReflexActive()).toBe(true);
  });

  it("S1 preserves survival options under restrictive allowed, never tabus survival, falls back to unreserved food, and uses directional compass gaze", () => {
    const bot = createFakeBot({
      health: 12,
      food: 10,
      invItems: [
        { name: "cooked_beef", count: 2, type: 1 },
        { name: "bread", count: 4, type: 2 },
      ],
      entities: {
        42: { id: 42, name: "zombie", uuid: "z42", position: new Vec3(4, 64, 0) },
      },
    });
    bot.__setBlock(2, 63, 0, "farmland");
    bot.__setBlock(3, 64, 0, "oak_door", 15, 0, { open: false });

    const store = new ObservationStore();
    const snapshot = readWorldSnapshot({ bot, store, sequence: 1, serverLabel: "test" });
    if (!snapshot.connected) throw new Error("expected connected snapshot");
    const view = buildProjectedWorldView(snapshot, null);

    // Farmland is never offered as an interactable.
    expect(classifyInteractableBlock("farmland")).toBeNull();
    expect(view.interactables.some((i) => i.target === "farmland")).toBe(false);

    const menu = buildDecisionMenu(view, {
      directive_revision: 1,
      intent: "Build wall",
      rules: [],
      params: {
        allowed: ["place", "travel"],
        reserve: { cooked_beef: 2 },
        quiet: true,
      },
    });

    // Pure self-preservation actions survive restrictive `allowed`, offensive combat respects `allowed`,
    // and food falls back from reserved cooked_beef -> bread!
    expect(menu.actions.has("reposition")).toBe(true);
    expect(menu.actions.has("retreat")).toBe(true);
    expect(menu.actions.has("melee:42")).toBe(false);
    expect(menu.actions.has("shoot:42")).toBe(false);
    expect(menu.actions.has("eat:cooked_beef")).toBe(false);
    expect(menu.actions.has("eat:bread")).toBe(true);
    expect(menu.options.find((o) => o.id === "eat:bread")?.interruptible).toBe(false);

    // Quiet mode preserves consult & high-priority non-halting danger topic when hostiles are present.
    expect(menu.topics.danger).toMatchObject({ urgency: "high", halt_cerebellum: false });
    expect(menu.topics.consult).toBeDefined();

    // Compass gaze stores directional yaw/pitch (no 8m fixed coordinate whip!).
    expect(menu.gaze.get("N")?.direction?.yaw).toBeDefined();
    expect(menu.gaze.get("N")?.pos).toBeUndefined();

    // Door mode uses canonical "open" / "closed" (not "close") on an unrestricted menu.
    const unrestrictedMenu = buildDecisionMenu(view);
    const doorAction = unrestrictedMenu.actions.get("interact:oak_door:3,64,0");
    expect(doorAction?.operation.kind === "act" ? doorAction.operation.params.mode : null).toBe(
      "open",
    );

    // OptionHistory never tabus survival options even after repeated failures.
    const history = new OptionHistory();
    history.recordOutcome("escape_lava", false, "blocked", 1, 100);
    history.recordOutcome("escape_lava", false, "blocked", 1, 200);
    history.recordOutcome("reposition", false, "blocked", 1, 100);
    history.recordOutcome("reposition", false, "blocked", 1, 200);
    history.recordOutcome("retreat", false, "blocked", 1, 100);
    history.recordOutcome("retreat", false, "blocked", 1, 200);
    expect(history.isTabu("escape_lava", 250)).toBe(false);
    expect(history.isTabu("reposition", 250)).toBe(false);
    expect(history.isTabu("retreat", 250)).toBe(false);
  });

  it("exposes open GUI window slots when allowed includes 'window' while keeping unapproved popups safe", () => {
    const bot = createFakeBot();
    const store = new ObservationStore();
    const snapshot = readWorldSnapshot({ bot, store, sequence: 1, serverLabel: "test" });
    if (!snapshot.connected) throw new Error("expected connected snapshot");
    const view = buildProjectedWorldView(snapshot, null);
    view.window = {
      id: 7,
      slots: [
        { slot: 0, item: "iron_pickaxe", count: 1 },
        { slot: 4, item: "emerald", count: 3 },
      ],
    };
    const restricted = buildDecisionMenu(view);
    expect(restricted.actions.has("window:0")).toBe(false);
    expect(restricted.actions.has("window:close")).toBe(true);

    const authorized = buildDecisionMenu(view, {
      directive_revision: 1,
      intent: "Use menu",
      rules: [],
      params: { allowed: ["window"] },
    });
    expect(authorized.actions.has("window:0")).toBe(true);
    expect(authorized.actions.has("window:4")).toBe(true);
  });

  it("allows mid-build harvesting when material gap exists and treats grass as replaceable while clearing conflict blocks", () => {
    const bot = createFakeBot({ invItems: [{ name: "stone_pickaxe", count: 1, type: 1 }] });
    bot.__setBlock(2, 64, 0, "short_grass");
    bot.__setBlock(3, 64, 0, "cobblestone");
    bot.__setBlock(7, 64, 0, "oak_log");

    const store = new ObservationStore();
    const builder = new BlueprintBuilder();
    builder.registerBlueprint(bot, {
      name: "wall",
      originX: 0,
      originY: 64,
      originZ: 0,
      voxels: [
        { dx: 2, dy: 0, dz: 0, block: "birch_planks" },
        { dx: 3, dy: 0, dz: 0, block: "birch_planks" },
      ],
    });
    const progress = builder.evaluateProgress(bot, store)!;
    // short_grass is replaceable (counts as "empty", NOT "conflict"); cobblestone is "conflict".
    expect(progress.cells.find((c) => c.pos.x === 2)?.state).toBe("empty");
    expect(progress.cells.find((c) => c.pos.x === 3)?.state).toBe("conflict");

    const snapshot = readWorldSnapshot({ bot, store, sequence: 1, serverLabel: "test" });
    if (!snapshot.connected) throw new Error("expected connected");
    const view = buildProjectedWorldView(snapshot, progress);
    const menu = buildDecisionMenu(view, {
      directive_revision: 1,
      intent: "Build wall",
      rules: [],
      params: { build_revision: 1, allowed: ["place", "mine"] },
    });
    // Focused blueprint build:advance covers conflict clearing, and missing materials still allow harvesting oak_log!
    expect(menu.actions.has("build:advance")).toBe(true);
    expect(menu.actions.has("mine:oak_log:7,64,0")).toBe(true);

    // Perception frame never leaks unserializable Set footprint or principles prose.
    const frame = projectPerceptionFrame({
      snapshot,
      blueprintProgress: progress,
      controlRevision: 0,
      activeExecution: null,
      redactor: new SecretRedactor(),
    });
    expect(frame.state).not.toHaveProperty("principles");
    expect(
      (frame.state["active_blueprint"] as Record<string, unknown>)["footprint"],
    ).toBeUndefined();
  });

  it("computes companionOffset left=-X / right=+X at yaw=0 and escapes 3x3 lava pools via BFS", async () => {
    const left = companionOffset(0, "left");
    const right = companionOffset(0, "right");
    expect(left.x).toBeLessThan(0);
    expect(right.x).toBeGreaterThan(0);

    // 3x3 lava pool centered at (0, 64, 0); safe dry shore at x = 2, y = 64.
    const entity = {
      position: new Vec3(0.5, 64, 0.5),
      yaw: 0,
      pitch: 0,
      isInLava: true,
      onGround: false,
    };
    const lookedYaws: number[] = [];
    const bot = {
      entity,
      setControlState: vi.fn((control: string, active: boolean) => {
        if (control === "forward" && active) {
          // Move 2 blocks along the bot's facing direction (Mineflayer: -sin(yaw), -cos(yaw)).
          entity.position = entity.position.offset(
            -Math.sin(entity.yaw) * 2,
            0,
            -Math.cos(entity.yaw) * 2,
          );
          entity.isInLava = false;
          entity.onGround = true;
        }
      }),
      look: vi.fn(async (yaw: number, pitch: number) => {
        entity.yaw = yaw;
        entity.pitch = pitch;
        lookedYaws.push(yaw);
      }),
      blockAt(p: Vec3) {
        const fx = Math.floor(p.x);
        const fy = Math.floor(p.y);
        const fz = Math.floor(p.z);
        if (fy <= 63) return { name: "stone", boundingBox: "block" };
        if (fy === 64 && Math.abs(fx) <= 1 && Math.abs(fz) <= 1) {
          return { name: "lava", boundingBox: "empty" };
        }
        return { name: "air", boundingBox: "empty" };
      },
    } as unknown as Bot;

    expect(await escapeLava(bot, () => false)).toBe(true);
    expect(lookedYaws.length).toBeGreaterThanOrEqual(1);
    expect(entity.position.x).toBeGreaterThan(1.5);

    // Perception frame surfaces `HAZARDS: in_lava` in summary_text and urgent escape_lava label.
    const lavaBot = createFakeBot();
    (lavaBot.entity as { isInLava?: boolean }).isInLava = true;
    const lavaSnap = readWorldSnapshot({
      bot: lavaBot,
      store: new ObservationStore(),
      sequence: 1,
      serverLabel: "test",
    });
    if (!lavaSnap.connected) throw new Error("expected connected");
    const lavaFrame = projectPerceptionFrame({
      snapshot: lavaSnap,
      blueprintProgress: null,
      controlRevision: 0,
      activeExecution: null,
      redactor: new SecretRedactor(),
    });
    expect(lavaFrame.summary_text).toContain("HAZARDS: in_lava");
    const escapeOpt = lavaFrame.options?.find((o) => o.id === "escape_lava");
    expect(escapeOpt?.label).toMatch(/^Escape lava onto/i);
    expect(escapeOpt?.label).not.toContain("URGENT:");
    expect(escapeOpt?.preempt_hysteresis).toBe(true);
  });

  it("expands 16-yield recipes (glass_pane, rail) in estimateMaterials without blocking them as compression", () => {
    const bot = createFakeBot({ invItems: [] });
    const allRecipes = searchAllRecipes(bot, [], { limit: 2000 }).results;
    const smelting = getReverseSmeltingMap();
    const panes = estimateMaterials({ glass_pane: 16 }, {}, {}, allRecipes, smelting);
    expect(panes.steps.some((s) => s.item === "glass_pane" && s.output === 16)).toBe(true);
    expect(panes.missing["glass_pane"]).toBeUndefined();
    const rails = estimateMaterials({ rail: 16 }, {}, {}, allRecipes, smelting);
    expect(rails.steps.some((s) => s.item === "rail" && s.output === 16)).toBe(true);
    expect(rails.missing["rail"]).toBeUndefined();
  });

  it("authme ignores public player chat spoof and never blind-sends /login on non-AuthMe servers", async () => {
    vi.useFakeTimers();
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const chat = vi.fn();
    const bot = {
      on(event: string, fn: (...args: unknown[]) => void) {
        handlers.set(event, fn);
      },
      off(event: string) {
        handlers.delete(event);
      },
      chat,
    } as unknown as Bot;

    const promise = performAuthMeHandshake(bot, "secret_password_123", new SecretRedactor(), 3_000);
    expect(handlers.has("chat")).toBe(false);
    await vi.advanceTimersByTimeAsync(3_100);
    const result = await promise;
    expect(result.authenticated).toBe(true);
    expect(chat).not.toHaveBeenCalled();
  });

  it("ProfileStore refuses to silently wipe corrupt JSON while WorldProject recovers corrupt JSON and retains uncertain effects", async () => {
    const dir = makeTempDir("mc-hardening-");
    const profilesPath = path.join(dir, "profiles.json");
    writeFileSync(profilesPath, "{corrupt json", "utf8");
    const store = new ProfileStore(profilesPath);
    expect(() => store.loadAll()).toThrow(/corrupt/i);

    const bot = createFakeBot();
    const obs = new ObservationStore();
    const plans = new BlueprintBuilder();
    const project = new WorldProject(dir, "emily");
    project.open(bot, "local", obs, plans);

    // An interruption before submission permits an immediate retry.
    const eatOp = { action: "use" as const, target: "cooked_beef" };
    const finishEat = project.submit(bot, eatOp);
    finishEat(false, "interrupted", "not_submitted");
    const finishEat2 = project.submit(bot, eatOp);
    finishEat2(true, "ate");

    // End-to-end tool call: hanging bot.consume() cancelled mid-eat must abort quickly and NEVER leak inFlight!
    const eatAdapter = new MinecraftBodyAdapter({ bodyId: "minecraft", enableVision: false });
    let consumeCalls = 0;
    const eatBot = createFakeBot({ food: 12 });
    const eatCancel = { isCancelled: false };
    Object.assign(eatBot, {
      equip: async (item: unknown) => {
        Object.assign(eatBot, { heldItem: item });
      },
      consume: () => {
        consumeCalls++;
        if (consumeCalls === 1) {
          // Simulate real Mineflayer bot.consume() hanging indefinitely after deactivateItem!
          setTimeout(() => {
            eatCancel.isCancelled = true;
          }, 30);
          return new Promise<void>(() => {});
        }
        eatBot.food = 20;
        return Promise.resolve();
      },
      deactivateItem: vi.fn(),
    });
    (eatAdapter.getSession() as unknown as { bot: Bot }).bot = eatBot;
    const fakeToolSession = { emitToolProgress: async () => {} } as unknown as Parameters<
      MinecraftBodyAdapter["onInvokeTool"]
    >[1];
    const firstEat = await eatAdapter.onInvokeTool(
      { call_id: "eat1", tool_name: "act", args: { action: "use", target: "cooked_beef" } },
      fakeToolSession,
      eatCancel,
    );
    expect(firstEat.result.is_error).toBe(true);
    const attempt = eatAdapter.project.summary().pending.at(-1)!;
    expect(attempt.effect).toBe("unknown");
    expect(firstEat.result.parts).toContainEqual({
      kind: "json",
      value: { effect: "unknown", attempt_id: attempt.attempt_id },
    });
    const duplicate = await eatAdapter.onInvokeTool(
      { call_id: "retry", tool_name: "act", args: eatOp },
      fakeToolSession,
      { isCancelled: false },
    );
    expect(duplicate.result.parts).toContainEqual({
      kind: "json",
      value: { effect: "not_submitted" },
    });
    expect(consumeCalls).toBe(1);
    expect(() => eatAdapter.project.submit(eatBot, eatOp)).toThrow(/uncertain/);
    eatAdapter.project.update(
      "Food count verified unchanged after cancellation.",
      attempt.attempt_id,
    );
    const secondEat = await eatAdapter.onInvokeTool(
      { call_id: "eat2", tool_name: "act", args: { action: "use", target: "cooked_beef" } },
      fakeToolSession,
      { isCancelled: false },
    );
    expect(secondEat.result.is_error).toBe(false);
    expect(consumeCalls).toBe(2);
    expect(eatBot.food).toBe(20);

    // The review window only changes the status of a pending write.
    const chestOp = {
      action: "chest" as const,
      mode: "store",
      pos: { x: 1, y: 64, z: 0 },
      target: "torch",
      count: 1,
    };
    const finishChest = project.submit(bot, chestOp);
    finishChest(false, "transfer unconfirmed");
    expect(project.summary().pending).toHaveLength(1);
    expect(project.summary().pending[0]?.attempt_id).toBeTruthy();
    project.reconcilePending(Date.now() + 16_000);
    expect(project.summary().pending[0]?.status).toBe("needs_review");
    expect(() => project.submit(bot, chestOp)).toThrow(/uncertain/);
    project.update("Checked the chest and player inventory.", finishChest.attemptId);
    expect(project.summary().recent.at(-1)?.status).toBe("reviewed");
  });

  it("projectBrainView exposes threats without raw gazeSamples, command blocks /authme, interaction refuses Nether bed & iron door, and reporting uses avatar_died", async () => {
    const bot = createFakeBot({
      entities: {
        7: { id: 7, name: "skeleton", uuid: "s7", position: new Vec3(6, 64, 0) },
      },
      players: {
        Eric: { entity: { id: 2, uuid: "u2", position: new Vec3(3, 64, 0), yaw: 0, pitch: 0 } },
      },
    });
    const store = new ObservationStore();
    const snapshot = readWorldSnapshot({ bot, store, sequence: 1, serverLabel: "test" });
    if (!snapshot.connected) throw new Error("expected connected");
    const brainFrame = projectBrainView(
      {
        snapshot,
        blueprintProgress: null,
        controlRevision: 0,
        activeExecution: null,
        redactor: new SecretRedactor(),
      },
      null,
    );
    expect(Array.isArray(brainFrame.state["threats"])).toBe(true);
    expect((brainFrame.state["threats"] as Array<{ name: string }>)[0]?.name).toBe("skeleton");
    expect(JSON.stringify(brainFrame.state)).not.toContain("gazeSamples");

    // /authme, /cp, /password are blocked in `command` tool.
    const adapter = new MinecraftBodyAdapter({ bodyId: "minecraft", enableVision: false });
    const fakeSession = { emitToolProgress: async () => {} } as unknown as Parameters<
      MinecraftBodyAdapter["onInvokeTool"]
    >[1];
    const noCancel = { isCancelled: false } as Parameters<MinecraftBodyAdapter["onInvokeTool"]>[2];
    for (const cmd of ["/authme register x x", "/cp old new", "/password a b"]) {
      const res = await adapter.onInvokeTool(
        { call_id: "c1", tool_name: "command", args: { command: cmd } },
        fakeSession,
        noCancel,
      );
      expect(res.result.is_error).toBe(true);
    }

    // Nether bed refusal & iron door error.
    (bot.game as { dimension: string }).dimension = "the_nether";
    bot.__setBlock(2, 64, 0, "red_bed");
    const netherBed = await interactWithWorldTarget(bot, {
      pos: new Vec3(2, 64, 0),
      unreachable: new UnreachableBlocks(),
      isCancelled: () => false,
    });
    expect(netherBed.ok).toBe(false);
    expect(netherBed.summary).toMatch(/explode/i);

    (bot.game as { dimension: string }).dimension = "overworld";
    bot.__setBlock(2, 64, 0, "iron_door");
    const ironDoor = await interactWithWorldTarget(bot, {
      pos: new Vec3(2, 64, 0),
      unreachable: new UnreachableBlocks(),
      isCancelled: () => false,
    });
    expect(ironDoor.ok).toBe(false);
    expect(ironDoor.summary).toMatch(/redstone/i);

    // BodyReporter uses dedicated `avatar_died` code distinct from `low_health_danger`.
    const emitted: Array<Record<string, unknown>> = [];
    const reporter = new BodyReporter({
      getBot: () => null,
      getActiveSession: () => ({
        emitEvent: async (ev) => {
          emitted.push(ev as unknown as Record<string, unknown>);
        },
      }),
      getActiveOptionId: () => null,
      log: () => {},
    });
    reporter.reportLowHealth(3, "zombie");
    reporter.reportDeath();
    expect(emitted.map((e) => e["code"])).toEqual(["low_health_danger", "avatar_died"]);
    expect(emitted[0]?.["urgency"]).toBe("high");
    expect(emitted[1]?.["halt_cerebellum"]).toBe(true);

    // MiniMessage gradient concatenation without artificial spaces + Paper hex color stripping.
    expect(
      extractComponentPlainText({
        text: "",
        extra: [
          { text: "§x§f§f§0§0§0§0H" },
          { text: "e" },
          { text: "l" },
          { text: "l" },
          { text: "o" },
        ],
      }),
    ).toBe("Hello");
  });
});
