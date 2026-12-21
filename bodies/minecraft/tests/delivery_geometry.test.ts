import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { expect, it, vi } from "vitest";
import { sameStackAs } from "../src/observation/read/carried_item.js";
import { observeDelivery } from "../src/action/skills/logistics/delivery.js";
import { giveItemToPlayer } from "../src/action/skills/logistics/give.js";
import { readDeliveryStands, readDeliveryToss, DELIVERY_APPROACH_M } from "../src/observation/read/delivery_geometry.js";
import { simulatedNavigation } from "./fixtures/navigation.js";
import { createFakeBot } from "./fixtures/world.js";

function delivery(dx: number, dz: number, recover = false) {
  const origin = new Vec3(-4.5, 64, -0.5);
  const recipient = { id: 18, username: "Alex", position: origin.offset(dx, 0, dz) };
  const bot = createFakeBot({
    pos: origin,
    players: { Alex: { entity: recipient } },
    invItems: [{ name: "bread", count: 2, slot: 9 }],
  });
  const events = new EventEmitter();
  const submit = vi.fn();
  const click = vi.fn(async (slot: number) => {
    const stack = bot.inventory.slots[slot]!;
    stack.count--;
    const drop = { id: 33, position: bot.entity.position.clone(), getDroppedItem: () => ({ ...stack, count: 1 }) };
    events.emit("itemDrop", drop);
    events.emit("playerCollect", recover ? bot.entity : recipient, drop);
    if (recover) setTimeout(() => stack.count++, 50);
  });
  Object.assign(bot, {
    on: events.on.bind(events),
    off: events.off.bind(events),
    clickWindow: click,
    look: async (yaw: number, pitch: number) => Object.assign(bot.entity, { yaw, pitch }),
  });
  const give = (approach = true) =>
    giveItemToPlayer(bot, {
      player: recipient.username,
      approach,
      target: "bread",
      count: 1,
      isCancelled: () => false,
      onSubmitted: submit,
    });
  return { bot, recipient, give, click, submit, events };
}

// Replay Java item motion independently of the aim calculation. A server collect
// is possible only after the pickup delay, long after the item hits the floor.
function restingOffset(yaw: number, pitch: number, lift = 0.1, dx = 0, dz = 0) {
  const item = new Vec3(0, 1.32, 0);
  const velocity = new Vec3(
    -Math.sin(yaw) * Math.cos(pitch),
    Math.sin(pitch),
    -Math.cos(yaw) * Math.cos(pitch),
  )
    .scaled(0.3)
    .offset(dx, lift, dz);
  for (let tick = 0; tick < 40; tick++) {
    velocity.y -= 0.04;
    item.add(velocity);
    if (item.y <= 0) {
      item.y = velocity.y = 0;
      velocity.x *= 0.6;
      velocity.z *= 0.6;
    }
    velocity.scale(0.98);
  }
  return item;
}

it.each([
  [1.2, 0],
  [-1.4, 1.4],
  [0, -1.3],
  [1.5, 1.2],
  [0, 2.5],
])("targets the recipient pickup area beyond the sender at %f, %f", async (dx, dz) => {
  const { bot, give, click } = delivery(dx, dz);
  expect((await give()).deliveryStatus).toBe("confirmed_received");
  for (const lift of [0, 0.1, 0.2]) {
    for (let i = 0; i < 8; i++) {
      const angle = (i * Math.PI) / 4;
      const { x, z } = restingOffset(
        bot.entity.yaw, bot.entity.pitch, lift, 0.02 * Math.cos(angle), 0.02 * Math.sin(angle),
      );
      expect(Math.max(Math.abs(x), Math.abs(z))).toBeGreaterThan(1.425);
      expect(Math.max(Math.abs(x - dx), Math.abs(z - dz))).toBeLessThan(1.425);
    }
  }
  expect(click).toHaveBeenCalledTimes(1);
});

it.each([
  [0.17, 0.04],
  [-0.2, 0.28],
  [0, -0.4],
  [-0.55, -0.55],
  [0.8, 0],
  [-0.65, 0.65],
  [0, 1],
])("keeps the stack when the spread could miss at %f, %f and can pass once apart", async (dx, dz) => {
  const { recipient, give, click, submit } = delivery(dx, dz);
  const result = await give();
  expect(result.ok).toBe(false);
  expect(result.summary).toMatch(/space/i);
  expect(click).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  recipient.position.x += Math.sign(dx || 1) * 1.7;
  expect((await give()).deliveryStatus).toBe("confirmed_received");
  expect(click).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledTimes(1);
});

it("withdraws a throw if only its mean still lands in the recipient pickup box", async () => {
  const { bot, recipient, give, click, submit } = delivery(0, -2.4);
  const look = bot.look;
  bot.look = async (yaw, pitch) => {
    await look(yaw, pitch, true);
    recipient.position = bot.entity.position.offset(0, 0, -1.05);
    expect(Math.abs(restingOffset(yaw, pitch).z + 1.05)).toBeLessThan(1.425);
  };
  await expect(give()).rejects.toThrow(/recipient/i);
  expect(click).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it.each([[0, 1.3], [1.2, 0], [-1.4, 1.4], [2.1, -0.7]])(
  "keeps a usable landing when the client rounds its look at %f, %f", async (dx, dz) => {
    const { bot, give, click } = delivery(dx, dz);
    const step = 0.15 * Math.PI / 180;
    const round = (angle: number) => Math.round(angle / step) * step;
    const look = bot.look;
    bot.look = (yaw: number, pitch: number) => look(round(yaw), round(pitch), true);
    expect((await give()).deliveryStatus).toBe("confirmed_received");
    expect(click).toHaveBeenCalledTimes(1);
  },
);

it.each([[0.1, 0.08], [0, -1.09], [4.3, 0], [-1, 4]])(
  "routes an explicit gift to a usable stand from %f, %f without moving for immediate aid",
  async (dx, dz) => {
    const { bot, recipient, give, click, submit, events } = delivery(dx, dz);
    const walk = vi.fn<NonNullable<Parameters<typeof simulatedNavigation>[0]>>(async goal => {
      expect(submit).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      expect(goal.isEnd(bot.entity.position.floored())).toBe(false);
      expect(goal.isEnd(recipient.position.floored())).toBe(false);
      for (let x = -3; x <= 3; x++) {
        for (let z = -3; z <= 3; z++) {
          const cell = recipient.position.floored().offset(x, 0, z);
          if (!goal.isEnd(cell)) continue;
          bot.entity.position = cell.offset(0.5, 0, 0.5);
          return;
        }
      }
      throw new Error("Missing stand");
    });
    Object.assign(bot, simulatedNavigation(walk, events));
    expect((await give(false)).ok).toBe(false);
    expect(walk).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    const start = bot.entity.position.clone();
    const outcome = await give();
    expect(outcome.deliveryStatus).toBe("confirmed_received");
    expect(outcome.data?.moved_m).toBeCloseTo(start.distanceTo(bot.entity.position), 2);
    expect(outcome.data?.recipient_distance_m).toBeCloseTo(recipient.position.distanceTo(bot.entity.position), 2);
    expect(outcome.summary).toMatch(/moved .*m.*from Alex/i);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
  },
);

it.each([[0.09, 0.21], [-0.48, -0.63], [-1.7, 3.24]])(
  "keeps the flight viable across the arrival footprint for %f, %f",
  (dx, dz) => {
    const { bot } = delivery(dx, dz);
    const recipient = bot.players.Alex!.entity!;
    const stands = readDeliveryStands(bot, recipient);
    expect(stands.length).toBeGreaterThan(0);
    for (const cell of stands) {
      for (const x of [0.3, 0.5, 0.7]) {
        for (const z of [0.3, 0.5, 0.7]) {
          bot.entity.position = cell.offset(x, 0, z);
          expect(bot.entity.position.distanceTo(recipient.position)).toBeLessThanOrEqual(DELIVERY_APPROACH_M);
          expect(readDeliveryToss(bot, recipient)).toBeDefined();
        }
      }
    }
  },
);

it.each([undefined, 9])("declines an unavailable quantity before approaching from slot %s", async slot => {
  const { bot, click, events } = delivery(5, 0);
  const walk = vi.fn(async () => {});
  Object.assign(bot, simulatedNavigation(walk, events));
  const result = await giveItemToPlayer(bot, {
    player: "Alex", target: "bread", count: 3, slot, isCancelled: () => false,
  });
  expect(walk).not.toHaveBeenCalled();
  expect(result.ok).toBe(false);
  expect(result.summary).toMatch(/2x? bread/);
  expect(click).not.toHaveBeenCalled();
});

it("keeps the starting quantity when the same item is picked up during the approach", async () => {
  const { bot, events, recipient, click } = delivery(5, 0);
  const walk = vi.fn(async () => {
    bot.entity.position = recipient.position.offset(-2, 0, 0);
    bot.inventory.slots[9]!.count += 1;
  });
  Object.assign(bot, simulatedNavigation(walk, events));
  const result = await giveItemToPlayer(bot, {
    player: "Alex", target: "bread", isCancelled: () => false,
  });
  expect(result.data).toMatchObject({ tossed: 2, remaining: 1 });
  expect(click).toHaveBeenCalledTimes(2);
});

it.each(["loss", "replacement"])("rechecks the whole supply after %s before throwing anything", async change => {
  const { bot, events, recipient, click } = delivery(5, 0);
  const walk = vi.fn(async () => {
    bot.entity.position = recipient.position.offset(-2, 0, 0);
    const original = bot.inventory.slots[9]!;
    original.count = 1;
    if (change === "replacement") {
      // Still two by name, but only one matches the original stack.
      bot.inventory.slots[10] = Object.assign(Object.create(Object.getPrototypeOf(original)), original, {
        slot: 10, customName: "Reserve",
      });
    }
  });
  Object.assign(bot, simulatedNavigation(walk, events));
  const result = await giveItemToPlayer(bot, {
    player: "Alex", target: "bread", isCancelled: () => false,
  });
  expect(walk).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ ok: false, effect: "not_submitted" });
  expect(click).not.toHaveBeenCalled();
});

it("uses no inventory when the receiver changes during a handoff approach", async () => {
  const { bot, recipient, give, submit, click, events } = delivery(0.8, 0);
  const walk = vi.fn(async () => {
    bot.entity.position = recipient.position.offset(-2, 0, 0);
    Object.assign(bot.players.Alex!, { entity: { ...recipient, id: 99 } });
  });
  Object.assign(bot, simulatedNavigation(walk, events));
  expect((await give()).ok).toBe(false);
  expect(walk).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
  expect(click).not.toHaveBeenCalled();
});

it("does not route an already nearby handoff through a barrier", async () => {
  const { bot, give, click, submit, events } = delivery(2, 0);
  for (let y = 64; y <= 66; y++) {
    for (let z = -5; z <= 3; z++) bot.__setBlock(-4, y, z, "stone");
  }
  const walk = vi.fn(async () => {});
  Object.assign(bot, simulatedNavigation(walk, events));
  expect((await give()).ok).toBe(false);
  expect(walk).not.toHaveBeenCalled();
  expect(click).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("uses the top surface of a slab and rejects a ceiling at launch", async () => {
  const { bot, recipient, give, click } = delivery(0, -1.8);
  recipient.position.y += 0.5;
  for (let z = -2; z >= -5; z--)
    bot.__setBlock(-5, 64, z, "stone_slab", 15, 0, undefined, [[0, 0, 0, 1, 0.5, 1]]);
  expect((await give()).deliveryStatus).toBe("confirmed_received");
  bot.__setBlock(-5, 65, -1, "stone");
  expect((await give()).ok).toBe(false);
  expect(click).toHaveBeenCalledTimes(1);
});

it.each(["lava", "air", "hopper", "ice"])(
  "keeps the stack when the landing is over %s",
  async (floor) => {
    const { bot, give, click, submit } = delivery(0, -1.8);
    for (let z = -2; z >= -5; z--) bot.__setBlock(-5, 63, z, floor);
    expect((await give()).ok).toBe(false);
    expect(click).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  },
);

it("cancels a stale toss even when the recipient remains close", async () => {
  const { bot, recipient, give, click, submit } = delivery(0, -1.6);
  const look = bot.look;
  bot.look = async (yaw, pitch) => {
    await look(yaw, pitch, true);
    recipient.position = bot.entity.position.offset(1.6, 0, 0);
  };
  await expect(give()).rejects.toThrow(/recipient/i);
  expect(click).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("settles a self-pickup only after the stack returns to inventory", async () => {
  const { give, submit, click } = delivery(1.8, 0, true);
  expect(await give()).toMatchObject({
    ok: false,
    effect: "no_effect",
    data: { tossed: 1, received: 0, returned: 1, remaining: 2 },
  });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(click).toHaveBeenCalledTimes(1);
});

function mergedStacks() {
  const bot = createFakeBot({ invItems: [{ name: "bread", count: 2, slot: 9 }] });
  const events = new EventEmitter();
  const wire = new EventEmitter();
  Object.assign(bot, { on: events.on.bind(events), off: events.off.bind(events), _client: wire });
  const recipient = { id: 2, username: "Alex" } as Bot["entity"];
  const stack = { name: "bread", count: 1 };
  const drop = (id: number) => ({
    id,
    isValid: true,
    name: "item",
    position: bot.entity.position.clone(),
    stack: { ...stack },
    getDroppedItem() {
      return this.stack;
    },
  });
  const first = drop(16);
  const second = drop(17);
  const receipt = observeDelivery(bot, recipient, sameStackAs(stack), 2);
  receipt.arm();
  bot.inventory.slots[9] = null;
  events.emit("itemDrop", first);
  events.emit("itemDrop", second);
  second.isValid = false;
  first.stack.count = 2;
  const pickup = async (quantity = 2, collector = recipient) => {
    events.emit("itemDrop", first);
    wire.emit("collect", {
      collectorEntityId: collector.id,
      collectedEntityId: first.id,
      pickupItemCount: quantity,
    });
    events.emit("playerCollect", collector, first);
    const outcome = await receipt.wait(() => false, 0);
    receipt.dispose();
    return outcome;
  };
  return { first, second, pickup, drop, bot, events };
}

it("attributes merged stacks using the actual pickup amount", async () => {
  const { pickup } = mergedStacks();
  expect(await pickup()).toEqual({ received: 2, returned: 0, collectedByOthers: 0 });
  expect(await mergedStacks().pickup(1)).toEqual({ received: 1, returned: 0, collectedByOthers: 0 });
});

it("does not credit merged stacks when one original is still present or an extra item joined", async () => {
  const a = mergedStacks();
  a.second.isValid = true;
  expect((await a.pickup()).received).toBe(0);
  const b = mergedStacks();
  b.events.emit("itemDrop", b.drop(18));
  expect((await b.pickup()).received).toBe(0);
  const c = mergedStacks();
  c.first.stack.count = 3;
  expect((await c.pickup(3)).received).toBe(0);
});

it("requires a matching recipient, components and inventory balance", async () => {
  const a = mergedStacks();
  expect(await a.pickup(2, a.bot.entity)).toEqual({ received: 0, returned: 0, collectedByOthers: 0 });
  const other = mergedStacks();
  expect(await other.pickup(2, { id: 8 } as Bot["entity"])).toEqual({
    received: 0, returned: 0, collectedByOthers: 2,
  });
  const b = mergedStacks();
  expect((await b.pickup(2, { id: 2, username: "Other" } as Bot["entity"])).received).toBe(0);
  const c = mergedStacks();
  Object.assign(c.first.stack, { customName: "Other" });
  expect((await c.pickup()).received).toBe(0);
});

it("preserves uncertainty if the entity arrives before its stack metadata", async () => {
  const { events, first, pickup } = mergedStacks();
  first.getDroppedItem = () => {
    throw new Error("No metadata");
  };
  expect(() => events.emit("itemDrop", { ...first, id: 19 })).not.toThrow();
  expect(await pickup()).toEqual({ received: 0, returned: 0, collectedByOthers: 0 });
});
