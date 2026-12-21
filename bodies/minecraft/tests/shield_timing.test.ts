import { afterEach, expect, it, vi } from "vitest";
import { beginItemUse, cancelItemUse } from "../src/action/skills/primitives/item_use.js";
import { executeAtomicAction } from "../src/action/space.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { encounter, equipment } from "./fixtures/encounter.js";

afterEach(() => vi.useRealTimers());

function archer() {
  vi.useFakeTimers();
  const { bot, store, sense, menu } = encounter();
  const target = bot.entities[4]!;
  const weapon = { name: "bow" };
  Object.assign(target, { name: "skeleton", width: 0.6, height: 1.95, heldItem: weapon });
  bot.entity.position.set(0.5, 64, 0.5);
  target.position.set(2.8, 64, 0.5);
  const start = Date.now();
  const hand = (active: boolean) => store.combat.updateEntityCombatMeta(4, {
    handActive: active, handActiveSinceMs: active ? start : null,
  });
  hand(true);
  const task = { activity: "guard", partner: "Morgan" };
  const view = () => sense(task).hostiles.find(h => h.id === target.id);
  const label = () => menu(task).options.find(o => o.id === "melee:4")?.label;
  bot.inventory.slots[45] = equipment("shield", 45);
  const inputs: Array<[number, string]> = [];
  const mark = (input: string) => inputs.push([Date.now() - start, input]);
  Object.assign(bot, {
    attack: () => mark("strike"),
    activateItem: (offhand: boolean) => mark(offhand ? "raise" : "main"),
    deactivateItem: () => mark("lower"),
    setControlState: (key: string, value: boolean) => { if (key === "jump" && value) mark("jump"); },
    look: vi.fn(),
  });
  let cancelled = false;
  const cancel = () => { cancelled = true; };
  const engage = () => executeAtomicAction(bot, { action: "melee", entity_id: target.id }, {
    store, worldRecord: store.worldRecord, unreachable: new UnreachableBlocks(),
    isCancelled: () => cancelled,
  });
  return { bot, target, store, hand, weapon, view, label, inputs, cancel, engage };
}

it.each([10, 20, 25])("reports a bow draw in server ticks at %i Hz, without assuming a hit", rate => {
  const { store, view, label } = archer();
  const tick = 1000 / rate;
  store.server.set("set_ticking_state", { tick_rate: rate, is_frozen: false });
  vi.advanceTimersByTime(12 * tick);
  expect(view()).toMatchObject({ bow_release_in_ms: 7 * tick });
  expect(label()).toContain("bow release");
  vi.advanceTimersByTime(10 * tick);
  expect(view()).not.toHaveProperty("bow_release_in_ms");
});

it("does not assign a release time to another weapon, a lost draw or a stopped clock", () => {
  const { store, weapon, hand, view } = archer();
  for (const item of ["crossbow", "trident", "stone_sword"]) {
    weapon.name = item;
    expect(view()).not.toHaveProperty("bow_release_in_ms");
  }
  weapon.name = "bow";
  hand(false);
  expect(view()).not.toHaveProperty("bow_release_in_ms");
  hand(true);
  store.server.set("set_ticking_state", { tick_rate: 20, is_frozen: true });
  expect(view()).not.toHaveProperty("bow_release_in_ms");
});

it("can strike first, brace before release, hold through flight and resume striking", async () => {
  const { hand, engage, inputs } = archer();
  const pending = engage();
  await vi.advanceTimersByTimeAsync(520);
  expect(inputs[0]).toEqual([0, "strike"]);
  expect(inputs.some(([, key]) => key === "raise")).toBe(false);
  await vi.advanceTimersByTimeAsync(180);
  expect(inputs.at(-1)?.[1]).toBe("raise");
  const raised = inputs.length - 1;
  expect(inputs.slice(0, raised).every(([t, key]) => key !== "jump" || t + 340 < 600)).toBe(true);
  expect(950 - inputs[raised]![0]).toBeGreaterThanOrEqual(250);
  await vi.advanceTimersByTimeAsync(300);
  hand(false);
  await vi.advanceTimersByTimeAsync(45);
  expect(inputs.at(-1)?.[1]).toBe("raise");
  await vi.advanceTimersByTimeAsync(2_000);
  await pending;
  expect(inputs.slice(raised, raised + 2).map(([, key]) => key)).toEqual(["raise", "lower"]);
  expect(inputs.slice(raised + 2).some(([, key]) => key === "strike")).toBe(true);
  expect(inputs[raised + 1]![0] - inputs[raised]![0]).toBeLessThanOrEqual(650);
});

it.each(["cancelled", "occluded", "cooled down", "different item"])(
  "cannot start a predicted brace after evidence is %s",
  async reason => {
    const { bot, store, engage, inputs, hand, weapon } = archer();
    const pending = engage();
    await vi.advanceTimersByTimeAsync(450);
    if (reason === "cancelled") hand(false);
    if (reason === "occluded") bot.__setBlock(1, 65, 0, "stone");
    if (reason === "cooled down") store.combat.setItemCooldown("shield", 100);
    if (reason === "different item") weapon.name = "crossbow";
    await vi.advanceTimersByTimeAsync(3_000);
    await pending;
    expect(inputs.filter(([, key]) => key === "raise")).toHaveLength(0);
  },
);

it.each(["withdrawn", "frozen", "lost", "stopped"])(
  "ends a held brace when the draw or action is %s",
  async reason => {
    const { bot, store, target, engage, inputs, hand, cancel } = archer();
    const pending = engage();
    await vi.advanceTimersByTimeAsync(680);
    expect(inputs.at(-1)?.[1]).toBe("raise");
    if (reason === "withdrawn") hand(false);
    if (reason === "frozen") store.server.set("set_ticking_state", { is_frozen: true });
    if (reason === "lost") delete bot.entities[target.id];
    if (reason === "stopped") {
      cancel();
      cancelItemUse(bot);
      beginItemUse(bot, "use");
    }
    await vi.advanceTimersByTimeAsync(120);
    expect(inputs.filter(([, key]) => key === "lower")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_000);
    await pending;
    expect(inputs.filter(([, key]) => key === "raise")).toHaveLength(1);
    if (reason === "stopped") {
      expect(inputs.at(-1)?.[1]).toBe("main");
      cancelItemUse(bot);
    }
  },
);

it("completes an owned brace through flight at the end of a burst, without another strike", async () => {
  const { store, engage, inputs, hand } = archer();
  hand(false);
  const pending = engage();
  await vi.advanceTimersByTimeAsync(1_650);
  store.combat.updateEntityCombatMeta(4, { handActive: true, handActiveSinceMs: Date.now() });
  await vi.advanceTimersByTimeAsync(950);
  hand(false);
  expect(inputs.at(-1)?.[1]).toBe("raise");
  await vi.advanceTimersByTimeAsync(400);
  await pending;
  expect(inputs.slice(-2).map(([, key]) => key)).toEqual(["raise", "lower"]);
  expect(inputs.at(-1)![0]).toBeGreaterThanOrEqual(2_700);
  expect(inputs.at(-1)![0]).toBeLessThan(2_900);
});
