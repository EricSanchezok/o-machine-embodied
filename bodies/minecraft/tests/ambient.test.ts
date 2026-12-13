import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { AmbientPresenceController } from "../src/action/ambient.js";
import { AttentionController } from "../src/action/attention.js";

function makeAmbientBot(options: {
  pos?: Vec3;
  isRaining?: boolean;
  timeOfDay?: number;
  entities?: Record<number, Record<string, unknown>>;
  blockFn?: (cell: Vec3) => { name: string; boundingBox: string; light?: number; skyLight?: number; getProperties?: () => Record<string, unknown> } | null;
}) {
  const pos = options.pos ?? new Vec3(0.5, 64, 0.5);
  const spies = {
    placeBlock: vi.fn(),
    dig: vi.fn(),
    activateBlock: vi.fn(),
    equip: vi.fn(),
    toss: vi.fn(),
  };
  const bot = {
    entity: { id: 1, position: pos.clone(), yaw: 0, pitch: 0 },
    isRaining: options.isRaining ?? false,
    time: { timeOfDay: options.timeOfDay ?? 6_000 },
    game: { dimension: "minecraft:overworld" },
    entities: options.entities ?? {},
    players: {},
    blockAt(p: Vec3) {
      const f = p.floored();
      const custom = options.blockFn?.(f);
      if (custom !== undefined) return custom;
      if (f.y <= 63) return { name: "stone", boundingBox: "block", light: 15, skyLight: 15 };
      return { name: "air", boundingBox: "empty", light: 15, skyLight: 15 };
    },
    ...spies,
  } as unknown as Bot;
  return { bot, spies };
}

describe("AmbientPresenceController & Tier 3c Smart Objects", () => {
  it("seeks nearby overhead shelter during rain and exits cleanly when rain stops (zero world writes)", () => {
    const { bot, spies } = makeAmbientBot({
      isRaining: true,
      blockFn: (cell) => {
        if (cell.y <= 63) return { name: "stone", boundingBox: "block" };
        if (cell.y === 67 && cell.x >= 3 && cell.x <= 6 && cell.z >= -2 && cell.z <= 2) {
          return { name: "oak_planks", boundingBox: "block" };
        }
        return { name: "air", boundingBox: "empty" };
      },
    });
    const ambient = new AmbientPresenceController();
    const res = ambient.update({
      bot,
      mode: "hold",
      anchorPos: new Vec3(0.5, 64, 0.5),
      allowAmbientDrift: true,
      hasDanger: false,
      gazeIsNatural: true,
      nowMs: 10_000,
    });

    expect(res.activity?.kind).toBe("weather_shelter");
    expect(res.moveTo).not.toBeNull();
    expect(res.moveTo!.x).toBeGreaterThanOrEqual(3);

    // Rain stops -> immediately clears shelter state.
    (bot as unknown as { isRaining: boolean }).isRaining = false;
    const afterRain = ambient.update({
      bot,
      mode: "hold",
      anchorPos: new Vec3(0.5, 64, 0.5),
      allowAmbientDrift: true,
      hasDanger: false,
      gazeIsNatural: true,
      nowMs: 10_500,
    });
    expect(afterRain.activity).toBeNull();
    expect(afterRain.moveTo).toBeNull();

    // Strict zero-world-write & zero-inventory-mutation check.
    expect(spies.placeBlock).not.toHaveBeenCalled();
    expect(spies.dig).not.toHaveBeenCalled();
    expect(spies.activateBlock).not.toHaveBeenCalled();
    expect(spies.equip).not.toHaveBeenCalled();
    expect(spies.toss).not.toHaveBeenCalled();
  });

  it("drifts safely beside a night campfire, holds brief warming crouch, and habituates against looping", () => {
    const { bot } = makeAmbientBot({
      timeOfDay: 18_000,
      blockFn: (cell) => {
        if (cell.y <= 63) return { name: "stone", boundingBox: "block" };
        if (cell.x === 4 && cell.y === 64 && cell.z === 0) {
          return {
            name: "campfire",
            boundingBox: "empty",
            getProperties: () => ({ lit: true }),
          };
        }
        return { name: "air", boundingBox: "empty" };
      },
    });
    const ambient = new AmbientPresenceController();
    const t0 = 20_000;
    const step1 = ambient.update({
      bot,
      mode: "hold",
      anchorPos: new Vec3(0.5, 64, 0.5),
      allowAmbientDrift: true,
      hasDanger: false,
      gazeIsNatural: true,
      nowMs: t0,
    });
    expect(step1.activity?.kind).toBe("warmth_hearth");
    expect(step1.moveTo).not.toBeNull();
    expect(step1.moveTo!.distanceTo(new Vec3(4.5, 64, 0.5))).toBeGreaterThanOrEqual(1.8);

    // Simulate arrival at chosen campfire stand spot -> transitions to looking + brief crouch.
    bot.entity.position = step1.moveTo!.clone();
    const arrived = ambient.update({
      bot,
      mode: "hold",
      anchorPos: new Vec3(0.5, 64, 0.5),
      allowAmbientDrift: true,
      hasDanger: false,
      gazeIsNatural: true,
      nowMs: t0 + 1_500,
    });
    expect(arrived.moveTo).toBeNull();
    expect(arrived.lookTarget?.pos?.x).toBeCloseTo(4.5, 1);

    const crouchBeat = ambient.update({
      bot,
      mode: "hold",
      anchorPos: new Vec3(0.5, 64, 0.5),
      allowAmbientDrift: true,
      hasDanger: false,
      gazeIsNatural: true,
      nowMs: t0 + 2_200,
    });
    expect(crouchBeat.crouchHold).toBe(true);

    // Expire the campfire visit -> habituation prevents immediately re-picking the same campfire!
    ambient.update({
      bot,
      mode: "hold",
      anchorPos: new Vec3(0.5, 64, 0.5),
      allowAmbientDrift: true,
      hasDanger: false,
      gazeIsNatural: true,
      nowMs: t0 + 15_000,
    });
    const recheck = ambient.update({
      bot,
      mode: "hold",
      anchorPos: new Vec3(0.5, 64, 0.5),
      allowAmbientDrift: true,
      hasDanger: false,
      gazeIsNatural: true,
      nowMs: t0 + 30_000,
    });
    expect(recheck.activity).toBeNull();
  });

  it("tracks friendly animals via Tier 3c AttentionController and strictly respects pinned holds & danger preemption", () => {
    const { bot } = makeAmbientBot({
      entities: {
        42: {
          id: 42,
          isValid: true,
          name: "cat",
          type: "mob",
          height: 0.7,
          position: new Vec3(3.5, 64, 0.5),
        },
      },
    });
    const ambient = new AmbientPresenceController();
    const attention = new AttentionController();

    // Pinned hold (`allowAmbientDrift: false`): NEVER returns moveTo, only gentle Tier 3c glance!
    const pinned = ambient.update({
      bot,
      mode: "hold",
      anchorPos: new Vec3(0.5, 64, 0.5),
      allowAmbientDrift: false,
      hasDanger: false,
      gazeIsNatural: true,
      nowMs: 10_000,
    });
    expect(pinned.moveTo).toBeNull();
    expect(pinned.activity?.kind).toBe("living_company");
    expect(pinned.lookTarget?.entityId).toBe(42);

    attention.setAmbientTarget(pinned.lookTarget);
    const resolved = attention.resolveLook(bot, {
      step: null,
      isMoving: false,
      mode: "hold",
      nowMs: 10_100,
    });
    expect(resolved.source).toBe("ambient");

    // Reflexive speech/alert stimulus (Tier 3a) immediately preempts Tier 3c ambient glance!
    attention.onStimulus(
      {
        id: 1,
        kind: "sound",
        urgency: "alert",
        label: "creeper hiss",
        pos: new Vec3(-4, 64, 0),
        timestampMs: 10_200,
      },
      bot,
      10_200,
    );
    const preempted = attention.resolveLook(bot, {
      step: null,
      isMoving: false,
      mode: "hold",
      nowMs: 10_250,
    });
    expect(preempted.source).toBe("glance");

    // Danger immediately clears AmbientPresenceController in <50ms!
    const dangerOut = ambient.update({
      bot,
      mode: "hold",
      anchorPos: new Vec3(0.5, 64, 0.5),
      allowAmbientDrift: true,
      hasDanger: true,
      gazeIsNatural: true,
      nowMs: 10_300,
    });
    expect(dangerOut.activity).toBeNull();
    expect(dangerOut.moveTo).toBeNull();
    expect(dangerOut.lookTarget).toBeNull();
  });

  it("handles cliff overlooks, partner activity mirroring, and underground cave caution cleanly", () => {
    // 1. Scenic cliff overlook (sheer drop north at z <= -4).
    const { bot: cliffBot } = makeAmbientBot({
      blockFn: (cell) => {
        if (cell.z <= -3) return { name: "air", boundingBox: "empty" };
        if (cell.y <= 63) return { name: "stone", boundingBox: "block" };
        return { name: "air", boundingBox: "empty" };
      },
    });
    const amb1 = new AmbientPresenceController();
    const cliffOut = amb1.update({
      bot: cliffBot,
      mode: "hold",
      anchorPos: new Vec3(0.5, 64, 0.5),
      allowAmbientDrift: true,
      hasDanger: false,
      gazeIsNatural: true,
      nowMs: 5_000,
    });
    expect(cliffOut.activity?.kind).toBe("scenic_overlook");
    expect(cliffOut.moveTo).toBeNull(); // looks out safely without walking off cliff!

    // 2. Social mirroring when nearby partner is sneaking with a pickaxe.
    const { bot: mirrorBot } = makeAmbientBot({});
    const amb2 = new AmbientPresenceController();
    const mirrorOut = amb2.update({
      bot: mirrorBot,
      mode: "follow",
      anchorPos: new Vec3(3.5, 64, 0.5),
      partner: {
        pos: new Vec3(3.5, 64, 0.5),
        yaw: 0,
        pitch: 0,
        isMoving: false,
        isSneaking: true,
        heldItem: "iron_pickaxe",
      },
      allowAmbientDrift: true,
      hasDanger: false,
      gazeIsNatural: true,
      nowMs: 5_000,
    });
    expect(mirrorOut.activity?.kind).toBe("social_mirroring");
    expect(mirrorOut.lookTarget?.pos).not.toBeNull();

    // 3. Underground dark cave: vigilance sweeps, zero casual drifting.
    const { bot: caveBot } = makeAmbientBot({
      pos: new Vec3(0.5, 20, 0.5),
      blockFn: (cell) => {
        if (cell.y <= 19) return { name: "deepslate", boundingBox: "block", light: 3, skyLight: 0 };
        if (cell.y >= 23) return { name: "deepslate", boundingBox: "block", light: 3, skyLight: 0 };
        if (Math.abs(cell.x) >= 2) return { name: "deepslate", boundingBox: "block", light: 3, skyLight: 0 };
        return { name: "cave_air", boundingBox: "empty", light: 3, skyLight: 0 };
      },
    });
    const amb3 = new AmbientPresenceController();
    const caveOut = amb3.update({
      bot: caveBot,
      mode: "hold",
      anchorPos: new Vec3(0.5, 20, 0.5),
      allowAmbientDrift: true,
      hasDanger: false,
      gazeIsNatural: true,
      nowMs: 5_000,
    });
    expect(caveOut.activity?.kind).toBe("underground_caution");
    expect(caveOut.moveTo).toBeNull();
  });
});
