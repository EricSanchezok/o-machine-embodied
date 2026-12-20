import { Vec3 } from "vec3";
import { expect, it, vi } from "vitest";
import { executeAtomicAction } from "../src/action/space.js";
import { scanTrunks } from "../src/observation/read/resources.js";
import { createFakeBot } from "./fixtures/world.js";

const pos = new Vec3(2, 64, 0);
it.each([undefined, "harvest", "clear", "vein"])(
  "keeps both the resource and coordinate through %s selection",
  async (mode) => {
    const bot = createFakeBot();
    bot.__setBlock(2, 64, 0, "stone");
    bot.__setBlock(3, 64, 0, "copper_ore");
    const dig = vi.fn();
    Object.assign(bot, { dig });
    const result = await executeAtomicAction(
      bot,
      { action: "mine", mode, target: "raw_copper", pos },
      { isCancelled: () => false },
    );
    expect(result.ok).toBe(false);
    expect(dig).not.toHaveBeenCalled();
    expect(result.summary).toMatch(/present|changed/);
  },
);

it("won't substitute a nearby tree after the requested one is gone", async () => {
  const bot = createFakeBot();
  bot.__setBlock(3, 63, 0, "dirt");
  for (let y = 64; y < 68; y++) bot.__setBlock(3, y, 0, "birch_log");
  for (let x = 2; x <= 4; x++) bot.__setBlock(x, 68, 0, "birch_leaves");
  expect(scanTrunks(bot, ["birch_log"])).toHaveLength(1);
  const dig = vi.fn();
  Object.assign(bot, { dig });
  const result = await executeAtomicAction(
    bot,
    { action: "mine", mode: "tree", target: "birch_log", pos },
    { isCancelled: () => false },
  );
  expect(dig).not.toHaveBeenCalled();
  expect(result.ok).toBe(false);
  expect(result.summary).toContain("position");
});

it("leaves the top of a falling column outside a single-cell request alone", async () => {
  const bot = createFakeBot();
  bot.__setBlock(2, 64, 0, "sand");
  bot.__setBlock(2, 65, 0, "gravel");
  const dig = vi.fn();
  Object.assign(bot, { dig });
  const result = await executeAtomicAction(
    bot,
    { action: "mine", target: "sand", pos },
    { isCancelled: () => false },
  );
  expect(result.ok).toBe(false);
  expect(dig).not.toHaveBeenCalled();
  expect(result.summary).toMatch(/above|falling/);
});
