import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";

import { getMobCombatProfile, isAerialHostile, predictProjectileImpact } from "../src/knowledge/combat.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import {
  assessCurrentFooting,
  countAdjacentDropEdges,
  evaluateLocalCombatStep,
  evaluateTacticalPositions,
  hasLineOfSightBetween,
} from "../src/observation/read/tactical_terrain.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { projectPerceptionFrame } from "../src/projection/perception_frame.js";
import { projectImminentImpactBraceInput } from "../src/projection/reflex.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { createFakeBot } from "./fixtures/world.js";

function createVoxelArenaBot(options: {
  startPos: Vec3;
  floorY?: number;
  overrides?: Map<string, string>;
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
    return {
      name,
      type: def?.id ?? (isEmpty ? 0 : 1),
      position: new Vec3(x, y, z),
      boundingBox: isEmpty ? "empty" : "block",
      shapes: isEmpty ? [] : [[0, 0, 0, 1, 1, 1]],
      skyLight: openSky ? 15 : 0,
      light: openSky ? 15 : 0,
      getProperties: () => ({}),
    };
  };

  return bot;
}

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
      primaryTargetPos: new Vec3(2.0, 100, 0.5),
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

    const ids = frame.options.map((o) => o.id);
    // Zero mid-combat wave/nod or redundant equip:bow noise!
    expect(ids).not.toContain("wave");
    expect(ids).not.toContain("nod");
    expect(ids).not.toContain("equip:bow");
    // Combat eat option is urgently promoted because HP=14.4 & food=16 (<18 regen halted)!
    const eatOpt = frame.options.find((o) => o.id === "eat:cooked_mutton");
    expect(eatOpt).toBeDefined();
    expect(eatOpt!.label).toContain("URGENT:");
    expect(eatOpt!.label).toContain("regen stopped <18");
    // Evade option accurately reflects pit/overhang terrain context!
    const evadeOpt = frame.options.find((o) => o.id === "evade");
    expect(evadeOpt).toBeDefined();
    expect(evadeOpt!.label).toContain("pit/pocket");
    expect(builtMenu).not.toBeNull();
    // Zero off-task compass explore:* clutter during active immediate combat pressure!
    expect(ids.some((id) => id.startsWith("explore:"))).toBe(false);
    // Factual tactical_footing surfaced cleanly in perception state!
    const tf = (frame.state as Record<string, unknown>).tactical_footing as Record<string, unknown>;
    expect(tf).toBeDefined();
    expect(tf.pit_or_pocket).toBe(true);
    expect(tf.regen_active).toBe(false);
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
});
