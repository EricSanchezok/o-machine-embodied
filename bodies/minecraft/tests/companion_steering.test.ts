import { simulatedNavigation } from "./fixtures/navigation.js";
import { Vec3 } from "vec3";
import { expect, it, vi } from "vitest";
import { BlueprintBuilder } from "../src/action/skills/building/building.js";
import { verifyActionPreflight } from "../src/policy/cerebellum/preflight.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { CerebellumExecutor } from "../src/policy/cerebellum/executor.js";
import { projectBrainView } from "../src/projection/brain_view.js";
import { projectPerceptionFrame } from "../src/projection/perception_frame.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { encounter, equipment } from "./fixtures/encounter.js";

it.each([0, 1, 2, 3])("matches the unrounded approach boundary at rotation %i", turn => {
  const { bot, sense, menu } = encounter();
  const task = { activity: "follow", partner: "Morgan" };
  const partner = bot.players.Morgan!.entity;
  const rotate = (x: number, y: number, z: number) => {
    for (let step = 0; step < turn; step++) [x, z] = [-z, x];
    return new Vec3(x, y, z);
  };
  partner.position = rotate(-11.5, 64, 13.5);
  bot.entity.position = rotate(-12.31, 64, 11.30);
  const approach = () => menu(task).actions.get("approach:Morgan");
  expect(approach()).toBeUndefined();
  const snapshot = sense(task);
  const input = {
    snapshot, controlRevision: 1, blueprintProgress: null, activeExecution: null,
    redactor: new SecretRedactor(),
  };
  const displayed = { username: "Morgan", pos: {
    x: Math.round(partner.position.x), y: 64, z: Math.round(partner.position.z),
  } };
  for (const frame of [projectBrainView(input, null), projectPerceptionFrame(input)])
    expect(frame.state).toMatchObject({ players: expect.arrayContaining([expect.objectContaining(displayed)]) });
  for (const sign of [1, -1]) {
    for (const [range, height, offered] of [
      [2.38, 0, false], [2.42, 0, true], [1, 1.59, false], [1, 1.61, true],
    ] as const) {
      bot.entity.position = partner.position.plus(rotate(sign * range, sign * height, 0));
      const option = approach();
      expect(Boolean(option)).toBe(offered);
      if (option) expect(option.target?.pos).toEqual(partner.position);
    }
  }
  partner.position.x += 6;
  expect(snapshot.players.find(p => p.username === "Morgan")?.pos).toEqual(rotate(-11.5, 64, 13.5));
});

it("keeps the cost of separation visible when the next swing is already clear", () => {
  const { bot, menu, injury } = encounter();
  bot.entity.position = new Vec3(18.25, 64, 0);
  bot.entities[4]!.position = new Vec3(20.25, 64, 0);
  bot.players.Morgan!.entity.position.x = 9.5;
  injury(1, 4);
  const label = menu({ activity: "follow", partner: "Morgan" }).options.find(o => o.id === "melee:4")?.label;
  expect(label).toContain("in reach");
  expect(label).toContain("10.8m from Morgan");
  expect(label).toContain("you are 8.8m away");
});

it.each(["hold_position", "reposition", "follow:Morgan"])(
  "can replace a pursuit with %s once the hand is ready", async next => {
    vi.useFakeTimers();
    const { bot, store, injury, menu } = encounter();
    const executor = new CerebellumExecutor();
    try {
      const opponent = bot.entities[4]!;
      opponent.position = new Vec3(5.5, 64, 0.5);
      bot.entity.position = new Vec3(0.5, 64, 0.5);
      const sword = equipment("iron_sword", 12);
      bot.inventory.items().push(sword);
      bot.inventory.slots[12] = sword;
      let equipped!: () => void;
      const ready = new Promise<void>(resolve => { equipped = resolve; });
      Object.assign(bot, {
        setControlState: vi.fn(), attack: vi.fn(), look: vi.fn(),
        equip: vi.fn(async () => { await ready; bot.heldItem = sword; }),
      });
      injury(1, 4);
      const task = { activity: "follow", partner: "Morgan" };
      const runtime = {
        store, worldRecord: store.worldRecord, unreachable: new UnreachableBlocks(),
        matches: () => true, onActionFinished: vi.fn(), onCue: vi.fn(), protectedPartner: "Morgan",
      };
      const choose = (id: string) => {
        const choice = menu(task).actions.get(id)!;
        if (id === next) expect(choice.urgent).toBeFalsy();
        return executor.executeOption(bot, choice, {}, 5, runtime);
      };
      expect(choose("melee:4")).toBe("executed");
      await vi.advanceTimersByTimeAsync(90);
      expect(bot.equip).toHaveBeenCalledOnce();
      expect(choose(next)).toBe("deferred");
      equipped();
      await vi.advanceTimersByTimeAsync(160);
      expect(executor.activeChoice?.id).toBe("melee:4");
      expect(choose("melee:4")).toBe("executed");
      expect(choose(next)).toBe("executed");
      expect(bot.equip).toHaveBeenCalledOnce();
      opponent.position = bot.entity.position.offset(1.2, 0, 0);
      await vi.advanceTimersByTimeAsync(220);
      expect(bot.attack).not.toHaveBeenCalled();
    } finally {
      executor.stop(bot);
      vi.useRealTimers();
    }
  },
);

it("rechecks the current positions before admitting a walk from an earlier observation", () => {
  const { bot, store, menu } = encounter();
  const task = { activity: "follow", partner: "Morgan" };
  const plan = new BlueprintBuilder();
  const actions = menu(task).actions;
  const check = (id: string) => verifyActionPreflight(bot, actions.get(id)!, store, plan).ok;
  const partner = bot.players.Morgan!.entity;
  expect(check("approach:Morgan")).toBe(true);
  partner.position = bot.entity.position.offset(-2.3, 0, 0);
  expect(check("approach:Morgan")).toBe(false);
  expect(check("follow:Morgan")).toBe(true);
  partner.position = partner.position.offset(0, 2, 0);
  expect(check("approach:Morgan")).toBe(true);
  bot.entity.position = partner.position.offset(0, 0, 2);
  expect(check("approach:Morgan")).toBe(false);
});

it("evaluates a mobile entity at its live position and a fixed point at the recorded site", () => {
  const { bot, store } = encounter();
  const plan = new BlueprintBuilder();
  const site = bot.entity.position.offset(4, 0, 0);
  const available = (id?: number) => {
    const target = { entity: id, pos: site, ref: null };
    return verifyActionPreflight(bot, {
      id: "approach:target", target, urgent: false,
      operation: { kind: "move", mode: "approach", target },
    }, store, plan).ok;
  };
  bot.entities[4]!.position = bot.entity.position.offset(1, 0, 0);
  expect(available(4)).toBe(false);
  expect(available()).toBe(true);
  bot.entity.position = site;
  expect(available(4)).toBe(true);
  expect(available()).toBe(false);
});

it.each(["reposition", "retreat"])("can release an active %s route before it finishes", async first => {
  vi.useFakeTimers();
  const { bot, store, menu, injury } = encounter();
  const executor = new CerebellumExecutor();
  const walk = vi.fn(() => new Promise<void>(() => {}));
  const navigation = simulatedNavigation(walk);
  const { setGoal } = navigation.pathfinder;
  Object.assign(bot, navigation, { look: vi.fn(), setControlState: vi.fn() });
  try {
    bot.entities[4]!.position = new Vec3(4.5, 64, 0.5);
    injury(1, 4);
    const runtime = {
      store, worldRecord: store.worldRecord, unreachable: new UnreachableBlocks(),
      matches: () => true, onActionFinished: vi.fn(), onCue: vi.fn(), protectedPartner: "Morgan",
    };
    const options = () => menu({ activity: "follow", partner: "Morgan" }).actions;
    const choose = (id: string) => executor.executeOption(bot, options().get(id)!, {}, 12, runtime);
    expect(choose(first)).toBe("executed");
    await vi.advanceTimersByTimeAsync(200);
    expect(choose(first)).toBe("executed");
    expect(walk).toHaveBeenCalledOnce();
    expect(options().get("hold_position")?.urgent).toBe(false);
    expect(choose("hold_position")).toBe("executed");
    expect(setGoal).toHaveBeenCalledWith(null);
    setGoal.mockClear();
    await vi.advanceTimersByTimeAsync(500);
    expect(executor.activeChoice?.id).toBe("hold_position");
    expect(setGoal).not.toHaveBeenCalled();
    expect(runtime.onActionFinished).not.toHaveBeenCalled();
  } finally {
    executor.stop(bot);
    vi.useRealTimers();
  }
});
