import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AttentionController } from "../src/action/attention.js";
import { moveContinuously } from "../src/action/skills/mobility/locomotion.js";
import {
  GoalProgressGuard,
  Incremental3DPathPlanner,
} from "../src/action/skills/mobility/path_planner.js";
import { buildDoorAwareMovements } from "../src/action/skills/primitives/navigation.js";
import { executeAtomicAction } from "../src/action/space.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import {
  detectForwardWaterCrossing,
  resolveStandableTarget,
} from "../src/observation/read/terrain_graph.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { OptionHistory } from "../src/policy/cerebellum/option_history.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView } from "../src/projection/perception_frame.js";
import { createFakeBot } from "./fixtures/world.js";

afterEach(() => {
  vi.useRealTimers();
});

const EMPTY_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "lava",
  "oxeye_daisy",
  "short_grass",
  "poppy",
  "torch",
]);

function makeVoxelBot(options: {
  pos: Vec3;
  blockAtName: (x: number, y: number, z: number) => string | null;
  blockProps?: (x: number, y: number, z: number) => Record<string, unknown>;
  attachRealPathfinder?: boolean;
  players?: Record<string, unknown>;
}): Bot {
  const mcData = getMinecraftRegistry(null);
  const emitter = new EventEmitter();
  const controlState: Record<string, boolean> = {
    forward: false,
    back: false,
    left: false,
    right: false,
    jump: false,
    sprint: false,
    sneak: false,
  };
  const entity = {
    id: 1,
    position: options.pos.clone(),
    velocity: new Vec3(0, 0, 0),
    yaw: 0,
    pitch: 0,
    onGround: true,
    isInWater: false,
    isInLava: false,
    height: 1.8,
  };

  const bot = Object.assign(emitter, {
    username: "Emily",
    version: "1.21.4",
    registry: mcData,
    entity,
    health: 20,
    food: 20,
    foodSaturation: 5,
    oxygenLevel: 20,
    isSleeping: false,
    isRaining: false,
    thunderState: 0,
    time: { timeOfDay: 4_000 },
    game: { dimension: "overworld", minY: -64, height: 384 },
    inventory: {
      items: () => [],
      slots: new Array(46).fill(null),
    },
    entities: { 1: entity },
    players: {
      Emily: { username: "Emily", listed: true, entity },
      ...(options.players ?? {}),
    },
    controlState,
    setControlState: (key: string, val: boolean) => {
      controlState[key] = val;
    },
    clearControlStates: () => {
      for (const k of Object.keys(controlState)) controlState[k] = false;
    },
    look: async (yaw: number, pitch: number) => {
      entity.yaw = yaw;
      entity.pitch = pitch;
    },
    lookAt: async () => {},
    activateBlock: async () => {},
    findBlocks: () => [],
    findBlock: () => null,
    blockAt: (pos: Vec3) => {
      const x = Math.floor(pos.x);
      const y = Math.floor(pos.y);
      const z = Math.floor(pos.z);
      const name = options.blockAtName(x, y, z);
      if (name === null) return null;
      const props = options.blockProps?.(x, y, z) ?? {};
      const isDoor =
        name.endsWith("_door") || name.endsWith("_fence_gate") || name.endsWith("_trapdoor");
      const open = props.open === true;
      const isEmpty = EMPTY_BLOCKS.has(name) || (isDoor && open);
      const isFence = name.endsWith("_fence") || name.endsWith("_wall");
      const def = mcData.blocksByName[name];
      return {
        name,
        type: def?.id ?? (isEmpty ? 0 : 1),
        boundingBox: isEmpty ? "empty" : "block",
        shapes: isEmpty
          ? []
          : isFence
            ? [[0.375, 0, 0.375, 0.625, 1.5, 0.625]]
            : [[0, 0, 0, 1, 1, 1]],
        position: new Vec3(x, y, z),
        skyLight: isEmpty ? 15 : 0,
        light: 15,
        metadata: 0,
        diggable: false,
        canHarvest: () => false,
        digTime: () => 1_000,
        getProperties: () => ({ ...props }),
      };
    },
    world: {
      getBlock: (pos: Vec3) => (bot as unknown as Bot).blockAt(pos),
    },
  }) as unknown as Bot;

  if (options.attachRealPathfinder) {
    (pathfinderPkg.pathfinder as (b: Bot) => void)(bot);
  }
  return bot;
}

describe("Pure-3D incremental pathfinding, unified ground-snap & loop guard (ADR 0037)", () => {
  it("1. solves a real 3D Starlight-House + fenced-porch -> 51m outdoor route across incremental A* slices without jumping walls or fences", () => {
    // Reproduces Starlight House layout:
    // - Solid walls on x=-10..0, z=-4..4 (y=64..67), roof y=68
    // - Open south doorway at x=-5, z=4 (y=64..65)
    // - Fenced south porch at z=5 (x=-5..0): spruce_fence along east x=1 (z=4..6) and south z=6 (x=-5..1);
    //   only exit is WEST at x=-6, z=5 -> south -> east 51m to (51, 64, 0)!
    const bot = makeVoxelBot({
      pos: new Vec3(-2.5, 64, 0.5),
      attachRealPathfinder: true,
      blockAtName: (x, y, z) => {
        if (y < 64) return "grass_block";
        // House roof
        if (y === 68 && x >= -10 && x <= 0 && z >= -4 && z <= 4) return "oak_planks";
        // House walls
        if (y >= 64 && y <= 67) {
          const onHouseWall =
            ((x === -10 || x === 0) && z >= -4 && z <= 4) ||
            ((z === -4 || z === 4) && x >= -10 && x <= 0);
          if (onHouseWall) {
            if (x === -5 && z === 4 && (y === 64 || y === 65)) return "spruce_door";
            return "oak_planks";
          }
        }
        // Fenced porch blocking direct east and south exits from the south doorway
        if (y === 64) {
          if (x === 1 && z >= 4 && z <= 6) return "spruce_fence";
          if (z === 6 && x >= -5 && x <= 1) return "spruce_fence";
        }
        return "air";
      },
      blockProps: (x, y, z) =>
        x === -5 && z === 4 && (y === 64 || y === 65) ? { open: true } : {},
    });

    const movements = buildDoorAwareMovements(bot, "cautious", {
      allowOpenClosedDoors: true,
      allowDig: false,
    });
    const planner = new Incremental3DPathPlanner();
    const goal = new Vec3(51, 64, 0);

    let step = planner.step(bot, movements, bot.entity.position, goal, {
      goalRange: 1,
      sliceBudgetMs: 15,
      totalBudgetMs: 1_500,
    });
    let guard = 0;
    while (step.state === "searching" && guard < 120) {
      step = planner.step(bot, movements, bot.entity.position, goal, {
        goalRange: 1,
        sliceBudgetMs: 15,
        totalBudgetMs: 1_500,
      });
      guard++;
    }

    expect(step.state).toBe("ready");
    if (step.state !== "ready") return;
    expect(step.status).toBe("success");
    expect(step.path.length).toBeGreaterThan(55);
    // Must exit through the south door and loop west around the fenced porch!
    expect(step.path.some((p) => Math.floor(p.x) === -5 && Math.floor(p.z) === 4)).toBe(true);
    expect(step.path.some((p) => Math.floor(p.x) <= -6 && Math.floor(p.z) >= 5)).toBe(true);
    // Must never step onto or through the east wall or porch fences!
    for (const node of step.path) {
      const blk = bot.blockAt(new Vec3(Math.floor(node.x), Math.floor(node.y), Math.floor(node.z)));
      expect(blk?.name).not.toBe("oak_planks");
      expect(blk?.name).not.toBe("spruce_fence");
    }
    const end = step.path[step.path.length - 1]!;
    expect(end.distanceTo(goal)).toBeLessThanOrEqual(2.0);
  });

  it("2. continues incremental getPathFromTo slices without discarding the open heap and rejects zero-progress partial dead-ends", () => {
    let generatorCreations = 0;
    const bot = makeVoxelBot({
      pos: new Vec3(0.5, 64, 0.5),
      blockAtName: (_x, y) => (y < 64 ? "stone" : "air"),
    });
    (bot as unknown as { pathfinder: unknown }).pathfinder = {
      getPathFromTo: () => {
        generatorCreations++;
        return (function* () {
          yield { result: { status: "partial", path: [{ x: 1, y: 64, z: 0 }] } };
          yield { result: { status: "partial", path: [{ x: 2, y: 64, z: 0 }] } };
          yield {
            result: {
              status: "success",
              path: [
                { x: 1, y: 64, z: 0 },
                { x: 2, y: 64, z: 0 },
                { x: 10, y: 64, z: 0 },
              ],
            },
          };
        })();
      },
    };
    const movements = buildDoorAwareMovements(bot, "cautious");
    const planner = new Incremental3DPathPlanner();

    const s1 = planner.step(bot, movements, bot.entity.position, new Vec3(10, 64, 0));
    const s2 = planner.step(bot, movements, bot.entity.position, new Vec3(10, 64, 0));
    const s3 = planner.step(bot, movements, bot.entity.position, new Vec3(10, 64, 0));
    expect(generatorCreations).toBe(1);
    expect(s1.state).toBe("searching");
    expect(s2.state).toBe("searching");
    expect(s3.state).toBe("ready");
    expect(s3.state === "ready" && s3.status).toBe("success");

    // Dead-end timeout partial path that only moves 0.5m closer out of 20m must be rejected as blocked!
    (bot as unknown as { pathfinder: unknown }).pathfinder = {
      getPathFromTo: () =>
        (function* () {
          yield {
            result: {
              status: "timeout",
              visitedNodes: 1800,
              path: [{ x: 1, y: 64, z: 0 }],
            },
          };
        })(),
    };
    const deadEnd = planner.step(bot, movements, new Vec3(0.5, 64, 0.5), new Vec3(20, 64, 0));
    expect(deadEnd).toMatchObject({ state: "blocked", reason: "no_progress_partial" });
  });

  it("3. preserves valid U-shaped detours while fast-aborting dead-end ping-pong oscillation in moveContinuously", async () => {
    // Part A: GoalProgressGuard MUST NOT falsely abort a valid U-shaped detour walking away from goal.
    const guard = new GoalProgressGuard();
    const goal = new Vec3(20, 64, 0);
    guard.observePosition(new Vec3(0, 64, 0), goal, 0, 25, 1_000);
    guard.recordPlanResult(
      {
        state: "ready",
        status: "success",
        path: Array.from({ length: 25 }, (_, i) => new Vec3(-i, 64, 0)),
        goal,
        netGainM: 20,
      },
      new Vec3(0, 64, 0),
      1_000,
    );
    // Bot walks WEST (distance increases 20m -> 30m over 12s) while advancing monotonically along pathIndex
    for (let i = 1; i <= 12; i++) {
      guard.observePosition(new Vec3(-i, 64, 0), goal, i, 25, 1_000 + i * 1_000);
      expect(guard.checkBlocked(1_000 + i * 1_000).blocked).toBe(false);
    }

    // Part B: End-to-end moveContinuously fast-aborts ping-ponging into an unreachable fenced corner!
    vi.useFakeTimers();
    const bot = makeVoxelBot({
      pos: new Vec3(0.5, 64, 0.5),
      blockAtName: (x, y) => {
        if (y < 64) return "grass_block";
        if (x === 2 && y === 64) return "spruce_fence";
        return "air";
      },
    });
    (bot as unknown as { pathfinder: unknown }).pathfinder = {
      setGoal: vi.fn(),
      getPathFromTo: () =>
        (function* () {
          yield {
            result: {
              status: "timeout",
              visitedNodes: 900,
              path: [{ x: 1, y: 64, z: 0 }],
            },
          };
        })(),
    };
    const attention = new AttentionController();
    const t0 = Date.now();
    const work = moveContinuously(
      bot,
      "travel",
      () => ({ pos: new Vec3(15, 64, 0) }),
      () => ({ gait: "walk", spacing: "loose", attention }),
      () => false,
    );
    // Even if local position jitters >0.45m between 0.5 and 1.2 (which broke the old stall timer forever),
    // the ping-pong guard aborts cleanly in <2s!
    for (let tick = 0; tick < 35; tick++) {
      bot.entity.position.x = tick % 2 === 0 ? 0.5 : 1.2;
      await vi.advanceTimersByTimeAsync(50);
    }
    const outcome = await work;
    const elapsedMs = Date.now() - t0;
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe("route_blocked");
    expect(outcome.detail).toContain("no walkable 3D path");
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("4. snaps floating outdoor targets (y+4 and flower y+1) across snapshot, menu, and until.distance while preserving valid 2nd-floor targets", () => {
    const bot = makeVoxelBot({
      pos: new Vec3(-2325.3, 74, -2534.7),
      blockAtName: (x, y, z) => {
        // Outdoor ground at (-2325, y=73, -2535) -> standable y=74
        if (x === -2325 && z === -2535) return y <= 73 ? "grass_block" : "air";
        // Flower cell at (-2374, y=76, -2531) over grass_block y=75 -> standable y=76
        if (x === -2374 && z === -2531) {
          if (y <= 75) return "grass_block";
          if (y === 76) return "oxeye_daisy";
          return "air";
        }
        // Two-story Windmill tower at (-2345, z=-2551): 1st floor y=78 (stand y=79), 2nd floor y=86 (stand y=87)
        if (x === -2345 && z === -2551) {
          if (y <= 78) return "cobblestone";
          if (y === 86) return "spruce_planks";
          return "air";
        }
        return y <= 73 ? "grass_block" : "air";
      },
    });

    // A) Floating y+4 outdoor target snaps to y=74 and satisfies until.distance=4 + hides visit:
    const snapped4 = resolveStandableTarget(
      bot,
      bot.entity.position,
      new Vec3(-2325, 78, -2535),
    );
    expect(snapped4.snapped).toBe(true);
    expect(snapped4.snapDeltaY).toBe(-4);
    expect(snapped4.pos.y).toBe(74);

    const store = new ObservationStore();
    const assignmentParams = {
      destination: { x: -2325, y: 78, z: -2535 },
      until: { distance: 4 },
    };
    const snap = readWorldSnapshot({
      sequence: 1,
      bot,
      serverLabel: "smp",
      store,
      assignmentParams,
    });
    if (!snap.connected) throw new Error("expected connected snapshot");
    expect(snap.resolvedDestination?.pos.y).toBe(74);
    expect(snap.resolvedDestination?.snappedFromY).toBe(78);

    const history = new OptionHistory();
    const evidence = history.finishIfObserved(assignmentParams, snap, null);
    expect(evidence).toContain("ground-snapped from y=78");

    const view = buildProjectedWorldView(snap, null);
    const menu = buildDecisionMenu(view, {
      intent: "Go east",
      rules: [],
      params: assignmentParams,
      directive_revision: 1,
    });
    expect(menu.options.some((o) => o.id.startsWith("visit:"))).toBe(false);

    // B) Floating 1 block above oxeye_daisy snaps cleanly to flower cell y=76
    const snappedFlower = resolveStandableTarget(
      bot,
      bot.entity.position,
      new Vec3(-2374, 77, -2531),
    );
    expect(snappedFlower.snapped).toBe(true);
    expect(snappedFlower.pos.y).toBe(76);

    // C) Valid 2nd-floor balcony (-2345, 87, -2551) preserves exact y=87; standing on 1st floor y=79 MUST NOT trigger arrival!
    bot.entity.position = new Vec3(-2345.5, 79, -2551.5);
    const towerParams = {
      destination: { x: -2345, y: 87, z: -2551 },
      until: { distance: 4 },
    };
    const towerSnap = readWorldSnapshot({
      sequence: 2,
      bot,
      serverLabel: "smp",
      store,
      assignmentParams: towerParams,
    });
    if (!towerSnap.connected) throw new Error("expected connected snapshot");
    expect(towerSnap.resolvedDestination).toBeUndefined();
    const towerHistory = new OptionHistory();
    expect(towerHistory.finishIfObserved(towerParams, towerSnap, null)).toBeUndefined();
  });

  it("5. snaps 1-block floating targets above flowers cleanly and fast-fails high mid-air targets (>2m) in <100ms with suggested_pos", async () => {
    const bot = makeVoxelBot({
      pos: new Vec3(-2380.5, 76, -2530.5),
      blockAtName: (x, y, z) => {
        if (x === -2374 && z === -2531) {
          if (y <= 75) return "grass_block";
          if (y === 76) return "oxeye_daisy";
          return "air";
        }
        return y <= 75 ? "grass_block" : "air";
      },
    });
    // Non-exact 1-block floating target snaps cleanly onto the standable y=76 surface.
    const snappedOutcome = await executeAtomicAction(
      bot,
      { action: "move_to", pos: { x: -2374, y: 77, z: -2531 } },
      { store: new ObservationStore(), isCancelled: () => false },
    );
    expect(snappedOutcome.data?.snapped_to).toEqual({ x: -2374, y: 76, z: -2531 });

    // Genuinely high mid-air target (>2 blocks above ground, not flying) still fast-fails with suggested_pos.
    const t0 = Date.now();
    const outcome = await executeAtomicAction(
      bot,
      { action: "move_to", pos: { x: -2374, y: 82, z: -2531 } },
      { store: new ObservationStore(), isCancelled: () => false },
    );
    const elapsedMs = Date.now() - t0;
    expect(outcome.ok).toBe(false);
    expect(elapsedMs).toBeLessThan(100);
    expect(outcome.data?.blocked_reason).toContain("no solid floor under (-2374,82,-2531)");
    expect(outcome.data?.suggested_pos).toEqual({ x: -2374, y: 76, z: -2531 });
  });

  it("6. silently cancels blocked EQS politeShiftActive during follow:<player> instead of failing with Route blocked", async () => {
    vi.useFakeTimers();
    const ericPos = new Vec3(2.3, 64, 0.5);
    // Eric faces West (+PI/2 yaw -> forward (-sin(PI/2), -cos(PI/2)) = (-1, 0)) straight at Emily at (0.5, 64, 0.5)
    // triggering crosshair occlusion (`currentBlocked = true` -> `politeShiftActive = true`).
    const bot = makeVoxelBot({
      pos: new Vec3(0.5, 64, 0.5),
      blockAtName: (x, y, z) => {
        if (y < 64) return "oak_planks";
        // Surround Emily's adjacent ring on North/South with railings/blocks except Eric's side,
        // while keeping distant walkable spots so EQS picks a spot that pathfinder reports noPath to.
        if (Math.abs(z) === 1 && Math.abs(x) <= 2 && y === 64) return "spruce_fence";
        return "air";
      },
    });
    (bot as unknown as { pathfinder: unknown }).pathfinder = {
      setGoal: vi.fn(),
      getPathFromTo: () =>
        (function* () {
          yield { result: { status: "noPath", path: [] } };
        })(),
    };
    const attention = new AttentionController();
    let cancelled = false;
    const work = moveContinuously(
      bot,
      "follow",
      () => ({ pos: ericPos, yaw: Math.PI / 2, pitch: 0, name: "Eric" }),
      () => ({ gait: "walk", spacing: "loose", attention }),
      () => cancelled,
    );

    await vi.advanceTimersByTimeAsync(5_500);
    cancelled = true;
    await vi.advanceTimersByTimeAsync(100);
    const outcome = await work;
    // Must stay calmly alive until cancelled — NEVER abort with `route_blocked`!
    expect(outcome.reason).toBe("interrupted");
  });

  it("7. suppresses no-op approach:<player> within 2.6m same-floor and detects wide water crossings purely in 3D", () => {
    const makeBotWithEric = (ericPos: Vec3) => {
      const bot = createFakeBot({ pos: new Vec3(0.5, 64, 0.5) });
      (bot as unknown as { players: Record<string, unknown> }).players = {
        [bot.username]: { username: bot.username, listed: true, entity: bot.entity },
        Eric: {
          username: "Eric",
          listed: true,
          entity: {
            id: 2,
            type: "player",
            username: "Eric",
            name: "player",
            position: ericPos,
            yaw: 0,
            pitch: 0,
          },
        },
      };
      return bot;
    };

    const getMenuOptionIds = (ericPos: Vec3) => {
      const snap = readWorldSnapshot({
        sequence: 1,
        bot: makeBotWithEric(ericPos),
        serverLabel: "smp",
        store: new ObservationStore(),
      });
      if (!snap.connected) throw new Error("expected connected snapshot");
      const view = buildProjectedWorldView(snap, null);
      return buildDecisionMenu(view, {
        intent: "Hang out with Eric",
        rules: [],
        params: { partner: "Eric" },
        directive_revision: 1,
      }).options.map((o) => o.id);
    };

    // 1.7m away same floor -> no-op approach:Eric hidden, away:Eric shown
    const closeIds = getMenuOptionIds(new Vec3(2.2, 64, 0.5));
    expect(closeIds).not.toContain("approach:Eric");
    expect(closeIds).toContain("away:Eric");

    // 1.7m horizontally but 3 blocks upstairs -> approach:Eric still shown
    const upstairsIds = getMenuOptionIds(new Vec3(2.2, 67, 0.5));
    expect(upstairsIds).toContain("approach:Eric");

    // 14m away -> approach:Eric shown, away:Eric hidden
    const farIds = getMenuOptionIds(new Vec3(14.5, 64, 0.5));
    expect(farIds).toContain("approach:Eric");
    expect(farIds).not.toContain("away:Eric");

    // Pure-3D forward water corridor check
    const oceanBot = makeVoxelBot({
      pos: new Vec3(0, 64, 0),
      blockAtName: (x, y) => {
        if (x >= 6 && x <= 38) return y === 63 ? "water" : y < 63 ? "sand" : "air";
        return y < 64 ? "grass_block" : "air";
      },
    });
    const crossing = detectForwardWaterCrossing(oceanBot, new Vec3(0, 64, 0), new Vec3(45, 64, 0));
    expect(crossing).not.toBeNull();
    expect(crossing!.spanBlocks).toBeGreaterThanOrEqual(28);
    expect(crossing!.end.x).toBeGreaterThanOrEqual(38);
  });
});

it.each(["1.21.4", "26.1"])("checks both sides of the real open panel in %s", async (version) => {
  const factory = (await import("prismarine-block")).default(version);
  for (const [facing, x, z] of [
    ["east", 1, 0],
    ["west", -1, 0],
    ["north", 0, -1],
    ["south", 0, 1],
  ] as const) {
    const origin = new Vec3(-x, 64, -z);
    const bot = makeVoxelBot({
      pos: origin.offset(0.5, 0, 0.5),
      blockAtName: (_, y) => (y < 64 ? "stone" : "air"),
    });
    const get = bot.blockAt.bind(bot);
    bot.blockAt = (p) => {
      if (!p.floored().equals(new Vec3(0, 64, 0))) return get(p);
      const leaf = factory.fromProperties(
        "spruce_trapdoor",
        { open: true, half: "bottom", facing, waterlogged: false },
        0,
      );
      leaf.position = p.floored();
      return leaf;
    };
    const moves = buildDoorAwareMovements(bot) as any;
    function enters(from: Vec3) {
      return moves
        .getNeighbors(Object.assign(from, { remainingBlocks: 0 }))
        .some((n: Vec3) => n.x === 0 && n.y === 64 && n.z === 0);
    }
    expect(enters(origin)).toBe(false);
    expect(enters(new Vec3(z, 64, x))).toBe(true);
  }
});
