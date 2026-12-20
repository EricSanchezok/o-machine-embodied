import { pickupEvents } from "./fixtures/pickups.js";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { BodyArbiter } from "../src/action/arbiter.js";
import { consumeSurvivalItem } from "../src/action/skills/combat/consume.js";
import { collectNearbyDrops } from "../src/action/skills/primitives/navigation.js";
import { executeAtomicAction } from "../src/action/space.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { scanRegion } from "../src/observation/read/blocks.js";
import { readEntities, readPlayers } from "../src/observation/read/entities.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { describeRelativeOffset } from "../src/shared/coords.js";

function makeBasicBot(pos = new Vec3(0.5, 64, 0.5)) {
  const entity = {
    id: 1,
    position: pos.clone(),
    yaw: 0,
    pitch: 0,
    velocity: new Vec3(0, 0, 0),
    onGround: true,
  };
  const registry = getMinecraftRegistry({ version: "1.21.4" } as unknown as Bot);
  return {
    username: "Emily",
    version: "1.21.4",
    registry,
    health: 20,
    food: 14,
    entity,
    entities: { 1: entity },
    players: { Emily: { username: "Emily", uuid: "u-self", listed: true, entity } },
    game: { dimension: "overworld", minY: -64, height: 384 },
    inventory: { slots: [], items: () => [] },
    setControlState: vi.fn(),
    clearControlStates: vi.fn(),
    stopDigging: vi.fn(),
    deactivateItem: vi.fn(),
    activateItem: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    look: vi.fn(async (yaw: number, pitch: number) => {
      entity.yaw = yaw;
      entity.pitch = pitch;
    }),
    blockAt: () => ({ name: "air", boundingBox: "empty", getProperties: () => ({}), shapes: [] }),
  } as unknown as Bot;
}

describe("ADR 0022 semantic interruption, compass bearings, honest arrival, and door-safe consume", () => {
  it("attributes S0 reflex, damage, and control-hold interruptions semantically in BodyArbiter", async () => {
    const bot = makeBasicBot();
    const arbiter = new BodyArbiter();

    // 1. S0 reflex interrupts an active Brain action -> error names exact reflex.
    let finishAction!: () => void;
    const active = arbiter.runBrainAction(
      bot,
      "mine:oak_log",
      () =>
        new Promise<void>((resolve) => {
          finishAction = resolve;
        }),
    );
    const releaseReflex = arbiter.startReflex(bot, "shield_brace:creeper", () => () => {});
    expect(releaseReflex).not.toBeNull();
    finishAction();
    await expect(active).rejects.toThrow(/local safety reflex \(shield_brace:creeper\)/i);

    // 2. Starting while reflex active names the active reflex.
    await expect(
      arbiter.runBrainAction(bot, "consume:apple", async () => "ok"),
    ).rejects.toThrow(/Cannot start action while local safety reflex \(shield_brace:creeper\)/i);
    releaseReflex?.("blocked");

    // 3. External damage cancel propagates exact HP delta.
    let damaged = false;
    const dmgRun = arbiter.runBrainAction(
      bot,
      "mine:stone",
      async () => {
        damaged = true;
      },
      () =>
        damaged
          ? "Interrupted because you took damage (HP 20 -> 15.6); check nearby threats before retrying."
          : null,
    );
    await expect(dmgRun).rejects.toThrow(/took damage \(HP 20 -> 15\.6\)/);

    // 4. Control hold produces explicit hold message.
    arbiter.control.apply({ mode: "emergency_hold", directive_revision: 1, reason: "test hold" });
    await expect(
      arbiter.runBrainAction(bot, "place:dirt", async () => "ok"),
    ).rejects.toThrow(/paused or on safety hold/i);
  });

  it("computes accurate Minecraft compass bearings (-Z=N, +Z=S, +X=E, -X=W) and attaches bearing + dy on spatial queries", () => {
    const origin = { x: -612, y: 153, z: -1645 };
    // Tree at (-603, 157, -1639): dx=+9 (E), dz=+6 (S) => SE, dy=+4 (NOT NE!).
    expect(describeRelativeOffset(origin, { x: -603, y: 157, z: -1639 })).toEqual({
      bearing: "SE",
      dy: 4,
    });
    expect(describeRelativeOffset(origin, { x: -612, y: 150, z: -1655 })).toEqual({
      bearing: "N",
      dy: -3,
    });
    expect(describeRelativeOffset(origin, { x: -612.1, y: 153, z: -1645.1 })).toEqual({
      bearing: null,
      dy: 0,
    });

    const bot = makeBasicBot(new Vec3(-612.5, 153, -1645.5));
    const store = new ObservationStore();
    const treePos = new Vec3(-608, 155, -1641); // dx=+4.5, dz=+4.5 -> SE, dy=+2
    (bot as unknown as { blockAt: (p: Vec3) => unknown }).blockAt = (p: Vec3) => {
      if (Math.floor(p.x) === treePos.x && Math.floor(p.y) === treePos.y && Math.floor(p.z) === treePos.z) {
        return { name: "oak_log", boundingBox: "block", getProperties: () => ({}), shapes: [] };
      }
      return { name: "air", boundingBox: "empty", getProperties: () => ({}), shapes: [] };
    };
    const scan = scanRegion(bot, store, { shape: "sphere", radius: 8, query: "oak_log" });
    expect(scan.matches).toHaveLength(1);
    expect(scan.matches[0]).toMatchObject({ name: "oak_log", bearing: "SE", dy: 2 });

    const ericEnt = {
      id: 42,
      uuid: "u-eric",
      type: "player",
      username: "Eric",
      name: "player",
      isValid: true,
      position: new Vec3(-618.5, 151, -1651.5), // dx=-6, dz=-6 -> NW, dy=-2
    };
    (bot.entities as Record<number, unknown>)[42] = ericEnt;
    (bot.players as Record<string, unknown>)["Eric"] = {
      username: "Eric",
      uuid: "u-eric",
      listed: true,
      entity: ericEnt,
    };
    const ents = readEntities(bot, store, { shape: "sphere", radius: 16 });
    expect(ents[0]).toMatchObject({ name: "Eric", bearing: "NW", dy: -2 });
    const players = readPlayers(bot, store);
    const ericRow = players.find((p) => p.username === "Eric");
    expect(ericRow).toMatchObject({ bearing: "NW", dy: -2 });
    expect(typeof ericRow?.distance_m).toBe("number");
  });

  it("reports honest ok:false with blocked_reason and within_pickup_reach when move_to stops 2.1m short", async () => {
    const bot = makeBasicBot(new Vec3(0.5, 64, 0.5));
    // Solid barrier at target (2, 64, 0) (2.1m away) and no pathfinder movement changes position.
    (bot as unknown as { blockAt: (p: Vec3) => unknown }).blockAt = (p: Vec3) => {
      const f = p.floored();
      if (f.y < 64) return { name: "stone", boundingBox: "block", getProperties: () => ({}) };
      if (f.x === 2 && f.y === 64 && f.z === 0) {
        return { name: "cobblestone", boundingBox: "block", getProperties: () => ({}) };
      }
      return { name: "air", boundingBox: "empty", getProperties: () => ({}) };
    };
    (bot as unknown as { pathfinder: unknown }).pathfinder = {
      setMovements: vi.fn(),
      setGoal: vi.fn(),
      goto: vi.fn(async () => {
        throw new Error("noPath");
      }),
    };

    const outcome = await executeAtomicAction(
      bot,
      { action: "move_to", pos: { x: 2.6, y: 64, z: 0.5 }, mode: "no_blocks" },
      { isCancelled: () => false },
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.data?.arrived).toBe(false);
    expect(outcome.data?.within_pickup_reach).toBe(false);
    expect(String(outcome.data?.blocked_reason)).toContain("cobblestone");
  });

  it.each([true, false])(
    "approaches a pit rim and only confirms observed pickups (self=%s)",
    async (self) => {
      const bot = makeBasicBot(new Vec3(0.5, 64, 0.5));
      const take = pickupEvents(bot);
      const dropPos = new Vec3(3.5, 63, 0.5);
      const dropEnt = {
        id: 99,
        name: "item",
        type: "other",
        isValid: true,
        position: dropPos.clone(),
        velocity: new Vec3(0, 0, 0),
      };
      (bot.entities as Record<number, unknown>)[99] = dropEnt;
      (bot as unknown as { blockAt: (p: Vec3) => unknown }).blockAt = (p: Vec3) => {
        const f = p.floored();
        // 1-block pit at (3, 63, 0) with ceiling at (3, 64, 0) so bot cannot enter (3, 63, 0),
        // while (2, 64, 0) is a walkable rim cell 1.0m horizontally from the drop.
        if (f.x === 3 && f.y === 63 && f.z === 0) return { name: "air", boundingBox: "empty" };
        if (f.x === 3 && f.y === 64 && f.z === 0) return { name: "oak_leaves", boundingBox: "block" };
        if (f.y < 64) return { name: "dirt", boundingBox: "block" };
        return { name: "air", boundingBox: "empty" };
      };

      const gotoGoals: Array<{ x?: number; y?: number; z?: number; rangeSq?: number }> = [];
      (bot as unknown as { pathfinder: unknown }).pathfinder = {
        setMovements: vi.fn(),
        setGoal: vi.fn(),
        goto: vi.fn(async (goal: { x?: number; y?: number; z?: number; rangeSq?: number }) => {
          gotoGoals.push(goal);
          if (goal.rangeSq !== undefined) {
            // Simulate GoalNear(drop, 0.35) failing because ceiling blocks entering the pit cell.
            throw new Error("noPath");
          }
          // Rim cell GoalBlock(2, 64, 0) succeeds and brings drop into pickup box!
          bot.entity.position = new Vec3((goal.x ?? 2) + 0.5, goal.y ?? 64, (goal.z ?? 0) + 0.5);
          take(dropEnt, 1, self ? bot.entity.id : 89);
          dropEnt.isValid = false;
          delete (bot.entities as Record<number, unknown>)[99];
        }),
      };

      const collected = await collectNearbyDrops(bot, new Vec3(3.5, 64, 0.5), {
        maxRadius: 6,
        timeoutMs: 3_000,
      });
      expect(collected).toBe(self ? 1 : 0);
      expect(
        gotoGoals.some((g) => g.rangeSq === undefined && g.x === 2 && g.y === 64 && g.z === 0),
      ).toBe(true);
    },
  );

  it("aims clear of a wooden door on cursor before consuming food", async () => {
    const bot = makeBasicBot(new Vec3(-612.5, 153, -1645.5));
    let appleCount = 3;
    const callOrder: string[] = [];
    (bot.inventory as unknown as { items: () => unknown[] }).items = () =>
      appleCount > 0 ? [{ name: "apple", count: appleCount }] : [];
    (bot as unknown as { equip: (item: unknown, dest: string) => Promise<void> }).equip = vi.fn(
      async () => {
        Object.assign(bot, { heldItem: bot.inventory.items()[0] });
        callOrder.push("equip");
      },
    );
    (bot as unknown as { blockAtCursor: (dist: number) => unknown }).blockAtCursor = () =>
      bot.entity.pitch < 0.4 ? { name: "oak_door" } : null;
    (bot as unknown as { look: (yaw: number, pitch: number, force?: boolean) => Promise<void> }).look =
      vi.fn(async (yaw: number, pitch: number) => {
        callOrder.push(`look:${pitch.toFixed(2)}`);
        bot.entity.yaw = yaw;
        bot.entity.pitch = pitch;
      });
    (bot as unknown as { consume: () => Promise<void> }).consume = vi.fn(async () => {
      callOrder.push("consume");
      expect(bot.entity.pitch).toBeGreaterThanOrEqual(0.7);
      appleCount--;
      bot.food = 18;
    });

    const outcome = await consumeSurvivalItem(bot, "apple", { isCancelled: () => false });
    expect(outcome.ok).toBe(true);
    expect(callOrder[0]).toBe("equip");
    expect(callOrder.some((c) => c.startsWith("look:"))).toBe(true);
    expect(callOrder.at(-1)).toBe("consume");
  });
});

describe("ground arrivals during a jump", () => {
  it.each(["land", "miss", "cancel", "unloaded"])("waits for contact and rechecks the live destination on %s", async (outcome) => {
    const bot = makeBasicBot(new Vec3(0.5, 64.4, 0.5));
    bot.entity.onGround = false;
    const air = bot.blockAt;
    let cancelled = false;
    let loaded = true;
    const floor = { name: "stone", boundingBox: "block", getProperties: () => ({}), shapes: [[0,0,0,1,1,1]] };
    bot.blockAt = ((p: Vec3) => !loaded ? null : p.y < 64 ? floor : air(p)) as Bot["blockAt"];
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const move = executeAtomicAction(
        bot,
        { action: "move_to", pos: { x: 0.5, y: 64, z: 0.5 } },
        { isCancelled: () => cancelled },
      ).then(result => ({ result, elapsed: Date.now() - start }));
      await vi.advanceTimersByTimeAsync(65);
      if (outcome === "cancel") cancelled = true;
      if (outcome === "unloaded") loaded = false;
      bot.entity.position = new Vec3(outcome === "miss" ? 2.5 : 0.5, 64, 0.5);
      bot.entity.onGround = true;
      await vi.advanceTimersByTimeAsync(1200);
      const {result,elapsed} = await move;
      expect(elapsed).toBeGreaterThanOrEqual(65);
      expect(elapsed).toBeLessThan(1100);
      expect(result.ok).toBe(outcome === "land");
      expect(result.data?.arrived).toBe(outcome === "land");
      if (outcome === "cancel") expect(result.summary).toMatch(/interrupt|cancel/i);
    } finally {
      vi.useRealTimers();
    }
  });
});
