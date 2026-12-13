import { expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import { operateFurnace } from "../src/action/skills/logistics/furnace.js";
it("reports ongoing production and refuses a different output or a partial take", async () => {
  const pos = new Vec3(1, 65, 1);
  const furnace = {
    inputItem: () => ({ name: "sand", count: 4 }),
    outputItem: () => ({ name: "glass", count: 3 }),
    fuelItem: () => null,
    fuel: 0.5,
    takeOutput: vi.fn(),
    close: vi.fn(),
  };
  const bot = {
    entity: { position: pos },
    blockAt: () => ({ name: "furnace", position: pos }),
    currentWindow: {},
    openFurnace: async () => furnace,
  } as unknown as Bot;
  const run = (mode: string, target?: string, count?: number) =>
    operateFurnace(
      bot,
      { action: "smelt", mode, pos, target, count },
      { isCancelled: () => false },
    );
  expect(await run("check")).toMatchObject({
    ok: true,
    data: { remaining: 4, available: 3, burning: true },
  });
  expect((await run("collect", "stone")).ok).toBe(false);
  expect((await run("collect", "glass", 1)).ok).toBe(false);
  expect(furnace.takeOutput).not.toHaveBeenCalled();
  expect(furnace.close).toHaveBeenCalledTimes(3);
});
