import { countPickupsDuring } from "../src/observation/ingest/pickups.js";
import { recordOutgoing } from "../src/observation/record/outgoing.js";
import { actionEffect, rejectAction } from "../src/action/evidence.js";
import { sameStackAs } from "../src/observation/read/carried_item.js";
import { observeDelivery } from "../src/action/skills/logistics/delivery.js";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { inspectRemovals } from "../src/observation/read/excavation.js";
import {
  bindRemovalRules,
  guardedDig,
  pendingImpacts,
  withReviewedImpact,
} from "../src/action/removal.js";

const source = new Vec3(0, 64, 0);
const key = (p: Vec3) => [p.x, p.y, p.z].join(",");
function site() {
  const cells = new Map<
    string,
    { name: string; properties: Record<string, unknown>; stateId: number }
  >();
  const set = (p: Vec3, name: string, properties: Record<string, unknown> = {}) =>
    cells.set(key(p), { name, properties, stateId: cells.size + 1 });
  const dig = vi.fn(async () => {});
  const bot = {
    entities: {},
    dig,
    blockAt: (p: Vec3) => {
      const cell = cells.get(key(p));
      return {
        name: cell?.name ?? "air",
        stateId: cell?.stateId ?? 0,
        position: p,
        boundingBox: cell ? "block" : "empty",
        getProperties: () => cell?.properties ?? {},
      };
    },
  } as unknown as Bot;
  set(source, "granite");
  const scope = { task: "1/1/1", protectedCells: new Set<string>() };
  const refs = new Map<string, string>();
  const notify = vi.fn();
  bindRemovalRules(bot, { scope: () => scope, ref: (p) => refs.get(key(p)) ?? key(p), notify });
  return { bot, scope, notify, refs, set, dig };
}

it("distinguishes safe tunneling, a changed support, single-use review and protected cells", async () => {
  const { bot, scope, notify, refs, set, dig } = site();
  const expected = bot.blockAt(source)!;
  const submitted = vi.fn();
  const run = () => guardedDig(bot, expected, () => false, true, false, submitted);
  const allow = (id: string) => withReviewedImpact(bot, id, source, run);
  const attachment = source.offset(1, 0, 0);
  set(attachment, "oak_wall_sign", { facing: "east" });
  await expect(run()).rejects.toThrow(/support/);
  await expect(run()).rejects.toThrow(/support/);
  expect(notify).toHaveBeenCalledTimes(1);
  const first = pendingImpacts(bot)[0]!.id;
  scope.task = "1/1/2";
  await expect(allow(first)).rejects.toThrow();
  const second = pendingImpacts(bot)[0]!.id;
  refs.set(key(attachment), "replacement");
  await expect(allow(second)).rejects.toThrow();
  expect(submitted).not.toHaveBeenCalled();
  expect(dig).not.toHaveBeenCalled();
  const current = pendingImpacts(bot)[0]!.id;
  await allow(current);
  await expect(allow(current)).rejects.toThrow();
  scope.protectedCells.add(key(attachment));
  await expect(run()).rejects.toThrow(/protected/);
  await expect(allow(pendingImpacts(bot)[0]!.id)).rejects.toThrow(/protected/);
  expect(dig).toHaveBeenCalledTimes(1);
  expect(submitted).toHaveBeenCalledTimes(1);
});

it("checks ceiling, paired blocks, gravity, fluid, cancellation and harmless removal", async () => {
  const { bot, set, notify, dig } = site();
  const expected = bot.blockAt(source)!;
  await guardedDig(bot, expected, () => false);
  expect(notify).not.toHaveBeenCalled();
  await expect(guardedDig(bot, expected, () => true)).rejects.toThrow(/cancelled/);
  expect(dig).toHaveBeenCalledTimes(1);
  set(source.offset(0, -1, 0), "lantern", { hanging: true });
  set(source.offset(0, 1, 0), "oak_door", { half: "lower" });
  set(source.offset(0, 2, 0), "oak_door", { half: "upper" });
  expect(
    inspectRemovals(bot, [source])!
      .affected.map((a) => a.name)
      .sort(),
  ).toEqual(["lantern", "oak_door", "oak_door"]);
  const other = site();
  other.set(source.offset(0, 1, 0), "gravel");
  expect(inspectRemovals(other.bot, [source])!.affected[0]!.reason).toBe("fall");
  expect(inspectRemovals(other.bot, [source], undefined, true)).toBeUndefined();
  other.set(source.offset(1, 0, 0), "water");
  expect(inspectRemovals(other.bot, [source], undefined, true)?.uncertain).toBe(true);
});

it("checks all prior supports in order, including when the last support is removed", () => {
  const { bot, set } = site();
  const opposite = source.offset(2, 0, 0);
  set(opposite, "tuff");
  set(source.offset(1, 0, 0), "oak_wall_hanging_sign", { facing: "north" });
  expect(inspectRemovals(bot, [source])).toBeUndefined();
  expect(inspectRemovals(bot, [opposite])).toBeUndefined();
  expect(inspectRemovals(bot, [opposite, source])?.source).toEqual(source);
});

it("accounts for five indirect removals beyond sixteen direct changes before any dig", () => {
  const { bot, set, dig } = site();
  const cells = Array.from({ length: 16 }, (_, i) => source.offset(i, 0, 0));
  for (const pos of cells) set(pos, "stone_bricks");
  for (const pos of cells.slice(0, 5)) set(pos.offset(0, 1, 0), "comparator");
  const dependencies = cells.flatMap((p) => inspectRemovals(bot, [p])?.affected ?? []);
  expect(new Set(dependencies.map((d) => d.cell)).size).toBe(5);
  expect(inspectRemovals(bot, cells)?.source).toEqual(source);
  expect(dig).not.toHaveBeenCalled();
});

it("distinguishes toss, partial receipt, actual receipt and missing evidence", async () => {
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: source },
    entities: {},
    inventory: { slots: [] },
    _client: new EventEmitter(),
  }) as unknown as Bot;
  const recipient = { id: 2, username: "Recipient" } as Bot["entity"];
  const item = { name: "filled_map", components: [{ type: "map_id", data: 13 }], count: 4 };
  const match = sameStackAs(item);
  let observe = observeDelivery(bot, recipient, match, 4);
  const collect = (id: number, map: number, player = recipient, count = 4, stack = 4) => {
    const drop = {
      id,
      position: source,
      getDroppedItem: () => ({ ...item, count: stack, components: [{ type: "map_id", data: map }] }),
    } as unknown as Bot["entity"];
    bot.emit("itemDrop", drop);
    bot._client.emit("collect", {
      collectedEntityId: id,
      collectorEntityId: player.id,
      pickupItemCount: count,
    });
    bot.emit("playerCollect", player, drop);
    bot.emit("playerCollect", player, drop);
  };
  collect(1, 13);
  observe.arm();
  item.components[0]!.data = 25;
  collect(2, 25);
  collect(3, 13, { id: 17 } as Bot["entity"]);
  expect(await observe.wait(() => false, 0)).toEqual({ received: 0, returned: 0, collectedByOthers: 4 });
  collect(4, 13, recipient, 2);
  expect(await observe.wait(() => false, 0)).toEqual({ received: 0, returned: 0, collectedByOthers: 4 });
  observe.dispose();

  observe = observeDelivery(bot, recipient, match, 4);
  observe.arm();
  collect(5, 13, { id: 17 } as Bot["entity"], 2, 2);
  collect(6, 13, recipient, 2, 2);
  expect(await observe.wait(() => false, 0)).toEqual({ received: 2, returned: 0, collectedByOthers: 2 });
  observe.dispose();
  expect(bot.listenerCount("playerCollect")).toBe(0);
  const give = { action: "give" as const, player: "Recipient", slot: 9 };
  const result = { ok: true, summary: "tossed" };
  expect(actionEffect(give, { ...result, deliveryStatus: "tossed_uncollected" }, true)).toBe(
    "partial",
  );
  expect(actionEffect(give, { ...result, deliveryStatus: "confirmed_received" }, true)).toBe(
    "confirmed",
  );
  expect(actionEffect(give, result, true)).toBe("unknown");
  expect(actionEffect(give, { ...result, ok: false }, false)).toBe("not_submitted");
});

it("rejects ambiguous station and furnace requests without touching valid operations", () => {
  const { bot } = site();
  const repair = { action: "station" as const, mode: "anvil:repair", target: "iron_helmet" };
  expect(rejectAction(bot, { ...repair, properties: { right_itm: "iron_ingot" } })).toMatch(
    /right_item/,
  );
  expect(rejectAction(bot, { ...repair, properties: { left_item: "iron_boots" } })).toMatch(
    /left_item/,
  );
  expect(rejectAction(bot, { ...repair, mode: "anvil:repiar" })).toMatch(/repair/);
  expect(
    rejectAction(bot, { ...repair, properties: { right_item: "iron_ingot" } }),
  ).toBeUndefined();
  const smelt = { action: "smelt" as const, mode: "start" };
  expect(rejectAction(bot, smelt)).toMatch(/target/);
  expect(rejectAction(bot, { ...smelt, items: { sand: 3, raw_iron: 1 } })).toMatch(/one input/);
  expect(rejectAction(bot, { ...smelt, target: "sand", count: 3 })).toBeUndefined();
  expect(rejectAction(bot, { ...smelt, mode: "collect_all" })).toBeUndefined();
});

it("keeps remaining work visible for single and mixed quantities", () => {
  const res = { ok: true, summary: "Inventory changed" };
  expect(
    actionEffect(
      { action: "craft", target: "stick", count: 4 },
      { ...res, data: { batches: 3, requested_batches: 4 } },
      true,
    ),
  ).toBe("partial");
  expect(
    actionEffect(
      { action: "smelt", target: "sand", count: 4 },
      { ...res, data: { loaded: 3 } },
      true,
    ),
  ).toBe("partial");
  expect(
    actionEffect(
      { action: "craft", items: { stick: 4, torch: 8 } },
      { ...res, data: { crafted: { stick: 4 } } },
      true,
    ),
  ).toBe("partial");
});

it("counts actual pickups only during the active job, without assuming where they came from", async () => {
  const bot = Object.assign(new EventEmitter(), {
    entity: { id: 5, position: source },
    _client: new EventEmitter(),
  }) as unknown as Bot;
  let id = 10;
  const collect = (
    name: string,
    count: number,
    taken?: number,
    collector = bot.entity,
    outgoing = false,
  ) => {
    const item = { id: ++id, getDroppedItem: () => ({ name, count }) } as Bot["entity"];
    if (outgoing) recordOutgoing(item);
    if (taken !== undefined)
      bot._client.emit("collect", {
        collectorEntityId: collector.id,
        collectedEntityId: item.id,
        pickupItemCount: taken,
      });
    bot.emit("playerCollect", collector, item);
  };
  collect("raw_copper", 24, 9);
  const { result, received, unmeasured } = await countPickupsDuring(bot, async () => {
    collect("raw_copper", 17, 3);
    for (let i = 0; i < 75; i++) collect("wheat", 1, 1, { id: 9 } as Bot["entity"]);
    collect("raw_copper", 5, 2);
    collect("raw_copper", 1, 1, bot.entity, true);
    collect("bread", 1);
    bot._client.emit("collect", { collectorEntityId: 8, collectedEntityId: id + 1, pickupItemCount: 4 });
    collect("torch", 12);
    bot._client.emit("collect", {
      collectorEntityId: bot.entity.id,
      collectedEntityId: id + 1,
      pickupItemCount: 4,
    });
    await Promise.resolve();
    collect("wheat", 10);
    return "done";
  });
  collect("bread", 1);
  expect(result).toBe("done");
  expect({ ...received }).toEqual({ raw_copper: 5, bread: 1 });
  expect(unmeasured).toEqual(["torch", "wheat"]);
  await expect(
    countPickupsDuring(bot, async () => {
      throw new Error("cancelled");
    }),
  ).rejects.toThrow("cancelled");
  expect(bot.listenerCount("playerCollect")).toBe(0);
  expect(bot._client.listenerCount("collect")).toBe(0);
});
