import { EventEmitter } from "node:events";
import type { BodySessionHandle } from "@omachine/body-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { affectedResources } from "../src/action/resources.js";
import { emptyHandsSafe, equipSpecificItem } from "../src/action/skills/logistics/inventory_ops.js";
import { readInventory } from "../src/observation/read/inventory.js";
import { issued } from "./fixtures/decision.js";
import { createFakeBot } from "./fixtures/world.js";

afterEach(() => vi.restoreAllMocks());

function equipment(bot = createFakeBot()) {
  const slots = Array(46).fill(null);
  const stack = (slot: number, damage: number, name = "shield") => ({
    name, slot, count: 1, durabilityUsed: damage, maxDurability: 336,
  });
  slots[18] = stack(18, 277);
  slots[19] = stack(19, 0);
  slots[36] = stack(36, 0, "book");
  slots[45] = stack(45, 60);
  Object.assign(bot.inventory, { slots, items: () => slots.slice(9, 45).filter(Boolean) });
  const moveSlotItem = vi.fn(async (from: number, to: number) => {
    [slots[from], slots[to]] = [slots[to], slots[from]];
    if (slots[from]) slots[from].slot = from;
    slots[to].slot = to;
    bot.heldItem = slots[36];
  });
  Object.assign(bot, { moveSlotItem, quickBarSlot: 0, heldItem: slots[36] });
  const wear = (options: Omit<Parameters<typeof equipSpecificItem>[1], "isCancelled">) =>
    equipSpecificItem(bot, { ...options, isCancelled: () => false });
  return { slots, stack, moveSlotItem, wear, bot };
}

it("keeps matching gear in place and lets the caller choose a different stack", async () => {
  const { wear, moveSlotItem, slots } = equipment();
  const request = { target: "shield", slot: "off-hand" };
  expect(await wear(request)).toMatchObject({ ok: true, data: { durability_remaining: 276 } });
  expect(moveSlotItem).not.toHaveBeenCalled();
  const result = await wear({ ...request, source_slot: 19 });
  expect(result).toMatchObject({ ok: true, data: { source_slot: 19, slot: "off-hand", durability_remaining: 336 } });
  expect(slots[45].durabilityUsed).toBe(0);
  expect(slots[19].durabilityUsed).toBe(60);
  expect(slots[36].name).toBe("book");
  expect(await wear(request)).toMatchObject({ ok: true });
  expect(moveSlotItem).toHaveBeenCalledOnce();
});

it("exposes ambiguous choices, ignores inventory order and recognizes equivalent stacks", async () => {
  const { wear, slots, moveSlotItem } = equipment();
  slots[45] = null;
  const request = { target: "shield", slot: "off-hand" };
  expect(await wear(request)).toMatchObject({ ok: false, summary: expect.stringMatching(/18.*19.*source_slot/) });
  expect(moveSlotItem).not.toHaveBeenCalled();
  slots[18].durabilityUsed = 0;
  expect((await wear(request)).ok).toBe(true);
  expect(moveSlotItem).toHaveBeenCalledOnce();
});

it.each(["head", "torso", "legs", "feet", "off-hand", "hand"])(
  "equips the exact custom item in %s and reports only the observed result", async slot => {
    const { wear, stack, slots, moveSlotItem } = equipment();
    slots[14] = stack(14, 5, "custom");
    slots[14].customName = '{"text":"First"}';
    slots[25] = stack(25, 5, "custom");
    slots[25].customName = '{"text":"Second"}';
    expect(await wear({ slot, source_slot: 25, target: "First" })).toMatchObject({ ok: false });
    const result = await wear({ slot, source_slot: 25, target: "second" });
    expect(result).toMatchObject({ ok: true, data: { item: "custom", source_slot: 25, slot } });
    expect(JSON.stringify(result)).not.toContain("Second");
    expect(moveSlotItem).toHaveBeenCalledOnce();
  },
);

it.each([
  { slot: "off-hand", source_slot: 8 },
  { slot: "off-hand", source_slot: 17 },
  { slot: "off-hand", source_slot: 46 },
  { slot: "off-hand", source_slot: 18.5 },
  { slot: "45", source_slot: 19 },
  { slot: "off-hand", source_slot: 19, target: "empty" },
  { slot: 19, target: "book" },
])("does not silently substitute an invalid or conflicting source %o", async request => {
  const { wear, moveSlotItem } = equipment();
  expect((await wear({ target: "shield", ...request })).ok).toBe(false);
  expect(moveSlotItem).not.toHaveBeenCalled();
});

it("keeps a cursor safe and rejects a false success even when the destination has the right name", async () => {
  const { bot, slots, wear, moveSlotItem } = equipment();
  const request = { target: "shield", slot: "off-hand", source_slot: 19 };
  Object.assign(bot.inventory, { selectedItem: slots[36] });
  expect((await wear(request)).ok).toBe(false);
  expect(moveSlotItem).not.toHaveBeenCalled();
  Object.assign(bot.inventory, { selectedItem: null });
  moveSlotItem.mockImplementationOnce(async () => {});
  expect(await wear(request)).toMatchObject({ ok: false, data: { unconfirmed: true } });
});

it("waits for a complete exchange when a cursor update arrives before the source slot", async () => {
  const { bot, slots, moveSlotItem, wear } = equipment();
  const packets = new EventEmitter();
  Object.assign(bot, { _client: packets });
  const displaced = slots[45];
  moveSlotItem.mockImplementationOnce(async () => {
    slots[45] = { ...slots[19], slot: 45 };
    slots[19] = null;
    Object.assign(bot.inventory, { selectedItem: displaced });
    setImmediate(() => {
      packets.emit("set_slot", { windowId: 0, slot: 45 });
      setTimeout(() => {
        slots[19] = { ...displaced, slot: 19 };
        Object.assign(bot.inventory, { selectedItem: null });
        packets.emit("set_cursor_item", {});
      }, 25);
    });
  });
  expect(await wear({ source_slot: 19, slot: "off-hand" })).toMatchObject({ ok: true });
  expect(moveSlotItem).toHaveBeenCalledOnce();
  expect(slots[19]?.durabilityUsed).toBe(60);
  expect(packets.eventNames()).toHaveLength(0);
});

it("cannot confirm a filled destination while the source item is still there", async () => {
  const { slots, moveSlotItem, wear } = equipment();
  slots[45] = null;
  moveSlotItem.mockImplementationOnce(async () => { slots[45] = { ...slots[19], slot: 45 }; });
  expect(await wear({ source_slot: 19, slot: "off-hand" })).toMatchObject({ ok: false, data: { unconfirmed: true } });
});

it("prefers the actual item ID over a different item with that display name", async () => {
  const { slots, stack, moveSlotItem, wear } = equipment();
  slots[45] = { ...stack(45, 0, "book"), customName: '{"text":"shield"}' };
  slots[18] = null;
  expect(await wear({ target: "shield", slot: "off-hand" })).toMatchObject({ ok: true, data: { item: "shield" } });
  expect(moveSlotItem).toHaveBeenCalledOnce();
});

it("does not act on a malformed selection", async () => {
  const { request, moveSlotItem } = await client();
  expect((await request(19, 5)).result.is_error).toBe(true);
  expect(moveSlotItem).not.toHaveBeenCalled();
});

it("keeps the current hotbar index and all unrelated stacks on a move from storage", async () => {
  const { slots, stack, wear, bot, moveSlotItem } = equipment();
  for (let i = 37; i < 45; i++) slots[i] = stack(i, i, "tool");
  const untouched = structuredClone(slots.slice(37, 45));
  expect(await wear({ source_slot: 19 })).toMatchObject({ ok: true, data: { slot: "hand" } });
  expect(moveSlotItem).toHaveBeenCalledWith(19, 36);
  expect(slots[19].name).toBe("book");
  expect(slots.slice(37, 45)).toEqual(untouched);
  expect(bot.quickBarSlot).toBe(0);
});

it("does not merge stackable variants while changing equipment", async () => {
  const { slots, stack, wear, moveSlotItem } = equipment();
  slots[12] = { ...stack(12, 0, "book"), stackSize: 64 };
  slots[36].stackSize = 64;
  expect(await wear({ source_slot: 12 })).toMatchObject({ ok: false });
  expect(moveSlotItem).not.toHaveBeenCalled();
});

it("rejects a changed avatar even when both slots look correct", async () => {
  const { slots, bot, wear, moveSlotItem } = equipment();
  moveSlotItem.mockImplementationOnce(async (from, to) => {
    [slots[from], slots[to]] = [slots[to], slots[from]];
    bot.entity = { ...bot.entity };
  });
  expect(await wear({ slot: "off-hand", source_slot: 19 })).toMatchObject({ ok: false });
});

it("requires the removed equipment to reach storage", async () => {
  const { bot, wear, slots } = equipment();
  const clickWindow = vi.fn(async () => {});
  Object.assign(bot, { clickWindow });
  const submitted = vi.fn();
  bot.moveSlotItem = vi.fn(async () => { slots[45] = null; });
  expect(await wear({ slot: "off-hand", target: "empty", onSubmitted: submitted })).toMatchObject({ ok: false });
  expect(submitted).toHaveBeenCalledOnce();
});

it("does not clear a hand while an unowned stack is on the cursor", async () => {
  const { bot, slots, moveSlotItem } = equipment();
  Object.assign(bot.inventory, { selectedItem: slots[18] });
  const change = vi.fn();
  Object.assign(bot, { setQuickBarSlot: change });
  expect(await emptyHandsSafe(bot, "hand", () => false)).toMatchObject({ ok: false });
  expect(moveSlotItem).not.toHaveBeenCalled();
  expect(change).not.toHaveBeenCalled();
});

it("includes both ends in pending operation conflicts across numeric and named choices", () => {
  const resources = (slot?: string | number, source_slot?: number) =>
    affectedResources({ action: "equip", slot, source_slot });
  expect(resources(19)).toEqual(expect.arrayContaining(["slot:hand", "slot:19"]));
  expect(resources(undefined, 19)).toEqual(expect.arrayContaining(["slot:hand", "slot:19"]));
  expect(resources("off-hand", 19)).toEqual(expect.arrayContaining(["slot:45", "slot:19"]));
  expect(resources("both")).toEqual(expect.arrayContaining(["slot:hand", "slot:45"]));
});

async function client() {
  const { adapter, bot, emitEvent, emitPerception } = await issued();
  const session: BodySessionHandle = {
    negotiatedRateHz: 5, negotiatedStreams: [], emitEvent, emitPerception, emitToolProgress: async () => {},
  };
  const request = (source_slot: unknown, target: unknown = "shield") => adapter.onInvokeTool(
    { call_id: "wear", tool_name: "act", args: { action: "equip", slot: "off-hand", target, source_slot } },
    session, { isCancelled: false },
  );
  return { ...equipment(bot), request, adapter };
}

it("carries an exact choice through act and refreshes same-name cached observations", async () => {
  const { request, adapter, slots, bot, moveSlotItem } = await client();
  const cache = adapter.getObservationStore().inventory;
  for (const i of [19, 45]) cache.confirmPlayerSlot(i, { name: "shield", count: 1, slot: i, is_custom: false, durability_remaining: 336 - slots[i].durabilityUsed });
  expect((await request("19")).result.is_error).toBe(true);
  expect(moveSlotItem).not.toHaveBeenCalled();
  expect((await request(19)).result.is_error).toBe(false);
  const inv = readInventory(bot, cache);
  expect(inv.offhand?.durability_remaining).toBe(336);
  expect(inv.slots[19]?.durability_remaining).toBe(276);
  expect(adapter.project.pendingEffects()).toHaveLength(0);
});

it.each([19, 45])("refuses a queued change after slot %i acquired a different variant", async changed => {
  const { adapter, bot, slots, moveSlotItem, request } = await client();
  let resume!: () => void;
  const busy = adapter.getArbiter().runBrainAction(bot, "prior", () =>
    new Promise<void>(resolve => { resume = resolve; }));
  const queued = request(19);
  slots[changed].durabilityUsed += 3;
  resume();
  await busy;
  const result = (await queued).result;
  expect(result.is_error).toBe(true);
  expect(JSON.stringify(result)).toContain("not_submitted");
  expect(moveSlotItem).not.toHaveBeenCalled();
});
