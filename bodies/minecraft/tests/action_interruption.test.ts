import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";
import { BodyArbiter } from "../src/action/arbiter.js";
import { escapeLava } from "../src/action/skills/combat/survival.js";
import { syncCombatEquipment } from "../src/action/skills/primitives/loadout.js";
import { friendlyCrouchNod } from "../src/action/skills/social/social.js";

describe("interrupted motor work", () => {
  it.each([friendlyCrouchNod])("an old timer cannot release a new owner's keys", async (skill) => {
    vi.useFakeTimers();
    try {
      const keys = vi.fn();
      const bot = {
        entity: { position: new Vec3(0, 0, 0), isInWater: true },
        setControlState: keys,
      } as unknown as Bot;
      const arbiter = new BodyArbiter();
      const pending = arbiter.runBrainAction(bot, "old", async (cancelled) => {
        await skill(bot, cancelled);
      });
      expect(keys).toHaveBeenCalled();
      arbiter.startReflex(bot, "surface_air", () => {
        keys("jump", true);
        return () => keys("jump", false);
      });
      keys.mockClear();
      const result = expect(pending).rejects.toThrow("interrupted");
      await vi.advanceTimersByTimeAsync(1500);
      await result;
      expect(keys).not.toHaveBeenCalled();
      expect(arbiter.isReflexActive()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a gear change between slots", async () => {
    let cancelled = false;
    const equip = vi.fn(async () => {
      cancelled = true;
    });
    const bot = {
      inventory: { slots: [], items: () => [{ name: "iron_helmet" }, { name: "iron_boots" }] },
      equip,
    } as unknown as Bot;
    await expect(syncCombatEquipment(bot, () => cancelled)).rejects.toThrow("interrupted");
    expect(equip).toHaveBeenCalledTimes(1);
  });

  it("leaves unknown landing cells alone and checks ownership after turning", async () => {
    let ledge = false;
    let cancelled = false;
    const controls = vi.fn();
    const entity = { position: new Vec3(0.5, 65, 0.5), yaw: 0, pitch: 0, isInLava: true };
    const look = vi.fn(async (yaw: number, pitch: number) => {
      entity.yaw = yaw;
      entity.pitch = pitch;
      cancelled = true;
    });
    const bot = {
      entity,
      setControlState: controls,
      look,
      blockAt(p: Vec3) {
        if (p.y > 65) return { name: "air", boundingBox: "empty" };
        if (ledge && p.x === 1 && p.y === 65) return { name: "stone", boundingBox: "block" };
        return null;
      },
    } as unknown as Bot;
    expect(await escapeLava(bot, () => cancelled)).toBe(false);
    expect(look).not.toHaveBeenCalled();
    ledge = true;
    expect(await escapeLava(bot, () => cancelled)).toBe(false);
    expect(look).toHaveBeenCalledOnce();
    expect(controls).not.toHaveBeenCalled();
  });
});
