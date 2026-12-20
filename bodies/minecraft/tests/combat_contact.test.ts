import { Vec3 } from "vec3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ActionAttempt } from "../src/action/evidence.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { beginDraw } from "../src/action/skills/primitives/draw.js";
import { executeAtomicAction } from "../src/action/space.js";
import { clearMeleeSegment, meleeAim } from "../src/observation/read/combat_geometry.js";
import { evaluateLocalCombatStep } from "../src/observation/read/combat_footwork.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { invalidActionInput } from "../src/shared/actions.js";
import { createFakeBot } from "./fixtures/world.js";

afterEach(() => vi.useRealTimers());

function scene() {
  const target = {
    id: 5,
    name: "zombie",
    uuid: "hostile",
    isValid: true,
    position: new Vec3(2.6, 64, 0.5),
    width: 0.6,
    height: 1.95,
    velocity: new Vec3(0, 0, 0),
  };
  const player = {
    ...target,
    id: 7,
    uuid: "bystander",
    username: "Alex",
    name: "player",
    position: new Vec3(1.6, 64, 0.5),
    height: 1.8,
  };
  const bot = createFakeBot({
    invItems: [],
    pos: new Vec3(0.5, 64, 0.5),
    entities: { 5: target, 7: player },
    players: { Alex: { entity: player, username: player.username } },
  });
  const attack = vi.fn();
  Object.assign(bot, { attack, setControlState: vi.fn(), look: vi.fn() });
  const store = new ObservationStore();
  const submitted = vi.fn();
  const context = {
    store,
    worldRecord: store.worldRecord,
    unreachable: new UnreachableBlocks(),
    isCancelled: () => false,
    onSubmitted: submitted,
  };
  return { bot, target, player, attack, submitted, store, context };
}

describe("contact around other players", () => {
  it("uses exposed edges and measures the segment only to the first surface", () => {
    const { bot, target, player } = scene();
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const aim = () => meleeAim(eye, { target, reach: 2.95, heightRatio: 0.65 }, [player.position]);
    expect(aim()).toBeNull();
    player.position.z += 0.33;
    const edge = aim();
    expect(edge).not.toBeNull();
    expect(edge!.z).toBeLessThan(target.position.z);
    player.position = target.position.offset(0.5, 0, 0);
    expect(aim()).not.toBeNull();
    player.position = target.position.offset(-1, 3, 0);
    expect(aim()).not.toBeNull();
    target.position.x += 3;
    expect(aim()).toBeNull();
    expect(clearMeleeSegment(eye, edge!, target, [], 6)).toBe(false);
  });

  it.each(
    [0, 1, 2, 3].flatMap((turn) => [
      {
        turn,
        direction: 1,
        startX: 0.95,
        startZ: 0.67,
        targetX: 3.5,
        playerX: 2.93,
        playerZ: 0.54,
      },
      {
        turn,
        direction: -1,
        startX: 2.45,
        startZ: 0.53,
        targetX: 0.5,
        playerX: 1.07,
        playerZ: 0.57,
      },
    ]),
  )(
    "reaches a flank in a two-wide passage, direction $direction, turn $turn",
    ({ turn, startX, startZ, targetX, playerX, playerZ }) => {
      const { bot } = scene();
      const point = (x: number, z: number) => {
        for (let i = 0; i < turn; i++) [x, z] = [-z, x];
        return new Vec3(x, 64, z);
      };
      const origin = point(startX, startZ);
      const target = { position: point(targetX, 0.31), width: 0.6, height: 1.95 };
      const players = [point(playerX, playerZ)];
      for (let x = -6; x <= 9; x++) {
        for (const z of [-0.5, 2.5]) {
          const cell = point(x + 0.5, z).floored();
          for (let y = 64; y <= 66; y++) bot.__setBlock(cell.x, y, cell.z, "stone");
        }
      }
      let pos = origin;
      const melee = { target, heightRatio: 0.65, reach: 2.95 };
      const aim = () => meleeAim(pos.offset(0, 1.62, 0), melee, players);
      expect(aim()).toBeNull();
      for (let steps = 0; steps < 4 && !aim(); steps++) {
        const step = evaluateLocalCombatStep(bot, pos, {
          allThreats: [{ pos: target.position }],
          allyPositions: players,
          mode: "press",
          melee,
        });
        expect(step.stayInPlace).toBe(false);
        pos = step.cell.offset(0.5, 0, 0.5);
        expect(pos.distanceTo(target.position)).toBeLessThan(3.2);
      }
      expect(aim()).not.toBeNull();
    },
  );

  it("rechecks the swing after turning, even when the player did not start in the way", async () => {
    const { bot, player, attack, context } = scene();
    vi.useFakeTimers();
    const between = player.position.clone();
    player.position.z += 2;
    vi.mocked(bot.look).mockImplementation(async () => {
      player.position = between;
    });
    const result = executeAtomicAction(bot, { action: "melee", entity_id: 5 }, context);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toMatchObject({
      effect: "not_submitted",
      data: { swings: 0, screened_by_player: true },
    });
    expect(attack).not.toHaveBeenCalled();
  });
});

describe("hunt evidence", () => {
  it("does not put a blocked approach in the pending ledger or start a loot sweep", async () => {
    vi.useFakeTimers();
    const { bot, target, context, attack } = scene();
    const record = vi.fn();
    const params = { action: "hunt", target: target.name } as const;
    const attempt = new ActionAttempt(params, record);
    const result = attempt.run(() =>
      executeAtomicAction(bot, params, {
        ...context,
        onSubmitted: () => attempt.submit(context.isCancelled),
      }),
    );
    await vi.advanceTimersByTimeAsync(4000);
    expect(await result).toMatchObject({
      effect: "not_submitted",
      outcome: { ok: false, data: { bursts: 0, killed: false } },
    });
    expect(record).not.toHaveBeenCalled();
    expect(attack).not.toHaveBeenCalled();
  });

  it.each(["zombie", "cow"])("does not count loss of a %s as a death", async (name) => {
    vi.useFakeTimers();
    const { bot, target, player, submitted, attack, context } = scene();
    target.name = name;
    player.position.z += 4;
    attack.mockImplementation(() => {
      target.isValid = false;
    });
    const result = executeAtomicAction(bot, { action: "hunt", entity_id: target.id }, context);
    await vi.advanceTimersByTimeAsync(500);
    expect(await result).toMatchObject({
      ok: false,
      effect: "unknown",
      data: { swings: 1, killed: false },
    });
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(submitted.mock.invocationCallOrder[0]).toBeLessThan(attack.mock.invocationCallOrder[0]!);
  });

  it("yields at low health before a first submission", async () => {
    const { bot, target, context, submitted } = scene();
    bot.health = 6;
    const result = await executeAtomicAction(
      bot,
      { action: "hunt", entity_id: target.id },
      context,
    );
    expect(result).toMatchObject({
      ok: false,
      effect: "not_submitted",
      data: { aborted_low_hp: true, hp: 6, swings: 0 },
    });
    expect(submitted).not.toHaveBeenCalled();
  });

  it("does not turn a death into a requested drop", async () => {
    vi.useFakeTimers();
    const { bot, target, player, attack, context, store, submitted } = scene();
    target.name = "cow";
    player.position.z += 4;
    attack.mockImplementation(() => store.combat.recordDeath(target, store.entityRef(target.id, target.uuid), Date.now()));
    const result = executeAtomicAction(bot, { action: "hunt", target: "leather" }, context);
    await vi.advanceTimersByTimeAsync(2400);
    expect(await result).toMatchObject({
      ok: false,
      effect: "partial",
      data: { killed: true, items_gained: 0 },
    });
    expect(attack).toHaveBeenCalledTimes(1);
    expect(submitted).toHaveBeenCalledExactlyOnceWith({
      action: "hunt",
      target: "leather",
      entity_id: target.id,
    });
  });

  it("ignores a matching item obtained during approach before the first swing", async () => {
    vi.useFakeTimers();
    const { bot, target, player, attack, context, store } = scene();
    target.name = "cow";
    player.position.z += 4;
    const inventory: { name: string; count: number }[] = [];
    Object.assign(bot.inventory, { items: () => inventory });
    vi.mocked(bot.look).mockImplementationOnce(async () => {
      inventory.push({ name: "leather", count: 4 });
    });
    attack.mockImplementation(() => store.combat.recordDeath(target, store.entityRef(target.id, target.uuid), Date.now()));
    const result = executeAtomicAction(bot, { action: "hunt", target: "leather" }, context);
    await vi.advanceTimersByTimeAsync(2400);
    expect(inventory).toHaveLength(1);
    expect(await result).toMatchObject({
      ok: false,
      effect: "partial",
      data: { killed: true, items_gained: 0 },
    });
  });

  it("checks the requested resource and protections even when given an entity id", async () => {
    const { bot, target, player, attack, submitted, context } = scene();
    target.name = "cow";
    const hunt = (entity_id: number, target?: string) =>
      executeAtomicAction(bot, { action: "hunt", entity_id, target }, context);
    expect((await hunt(player.id)).ok).toBe(false);
    expect((await hunt(target.id, "milk_bucket")).ok).toBe(false);
    expect((await hunt(target.id, "bone")).ok).toBe(false);
    Object.assign(target, { customName: "Meadow" });
    expect((await hunt(target.id)).ok).toBe(false);
    expect(attack).not.toHaveBeenCalled();
    expect(submitted).not.toHaveBeenCalled();
  });

  it("observes a submission only when a held draw can actually be released", () => {
    const { bot, submitted } = scene();
    Object.assign(bot, { activateItem: vi.fn(), deactivateItem: vi.fn() });
    const first = beginDraw(bot);
    const next = beginDraw(bot);
    expect(first.release(submitted)).toBe(false);
    expect(submitted).not.toHaveBeenCalled();
    expect(next.release(submitted)).toBe(true);
    expect(next.release(submitted)).toBe(false);
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(bot.deactivateItem).toHaveBeenCalledTimes(1);
  });
});

describe("selected entity across physical waits", () => {
  it.each([
    ["interact", undefined],
    ["interact", "raycast_right"],
    ["interact", "raycast_left"],
    ["mount", undefined],
  ] as const)("withholds %s %s when the same object respawns during aim", async (action, mode) => {
    vi.useFakeTimers();
    const { bot, store, target, player, submitted, context, attack } = scene();
    if (action === "mount") target.name = "oak_boat";
    player.position.z += 2;
    const sent = vi.fn();
    Object.assign(bot, { mount: sent, activateEntity: sent });
    store.trackedEntities.set(target.id, 1);
    vi.mocked(bot.look).mockImplementationOnce(async () => {
      store.trackedEntities.set(target.id, 2);
    });
    const result = executeAtomicAction(bot, { action, mode, entity_id: target.id }, context);
    await vi.advanceTimersByTimeAsync(1850);
    expect(bot.look).toHaveBeenCalled();
    expect(submitted).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    expect(attack).not.toHaveBeenCalled();
    expect(await result).toMatchObject({ ok: false });
  });
});

describe("stationary clicks", () => {
  it.each(["player", "moved", "replaced", "wall"])(
    "withholds a late click after obstruction or retargeting (%s)",
    async (cause) => {
      vi.useFakeTimers();
      const { bot, target, player, submitted, context, attack } = scene();
      const between = player.position.clone();
      player.position.z += 2;
      vi.mocked(bot.look).mockImplementationOnce(async () => {
        if (cause === "player") player.position = between;
        if (cause === "moved") target.position = target.position.offset(0, 0, 1.25);
        if (cause === "replaced")
          bot.entities[target.id] = { ...bot.entities[target.id]!, uuid: "replacement" };
        if (cause === "wall") bot.__setBlock(1, 65, 0, "stone");
      });
      const result = executeAtomicAction(
        bot,
        { action: "interact", mode: "raycast_left", entity_id: target.id },
        context,
      );
      await vi.advanceTimersByTimeAsync(1100);
      expect(await result).toMatchObject({
        ok: false,
        summary: expect.stringContaining("No click sent"),
      });
      expect(submitted).not.toHaveBeenCalled();
      expect(attack).not.toHaveBeenCalled();
    },
  );

  it("does not release the next writer's sneak input when an old click settles late", async () => {
    vi.useFakeTimers();
    const { bot, context, target, submitted } = scene();
    let cancelled = false;
    context.isCancelled = () => cancelled;
    const control = vi.mocked(bot.setControlState);
    control.mockImplementation((key, value) => {
      if (key === "sneak" && value) cancelled = true;
    });
    const click = executeAtomicAction(
      bot,
      { action: "interact", mode: "raycast_right", entity_id: target.id, sneak: true },
      context,
    );
    await vi.advanceTimersByTimeAsync(1100);
    expect(await click).toMatchObject({ ok: false });
    expect(control).toHaveBeenCalledWith("sneak", true);
    expect(control).not.toHaveBeenCalledWith("sneak", false);
    expect(submitted).not.toHaveBeenCalled();
  });

  it("centers the block containing a fractional position across negative coordinates", async () => {
    vi.useFakeTimers();
    const { bot, context, submitted } = scene();
    bot.__setBlock(-2, 64, 0, "stone");
    const result = executeAtomicAction(
      bot,
      {
        action: "interact",
        mode: "raycast_left",
        pos: { x: -1.01, y: 64.92, z: 0.62 },
      },
      context,
    );
    await vi.advanceTimersByTimeAsync(1300);
    expect(await result).toMatchObject({
      ok: true,
      summary: expect.stringContaining("(-1.5, 64.5, 0.5)"),
    });
    expect(submitted).toHaveBeenCalledTimes(1);
  });

  it("requires one unambiguous stationary click target", () => {
    expect(
      invalidActionInput({
        action: "interact",
        mode: "raycast_left",
        entity_id: 5,
        pos: new Vec3(2, 3, 4),
      }),
    ).toMatch(/one target/);
  });
});
