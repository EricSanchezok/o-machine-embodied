import { simulatedNavigation } from "./fixtures/navigation.js";
import type { Bot } from "mineflayer";
import pathfinderPkg, { type Movements } from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { buildDoorAwareMovements } from "../src/action/skills/primitives/navigation.js";
import { safeDescend } from "../src/action/skills/primitives/traversal_primitives.js";
import { tacticalGoal } from "../src/action/skills/combat/motion.js";
import { repositionTactically } from "../src/action/skills/combat/tactical_reposition.js";
import { captureEntityTarget } from "../src/action/target.js";
import { meleeHostileBurst } from "../src/action/skills/combat/combat.js";
import {
  getMobCombatProfile,
  isAerialHostile,
  predictProjectileImpact,
} from "../src/knowledge/combat.js";
import { knockbackRisk } from "../src/observation/read/combat_geometry.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { evaluateActiveDanger, readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { evaluateLocalCombatStep } from "../src/observation/read/combat_footwork.js";
import {
  assessCurrentFooting,
  countAdjacentDropEdges,
  evaluateTacticalPositions,
  hasLineOfSightBetween,
  hasOpenPathWithoutBarrier,
} from "../src/observation/read/tactical_terrain.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { projectBrainView } from "../src/projection/brain_view.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { projectPerceptionFrame } from "../src/projection/perception_frame.js";
import { projectImminentImpactBraceInput } from "../src/projection/reflex.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { createFakeBot } from "./fixtures/world.js";

function createVoxelArenaBot(options: {
  startPos: Vec3;
  floorY?: number;
  overrides?: Map<string, string>;
  blockProperties?: Map<string, Record<string, unknown>>;
  health?: number;
  food?: number;
  saturation?: number;
  offhand?: { name: string; count: number } | null;
  inventory?: Array<{ name: string; count: number }>;
  entities?: Record<string, unknown>;
  players?: Record<string, unknown>;
}): Bot {
  const floorY = options.floorY ?? 100;
  const overrides = options.overrides ?? new Map<string, string>();
  const EMPTY = new Set(["air", "cave_air", "void_air", "water", "lava", "torch", "fire"]);
  const mcData = getMinecraftRegistry(null);

  const bot = createFakeBot({
    invItems: (options.inventory ?? [{ name: "iron_sword", count: 1 }]).map((item, idx) => ({
      name: item.name,
      count: item.count,
      type: mcData.itemsByName[item.name]?.id ?? 700 + idx,
      slot: 36 + idx,
    })),
  });
  bot.entity.position = options.startPos.clone();
  bot.health = options.health ?? 20;
  bot.food = options.food ?? 20;
  bot.foodSaturation = options.saturation ?? 5;
  if (options.offhand) {
    (bot.inventory.slots as Record<number, unknown>)[45] = {
      name: options.offhand.name,
      count: options.offhand.count,
      type: mcData.itemsByName[options.offhand.name]?.id ?? 999,
      slot: 45,
    };
  }
  if (options.entities) {
    (bot as unknown as { entities: Record<string, unknown> }).entities = {
      [String(bot.entity.id)]: bot.entity,
      ...options.entities,
    };
  }
  if (options.players) {
    (bot as unknown as { players: Record<string, unknown> }).players = {
      [bot.username]: { username: bot.username, entity: bot.entity },
      ...options.players,
    };
  }

  const blockNameAt = (x: number, y: number, z: number): string => {
    const key = `${x},${y},${z}`;
    const explicit = overrides.get(key);
    if (explicit !== undefined) return explicit;
    return y < floorY ? "stone" : "air";
  };

  (bot as unknown as { blockAt: (p: Vec3) => unknown }).blockAt = (pos: Vec3) => {
    const x = Math.floor(pos.x);
    const y = Math.floor(pos.y);
    const z = Math.floor(pos.z);
    const name = blockNameAt(x, y, z);
    const isEmpty = EMPTY.has(name);
    let openSky = isEmpty;
    if (openSky) {
      for (let yy = y + 1; yy <= floorY + 18; yy++) {
        if (!EMPTY.has(blockNameAt(x, yy, z))) {
          openSky = false;
          break;
        }
      }
    }
    const def = (bot.registry.blocksByName as Record<string, { id?: number }>)[name];
    const customProps = options.blockProperties?.get(`${x},${y},${z}`) ?? {};
    const doorOpen = name.includes("door") && customProps.open === true;
    return {
      name,
      type: def?.id ?? (isEmpty ? 0 : 1),
      position: new Vec3(x, y, z),
      boundingBox: isEmpty ? "empty" : "block",
      shapes: isEmpty || doorOpen ? [] : [[0, 0, 0, 1, 1, 1]],
      skyLight: openSky ? 15 : 0,
      light: openSky ? 15 : 0,
      getProperties: () => customProps,
    };
  };

  return bot;
}

describe("withdrawal under contact", () => {
  function platform(origin: Vec3, width: number, overrides = new Map<string, string>()) {
    for (let x = 0; x < width; x++) {
      for (let z = 0; z < width; z++) overrides.set(`${x},99,${z}`, "stone");
    }
    return createVoxelArenaBot({ startPos: origin, floorY: 90, overrides });
  }

  it.each([0, 1, 2, 3])("gains separation before the far edge, rotation %i", (turns) => {
    const rotate = (x: number, z: number) => {
      for (let i = 0; i < turns; i++) [x, z] = [24 - z, x];
      return new Vec3(x, 100, z);
    };
    const origin = rotate(9.18, 13.84);
    const pos = rotate(10.75, 12.25);
    const [target] = evaluateTacticalPositions(platform(origin, 24), origin, [{ pos }], {
      goalMode: "retreat",
    });
    const course = target!.pos.offset(0.5, 0, 0.5).minus(origin).normalize();
    expect(origin.plus(course).distanceTo(pos)).toBeGreaterThan(origin.distanceTo(pos));
  });

  it.each([0, 1, 2, 3])("steps across open fire and prefers a nearby barrier, facing %i", (turn) => {
    const origin = new Vec3(12.5, 100, 12.5);
    const angle = turn * Math.PI / 2;
    const front = new Vec3(Math.round(Math.cos(angle)), 0, Math.round(Math.sin(angle)));
    const side = new Vec3(-front.z, 0, front.x);
    const wall = new Map<string, string>();
    const bot = platform(origin, 25, wall);
    const pos = origin.plus(front.scaled(6));
    const pick = () => evaluateTacticalPositions(bot, origin, [{ pos, is_ranged: true, has_los: true }], {
      goalMode: "reposition", desiredDistance: 8,
    })[0]!;
    const dodge = pick().pos.offset(0.5, 0, 0.5).minus(origin);
    expect(Math.abs(dodge.dot(side))).toBeGreaterThan(Math.abs(dodge.dot(front)));
    expect(dodge.norm()).toBeLessThan(5);
    for (const depth of [2, 3, 4]) {
      const cell = origin.plus(front).plus(side.scaled(depth)).floored();
      for (const y of [100, 101, 102]) wall.set([cell.x, y, cell.z].join(","), "stone");
    }
    expect(pick()).toMatchObject({ breaksRangedLos: true, needsStepUp: false });
  });

  it.each([
    { distance: 4, blocked: false },
    { distance: 4, blocked: true },
    { distance: 15, blocked: false },
  ])("rechecks the ray across distance thresholds at $distance, blocked $blocked", async ({ distance, blocked }) => {
    const origin = new Vec3(10.5, 100, 10.5);
    const wall = new Map<string, string>();
    const bot = platform(origin, 25, wall);
    const enemy = {
      id: 7, name: "skeleton", type: "mob", height: 1.8, isValid: true,
      position: origin.offset(-distance, 0, 0), heldItem: { name: "bow" },
    };
    const progress = vi.fn();
    Object.assign(bot, {
      entities: { 7: enemy },
      ...simulatedNavigation(async () => {
        bot.entity.position = origin.offset(4, 0, 0);
        if (blocked) for (const y of [100, 101, 102]) wall.set("12," + y + ",10", "stone");
      }),
    });
    const result = await repositionTactically(bot, {
      goalMode: "reposition", markProgress: progress, isCancelled: () => false,
    });
    expect(result).toMatchObject({ ok: blocked, evidence: { ranged_lines: blocked ? 0 : 1 } });
    expect(progress).toHaveBeenCalledTimes(blocked ? 1 : 0);
  });

  it.each(["pursuing", "replaced", "distant", "isolated"])(
    "measures the same opponent after travel when %s",
    async (state) => {
      const origin = new Vec3(8.5, 100, 8.5);
      const changes = new Map<string, string>();
      const bot = platform(origin, 24, changes);
      const enemy = {
        id: 7,
        name: "zombie",
        type: "mob",
        isValid: true,
        height: 1.8,
        position: origin.offset(-2, 0, 0),
      };
      const store = new ObservationStore();
      const progress = vi.fn();
      const entities = { 7: enemy };
      let costs = new Map<number, number>();
      const navigation = simulatedNavigation(async () => {
        bot.entity.position = origin.offset(8, 0, 0);
        if (state === "pursuing") enemy.position = enemy.position.offset(8, 0, 0);
        if (state === "replaced") entities[7] = { ...enemy };
        if (state === "isolated") {
          for (const [x, z] of [
            [5, 8],
            [7, 8],
            [6, 7],
            [6, 9],
          ]) {
            for (const y of [100, 101]) changes.set(`${x},${y},${z}`, "stone");
          }
        }
        store.combat.recordSelfDamage({
          atMs: Date.now(),
          causeEntityId: 7,
          causeName: "zombie",
          directEntityId: 7,
          sourcePos: null,
        });
      });
      navigation.pathfinder.setMovements.mockImplementation((moves: { getNeighbors(node: Vec3): Array<Vec3 & { cost: number }> }) => {
        const cell = Object.assign(origin.floored(), { remainingBlocks: 0 });
        const steps = moves.getNeighbors(cell).filter((step) => step.z === cell.z);
        costs = new Map(steps.map((step) => [step.x - cell.x, step.cost]));
      });
      Object.assign(bot, navigation, { entities });
      const outcome = await repositionTactically(bot, {
        goalMode: "retreat",
        store,
        markProgress: progress,
        isCancelled: () => false,
      });
      expect(costs.get(-1)).toBeGreaterThan(costs.get(1)!);
      const improved = state === "distant" || state === "isolated";
      expect(outcome).toMatchObject({
        movedM: 8,
        ok: improved,
        evidence: { disengaged: state === "isolated", self_damage_observed: true },
      });
      expect(progress).toHaveBeenCalledTimes(improved ? 1 : 0);
    },
  );

  it("reaches a second exit in one real search when a gap separates the preferred landing", () => {
    const origin = new Vec3(4.5, 100, 4.5);
    const blocks = new Map<string, string>();
    const bot = platform(origin, 11, blocks);
    Object.assign(bot, { on: vi.fn() });
    pathfinderPkg.pathfinder(bot);
    const preferred = new Vec3(15, 100, 4);
    const alternative = new Vec3(7, 100, 9);
    const search = () => {
      const [base] = evaluateTacticalPositions(bot, origin, [], { goalMode: "retreat" });
      const goal = tacticalGoal(origin, [
        { ...base!, pos: preferred, score: 30 },
        { ...base!, pos: alternative, score: 15 },
        // Crossing a weak option en route to another one is not a reason to stop.
        { ...base!, pos: origin.floored().offset(3, 0, 0), score: 2 },
      ]);
      const moves = buildDoorAwareMovements(bot, "normal", {}, goal) as Movements;
      const steps = bot.pathfinder.getPathFromTo(moves, origin, goal!, { optimizePath: false });
      const result = Array.from(steps).at(-1)!.result;
      expect(result.status).toBe("success");
      const end = result.path.at(-1)!;
      return new Vec3(end.x, end.y, end.z);
    };
    for (let x = 14; x <= 16; x++) blocks.set(`${x},99,4`, "stone");
    expect(search().distanceTo(alternative)).toBeLessThanOrEqual(1);
    for (let x = 11; x <= 13; x++) blocks.set(`${x},99,4`, "stone");
    expect(search().distanceTo(preferred)).toBeLessThanOrEqual(1);
  });

  it("treats stopping in a one-block passage as a choice, not an obstruction", () => {
    const origin = new Vec3(0.5, 100, 0.5);
    const floor = new Map<string, string>();
    for (let x = 0; x <= 9; x++) floor.set(x + ",99,0", "stone");
    const bot = createVoxelArenaBot({ startPos: origin, floorY: 80, overrides: floor });
    Object.assign(bot, { on: vi.fn() });
    pathfinderPkg.pathfinder(bot);
    const [base] = evaluateTacticalPositions(platform(origin, 8), origin, [], { goalMode: "retreat" });
    const goal = tacticalGoal(origin, [
      { ...base!, needsStepUp: false, pos: new Vec3(8, 100, 0), score: 30 },
      { ...base!, needsStepUp: false, pos: new Vec3(3, 100, 0), score: 3 },
    ])!;
    function walk() {
      const moves = buildDoorAwareMovements(bot, "normal", {}, goal) as Movements;
      const steps = bot.pathfinder.getPathFromTo(moves, origin, goal, { optimizePath: false });
      const result = Array.from(steps).at(-1)!.result;
      expect(result.status).toBe("success");
      return result.path.map((p) => p.x);
    }
    expect(walk()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    floor.delete("5,99,0");
    expect(walk()).toEqual([1, 2, 3]);
  });

  it("offers a short exit even without six blocks of runway", () => {
    const origin = new Vec3(1.5, 100, 2.5);
    const [target] = evaluateTacticalPositions(
      platform(origin, 5),
      origin,
      [{ pos: origin.offset(-1, 0, 0) }],
      { goalMode: "retreat" },
    );
    expect(target?.pos.x).toBeGreaterThan(origin.x);
  });
});

describe("a high perch", () => {
  function perch() {
    const target = {
      id: 2,
      name: "zombie",
      type: "mob",
      isValid: true,
      height: 1.8,
      position: new Vec3(2.5, 100, 0.5),
    };
    const bot = createVoxelArenaBot({
      startPos: new Vec3(0.5, 104, 0.5),
      overrides: new Map([["0,103,0", "stone"]]),
      entities: { 2: target },
    });
    const route = vi.fn(async () => {});
    const controls = vi.fn();
    const attack = vi.fn();
    Object.assign(bot, {
      attack,
      setControlState: controls,
      ...simulatedNavigation(route),
    });
    return { bot, target, route, controls, attack };
  }

  it("hands an unsafe pursuit back before approaching the lip", async () => {
    const { bot, target, route, controls, attack } = perch();
    const outcome = await meleeHostileBurst(bot, {
      target: captureEntityTarget(bot, bot.entities[target.id]!),
      mobName: target.name,
      isCancelled: () => route.mock.calls.length > 0,
    });
    expect(route).not.toHaveBeenCalled();
    expect(controls).not.toHaveBeenCalledWith("forward", true);
    expect(attack).not.toHaveBeenCalled();
    expect(outcome.unsafe_drop).toBe(true);
  });

  it.each(["stationary", "airborne", "landed"])(
    "requires contact at a lower step (%s)",
    async (state) => {
      const { bot, route } = perch();
      const at = new Vec3(1.5, 102, 0.5);
      const blockAt = bot.blockAt;
      bot.blockAt = (pos) =>
        pos.floored().equals(at.floored().offset(0, -1, 0))
          ? blockAt(new Vec3(0, 103, 0))
          : blockAt(pos);
      route.mockImplementation(async () => {
        if (state !== "stationary") bot.entity.position = at;
        bot.entity.onGround = state === "landed";
      });
      const markProgress = vi.fn();
      const descended = await safeDescend(bot, { targetY: 100, markProgress, isCancelled: () => false });
      expect(route).toHaveBeenCalledTimes(1);
      expect(descended).toBe(state === "landed");
      expect(markProgress).toHaveBeenCalledTimes(state === "landed" ? 1 : 0);
    },
  );

  it("does not deliberately start a damaging fall after a route fails", async () => {
    const { bot, route, controls } = perch();
    const descended = await safeDescend(bot, {
      targetY: 100,
      isCancelled: () => route.mock.calls.length > 0,
    });
    expect(route).not.toHaveBeenCalled();
    expect(controls).not.toHaveBeenCalledWith("forward", true);
    expect(descended).toBe(false);
  });
});

describe("observed blast exposure", () => {
  it.each([
    { name: "idle", lit: false, barrier: false, attacks: 1 },
    { name: "shielded by a wall", lit: true, barrier: true, attacks: 1 },
    { name: "exposed", lit: true, barrier: false, attacks: 0 },
  ])("checks melee decisions when the fuse is $name", async ({ lit, barrier, attacks }) => {
    const startPos = new Vec3(0.5, 100, 0.5);
    const source = {
      id: 2,
      name: "creeper",
      type: "mob",
      isValid: true,
      height: 1.7,
      position: startPos.offset(2.5, 0, 0),
    };
    const target = barrier
      ? { ...source, id: 3, name: "zombie", position: startPos.offset(0, 0, 2.5) }
      : source;
    const overrides = new Map<string, string>();
    if (barrier) {
      for (let y = 100; y <= 102; y++) overrides.set(`1,${y},0`, "stone");
    }
    const bot = createVoxelArenaBot({
      startPos,
      overrides,
      entities: { 2: source, [target.id]: target },
    });
    const store = new ObservationStore();
    store.combat.updateEntityCombatMeta(2, { creeperSwellDir: lit ? 1 : -1 }, Date.now());
    const attack = vi.fn();
    const goals: unknown[] = [];
    Object.assign(bot, {
      attack,
      setControlState: vi.fn(),
      pathfinder: {
        setGoal: (goal: unknown) => {
          if (goal) goals.push(goal);
        },
        setMovements: vi.fn(),
      },
      inventory: { ...bot.inventory, items: () => [] },
    });
    vi.useFakeTimers();
    try {
      let cancelled = false;
      const burst = meleeHostileBurst(bot, {
        target: captureEntityTarget(bot, bot.entities[target.id]!, store),
        mobName: target.name,
        store,
        isCancelled: () => cancelled,
      });
      await vi.advanceTimersByTimeAsync(275);
      cancelled = true;
      await vi.advanceTimersByTimeAsync(500);
      await burst;
      expect(attack).toHaveBeenCalledTimes(attacks);
      if (attacks) expect(attack).toHaveBeenCalledWith(target);
      expect(goals).toHaveLength(barrier ? 0 : 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("3D Tactical Combat, Terrain EQS, Shield-Weave & Menu Hardening (ADR 0027)", () => {
  it("provides accurate 1.21.4 combat profiles for phantom, aerial mobs, and axe-wielders", () => {
    const phantom = getMobCombatProfile("phantom");
    expect(phantom.preferRanged).toBe(true);
    expect(phantom.shieldAgainstAttacks).toBe(true);
    expect(phantom.meleeShieldRecommended).toBe(true);
    expect(phantom.isAerial).toBe(true);
    expect(isAerialHostile("phantom")).toBe(true);
    expect(isAerialHostile("zombie")).toBe(false);

    const vindicator = getMobCombatProfile("vindicator");
    expect(vindicator.axeBreaksShield).toBe(true);
    expect(vindicator.meleeShieldRecommended).toBe(false);

    const axeZombie = getMobCombatProfile("zombie", true);
    expect(axeZombie.axeBreaksShield).toBe(true);
    expect(axeZombie.meleeShieldRecommended).toBe(false);
  });

  it("accurately diagnoses a 1-wide Blood Moon stone crevice vs open high ground and nearby physical doorway", () => {
    const overrides = new Map<string, string>();
    // Reconstruct the exact (-583,165,-1967)-style 1-wide stone pocket at (0,97,0) beneath floorY=100
    // with stone overhang at y=99 directly above head and open ground at y=100!
    overrides.set("0,97,0", "air");
    overrides.set("0,98,0", "air");
    overrides.set("0,99,0", "stone"); // Low overhang ceiling right at dy=+2
    // Place a physical wooden door with roof 6 blocks away on the high ground.
    overrides.set("6,100,0", "acacia_door");
    overrides.set("6,101,0", "acacia_door");
    overrides.set("7,102,0", "acacia_planks");
    overrides.set("7,103,0", "acacia_planks");

    const bot = createVoxelArenaBot({
      startPos: new Vec3(0, 97, 0),
      floorY: 100,
      overrides,
    });

    const hostiles = [
      {
        pos: new Vec3(3, 102, 0),
        distance: 5.8,
        is_ranged: true,
        has_los: false,
        is_neutral: false,
        is_provoked: false,
      },
    ];
    const footing = assessCurrentFooting(bot, bot.entity.position, hostiles, [
      {
        ref: null,
        target: "acacia_door",
        kind: "block",
        category: "door",
        distance_m: 6.7,
        pos: { x: 6, y: 100, z: 0 },
        open: true,
      },
    ]);

    expect(footing.walkableExits8Dir).toBe(0);
    expect(footing.isPitOrPocket).toBe(true);
    expect(footing.overhead).toBe("low_overhang");
    expect(footing.elevationVsThreats).toBe("low_ground");
    expect(footing.nearestOpenHighGround).not.toBeNull();
    expect(footing.nearestOpenHighGround!.dy).toBeGreaterThanOrEqual(2);
    expect(footing.nearestPhysicalDoorway).not.toBeNull();
    expect(footing.nearestPhysicalDoorway!.pos.x).toBe(6);
  });

  it("scores 3D tactical positions to favor pillar cover against skeletons and avoid ravine drops", () => {
    const overrides = new Map<string, string>();
    // Carve a 6-block sheer ravine on the East side (x = 4..8, y = 94..99 -> air).
    for (let x = 4; x <= 8; x++) {
      for (let z = -10; z <= 10; z++) {
        for (let y = 94; y <= 99; y++) {
          overrides.set(`${x},${y},${z}`, "air");
        }
      }
    }
    // Place a solid 2-high stone cover pillar at (-4, 100..102, 0) between bot (0,100,0) and skeleton at (-10,100,0).
    for (let y = 100; y <= 102; y++) {
      overrides.set(`-4,${y},0`, "stone");
    }

    const bot = createVoxelArenaBot({
      startPos: new Vec3(0, 100, 0),
      floorY: 100,
      overrides,
    });

    // Check LOS helper directly: behind pillar at (-2,100,0) -> (-10,100,0) is blocked!
    expect(hasLineOfSightBetween(bot, new Vec3(-2.5, 101.62, 0.5), new Vec3(-10, 101.35, 0))).toBe(false);
    expect(hasLineOfSightBetween(bot, new Vec3(0.5, 101.62, 3.5), new Vec3(-10, 101.35, 0))).toBe(true);

    const candidates = evaluateTacticalPositions(
      bot,
      new Vec3(0, 100, 0),
      [{ pos: new Vec3(-10, 100, 0), name: "skeleton", is_ranged: true, has_los: true }],
      { goalMode: "cover", desiredDistance: 8, maxDropDown: 2 },
    );
    expect(candidates.length).toBeGreaterThan(0);
    // Top tactical choice must never stand inside the sheer ravine (x in 4..8, y < 98).
    for (const c of candidates.slice(0, 3)) {
      expect(c.pos.y).toBeGreaterThanOrEqual(98);
      expect(c.walkableExits).toBeGreaterThanOrEqual(3);
    }
    expect(candidates.some((c) => c.breaksRangedLos)).toBe(true);
  });

  it("enforces anti-pit and anti-lava invariants in 20Hz local combat kiting EQS", () => {
    const overrides = new Map<string, string>();
    // Put a 2-block-deep 1x1 stone trap pit right behind the bot at (-1, 98, 0) and lava at (0, 99, 1).
    overrides.set("-1,99,0", "air");
    overrides.set("-1,98,0", "air");
    overrides.set("0,99,1", "lava");
    // Put an elevated +1 step at (0, 100, -1) (high ground!).
    overrides.set("0,100,-1", "stone");

    const bot = createVoxelArenaBot({
      startPos: new Vec3(0.5, 100, 0.5),
      floorY: 100,
      overrides,
    });

    const step = evaluateLocalCombatStep(bot, bot.entity.position, {
      melee: { target: { position: new Vec3(2.0, 100, 0.5) }, reach: 2.95, heightRatio: 0.65 },
      allThreats: [{ pos: new Vec3(2.0, 100, 0.5), name: "zombie" }],
      mode: "kite",
      preferHighGround: true,
    });

    // Must NEVER step into the 2-block trap pit (-1,98,0) or lava (0,100,1)!
    expect(step.cell.equals(new Vec3(-1, 98, 0))).toBe(false);
    expect(step.cell.equals(new Vec3(0, 100, 1))).toBe(false);
    // Should step toward safe high ground or open kite arc (not trapped in a pit).
    expect(step.walkableExits).toBeGreaterThanOrEqual(4);
  });

  it("steps out of a blocked melee line instead of holding the ideal attack distance", () => {
    for (const [dx, dz] of [
      [1, 0],
      [0, -1],
      [-1, 0],
      [0, 1],
    ] as const) {
      const startPos = new Vec3(0.5, 100, 0.5);
      const bot = createVoxelArenaBot({ startPos });
      const target = startPos.offset(2.85 * dx, 0, 2.85 * dz);
      const ally = startPos.offset(1.24 * dx, 0, 1.24 * dz);
      const step = evaluateLocalCombatStep(bot, startPos, {
        melee: { target: { position: target }, reach: 2.95, heightRatio: 0.65 },
        allyPositions: [ally],
        allThreats: [{ pos: target, name: "zombie" }],
        mode: "kite",
      });
      expect(step.stayInPlace).toBe(false);
      expect(step.cell.x * dz - step.cell.z * dx).not.toBe(0);
    }
  });

  it("triggers S0 millisecond shield brace for an imminent diving phantom", () => {
    const bot = createVoxelArenaBot({
      startPos: new Vec3(0, 100, 0),
      offhand: { name: "shield", count: 1 },
      entities: {
        "404": {
          id: 404,
          name: "phantom",
          isValid: true,
          position: new Vec3(0, 103.6, 2.2),
          velocity: new Vec3(0, -0.45, -0.42), // Diving straight toward bot hitbox!
        },
      },
    });
    const store = new ObservationStore();
    const brace = projectImminentImpactBraceInput(bot, store, Date.now());
    expect(brace.triggered).toBe(true);
    expect(brace.reason).toBe("phantom_dive");
    expect(brace.holdMs).toBeGreaterThanOrEqual(340);
  });

  it("hides combat wave/nod & redundant equip:bow, prioritizes urgent combat eating below food 18, and surfaces tactical_footing facts", () => {
    const overrides = new Map<string, string>();
    // Pit at (0,98,0)
    overrides.set("0,98,0", "air");
    overrides.set("0,99,0", "air");
    overrides.set("0,100,0", "stone");

    const bot = createVoxelArenaBot({
      startPos: new Vec3(0, 98, 0),
      floorY: 100,
      overrides,
      health: 14.4,
      food: 16,
      saturation: 0,
      offhand: { name: "shield", count: 1 },
      inventory: [
        { name: "iron_sword", count: 1 },
        { name: "bow", count: 1 },
        { name: "arrow", count: 11 },
        { name: "cooked_mutton", count: 12 },
      ],
      entities: {
        "501": {
          id: 501,
          name: "zombie",
          type: "mob",
          isValid: true,
          height: 1.95,
          position: new Vec3(3.0, 100, 0),
          velocity: new Vec3(0, 0, 0),
        },
      },
      players: {
        Eric: {
          username: "Eric",
          entity: {
            id: 2,
            position: new Vec3(4, 100, 2),
            yaw: 0,
            pitch: 0,
          },
        },
      },
    });
    const store = new ObservationStore();
    const snapshot = readWorldSnapshot({
      sequence: 1,
      bot,
      serverLabel: "test-arena",
      store,
    });
    expect(snapshot.connected).toBe(true);
    if (!snapshot.connected) return;

    let builtMenu: ReturnType<typeof buildDecisionMenu> | null = null;
    const frame = projectPerceptionFrame({
      snapshot,
      controlRevision: 1,
      blueprintProgress: null,
      activeExecution: null,
      redactor: new SecretRedactor(),
      onMenu: (m) => {
        builtMenu = m;
      },
    });

    if (!frame.options) throw new Error("Expected exposed combat options");
    const ids = frame.options.map((o) => o.id);
    // Zero mid-combat wave/nod or redundant equip:bow noise!
    expect(ids).not.toContain("wave");
    expect(ids).not.toContain("nod");
    expect(ids).not.toContain("equip:bow");
    // Neutral factual combat eat option (no URGENT shouting, clear physiological facts + hysteresis preemption).
    const eatOpt = frame.options.find((o) => o.id === "eat:cooked_mutton");
    expect(eatOpt).toBeDefined();
    expect(eatOpt!.label).not.toContain("URGENT:");
    expect(eatOpt!.label).toContain("food regen needs 18");
    expect(eatOpt!.preempt_hysteresis).toBe(true);
    // Reposition & retreat accurately reflect pit/overhang terrain context without shouting!
    const repositionOpt = frame.options.find((o) => o.id === "reposition");
    expect(repositionOpt).toBeDefined();
    expect(repositionOpt!.label).toContain("pit/pocket");
    expect(repositionOpt!.label).not.toContain("URGENT:");
    const retreatOpt = frame.options.find((o) => o.id === "retreat");
    expect(retreatOpt).toBeDefined();
    expect(retreatOpt!.label).not.toContain("URGENT:");
    expect(builtMenu).not.toBeNull();
    // Factual tactical_footing surfaced cleanly in perception state!
    const tf = (frame.state as Record<string, unknown>).tactical_footing as Record<string, unknown>;
    expect(tf).toBeDefined();
    expect(tf.pit_or_pocket).toBe(true);
    expect(frame.state).toHaveProperty("self.food_regen.minimum_food", 18);
  });

  it("never triggers S0 shield brace on the bot's own freshly-fired outgoing bow arrows", () => {
    // Upward shot at overhead phantom from bot eye height
    const upwardSelf = predictProjectileImpact({
      projectileName: "arrow",
      pos: { x: 0, y: 101.55, z: 0 },
      vel: { x: 0.3, y: 2.6, z: -0.4 },
      targetPos: { x: 0, y: 100, z: 0 },
      targetHeight: 1.8,
    });
    expect(upwardSelf.willHit).toBe(false);

    // Downward shot fired outward from eye height toward an enemy below
    const downwardSelf = predictProjectileImpact({
      projectileName: "arrow",
      pos: { x: 0.2, y: 101.55, z: 0 },
      vel: { x: 2.5, y: -0.45, z: 0 },
      targetPos: { x: 0, y: 100, z: 0 },
      targetHeight: 1.8,
    });
    expect(downwardSelf.willHit).toBe(false);

    // Real inbound enemy arrow heading straight toward bot chest MUST still trigger!
    const enemyArrow = predictProjectileImpact({
      projectileName: "arrow",
      pos: { x: 8, y: 101.2, z: 0 },
      vel: { x: -2.0, y: 0.05, z: 0 },
      targetPos: { x: 0, y: 100, z: 0 },
      targetHeight: 1.8,
    });
    expect(enemyArrow.willHit).toBe(true);
    expect(enemyArrow.etaMs).toBeLessThanOrEqual(250);
  });

  it("detects unguarded chasm drop edges within 2 steps on a narrow 4-wide elevated ridge", () => {
    const overrides = new Map<string, string>();
    // 4-wide stone bridge at y=106 (standing y=107), z = -1..+2; open 7-block chasm on z=-2 and z=+3!
    for (let x = -6; x <= 6; x++) {
      for (let z = -6; z <= 6; z++) {
        // Carve floor down to y=99 outside z=-1..2
        if (z < -1 || z > 2) {
          for (let y = 100; y <= 107; y++) overrides.set(`${x},${y},${z}`, "air");
        } else {
          overrides.set(`${x},106,${z}`, "stone");
        }
      }
    }
    const bot = createVoxelArenaBot({
      startPos: new Vec3(0, 107, 0),
      floorY: 100,
      overrides,
    });
    // Standing at z=0 on z=-1..2 bridge: North drop is 2 steps away (z=-2), South drop is 3 steps away -> >= 1 drop edge!
    expect(countAdjacentDropEdges(bot, new Vec3(0, 107, 0))).toBeGreaterThanOrEqual(1);
    // Standing at z=0 with a solid stone parapet wall on z=-1 shields North drop -> 0 drop edges!
    overrides.set("0,107,-1", "stone_bricks");
    expect(countAdjacentDropEdges(bot, new Vec3(0, 107, 0))).toBe(0);
  });

  it("distinguishes sealed shelter walls/closed doors from open doorways and outdoor pillar corners purely by 3D voxel connectivity (ADR 0028)", () => {
    const overrides = new Map<string, string>();
    const blockProperties = new Map<string, Record<string, unknown>>();
    // Build a 7x7 enclosed room (x=-3..3, z=-3..3, walls at perimeter y=100..103, roof at y=104)
    // with a closed oak_door at (3,100,0)/(3,101,0) and glass window at (3,101,1).
    for (let x = -3; x <= 3; x++) {
      for (let z = -3; z <= 3; z++) {
        overrides.set(`${x},104,${z}`, "oak_planks");
        if (Math.abs(x) === 3 || Math.abs(z) === 3) {
          for (let y = 100; y <= 103; y++) {
            overrides.set(`${x},${y},${z}`, "stone_bricks");
          }
        }
      }
    }
    overrides.set("3,100,0", "oak_door");
    overrides.set("3,101,0", "oak_door");
    blockProperties.set("3,100,0", { open: false, half: "lower" });
    blockProperties.set("3,101,0", { open: false, half: "upper" });
    overrides.set("3,101,1", "glass");

    const ericEntity = { id: 50, username: "Eric", type: "player", position: new Vec3(1, 100, 0) };
    const outsideZombie = { id: 88, name: "zombie", type: "mob", position: new Vec3(5, 100, 0), height: 1.95 };
    const outsideCreeper = { id: 89, name: "creeper", type: "mob", position: new Vec3(4.5, 100, 1), height: 1.7 };
    const bot = createVoxelArenaBot({
      startPos: new Vec3(0, 100, 0),
      floorY: 100,
      overrides,
      blockProperties,
      offhand: { name: "shield", count: 1 },
      entities: { "50": ericEntity, "88": outsideZombie, "89": outsideCreeper },
      players: { Eric: { username: "Eric", entity: ericEntity } },
    });
    const store = new ObservationStore();
    store.combat.updateEntityCombatMeta(89, { creeperSwellDir: 1 }, Date.now());

    // 1. With closed door: mobs 4.5-5m outside MUST be blocked_by_barrier, ZERO false targeting_player,
    //    ZERO active danger alarm, ZERO dead melee/shoot:* options, and ZERO S0 creeper shield brace!
    expect(hasOpenPathWithoutBarrier(bot, new Vec3(0, 100, 0), new Vec3(5, 100, 0), 14)).toBe(false);
    const closedSnap = readWorldSnapshot({
      sequence: 1,
      bot,
      serverLabel: "shelter-test",
      store,
      includeTacticalFooting: true,
    });
    expect(closedSnap.connected).toBe(true);
    if (!closedSnap.connected) return;
    const zClosed = closedSnap.hostiles.find((h) => h.id === 88)!;
    expect(zClosed.access).toBe("blocked_by_barrier");
    expect(zClosed.targeting_player).toBeNull();
    const closedDanger = evaluateActiveDanger(closedSnap);
    expect(closedDanger.hasDanger).toBe(false);
    expect(closedDanger.immediateThreats).toHaveLength(0);
    expect(closedDanger.occludedThreats.length).toBeGreaterThanOrEqual(2);
    expect(projectImminentImpactBraceInput(bot, store).triggered).toBe(false);

    const closedFrame = projectPerceptionFrame({
      snapshot: closedSnap,
      controlRevision: 1,
      blueprintProgress: null,
      activeExecution: null,
      redactor: new SecretRedactor(),
    });
    expect(closedFrame.summary_text).toContain("behind_barrier:");
    expect(closedFrame.summary_text).toContain("no exposed hostiles");
    if (!closedFrame.options) throw new Error("Expected a shelter menu");
    expect(closedFrame.options.some((o) => o.id === "melee:88")).toBe(false);
    expect(closedFrame.options.some((o) => o.id === "shoot:88")).toBe(false);
    expect(closedFrame.options.some((o) => o.id === "reposition")).toBe(false);
    expect(closedFrame.options.some((o) => o.id === "retreat")).toBe(false);

    // Brain view (`observe`) exposes full footing, sky_light, depth_band, nearby_doors, and threat access/pos!
    const brainFrame = projectBrainView(
      {
        snapshot: closedSnap,
        controlRevision: 1,
        assignment: {
          directive_revision: 1,
          intent: "Stay indoors and sort chests",
          created_at_ms: closedSnap.nowMs,
          rules: [],
          params: {},
          expires_at_ms: closedSnap.nowMs + 42_000,
        },
        blueprintProgress: null,
        activeExecution: null,
        redactor: new SecretRedactor(),
      },
      null,
    );
    const brainState = brainFrame.state as Record<string, unknown>;
    expect(brainState.tactical_footing).toBeDefined();
    expect((brainState.tactical_footing as Record<string, unknown>).overhead).toBe("high_cover");
    expect(brainState.depth_band).toBeDefined();
    expect(brainState).toHaveProperty("sky_light");
    expect(brainState.directive_ttl_remaining_s).toBe(42);
    const brainThreats = brainState.threats as Array<Record<string, unknown>>;
    expect(brainThreats[0]!.access).toBe("blocked_by_barrier");
    expect(brainThreats[0]!.pos).toBeDefined();

    // 2. Open the oak door -> immediately flips to open_path/direct_los even from the back corner
    //    (13+ Manhattan steps around the doorway) and exposes melee:88!
    blockProperties.set("3,100,0", { open: true, half: "lower" });
    blockProperties.set("3,101,0", { open: true, half: "upper" });
    expect(hasOpenPathWithoutBarrier(bot, new Vec3(0, 100, 0), new Vec3(5, 100, 0), 18)).toBe(true);
    expect(hasOpenPathWithoutBarrier(bot, new Vec3(-2, 100, -2), new Vec3(5, 100, 3), 18)).toBe(true);
    const openSnap = readWorldSnapshot({
      sequence: 2,
      bot,
      serverLabel: "shelter-test",
      store,
    });
    expect(openSnap.connected).toBe(true);
    if (!openSnap.connected) return;
    const zOpen = openSnap.hostiles.find((h) => h.id === 88)!;
    expect(zOpen.access).not.toBe("blocked_by_barrier");
    expect(evaluateActiveDanger(openSnap).hasDanger).toBe(true);

    // 3. Outdoor 1x1 stone pillar corner ambush (has_los=false, open walkable path around pillar -> open_path!).
    const pillarOverrides = new Map<string, string>();
    for (let y = 100; y <= 103; y++) pillarOverrides.set(`2,${y},0`, "stone");
    const pillarBot = createVoxelArenaBot({
      startPos: new Vec3(0, 100, 0),
      floorY: 100,
      overrides: pillarOverrides,
      entities: {
        "77": { id: 77, name: "zombie", type: "mob", position: new Vec3(4, 100, 0), height: 1.95 },
      },
    });
    const pillarSnap = readWorldSnapshot({
      sequence: 1,
      bot: pillarBot,
      serverLabel: "pillar-test",
      store: new ObservationStore(),
    });
    expect(pillarSnap.connected).toBe(true);
    if (!pillarSnap.connected) return;
    const zPillar = pillarSnap.hostiles.find((h) => h.id === 77)!;
    expect(zPillar.has_los).toBe(false);
    expect(zPillar.access).toBe("open_path");
    expect(evaluateActiveDanger(pillarSnap).hasDanger).toBe(true);
  });
});

it("prefers a clear impact lane and never mistakes an empty survey for a missing one", () => {
  const target = new Vec3(2, 64, 0);
  const from = target.offset(-3, 0, 0);
  const beyond = target.offset(1.5, 0, 0);
  expect(knockbackRisk(from, target, beyond)).toBeGreaterThan(0);
  expect(knockbackRisk(target.offset(0, 0, 3), target, beyond)).toBe(0);
  expect(knockbackRisk(from, target, beyond.offset(0, 4, 0))).toBe(0);
  expect(knockbackRisk(from, target, from.offset(-1, 0, 0))).toBe(0);
  const bot = createFakeBot();
  bot.findBlocks = () => {
    throw new Error("repeated spatial scan");
  };
  expect(assessCurrentFooting(bot, bot.entity.position, [], []).nearestPhysicalDoorway).toBeNull();
});
