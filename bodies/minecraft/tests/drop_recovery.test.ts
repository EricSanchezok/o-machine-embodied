import { simulatedNavigation } from "./fixtures/navigation.js";
import { Vec3 } from "vec3";
import { expect, it, vi } from "vitest";
import { actionEffect } from "../src/action/evidence.js";
import { excavateAndCollectDrops } from "../src/action/skills/logistics/drop_recovery.js";
import { pickupEvents } from "./fixtures/pickups.js";
import { createFakeBot } from "./fixtures/world.js";

const pos = new Vec3(3.5, 64, 0.5);
const request = { action: "mine" as const, mode: "recover_drops", pos };
function setup() {
  const bot = createFakeBot();
  const take = pickupEvents(bot);
  const drop = {
    id: 54,
    name: "item",
    isValid: true,
    position: pos.clone(),
    getDroppedItem: () => ({ name: "raw_copper", count: 6 }),
  };
  bot.entities[54] = drop as never;
  const approach = vi.fn(async () => {
    bot.entity.position = pos.clone();
  });
  Object.assign(bot, simulatedNavigation(approach, bot));
  const recover = () => excavateAndCollectDrops(bot, pos, { isCancelled: () => false });
  return { bot, drop, take, approach, recover };
}

it("does not dig toward a stale drop coordinate", async () => {
  const { bot, approach, recover } = setup();
  delete bot.entities[54];
  const result = await recover();
  expect(approach).not.toHaveBeenCalled();
  expect(result.ok).toBe(false);
  expect(result.data?.items_gained).toBe(0);
});

it.each([
  ["self", 6, "confirmed"],
  ["part", 2, "partial"],
  ["other", 0, "not_submitted"],
  ["lost", 0, "not_submitted"],
] as const)(
  "requires the actual drop even when inventory changed (%s)",
  async (scenario, verified, effect) => {
    const { bot, drop, approach, take, recover } = setup();
    approach.mockImplementation(async () => {
      bot.entity.position = pos.clone();
      // An unrelated stack arrives during the walk. The original item can be lost, shared or recycled.
      take({ id: 38 }, 23);
      Object.assign(bot.inventory, { items: () => [{ name: "cobblestone", count: 23, slot: 11 }] });
      if (scenario !== "lost")
        take(drop, scenario === "part" ? 2 : 6, scenario === "other" ? 84 : bot.entity.id);
      drop.isValid = false;
      delete bot.entities[54];
      take({ ...drop }, 6);
    });
    const result = await recover();
    expect(approach).toHaveBeenCalledOnce();
    expect(result.data?.items_gained).toBe(verified);
    expect(result.ok).toBe(verified === 6);
    expect(actionEffect(request, result, false)).toBe(effect);
  },
);

it("separates inventory growth without a pickup event from the selected stack", async () => {
  const { bot, approach, recover } = setup();
  const copper = { name: "raw_copper", count: 61, slot: 11 };
  Object.assign(bot.inventory, { items: () => [copper] });
  approach.mockImplementation(async () => {
    bot.entity.position = pos.clone();
    copper.count = 64;
    delete bot.entities[54];
  });
  const result = await recover();
  expect(result.ok).toBe(false);
  expect(result.data).toMatchObject({
    received: {},
    items_gained: 0,
    inventory_delta: { raw_copper: 3 },
    unconfirmed_drops: 1,
  });
  expect(result.summary).toContain("raw_copper +3");
  expect(actionEffect(request, result, false)).toBe("unknown");
});
