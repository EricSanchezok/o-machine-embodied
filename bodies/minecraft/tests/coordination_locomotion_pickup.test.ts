import { simulatedNavigation } from "./fixtures/navigation.js";
import { pickupEvents } from "./fixtures/pickups.js";
import { describe, expect, it, vi } from "vitest";
import minecraftData from "minecraft-data";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

const MC_DATA = minecraftData("1.21.4");

import { BodyArbiter } from "../src/action/arbiter.js";
import { AttentionController } from "../src/action/attention.js";
import { moveContinuously } from "../src/action/skills/mobility/locomotion.js";
import { advancePathCarrot } from "../src/action/skills/mobility/path_planner.js";
import { buildDoorAwareMovements, collectNearbyDrops } from "../src/action/skills/primitives/navigation.js";
import { MINECRAFT_CEREBELLUM_GUIDANCE } from "../src/interface/cerebellum_guidance.js";
import { buildHandshake } from "../src/interface/handshake.js";
import { OptionHistory } from "../src/policy/cerebellum/option_history.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import type { ProjectedWorldView } from "../src/projection/menu/context.js";

function makeFlatMockBot(pos = new Vec3(0.5, 64, 0.5)) {
  const controlStates: Record<string, boolean> = {};
  const setControlState = vi.fn((name: string, state: boolean) => {
    controlStates[name] = state;
  });
  const entity = {
    position: pos.clone(),
    yaw: 0,
    pitch: 0,
    onGround: true,
    isInWater: false,
    velocity: new Vec3(0, 0, 0),
  };
  const blocks = new Map<string, { name: string; boundingBox: string }>();
  const key = (x: number, y: number, z: number) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
  const navigation = simulatedNavigation();
  const bot = {
    username: "TestBot",
    version: "1.21.4",
    registry: MC_DATA,
    entity,
    food: 20,
    health: 20,
    entities: {} as Record<number, { id: number; name: string; isValid: boolean; position: Vec3; velocity?: Vec3 }>,
    players: {},
    game: { dimension: "minecraft:overworld" },
    controlState: controlStates,
    setControlState,
    clearControlStates: vi.fn(() => {
      for (const k of Object.keys(controlStates)) controlStates[k] = false;
    }),
    stopDigging: vi.fn(),
    deactivateItem: vi.fn(),
    look: vi.fn(async (yaw: number, pitch: number) => {
      entity.yaw = yaw;
      entity.pitch = pitch;
    }),
    blockAt: vi.fn((p: Vec3) => {
      const override = blocks.get(key(p.x, p.y, p.z));
      if (override) return { position: p.floored(), ...override };
      if (Math.floor(p.y) < 64) {
        return { position: p.floored(), name: "grass_block", boundingBox: "block" };
      }
      return { position: p.floored(), name: "air", boundingBox: "empty" };
    }),
    ...navigation,
    pathfinder: Object.assign(navigation.pathfinder, {
      *getPathFromTo() {
        yield { result: { status: "noPath", path: [] } };
      },
    }),
    __setBlock: (x: number, y: number, z: number, name: string, boundingBox = name === "air" ? "empty" : "block") => {
      blocks.set(key(x, y, z), { name, boundingBox });
    },
  };
  return bot as unknown as Bot & {
    controlState: Record<string, boolean>;
    setControlState: ReturnType<typeof vi.fn>;
    clearControlStates: ReturnType<typeof vi.fn>;
    __setBlock: (x: number, y: number, z: number, name: string, boundingBox?: string) => void;
  };
}

function makeMinimalView(overrides: Partial<ProjectedWorldView> = {}): ProjectedWorldView {
  return {
    connected: true,
    sequence: 1,
    nowMs: 10_000,
    worldEpoch: 1,
    connectionEpoch: 1,
    serverLabel: "test",
    position: new Vec3(10.2, 64, 10.3),
    feetCell: new Vec3(10, 64, 10),
    health: 20,
    absorption: 0,
    food: 20,
    saturation: 5,
    xpLevel: 0,
    xpProgress: 0,
    oxygen: 20,
    isSubmerged: false,
    onFire: false,
    freezing: false,
    usingItem: false,
    activeEffects: [],
    hasFireResistance: false,
    hasNegativeEffect: false,
    shieldCooldownMs: 0,
    breathing: { feetInWater: false, headInWater: false },
    velocity: new Vec3(0, 0, 0),
    controls: { walk: false, sprint: false, sneak: false, jumping: false, grounded: true },
    steadyViewMs: 0,
    viewAngles: { yaw: 0, pitch: 0 },
    heldItem: null,
    offhandItem: null,
    hasShieldInInventory: false,
    hasTotemInInventory: false,
    hasWaterBucket: false,
    waterNearby: false,
    armorDetail: [],
    inventoryCounts: {},
    inventory: [],
    stacks: [],
    freeSlots: 36,
    placeable: [],
    bestSafeFood: null,
    hazards: [],
    hostiles: [],
    incomingProjectiles: [],
    companionUnderAttack: null,
    players: [],
    drops: [],
    interactables: [],
    harvestableBlocks: [],
    harvestableResources: [],
    matureCrops: [],
    airSpaces: [],
    containers: [],
    landmarks: [],
    portalLinks: [],
    nearbyPortals: [],
    craftableRecipes: [],
    craftableNow: [],
    smeltableNow: [],
    nearbyCraftingTable: false,
    hasFurnaceAndFuel: false,
    activeFurnaces: [],
    activeBrewingStands: [],
    window: null,
    openWindowTitle: "",
    timeOfDay: 6000,
    timePhase: "day",
    isNightOrDusk: false,
    weather: "clear",
    dimension: "overworld",
    lightLevel: 15,
    depthBand: "surface",
    facing: "north",
    biome: "plains",
    terrain: {},
    compassBlocks: {},
    headings: {},
    hud: {},
    events: [],
    recentKeywords: [],
    recentStimuli: [],
    worldLabels: [],
    mountedVehicle: null,
    mobility: undefined,
    lastDeath: null,
    blueprintProgress: null,
    skyMood: "clear_day",
    vantage: "open_ground",
    ...overrides,
  } as unknown as ProjectedWorldView;
}

describe("BodyArbiter FIFO queue and control.revision isolation", () => {
  it("runs 4 concurrent same-turn Brain actions in strict FIFO order without bumping control.revision", async () => {
    const bot = makeFlatMockBot();
    const arbiter = new BodyArbiter();
    const revBefore = arbiter.control.revision;
    const order: string[] = [];

    const results = await Promise.all(
      [1, 2, 3, 4].map((idx) =>
        arbiter.runBrainAction(bot, `equip:${idx}`, async () => {
          order.push(`start:${idx}`);
          await new Promise((r) => setTimeout(r, 15));
          order.push(`end:${idx}`);
          return idx;
        }),
      ),
    );

    expect(results).toEqual([1, 2, 3, 4]);
    expect(order).toEqual([
      "start:1",
      "end:1",
      "start:2",
      "end:2",
      "start:3",
      "end:3",
      "start:4",
      "end:4",
    ]);
    expect(arbiter.control.revision).toBe(revBefore);
  });

  it("cancels a queued middle Brain call cleanly without disrupting active or trailing FIFO calls", async () => {
    const bot = makeFlatMockBot();
    const arbiter = new BodyArbiter();
    let cancelSecond = false;
    const ran: number[] = [];

    const p1 = arbiter.runBrainAction(bot, "first", async () => {
      ran.push(1);
      await new Promise((r) => setTimeout(r, 70));
      return "ok1";
    });
    const p2 = arbiter.runBrainAction(
      bot,
      "second",
      async () => {
        ran.push(2);
        return "ok2";
      },
      () => (cancelSecond ? "cancelled by test caller" : null),
    );
    const p3 = arbiter.runBrainAction(bot, "third", async () => {
      ran.push(3);
      return "ok3";
    });

    cancelSecond = true;
    await expect(p2).rejects.toThrow(/Cannot start/);
    await expect(p1).resolves.toBe("ok1");
    await expect(p3).resolves.toBe("ok3");
    expect(ran).toEqual([1, 3]);
  });

  it("still increments control.revision on reflex preemption", () => {
    const bot = makeFlatMockBot();
    const arbiter = new BodyArbiter();
    arbiter.control.connect({
      body_id: "mc",
      display_name: "MC",
      supported_action_modes: ["discrete_choice"],
      disconnect_policy: "local_protection",
    });
    const revBefore = arbiter.control.revision;
    const endReflex = arbiter.startReflex(bot, "lava_escape", () => () => {});
    expect(endReflex).not.toBeNull();
    expect(arbiter.control.revision).toBeGreaterThan(revBefore);
    const revDuring = arbiter.control.revision;
    endReflex!("recovered");
    expect(arbiter.control.revision).toBeGreaterThan(revDuring);
  });
});

describe("Smooth continuous locomotion engine", () => {
  it("monotonically skips overshot waypoints and picks a smooth 2-3.2m lookahead carrot", () => {
    const bot = makeFlatMockBot(new Vec3(1.8, 64, 0.5));
    const path = [
      new Vec3(0.5, 64, 0.5),
      new Vec3(1.5, 64, 0.5),
      new Vec3(2.5, 64, 0.5),
      new Vec3(3.5, 64, 0.5),
      new Vec3(4.5, 64, 0.5),
      new Vec3(5.5, 64, 0.5),
    ];
    // Bot already passed node[0] and node[1] horizontally along +X!
    const { pathIndex, carrot } = advancePathCarrot(bot, bot.entity.position, path, 0);
    expect(pathIndex).toBeGreaterThanOrEqual(2);
    expect(carrot).not.toBeNull();
    // Carrot must strictly be ahead of bot (+X), never behind!
    expect(carrot!.x).toBeGreaterThan(bot.entity.position.x + 1.5);
    expect(carrot!.x).toBeLessThanOrEqual(bot.entity.position.x + 3.25);
  });

  it("preserves exact step-up node when immediately climbing a 1-block ledge", () => {
    const bot = makeFlatMockBot(new Vec3(0.5, 64, 0.5));
    const path = [new Vec3(1.5, 65, 0.5), new Vec3(2.5, 65, 0.5), new Vec3(3.5, 65, 0.5)];
    const { pathIndex, carrot } = advancePathCarrot(bot, bot.entity.position, path, 0);
    expect(pathIndex).toBe(0);
    expect(carrot?.y).toBe(65);
    expect(carrot?.x).toBe(1.5);
  });

  it("rolls continuous explore anchor forward past 8m without hard-stopping", async () => {
    const bot = makeFlatMockBot(new Vec3(0.5, 64, 0.5));
    // Face +X (-pi/2 in Mineflayer yaw where forward is (-sin(yaw), -cos(yaw))).
    bot.entity.yaw = -Math.PI / 2;
    const attention = new AttentionController();
    let ticks = 0;
    let cancelled = false;
    bot.setControlState.mockImplementation((name: string, state: boolean) => {
      bot.controlState[name] = state;
      if (name === "forward" && state) {
        bot.entity.position.x += 0.95;
      }
    });
    const run = moveContinuously(
      bot,
      "travel",
      () => {
        ticks++;
        if (ticks >= 16) cancelled = true;
        return { pos: new Vec3(8.5, 64, 0.5) };
      },
      () => ({ gait: "walk", spacing: "loose", attention }),
      () => cancelled,
      { continuousExplore: true },
    );
    const outcome = await run;
    // Rolling explore must advance beyond the initial 8.5m anchor continuously until cancelled.
    expect(bot.entity.position.x).toBeGreaterThan(10.5);
    expect(outcome.detail).toBe("Interrupted.");
  });
});

describe("Tier-0 collectNearbyDrops precision and anti-starvation", () => {
  it("nudges onto a drop sitting in the old 1.05m dead zone and skips an unreachable perched drop", async () => {
    const bot = makeFlatMockBot(new Vec3(0.5, 64, 0.5));
    const take = pickupEvents(bot);
    // Drop 1: perched high/unreachable (never picked up).
    // Drop 2: ground drop at 1.05m (inside the old buggy <= 1.2m dead zone!).
    const perched = { id: 101, name: "item", isValid: true, position: new Vec3(0.5, 67.5, 0.5), velocity: new Vec3(0, 0, 0) };
    const ground = { id: 102, name: "item", isValid: true, position: new Vec3(1.55, 64, 0.5), velocity: new Vec3(0, 0, 0) };
    bot.entities[101] = perched as unknown as Bot["entities"][number];
    bot.entities[102] = ground as unknown as Bot["entities"][number];

    // Simulate walking forward picking up ground drop once horiz <= 0.55m.
    bot.setControlState.mockImplementation((name: string, state: boolean) => {
      bot.controlState[name] = state;
      if (name === "forward" && state) {
        bot.entity.position.x += 0.35;
        if (
          Math.hypot(
            ground.position.x - bot.entity.position.x,
            ground.position.z - bot.entity.position.z,
          ) <= 0.55
        ) {
          take(ground);
          ground.isValid = false;
          delete bot.entities[102];
        }
      }
    });

    const collected = await collectNearbyDrops(bot, new Vec3(1, 64, 0.5), {
      maxRadius: 6,
      timeoutMs: 3_500,
    });
    expect(collected).toBe(1);
    expect(bot.entities[102]).toBeUndefined();
    // Perched drop stays uncollected after 2 attempts without starving the ground drop.
    expect(bot.entities[101]).toBeDefined();
  });
});

describe("Pure physical menu denoising, OptionHistory, and Handshake", () => {
  it("suppresses <1.8m visit, dry-land extinguish_self, duplicate block approach, unreachable veins, and unsolicited transfers while keeping social options", () => {
    const unreachablePos = new Vec3(14, 58, 10);
    const reachablePos = new Vec3(12, 64, 10);
    const view = makeMinimalView({
      position: new Vec3(10.2, 64, 10.3),
      onFire: true,
      hasWaterBucket: false,
      waterNearby: false,
      landmarks: [
        { name: "here_base", kind: "waypoint", updatedAtMs: 0, pos: new Vec3(10, 64, 10) },
        { name: "far_mine", kind: "waypoint", updatedAtMs: 0, pos: new Vec3(30, 64, 10) },
      ],
      players: [
        {
          username: "Eric",
          ref: "p:Eric",
          pos: { x: 14, y: 64, z: 10 },
          distance_m: 3.8,
          relative_dir: "ahead",
          looking_at: "stone",
        } as ProjectedWorldView["players"][number],
      ],
      bestPickaxe: { name: "stone_pickaxe", durabilityPct: 80 },
      inventoryCounts: {
        stone_pickaxe: 1,
        cobblestone: 64,
        granite: 32,
        dirt: 64,
        rotten_flesh: 8,
        cooked_beef: 12,
        iron_ingot: 6,
      },
      interactables: [
        {
          kind: "block",
          category: "station",
          target: "crafting_table",
          ref: "b:15,64,10",
          pos: { x: 15, y: 64, z: 10 },
          distance_m: 4.8,
        },
      ],
      harvestableResources: [
        { name: "iron_ore", pos: unreachablePos, ref: "b:unreach", distance_m: 6 },
        { name: "iron_ore", pos: reachablePos, ref: "b:reach", distance_m: 2 },
      ],
      isUnreachableBlock: (p) => p.equals(unreachablePos),
    });

    const menu = buildDecisionMenu(view, {
      directive_revision: 1,
      intent: "Mine iron ore and stay with Eric",
      rules: [],
      params: { destination: { x: 10, y: 64, z: 10 } },
      created_at_ms: 9_000,
    });
    const ids = new Set(menu.options.map((o) => o.id));

    // <1.8m visit suppressed; far visit preserved.
    expect(ids.has("visit:10,64,10")).toBe(false);
    expect(ids.has("visit:30,64,10")).toBe(true);
    // Dry-land onFire suppresses unexecutable extinguish_self.
    expect(ids.has("extinguish_self")).toBe(false);
    // Mutable block does not duplicate interact with approach:<coord>.
    expect(ids.has("interact:crafting_table:15,64,10")).toBe(true);
    expect(ids.has("approach:15,64,10")).toBe(false);
    // Unreachable vein filtered; reachable iron_ore offered.
    expect(ids.has("mine_vein:iron_ore:14,58,10")).toBe(false);
    expect(ids.has("mine_vein:iron_ore:12,64,10")).toBe(true);
    // An inventory item is not a request to give it away.
    expect(ids.has("give:Eric:cobblestone")).toBe(false);
    expect(ids.has("give:Eric:granite")).toBe(false);
    expect(ids.has("give:Eric:cooked_beef")).toBe(false);
    expect(ids.has("give:Eric:iron_ingot")).toBe(false);
    expect(ids.has("follow:Eric")).toBe(true);
    expect(ids.has("approach:Eric")).toBe(true);
    expect(ids.has("away:Eric")).toBe(true);

    // Drop-name material normalization (`raw_iron` -> `iron_ore` / `deepslate_iron_ore`):
    // Exposes batch `mine_vein:iron_ore` and suppresses redundant single-block `mine:iron_ore:*` options
    // during focused gathering (ADR 0026 zero-ambiguity underground menus).
    const manyOres = Array.from({ length: 6 }, (_, i) => ({
      name: "iron_ore",
      pos: new Vec3(12 + i, 64, 10),
      ref: `b:ore:${i}`,
      distance_m: 2 + i,
    }));
    const rawIronMenu = buildDecisionMenu(
      makeMinimalView({
        bestPickaxe: { name: "stone_pickaxe", durabilityPct: 80 },
        harvestableResources: manyOres,
      }),
      {
        directive_revision: 2,
        intent: "Mine iron",
        rules: [],
        params: { material: "raw_iron", until: { inventory: { raw_iron: 8 } } },
        created_at_ms: 9_100,
      },
    );
    expect(rawIronMenu.options.some((o) => o.id.startsWith("mine_vein:iron_ore:"))).toBe(true);
    const mineIronOpts = rawIronMenu.options.filter((o) => o.id.startsWith("mine:iron_ore:"));
    expect(mineIronOpts.length).toBe(0);
  });

  it("emits extinguish_self when onFire has a water bucket or nearby water", () => {
    const view = makeMinimalView({ onFire: true, hasWaterBucket: true, waterNearby: false });
    const menu = buildDecisionMenu(view);
    expect(menu.options.some((o) => o.id === "extinguish_self")).toBe(true);
  });

  it("matches OptionHistory tabu cleanly when targetRef is undefined and declares non_actuating_tools on handshake", () => {
    const history = new OptionHistory();
    history.recordOutcome("mine_vein:iron_ore:1,60,1", false, "no path", 1, 1_000);
    history.recordOutcome("mine_vein:iron_ore:1,60,1", false, "no path", 1, 2_000);
    expect(history.isTabu("mine_vein:iron_ore:1,60,1", 5_000, "b:1,60,1")).toBe(true);
    expect(history.isTabu("mine_vein:iron_ore:1,60,1", 38_000, "b:1,60,1")).toBe(false);

    const hs = buildHandshake();
    expect(hs.non_actuating_tools).toEqual([
      "chat",
      "pin_waypoint",
      "update_project",
      "design_blueprint",
      "server_status",
      "join_server",
      "leave_server",
      "materials",
      "inspect_blueprint",
    ]);
  });

  it("declares rich zero-jargon cerebellum_guidance on BodyHandshake within byte budget", () => {
    const hs = buildHandshake();
    expect(hs.cerebellum_guidance).toBe(MINECRAFT_CEREBELLUM_GUIDANCE);
    const guidance = hs.cerebellum_guidance ?? "";
    expect(guidance.trim().length).toBeGreaterThan(2_000);
    expect(Buffer.byteLength(guidance, "utf8")).toBeLessThanOrEqual(16 * 1024);
    for (const forbidden of [
      "Operating Policy",
      "Body Policy",
      "Cerebellum",
      "System-1",
      "System-2",
      "Active Execution",
      "Recent Decisions",
      "hold_position",
      "explore:",
      "escalation=",
    ]) {
      expect(guidance).not.toContain(forbidden);
    }
  });

  it("never fails hold_position when an ambient micro-step is blocked", async () => {
    vi.useFakeTimers();
    try {
      const bot = makeFlatMockBot(new Vec3(0.5, 64, 0.5));
      // Surround bot with solid wall so any ambient step makes zero progress.
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          if (dx !== 0 || dz !== 0) bot.__setBlock(dx, 64, dz, "oak_fence", "block");
        }
      }
      const attention = new AttentionController();
      let clearCalls = 0;
      const fakeAmbient = {
        update: () => ({
          moveTo: clearCalls === 0 ? new Vec3(4.5, 64, 0.5) : null,
          lookTarget: null,
          crouchHold: false,
        }),
        clearActive: () => {
          clearCalls++;
        },
      };
      let cancelled = false;
      const promise = moveContinuously(
        bot,
        "hold",
        () => ({ pos: new Vec3(0.5, 64, 0.5) }),
        () => ({
          gait: "walk",
          spacing: "close",
          attention,
          ambient: fakeAmbient as unknown as import("../src/action/ambient.js").AmbientPresenceController,
          allowAmbientDrift: true,
          hasDanger: false,
        }),
        () => cancelled,
      );
      await vi.advanceTimersByTimeAsync(5_500);
      expect(clearCalls).toBeGreaterThanOrEqual(1);
      // Cancel cleanly — proving hold_position never exited early with "Route blocked".
      cancelled = true;
      await vi.advanceTimersByTimeAsync(200);
      const res = await promise;
      expect(res.detail).toBe("Interrupted.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("suppresses blocked explore headings on 1st failure while keeping 2-failure threshold for other options", () => {
    const history = new OptionHistory();
    history.recordOutcome(
      "explore:SE",
      false,
      "Route blocked. Try another approach.",
      1,
      10_000,
      undefined,
      "transient",
      "incidental",
    );
    expect(history.isTabu("explore:SE", 15_000)).toBe(true);
    expect(history.isTabu("explore:SE", 36_000)).toBe(false);

    // Non-explore option still tolerates 1 transient failure before entering tabu.
    history.recordOutcome("mine:oak_log:5,64,5", false, "Route blocked. Try another approach.", 1, 10_000);
    expect(history.isTabu("mine:oak_log:5,64,5", 15_000)).toBe(false);
    history.recordOutcome("mine:oak_log:5,64,5", false, "Route blocked. Try another approach.", 1, 12_000);
    expect(history.isTabu("mine:oak_log:5,64,5", 15_000)).toBe(true);
  });

  it("enables sprinting on normal movements when fed without enabling parkour, and disables sprint when cautious or hungry", () => {
    const bot = makeFlatMockBot();
    bot.food = 18;
    const normal = buildDoorAwareMovements(bot, "normal");
    expect(normal.allowSprinting).toBe(true);
    expect(normal.allowParkour).toBe(false);

    const cautious = buildDoorAwareMovements(bot, "cautious");
    expect(cautious.allowSprinting).toBe(false);
    expect(cautious.allowParkour).toBe(false);

    const urgent = buildDoorAwareMovements(bot, "urgent");
    expect(urgent.allowSprinting).toBe(true);
    expect(urgent.allowParkour).toBe(true);

    bot.food = 6;
    const hungry = buildDoorAwareMovements(bot, "normal");
    expect(hungry.allowSprinting).toBe(false);
  });

  it.each(["anvil", "crafting_table", "barrel", "torch", "birch_planks"])(
    "offers placement of %s only with delegated intent and the requested material",
    (material) => {
      const cell = new Vec3(11, 64, 10);
      const view = makeMinimalView({
        inventoryCounts: { [material]: 1 },
        placeable: [material],
        airSpaces: [{ pos: cell, ref: "spot", ground: "stone" }],
      });
      const offered = (params: Record<string, unknown>) => [...buildDecisionMenu(view, {
        directive_revision: 1, intent: "Work nearby", rules: [], params, created_at_ms: 9000,
      }).actions.keys()].some(id => id.startsWith("place:"));
      expect(offered({})).toBe(false);
      expect(offered({ material, target: cell })).toBe(false);
      expect(offered({ allowed: ["place"] })).toBe(false);
      expect(offered({ allowed: ["place"], material, target: cell })).toBe(true);
      expect(offered({ allowed: ["place"], material, protected: [cell] })).toBe(false);
      expect(offered({ allowed: ["place"], material, target: cell.offset(1, 0, 0) })).toBe(false);
    },
  );

  it("offers 3x3 craft only with an existing nearby station even if a carried table is available", () => {
    const view = makeMinimalView({
      nearbyCraftingTable: false,
      inventoryCounts: { crafting_table: 1, oak_planks: 6, stick: 4 },
      craftableRecipes: [
        {
          item: "wooden_pickaxe",
          result_count: 1,
          have_count: 0,
          missing: {},
          source: "vanilla",
          craftable_now: true,
          unresolved: false,
          needs_table: true,
          ingredients: { oak_planks: 3, stick: 2 },
        },
      ],
    });
    const menu = buildDecisionMenu(view, {
      directive_revision: 1,
      intent: "Craft a wooden pickaxe and mine stone",
      rules: [],
      params: {},
      created_at_ms: 9_000,
    });
    expect(menu.actions.has("craft:wooden_pickaxe")).toBe(false);
    const ready = buildDecisionMenu({ ...view, nearbyCraftingTable: true });
    expect(ready.actions.has("craft:wooden_pickaxe")).toBe(true);
  });
});
