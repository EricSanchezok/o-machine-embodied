import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import { ActionAttempt } from "../src/action/evidence.js";
import { sameStackAs } from "../src/observation/read/carried_item.js";
import { observeDelivery } from "../src/action/skills/logistics/delivery.js";
import { attachWorldEventIngest } from "../src/observation/ingest/world_events.js";
import { transferStack, watchContainer } from "../src/action/skills/logistics/transfer.js";
import { WorldProject } from "../src/interface/project.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { findNearbyDrops } from "../src/observation/read/sensors.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView } from "../src/projection/perception_frame.js";
import { assignment } from "./fixtures/activity.js";
import { createFakeBot } from "./fixtures/world.js";

const target = new Vec3(2, 64, 0);
const material = "torch";

function stock(params: Record<string, unknown>) {
  const bot = createFakeBot({ invItems: [{ name: material, count: 48, slot: 9 }] });
  const store = new ObservationStore();
  for (const x of [2, 4]) {
    bot.__setBlock(x, 64, 0, "barrel");
    store.worldRecord.recordContainerContents(new Vec3(x, 64, 0), { torch: 48, bread: 3 });
  }
  bot.__setBlock(3, 64, 1, "oak_log");
  bot.__setBlock(4, 64, 1, "birch_log");
  const task = assignment(params);
  const project = new WorldProject(
    "",
    "test",
    () => task.current?.params,
    (...args) => task.recordTransfer(...args),
  );
  const snapshot = readWorldSnapshot({ bot, store, sequence: 1, serverLabel: "test" });
  if (!snapshot.connected) throw Error("test world");
  const view = buildProjectedWorldView(snapshot, null);
  const menu = () => buildDecisionMenu(view, task.projection).actions;
  async function storeAt(position: Vec3, quantity: number, short = 0) {
    const input = {
      action: "chest",
      mode: "store",
      target: material,
      count: quantity + short,
      pos: position,
    } as const;
    const attempt = new ActionAttempt(input, (operation, id) =>
      project.submit(bot, operation, undefined, id),
    );
    return attempt.run(async () => {
      attempt.submit(() => false);
      view.inventoryCounts[material] -= quantity;
      return {
        ok: true,
        summary: "Stored",
        data: { transferred: { torch: quantity }, shortages: short ? { torch: short } : {} },
      };
    });
  }
  return { bot, task, snapshot, menu, storeAt, project };
}

describe("Transfer ownership, handoff and verified quantities", () => {
  it("offers inspection but no transfers for a name alone, with or without a target", () => {
    for (const site of [target, undefined]) {
      const { menu } = stock({ material, target: site, count: 48, allowed: ["chest"] });
      const ids = [...menu().keys()];
      expect(ids).toContain("inspect:2,64,0");
      expect(ids.filter((id) => /^(store:|take:|warehouse:restock)/.test(id))).toEqual([]);
    }
  });

  it("never widens a material goal to arbitrary harvesting when a shortage disappears", async () => {
    const harvest = (menu: ReturnType<typeof stock>["menu"]) =>
      [...menu().values()].filter(
        ({ operation }) =>
          operation.kind === "act" && ["mine", "farm", "hunt"].includes(operation.params.action),
      );
    const named = stock({ material, count: 48 });
    expect(harvest(named.menu)).toEqual([]);
    const { menu, storeAt, task } = stock({ until: { inventory: { torch: 96, oak_log: 1 } } });
    const before = harvest(menu);
    expect(before.some((choice) => choice.id.startsWith("mine:oak_log:"))).toBe(true);
    await storeAt(target, 24);
    expect(harvest(menu)).toEqual(before);
    task.accept({
      directive_revision: 2,
      intent: "Bring more light",
      rules: [],
      params: { until: { inventory: { torch: 96 } } },
    });
    await storeAt(target, 12);
    expect(harvest(menu)).toEqual([]);
    task.accept({
      directive_revision: 3,
      intent: "Collect wood",
      rules: [],
      params: { material: "birch_log", allowed: ["mine"] },
    });
    const fresh = harvest(menu);
    expect(fresh.some((choice) => choice.id.startsWith("mine:birch_log:"))).toBe(true);
    expect(fresh.every((choice) => choice.id.includes("birch_log"))).toBe(true);
  });

  it("does not reverse a manual deposit through a stale menu or restock from another chest", async () => {
    const { task, menu, storeAt } = stock({ until: { inventory: { torch: 96 } } });
    const stale = menu().get("warehouse:restock")!;
    expect(stale).toBeDefined();
    expect(task.permits(stale)).toBe(true);
    await storeAt(target, 48);
    expect(task.permits(stale)).toBe(false);
    for (let i = 0; i < 60; i++) expect(menu().has("warehouse:restock")).toBe(false);
    task.accept({
      directive_revision: 2,
      intent: "Fetch light",
      rules: [],
      params: { material, target, count: 17, transfer: "take" },
    });
    const next = menu().get("take:2,64,0:torch")!;
    expect(next.operation).toMatchObject({ params: { count: 17 } });
    expect(task.permits(next)).toBe(true);
  });

  it("only the outstanding amount at the requested site advances the assignment", async () => {
    const { task, menu, storeAt, project, snapshot } = stock({
      material,
      target,
      count: 32,
      transfer: "store",
      once: true,
    });
    const stale = menu().get("store:2,64,0:torch")!;
    expect(stale.operation).toMatchObject({ params: { count: 32 } });
    await storeAt(new Vec3(4, 64, 0), 4);
    expect(task.state?.transfer?.verified).toBe(0);
    const first = await storeAt(target, 15, 17);
    expect(first.effect).toBe("partial");
    expect(project.pendingEffects()).toEqual([]);
    expect(task.observe(snapshot, null)).toBeUndefined();
    expect(task.permits(stale)).toBe(false);
    const reduced = menu().get(stale.id)!;
    expect(reduced.operation).toMatchObject({ params: { count: 17 } });
    expect(task.permits(reduced)).toBe(true);
    await storeAt(target, 17);
    expect(task.observe(snapshot, null)).toMatchObject({ terminal: true });
    expect(task.permits(reduced)).toBe(false);
  });

  it("excludes only the fresh outgoing entity, even when its id is later reused", () => {
    const bot = createFakeBot();
    const events = new EventEmitter();
    Object.assign(bot, { on: events.on.bind(events), off: events.off.bind(events) });
    const item = { name: "cobblestone", type: 1, count: 8 };
    const entity = { name: "item", id: 99, position: new Vec3(1, 64, 0), getDroppedItem: () => item };
    const receipt = observeDelivery(bot, undefined, sameStackAs(item), 8);
    receipt.arm();
    Object.assign(bot.entities, { 99: entity, 100: { ...entity, id: 100 } });
    events.emit("itemDrop", entity);
    receipt.dispose();
    expect(findNearbyDrops(bot).map((d) => d.id)).toEqual([100]);
    Object.assign(bot.entities, { 99: { ...entity } });
    expect(findNearbyDrops(bot).map((d) => d.id)).toEqual([99, 100]);
  });
});

describe("Component and two-sided evidence", () => {
  function windowFixture() {
    const bot = createFakeBot();
    bot.__setBlock(2, 64, 0, "barrel");
    const slots = Array(63).fill(null);
    const item = { name: "book", count: 16, slot: 27, components: [{ type: "custom_name", data: "A" }] };
    slots[27] = item;
    const container = {
      slots,
      id: 10,
      inventoryStart: 27,
      inventoryEnd: 63,
      containerItems: () => slots.slice(0, 27).filter(Boolean),
    };
    const clickWindow = vi.fn(async () => {
      slots[0] = { ...item, count: 8, slot: 0 };
      slots[27] = { ...item, count: 8 };
    });
    Object.assign(bot, { currentWindow: container, clickWindow });
    const submit = vi.fn();
    const run = (amount = 16) =>
      transferStack(bot, {
        container: container as never,
        position: target,
        name: item.name,
        direction: "deposit",
        amount,
        isCancelled: () => false,
        onSubmitted: submit,
      });
    return { slots, item, clickWindow, run, submit, bot };
  }
  it("uses two matching deltas for a partial transfer", async () => {
    const { run } = windowFixture();
    expect(await run()).toMatchObject({ quantity: 8, inventoryChange: -8, containerChange: 8 });
  });
  it("does not submit to a full destination, even with same-name items that cannot merge", async () => {
    const { slots, item, run, clickWindow, submit } = windowFixture();
    for (let i = 0; i < 27; i++) slots[i] = { ...item, slot: i, stackSize: 16 };
    slots[8] = { ...item, slot: 8, stackSize: 64, components: [{ type: "custom_name", data: "B" }] };
    expect(await run()).toMatchObject({ submitted: false, quantity: 0 });
    expect(clickWindow).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });
  it("refuses indistinguishable source names before submission", async () => {
    const { slots, item, run, submit } = windowFixture();
    slots[28] = { ...item, slot: 28, components: [{ type: "custom_name", data: "B" }] };
    expect((await run()).reason).toContain("components");
    expect(submit).not.toHaveBeenCalled();
  });
  it("keeps conflicting observations unknown", async () => {
    const { run, slots, item, clickWindow } = windowFixture();
    clickWindow.mockImplementation(async () => {
      slots[27] = null;
      slots[0] = { ...item, count: 11, slot: 0 };
    });
    expect(await run()).toMatchObject({
      submitted: true,
      quantity: 0,
      containerChange: 11,
      inventoryChange: -16,
    });
  });
  it("does not accept a client prediction that vanishes on a new server window", async () => {
    const { run, slots, bot, clickWindow } = windowFixture();
    const server = { ...bot.currentWindow, slots: [...slots], containerItems: () => [] };
    clickWindow.mockImplementation(async () => {
      slots[0] = slots[27];
      slots[27] = null;
    });
    const client = Object.assign(new EventEmitter(), { write: vi.fn() });
    Object.assign(bot, {
      _client: client,
      closeWindow() {
        bot.currentWindow = null;
      },
      openContainer: async () => {
        bot.currentWindow = server as never;
        return server;
      },
    });
    expect(await run()).toMatchObject({
      submitted: true,
      quantity: 0,
      inventoryChange: 0,
      containerChange: 0,
    });
  });
});

it("retains an open container through a matching state echo, never a structural change or reload", () => {
  const bot = Object.assign(new EventEmitter(), createFakeBot());
  const store = new ObservationStore();
  const detach = attachWorldEventIngest(bot, store);
  const barrel = (open: boolean, facing = "south") => ({
    name: "barrel",
    position: target,
    stateId: (open ? 1 : 2) + (facing === "south" ? 0 : 10),
    getProperties: () => ({ open, facing }),
  });
  bot.__setBlock(2, 64, 0, "barrel");
  const changed = watchContainer(bot, store, target);
  const ref = store.blockRef(target);
  const update = (a: unknown, b: unknown) => (bot as EventEmitter).emit("blockUpdate", a, b);
  update(barrel(false), barrel(false));
  expect(store.blockRef(target)).not.toBe(ref);
  expect(changed()).toBe(false);
  update(barrel(false), barrel(true));
  expect(changed()).toBe(false);
  update(barrel(true), barrel(false, "west"));
  expect(changed()).toBe(true);
  const replaced = watchContainer(bot, store, target);
  const air = { name: "air", position: target };
  update(barrel(false), air);
  update(air, barrel(false));
  expect(replaced()).toBe(true);
  const unloaded = watchContainer(bot, store, target);
  store.unloadColumn(0, 0);
  expect(unloaded()).toBe(true);
  detach();
});
