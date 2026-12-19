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

describe("Brain motor queue cancellation", () => {
  it.each(["stop", "timeout"])("fences a wedged driver on %s before handing off", async reason => {
    vi.useFakeTimers();
    try {
      const bot = { entity: { position: new Vec3(0, 70, 0) } } as Bot;
      const replacement = { entity: { position: new Vec3(1, 70, 1) } } as Bot;
      const retire = vi.fn();
      const arbiter = new BodyArbiter(undefined, retire);
      let finish!: () => void;
      let deadline = false;
      const active = arbiter.runBrainAction(bot, "old",
        () => new Promise<void>(resolve => { finish = resolve; }),
        () => deadline ? "caller cancelled" : null,
      );
      const failed = expect(active).rejects.toThrow(/connection/);
      const stale = vi.fn(async () => "stale");
      const skipped = expect(arbiter.runBrainAction(bot, "queued", stale)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(5000);
      expect(retire).not.toHaveBeenCalled();
      if (reason === "stop") arbiter.stopAll(bot);
      else deadline = true;
      let release!: () => void;
      const fresh = arbiter.runBrainAction(replacement, "new", async () => {
        expect(retire).toHaveBeenCalledWith(bot);
        await new Promise<void>(resolve => { release = resolve; });
      });
      await vi.advanceTimersByTimeAsync(2000);
      await Promise.all([failed, skipped]);
      expect(stale).not.toHaveBeenCalled();
      expect(retire).toHaveBeenCalledTimes(1);
      finish();
      await vi.advanceTimersByTimeAsync(50);
      expect(arbiter.getActiveOptionId()).toBe("brain:new");
      release();
      await fresh;
      expect(arbiter.isBrainActionActive()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});
