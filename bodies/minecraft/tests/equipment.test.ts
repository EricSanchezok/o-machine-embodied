import { it, expect, vi } from "vitest";
import { equipSpecificItem } from "../src/action/skills/logistics/inventory_ops.js";
import { createFakeBot } from "./fixtures/world.js";

function worn(slot: number) {
  const bot = createFakeBot();
  const slots = Array(46).fill(null);
  slots[36] = { name: "torch", count: 2 };
  slots[slot] = { name: "custom", count: 1, customName: "星" };
  Object.assign(bot.inventory, { slots });
  const click = vi.fn(async (from: number, button: number, mode: number) => {
    if (mode !== 1 || button !== 0) return;
    slots[11] = slots[from];
    slots[from] = null;
  });
  Object.assign(bot, { clickWindow: click });
  return {
    bot,
    slots,
    click,
    take: (dest: string) => equipSpecificItem(bot, { target: "empty", slot: dest, isCancelled: () => false }),
  };
}

it.each(["head", "torso", "legs", "feet"])(
  "returns %s equipment to storage with the hand unchanged",
  async (dest) => {
    const slot = ["head", "torso", "legs", "feet"].indexOf(dest) + 5;
    const { slots, take } = worn(slot);
    expect((await take(dest)).ok).toBe(true);
    expect(slots[slot]).toBeNull();
    expect(slots[11]?.customName).toBe("星");
    expect(slots[36]?.count).toBe(2);
  },
);

it("rejects unsafe destinations and unconfirmed equipment changes", async () => {
  const { bot, slots, click, take } = worn(5);
  expect((await take("other")).ok).toBe(false);
  expect((await take("5")).ok).toBe(false);
  expect(
    (await equipSpecificItem(bot, { target: "torch", slot: "other", isCancelled: () => false })).ok,
  ).toBe(false);
  slots.fill(slots[36], 9, 45);
  expect((await take("head")).ok).toBe(false);
  slots[9] = null;
  Object.assign(bot.inventory, { selectedItem: slots[36] });
  expect((await take("head")).ok).toBe(false);
  expect(click).not.toHaveBeenCalled();
  Object.assign(bot.inventory, { selectedItem: null });
  click.mockImplementation(async () => {
    slots[5] = null;
    slots[9] = { name: "custom", count: 1, customName: "different" };
  });
  expect((await take("head")).ok).toBe(false);
});
