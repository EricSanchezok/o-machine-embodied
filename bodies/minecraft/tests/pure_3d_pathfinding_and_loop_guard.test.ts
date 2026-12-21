import { simulatedNavigation } from "./fixtures/navigation.js";
import { completion } from "./fixtures/activity.js";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import pathfinderPkg, { type Move } from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AttentionController } from "../src/action/attention.js";
import * as travel from "../src/action/skills/mobility/travel.js";
import { moveContinuously } from "../src/action/skills/mobility/locomotion.js";
import {
  GoalProgressGuard,
  advancePathCarrot,
  clearStep,
  Incremental3DPathPlanner,
} from "../src/action/skills/mobility/path_planner.js";
import { observeFootstep } from "../src/observation/ingest/footsteps.js";
import { nextFootstep } from "../src/observation/read/footsteps.js";
import { evaluateLocalCombatStep } from "../src/observation/read/combat_footwork.js";
import { assessCurrentFooting } from "../src/observation/read/tactical_terrain.js";
import { readDoor, sameDoor, toggleDoor } from "../src/action/skills/primitives/doorway.js";
import { bindRemovalRules } from "../src/action/removal.js";
import {
  climbStride,
  hasClearance,
  occupiesLanding,
  resolveStride,
  stepObstacle,
} from "../src/observation/read/clearance.js";
import {
  attachDoorNavigationHelper,
  navigateToGoal,
  buildDoorAwareMovements,
  routePositions,
} from "../src/action/skills/primitives/navigation.js";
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
import { actionContext } from "./fixtures/activity.js";
import { createFakeBot } from "./fixtures/world.js";

function gridStep(from: Vec3): Move {
  return Object.assign(from.clone(), {
    remainingBlocks: 0,
    cost: 0,
    toBreak: [],
    toPlace: [],
    parkour: false,
    hash: [from.x, from.y, from.z].join(","),
  });
}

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

function installTestPhysics(bot: Bot) {
  // Use the physics engine installed with the client, including native stride checks.
  const client = createRequire(import.meta.url).resolve("mineflayer");
  const { Physics, PlayerState } = createRequire(client)("prismarine-physics");
  const world = { getBlock: (pos: Vec3) => bot.blockAt(pos) };
  const physics = Physics(bot.registry, world);
  Object.assign(bot.entity, { effects: {}, attributes: {} });
  Object.assign(bot, {
    physics,
    jumpTicks: 0,
    jumpQueued: false,
    fireworkRocketDuration: 0,
    dig: vi.fn(),
    placeBlock: vi.fn(),
  });
  return () => physics.simulatePlayer(new PlayerState(bot, { ...bot.controlState }), world).apply(bot);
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

  function slicedCorridor(perSlice: number) {
    const here = new Vec3(-1.5, 64, 0.5);
    const bot = makeVoxelBot({
      pos: here,
      attachRealPathfinder: true,
      blockAtName: (x, y, z) => {
        if (x !== -2 || y < 64 || y > 65 || z < 0 || z > 8) return "stone";
        if (z === 1) return "oak_door";
        if (z === 2 && y === 64) return "red_carpet";
        return "air";
      },
      blockProps: (_, y) => ({ open: true, half: y === 64 ? "lower" : "upper" }),
    });
    const read = bot.blockAt.bind(bot);
    bot.blockAt = (pos) => {
      const block = read(pos);
      if (block?.name === "oak_door") block.shapes = [[0, 0, 0, 0.1875, 1, 1]];
      if (block?.name === "red_carpet") block.shapes = [[0, 0, 0, 1, 0.0625, 1]];
      return block;
    };
    const moves = buildDoorAwareMovements(bot, "cautious");
    const goal = new Vec3(-2, 64, 7);
    let elapsed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const expand = moves.getNeighbors.bind(moves);
    moves.getNeighbors = (node) => {
      elapsed += 11 / perSlice;
      return expand(node);
    };
    return { bot, moves, here, goal, clock };
  }

  it.each([1, 3, 30])("keeps real landing heights with %i A* expansions per slice", (perSlice) => {
    const { bot, moves, here, goal, clock } = slicedCorridor(perSlice);
    const planner = new Incremental3DPathPlanner();
    try {
      let plan;
      do {
        plan = planner.step(bot, moves, here, goal, { goalRange: 0, sliceBudgetMs: 10 });
      } while (plan.state === "searching");
      if (plan.state !== "ready") throw new Error("corridor did not produce a route");
      expect(plan.path[0]).toEqual(new Vec3(-1.42, 64, 1.5));
      expect(plan.path[1]).toEqual(new Vec3(-1.5, 64.0625, 2.5));
      expect(plan.path.at(-1)).toEqual(new Vec3(-1.5, 64, 7.5));
    } finally {
      clock.mockRestore();
    }
  });

  it.each([[40, 3], [10, 1]])(
    "yields native movement within the Body budget and respects a shorter %i ms deadline",
    (driverBudget, expansions) => {
      const { bot, moves, goal, clock } = slicedCorridor(1);
      bot.pathfinder.tickTimeout = driverBudget;
      const detach = attachDoorNavigationHelper(bot);
      try {
        const target = new pathfinderPkg.goals.GoalBlock(goal.x, goal.y, goal.z);
        // Each expansion costs 11 ms. The driver yields after the current node.
        expect(bot.pathfinder.getPathTo(moves, target, 1_000)).toMatchObject({
          status: "partial", visitedNodes: expansions,
        });
      } finally {
        clock.mockRestore();
        detach();
      }
      expect(bot.pathfinder.tickTimeout).toBe(driverBudget);
    },
  );

  it.each([1, 3, 7, 30])("keeps native navigation on the same grid with %i expansions per slice", (perSlice) => {
    const { bot, moves, goal, clock } = slicedCorridor(perSlice);
    const tickPhysics = installTestPhysics(bot);
    const detach = attachDoorNavigationHelper(bot);
    const reached = vi.fn();
    const updates: string[] = [];
    bot.on("goal_reached", reached);
    bot.on("path_update", (result) => updates.push(result.status));
    try {
      bot.pathfinder.tickTimeout = 10;
      bot.pathfinder.setMovements(moves);
      bot.pathfinder.setGoal(new pathfinderPkg.goals.GoalBlock(goal.x, goal.y, goal.z));
      for (let tick = 0; tick < 80 && !reached.mock.calls.length; tick++) {
        bot.emit("physicsTick");
        tickPhysics();
      }
      expect(updates).not.toContain("noPath");
      expect(updates.at(-1)).toBe("success");
      expect(bot.entity.position.floored()).toEqual(goal);
      expect(reached).toHaveBeenCalledOnce();
      expect(bot.dig).not.toHaveBeenCalled();
      expect(bot.placeBlock).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      detach();
    }
  });

  it("keeps an empty frontier pending while a detour is still being searched", async () => {
    const here = new Vec3(0.5, 64, 0.5);
    const bot = makeVoxelBot({
      pos: here,
      attachRealPathfinder: true,
      blockAtName: (x, y, z) =>
        y < 64 || y > 65 || z < 0 || z > 3 || x < 0 || x > 2 || (x === 1 && z < 3) ? "stone" : "air",
    });
    const tickPhysics = installTestPhysics(bot);
    const detach = attachDoorNavigationHelper(bot);
    const updated = vi.fn();
    const finished = vi.fn();
    bot.on("path_update", updated);
    let elapsed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    try {
      const goal = new pathfinderPkg.goals.GoalBlock(2, 64, 0);
      bot.pathfinder.tickTimeout = 10;
      const trip = navigateToGoal(bot, goal, {
        stepPenalty: () => {
          elapsed += 11;
          return 0;
        },
      }).then(finished);
      bot.emit("physicsTick");
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(updated.mock.calls[0]![0]).toMatchObject({ status: "partial", path: [] });
      expect(finished).not.toHaveBeenCalled();
      for (let tick = 0; tick < 160 && bot.pathfinder.goal; tick++) {
        bot.emit("physicsTick");
        tickPhysics();
      }
      await trip;
      expect(finished).toHaveBeenCalledWith(true);
      expect(bot.entity.position.floored()).toEqual(new Vec3(2, 64, 0));
    } finally {
      bot.pathfinder.setGoal(null);
      clock.mockRestore();
      detach();
    }
  });

  it.each(["cancel", "replace", "stop", "disconnect", "timeout", "blocked"] as const)(
    "settles only the current route and releases its listeners on %s",
    async (transition) => {
      vi.useFakeTimers();
      const bot = makeVoxelBot({
        pos: new Vec3(0.5, 64, 0.5),
        attachRealPathfinder: true,
        blockAtName: (_, y) => y < 64 ? "stone" : "air",
      });
      const detach = attachDoorNavigationHelper(bot);
      const events = ["path_update", "goal_updated", "goal_reached", "path_stop", "end"] as const;
      const counts = () => events.map((event) => bot.listenerCount(event));
      const before = counts();
      const first = new pathfinderPkg.goals.GoalBlock(8, 64, 0);
      const next = new pathfinderPkg.goals.GoalBlock(0, 64, 8);
      const onFrontier = vi.fn();
      let cancelled = false;
      try {
        const trip = navigateToGoal(bot, first, { timeoutMs: 120, isCancelled: () => cancelled, onFrontier });
        expect(bot.pathfinder.goal).toBe(first);
        bot.emit("goal_reached", next);
        switch (transition) {
          case "cancel":
            cancelled = true;
            break;
          case "replace":
            bot.pathfinder.setGoal(next);
            break;
          case "stop":
            bot.emit("path_stop");
            break;
          case "disconnect":
            bot.emit("end", "disconnected");
            break;
          case "timeout":
            break;
          case "blocked":
            bot.emit("path_update", {
              status: "noPath", path: [gridStep(new Vec3(1, 64, 0))],
              cost: 1, time: 1, visitedNodes: 1, generatedNodes: 1,
            });
            break;
        }
        await vi.advanceTimersByTimeAsync(150);
        expect(await trip).toBe(false);
        expect(onFrontier).toHaveBeenCalledTimes(transition === "blocked" ? 1 : 0);
        expect(bot.pathfinder.goal).toBe(transition === "replace" ? next : null);
        if (transition !== "disconnect") expect(counts()).toEqual(before);
        else expect(counts().every((n, i) => n <= before[i]!)).toBe(true);
      } finally {
        detach();
      }
    },
  );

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
    expect(outcome.detail).toContain("search budget exhausted");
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

    const evidence = completion(assignmentParams, snap, null);
    expect(evidence).toContain("ground-snapped from y=78");

    const view = buildProjectedWorldView(snap, null);
    const menu = buildDecisionMenu(view, {
      intent: "Go east",
      rules: [],
      params: assignmentParams,
      directive_revision: 1,
      created_at_ms: 0,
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
    expect(completion(towerParams, towerSnap, null)).toBeUndefined();
  });

  it.each(["land", "stop", "yield", "unverified"] as const)(
    "rechecks an airborne intermediate leg before resuming travel (%s)",
    async (outcome) => {
      vi.useFakeTimers();
      const bot = makeVoxelBot({
        pos: new Vec3(0.5, 64, 0.5),
        blockAtName: (x, y) => (y < (x < 2 ? 64 : 65) ? "stone" : "air"),
      });
      const target = new Vec3(6.5, 65, 0.5);
      const progress = vi.fn();
      let stopped = false;
      let dialogue = false;
      const route = vi.fn(async () => {
        bot.entity.position = target.clone();
      });
      route.mockImplementationOnce(async () => {
        bot.entity.position = new Vec3(2.5, 65.2, 0.5);
        bot.entity.onGround = false;
        throw new Error("interrupted leg");
      });
      Object.assign(bot, simulatedNavigation(route, bot));
      const trip = travel.travelToTarget(bot, target, {
        isCancelled: () => stopped,
        shouldYieldForDialogue: () => dialogue,
        markProgress: progress,
      });
      await vi.advanceTimersByTimeAsync(120);
      expect(route).toHaveBeenCalledTimes(1);
      expect(progress).not.toHaveBeenCalled();
      stopped = outcome === "stop";
      dialogue = outcome === "yield";
      if (outcome !== "unverified") {
        bot.entity.position.y = 65;
        bot.entity.onGround = true;
        bot.emit("physicsTick");
      }
      await vi.advanceTimersByTimeAsync(950);
      const result = await trip;
      expect(route).toHaveBeenCalledTimes(outcome === "land" ? 2 : 1);
      expect(result.data?.arrived).toBe(outcome === "land");
      expect(Boolean(result.data?.yielded_for_dialogue)).toBe(dialogue);
      if (outcome !== "land") expect(progress).not.toHaveBeenCalled();
    },
  );

  it("limits an unfinished leg to the remaining trip budget", async () => {
    vi.useFakeTimers();
    const bot = makeVoxelBot({
      pos: new Vec3(0.5, 64, 0.5),
      blockAtName: (_, y) => (y < 64 ? "stone" : "air"),
    });
    const route = vi.fn(async () => {
      await new Promise<void>(() => {});
    });
    const { pathfinder } = simulatedNavigation(route, bot);
    Object.assign(bot, { pathfinder });
    const trip = travel.travelToTarget(bot, new Vec3(10.5, 64, 0.5), {
      isCancelled: () => false,
      timeoutMs: 450,
    });
    await vi.advanceTimersByTimeAsync(455);
    expect(pathfinder.setGoal).toHaveBeenCalledWith(null);
    expect((await trip).ok).toBe(false);
    expect(route).toHaveBeenCalledTimes(1);
  });

  it("does not refresh progress on a path callback without motion", async () => {
    const bot = makeVoxelBot({
      pos: new Vec3(0.1, 64, 0.5),
      blockAtName: (_, y) => (y < 64 ? "stone" : "air"),
    });
    const route = vi.fn(async (_goal: { isEnd(cell: Vec3): boolean }) => {});
    const markProgress = vi.fn();
    Object.assign(bot, simulatedNavigation(route, bot));
    const result = await travel.travelToTarget(bot, new Vec3(2.9, 64, 0.5), {
      arrivalRange: 2.4,
      isCancelled: () => false,
      markProgress,
    });
    expect(result.ok).toBe(false);
    expect(markProgress).not.toHaveBeenCalled();
    expect(route).toHaveBeenCalledTimes(1);
    expect(route.mock.calls[0]![0].isEnd(bot.entity.position.floored())).toBe(false);
  });

  it("does not substitute the floor under a remote waypoint for a tight goal", async () => {
    for (const elevation of [65, 68, 73]) {
      const bot = makeVoxelBot({
        pos: new Vec3(0.5, 64, 0.5),
        blockAtName: (_x, y) => (y < 64 ? "stone" : "air"),
      });
      const store = new ObservationStore();
      const destination = { x: 0, y: elevation, z: 0 };
      const params = { activity: "travel", destination };
      const snap = readWorldSnapshot({
        bot,
        store,
        sequence: 1,
        serverLabel: "test",
        assignmentParams: params,
      });
      if (!snap.connected) throw new Error("no body");
      const result = await executeAtomicAction(
        bot,
        { action: "move_to", pos: destination },
        actionContext({ store }),
      );
      const reached = elevation === 65;
      expect(result.ok).toBe(reached);
      expect(Boolean(completion(params, snap, null))).toBe(reached);
      const history = new OptionHistory();
      history.observeDestinationHold(params, snap, 1);
      if (!reached) {
        expect(history.getActiveStallNotice(1, snap.nowMs)).toContain("floor");
        const menu = buildDecisionMenu(buildProjectedWorldView(snap, null), {
          intent: "Travel",
          params,
          rules: [],
          directive_revision: 1,
          created_at_ms: 0,
        });
        expect(menu.options.some((o) => o.id.startsWith("visit:"))).toBe(false);
      }
    }
  });

  it("keeps the route open across stacked floors even inside the requested radius in either direction", () => {
    for (const [start, goal] of [
      [64, 67],
      [67, 64],
    ] as const) {
      const bot = makeVoxelBot({
        pos: new Vec3(0.5, start, 0.5),
        blockAtName: (_x, y) => (y < 64 || y === 66 ? "stone" : "air"),
      });
      const params = {
        activity: "travel",
        destination: { x: 0, y: goal, z: 0 },
        until: { distance: 4 },
      };
      const store = new ObservationStore();
      const sense = () => {
        const snap = readWorldSnapshot({
          bot,
          store,
          sequence: 1,
          serverLabel: "test",
          assignmentParams: params,
        });
        if (!snap.connected) throw new Error("no body");
        return snap;
      };
      const view = sense();
      expect(completion(params, view, null)).toBeUndefined();
      const menu = buildDecisionMenu(buildProjectedWorldView(view, null), {
        intent: "Go upstairs or down",
        params,
        rules: [],
        directive_revision: 1,
        created_at_ms: 0,
      });
      expect(menu.options.some((o) => o.id.startsWith("visit:"))).toBe(true);
      bot.entity.position.y = goal;
      expect(completion(params, sense(), null)).toBeTruthy();
    }
  });

  it("requires live footing and the same player at the end of direct travel", async () => {
    let floor = true;
    const pos = new Vec3(4.5, 64, 0.5);
    const mate = { id: 5, uuid: "mate", position: pos.clone() };
    const bot = makeVoxelBot({
      pos: new Vec3(0.5, 64, 0.5),
      blockAtName: (_x, y) => (floor && y === 63 ? "stone" : "air"),
      players: { Sam: { entity: mate, username: "Sam" } },
    });
    const step = vi.spyOn(travel, "travelToTarget").mockImplementation(async () => {
      bot.entity.position = pos.clone();
      floor = false;
      return { ok: true, summary: "Path ended." };
    });
    const direct = (args: { player?: string; pos?: Vec3 }) =>
      executeAtomicAction(bot, { action: "move_to", ...args }, actionContext());
    try {
      expect(await direct({ pos })).toMatchObject({ ok: false, data: { arrived: false } });
      floor = true;
      bot.entity.position.set(0.5, 64, 0.5);
      step.mockImplementation(async () => {
        bot.entity.position = pos.clone();
        delete bot.players.Sam;
        return { ok: true, summary: "Path ended." };
      });
      expect((await direct({ player: "Sam" })).ok).toBe(false);
      bot.players.Sam = { username: "Sam", entity: mate } as unknown as Bot["players"][string];
      bot.entity.position.set(0.5, 64, 0.5);
      step.mockImplementation(async () => {
        bot.entity.position = pos.clone();
        bot.players.Sam!.entity = { ...mate, id: 8, uuid: "other" } as unknown as Bot["entity"];
        return { ok: true, summary: "Path ended." };
      });
      expect((await direct({ player: "Sam" })).ok).toBe(false);
    } finally {
      step.mockRestore();
    }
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
      actionContext({ store: new ObservationStore() }),
    );
    expect(snappedOutcome.data?.snapped_to).toEqual({ x: -2374, y: 76, z: -2531 });

    // Genuinely high mid-air target (>2 blocks above ground, not flying) still fast-fails with suggested_pos.
    const t0 = Date.now();
    const outcome = await executeAtomicAction(
      bot,
      { action: "move_to", pos: { x: -2374, y: 82, z: -2531 } },
      actionContext({ store: new ObservationStore() }),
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
        created_at_ms: 0,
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
        { open: "true", half: "bottom", facing, waterlogged: "false" },
        0,
      );
      leaf.position = p.floored();
      return leaf;
    };
    const moves = buildDoorAwareMovements(bot);
    function enters(from: Vec3) {
      return moves
        .getNeighbors(gridStep(from))
        .some((n) => n.x === 0 && n.y === 64 && n.z === 0);
    }
    expect(enters(origin)).toBe(false);
    expect(enters(new Vec3(z, 64, x))).toBe(true);
  }
});

describe("explicit destination progress", () => {
  it.each([
    [new Vec3(1.8, 62.5, 0.2), 1.5, false],
    [new Vec3(0.7, 64, 0.1), 0.5, false],
    [new Vec3(2, 64, 0), 2, true],
    [new Vec3(3.5, 64, 0), 4, true],
  ] as const)("keeps approach available until measured arrival at %s", (pos, distance, arrived) => {
    const bot = makeVoxelBot({ pos, blockAtName: (_x, y) => y < 64 ? "stone" : "air" });
    const params = { destination: { x: 0, y: 64, z: 0 }, until: { distance } };
    const snap = readWorldSnapshot({
      sequence: 1, bot, serverLabel: "smp", store: new ObservationStore(), assignmentParams: params,
    });
    if (!snap.connected) throw new Error("expected connected snapshot");
    const menu = buildDecisionMenu(buildProjectedWorldView(snap, null), {
      intent: "visit", rules: [], params, directive_revision: 1, created_at_ms: 0,
    });
    const choice = menu.actions.get("visit:0,64,0");
    if (arrived) {
      const jumping = { ...snap, controls: { ...snap.controls, grounded: false } };
      expect(completion(params, jumping, null)).toBeUndefined();
    }
    expect(Boolean(completion(params, snap, null))).toBe(arrived);
    expect(Boolean(choice)).toBe(!arrived);
    if (!arrived) expect(choice?.target?.arrivalRange).toBe(distance);
  });

  it("keeps moving inside the default stopping range for a precise destination", async () => {
    vi.useFakeTimers();
    const bot = makeVoxelBot({
      pos: new Vec3(0.9, 64, 0.1), blockAtName: (_x, y) => y < 64 ? "stone" : "air",
    });
    const attention = new AttentionController();
    let done = false;
    const work = moveContinuously(bot, "travel", () => ({pos: new Vec3(0, 64, 0)}),
      () => ({gait: "walk", spacing: "loose", attention}), () => false, { arrivalRange: 0.5 })
      .then(result => { done = true; return result; });
    await vi.advanceTimersByTimeAsync(100);
    const premature = done;
    bot.entity.position.x = 0.3;
    await vi.advanceTimersByTimeAsync(120);
    expect((await work).reason).toBe("arrived");
    expect(premature).toBe(false);
  });
});

it("reports one prolonged unmet hold, but excludes rest, completion, pauses and other worlds", () => {
  const history = new OptionHistory();
  history.observeProgress("same");
  const params = { destination: { x: 4, y: 62, z: 1 }, until: { distance: 1 } };
  const observe = (nowMs: number, position = new Vec3(0, 63, 0), world = 1, active = true) =>
    history.observeDestinationHold(active ? params : null, { position, nowMs, connection: 4, world }, 3);
  observe(0);
  observe(14_999);
  expect(history.takeStallAlert(3, 14_999)).toBe(false);
  observe(20_000, undefined, 2);
  observe(34_000, undefined, 2);
  expect(history.takeStallAlert(3, 34_000)).toBe(false);
  observe(60_000, undefined, 2);
  expect(history.getActiveStallNotice(3, 60_000)).toContain("4.24");
  expect(history.takeStallAlert(3, 60_000)).toBe(true);
  observe(130_000, undefined, 2);
  expect(history.takeStallAlert(3, 130_000)).toBe(false);
  observe(130_500, new Vec3(4, 62, 1), 2);
  expect(history.getActiveStallNotice(3, 130_500)).toBeUndefined();
  observe(131_000);
  observe(165_000, undefined, 1, false);
  observe(166_000);
  expect(history.getActiveStallNotice(3, 166_000)).toBeUndefined();
  const rest = { position: new Vec3(0, 0, 0), nowMs: 300_000, connection: 4, world: 1 };
  history.observeDestinationHold({partner:"Alex"}, rest, 3);
  history.observeDestinationHold({ ...params, allowed: ["hold"] }, rest, 3);
  history.observeDestinationHold({ ...params, allowed: ["hold"] }, {...rest, nowMs: 400_000}, 3);
  expect(history.getActiveStallNotice(3, 400_000)).toBeUndefined();
});

it("keeps a reachable lower tread while the avatar still overlaps the previous ledge", () => {
  const here = new Vec3(1.12, 64, 0.5);
  const landing = new Vec3(1.5, 63, 0.5);
  const bot = makeVoxelBot({
    pos: here,
    attachRealPathfinder: true,
    blockAtName: (x, y) => (y < (x < 1 ? 64 : 63) ? "stone" : "air"),
  });
  const planner = new Incremental3DPathPlanner();
  const result = planner.step(bot, buildDoorAwareMovements(bot, "cautious"), here, landing.floored());
  expect(result.state).toBe("ready");
  if (result.state !== "ready") throw Error("missing step");
  expect(advancePathCarrot(bot, here, result.path, 0).carrot).toEqual(landing);
  expect(advancePathCarrot(bot, landing, result.path, 0).carrot).toBeNull();
});

it.each(["north", "south", "east", "west"])(
  "uses the upper tread before turning on a %s stair",
  async (facing) => {
    const factory = (await import("prismarine-block")).default("1.21.4");
    const facingAxis = ({ north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] } as const)[facing]!;
    const [dx, dz] = facingAxis;
    const center = new Vec3(0.5, 64.5, 0.5);
    const here = center.offset(-dx * 0.32, 0, -dz * 0.32);
    const next = center.offset(dx + dz, 1.5, dz - dx);
    const bot = makeVoxelBot({
      pos: here,
      blockAtName: (x, y, z) => y < 64 || (x === Math.floor(next.x) && z === Math.floor(next.z) && y < next.y) ? "stone" : "air",
    });
    const get = bot.blockAt.bind(bot);
    const stair = factory.fromProperties(
      "stone_stairs",
      {
        facing,
        half: "bottom",
        shape: "straight",
        waterlogged: "false",
      },
      0,
    );
    stair.position = center.floored();
    bot.blockAt = (p) => (p.floored().equals(stair.position) ? stair : get(p));
    const tread = routePositions(bot, [next.floored()])[0]!;
    expect(tread.y).toBe(65);
    expect(tread.minus(center).dot(new Vec3(dx, 0, dz))).toBeGreaterThan(0);
    expect(hasClearance(bot, here, tread)).toBe(true);
    bot.entity.position = tread;
    expect(routePositions(bot, [next.floored()])).toEqual([next]);
  },
);

it("keeps the last half-step when cutting across the landing would clip a corner", async () => {
  const factory = (await import("prismarine-block")).default("26.1");
  const here = new Vec3(0.62, 64.5, 0.8);
  const landing = new Vec3(1.5, 65, 0.5);
  const bot = makeVoxelBot({
    pos: here,
    blockAtName: (x, y, z) => y < 64 || (x === 1 && (y === 64 || (z === 1 && y === 65)))
      ? "stone" : "air",
  });
  const get = bot.blockAt.bind(bot);
  const stair = factory.fromProperties("brick_stairs", {
    facing: "north", half: "bottom", shape: "straight", waterlogged: "false",
  }, 0);
  stair.position = here.floored();
  bot.blockAt = p => p.floored().equals(stair.position) ? stair : get(p);
  expect(hasClearance(bot, here, landing)).toBe(false);
  const tread = routePositions(bot, [landing.floored()])[0]!;
  expect(tread?.y).toBe(landing.y);
  expect(hasClearance(bot, here, tread)).toBe(true);
  expect(hasClearance(bot, tread, landing)).toBe(true);
  expect(advancePathCarrot(bot, here, [tread, landing], 0).carrot).toEqual(tread);
  const straight = here.offset(0, 0.5, -1);
  expect(routePositions(bot, [straight.floored()])).toEqual([straight.floored().offset(0.5, 0, 0.5)]);
});

it.each([
  [1, 0],
  [-1, 0],
  [1, 1],
  [-1, 1],
])("aligns within the starting cell before turning from side %i onto rise %i", (direction, rise) => {
  const here = new Vec3(0.5 + 0.455 * direction, 64, 0.5);
  const turn = new Vec3(0.5, 64, 0.5);
  const exit = new Vec3(0.5, 64 + rise, 1.5);
  let wall = false;
  const bot = makeVoxelBot({
    pos: here,
    blockAtName: (x, y, z) => {
      if (y < 64 || (z > 0 && (x !== 0 || y < 64 + rise || wall))) return "stone";
      return "air";
    },
  });
  expect(hasClearance(bot, here, exit)).toBe(false);
  const path = routePositions(bot, [exit.floored()]);
  expect(path).toEqual([turn, exit]);
  expect(advancePathCarrot(bot, here, path, 0).carrot).toEqual(turn);
  wall = true;
  const sealed = routePositions(bot, [exit.floored()]);
  expect(sealed).toEqual([exit]);
});

it.each([1, -1])(
  "executes a centering step through the native pathfinder tick from side %i",
  (direction) => {
    const bot = makeVoxelBot({
      pos: new Vec3(0.5 + direction * 0.455, 64, 0.5),
      attachRealPathfinder: true,
      blockAtName: (x, y, z) => (y < 64 || (z > 0 && x !== 0) ? "stone" : "air"),
    });
    const tickPhysics = installTestPhysics(bot);
    const detach = attachDoorNavigationHelper(bot);
    const reached = vi.fn();
    bot.on("goal_reached", reached);
    try {
      bot.pathfinder.setMovements(buildDoorAwareMovements(bot));
      bot.pathfinder.setGoal(new pathfinderPkg.goals.GoalBlock(0, 64, 2));
      bot.emit("physicsTick");
      expect(bot.controlState.forward).toBe(true);
      expect(Math.sign(bot.entity.yaw)).toBe(direction);
      for (let tick = 0; tick < 48 && !reached.mock.calls.length; tick++) {
        tickPhysics();
        bot.emit("physicsTick");
      }
      expect(bot.entity.position.floored()).toEqual(new Vec3(0, 64, 2));
      expect(reached).toHaveBeenCalledTimes(1);
      expect(bot.controlState.forward).toBe(false);
      expect(bot.dig).not.toHaveBeenCalled();
      expect(bot.placeBlock).not.toHaveBeenCalled();
    } finally {
      detach();
    }
  },
);

it("keeps a nearby final waypoint until the feet enter its cell from every direction", () => {
  const landing = new Vec3(-0.5, 64, 0.5);
  const bot = makeVoxelBot({ pos: landing, blockAtName: (_x, y) => (y < 64 ? "stone" : "air") });
  for (const [dx, dz] of [
    [0.52, 0],
    [-0.52, 0],
    [0, 0.52],
    [0, -0.52],
  ] as const) {
    const here = landing.offset(dx, 0, dz);
    bot.entity.position = here;
    expect(advancePathCarrot(bot, here, [landing], 0)).toMatchObject({ pathIndex: 0, carrot: landing });
    const inside = landing.offset(dx / 2, 0, dz / 2);
    bot.entity.position = inside;
    expect(advancePathCarrot(bot, inside, [landing], 0)).toEqual({ pathIndex: 1, carrot: null });
  }
});

it("only looks past a ledge if the actual next stride has support", () => {
  for (const dx of [-1, 1])
    for (const dz of [-1, 1]) {
      const here = new Vec3(0.08 * dx, 64, 0.48 * dz);
      const turn = new Vec3(1.5 * dx, 64, 1.5 * dz);
      const far = new Vec3(2.5 * dx, 64, 1.5 * dz);
      let filled = false;
      const bot = makeVoxelBot({
        pos: here,
        blockAtName: (x, y, z) => {
          const voidCell = Math.floor(1.5 * dx) === x && Math.floor(0.5 * dz) === z;
          return y < 64 && (filled || !voidCell) ? "stone" : "air";
        },
      });
      expect(resolveStride(bot, here, far.minus(here), true)).toBeNull();
      expect(clearStep(bot, far.minus(here))).toBe(false);
      expect(advancePathCarrot(bot, here, [turn, far], 0).carrot).toEqual(turn);
      filled = true;
      expect(advancePathCarrot(bot, here, [turn, far], 0).carrot).toEqual(far);
    }
});

it("retains a turn until a direct stride can clear the inside wall", () => {
  const turn = new Vec3(0.5, 64, 1.5);
  const exit = new Vec3(1.5, 64, 1.3);
  const bot = makeVoxelBot({
    pos: new Vec3(0.55, 64, 0.5),
    blockAtName: (x, y, z) => y < 64 || (x === 1 && z === 0) ? "stone" : "air",
  });
  for (const z of [0.5, 0.95]) {
    const here = new Vec3(0.55, 64, z);
    bot.entity.position = here;
    expect(hasClearance(bot, here, exit)).toBe(false);
    expect(advancePathCarrot(bot, here, [turn, exit], 0).carrot).toEqual(turn);
  }
  bot.entity.position = turn;
  expect(advancePathCarrot(bot, turn, [turn, exit], 0).carrot).toEqual(exit);
});

it("accounts for shallow support without stepping through a low ceiling", async () => {
  const factory = (await import("prismarine-block")).default("26.1");
  const from = new Vec3(0.5, 64, 0.5);
  const to = from.offset(2, 0, 0);
  let ceiling = false;
  const bot = makeVoxelBot({
    pos: from, blockAtName: (x, y) => y < 64 || (ceiling && x === 1 && y === 66) ? "stone" : "air",
  });
  const get = bot.blockAt.bind(bot);
  const step = factory.fromProperties("brick_slab", { type: "bottom", waterlogged: "false" }, 0);
  step.position = new Vec3(1, 64, 0);
  bot.blockAt = p => p.floored().equals(step.position) ? step : get(p);
  expect(hasClearance(bot, from, to)).toBe(true);
  ceiling = true;
  expect(hasClearance(bot, from, to)).toBe(false);
});

it.each(["1.21.4", "26.1"])("steps off a compound support from its lower rim on %s", async (version) => {
  const blocks = (await import("prismarine-block")).default(version);
  const from = new Vec3(-0.75, 32.4375, -0.03);
  const exit = from.offset(0, -0.4375, -1);
  const support = blocks.fromProperties("lantern", { hanging: "false", waterlogged: "false" }, 0);
  support.position = from.floored();
  const bot = makeVoxelBot({ pos: from, blockAtName: (_, y) => y < 32 ? "stone" : "air" });
  const read = bot.blockAt.bind(bot);
  bot.blockAt = (p) => p.floored().equals(support.position) ? support : read(p);
  expect(stepObstacle(bot, from, exit)).toBeNull();
  expect(resolveStride(bot, from, exit.minus(from), true)).toEqual(exit.minus(from));
});

it.each([1, -1])("plans the first turn at the actual height of a narrow support (%i)", async (side) => {
  const blocks = (await import("prismarine-block")).default("1.21.4");
  const here = new Vec3(0.5 + side * 0.2, 32.375, 0.64);
  const bot = makeVoxelBot({
    pos: here,
    attachRealPathfinder: true,
    blockAtName: (x, y, z) => y < 32 || (x === side && y === 32 && z === 0) ? "stone" : "air",
  });
  const pot = blocks.fromProperties("flower_pot", {}, 0);
  pot.position = here.floored();
  const read = bot.blockAt.bind(bot);
  bot.blockAt = (p) => p.floored().equals(pot.position) ? pot : read(p);
  const movements = buildDoorAwareMovements(bot, "cautious");
  const steps = movements.getNeighbors(gridStep(new Vec3(0, 33, 0)));
  expect(steps.some(p => p.x === side && p.z === 1)).toBe(false);
  expect(steps.some(p => p.x === 0 && p.z === 1)).toBe(true);
  const goal = new Vec3(side, 32, 7);
  const planner = new Incremental3DPathPlanner();
  const advance = () => planner.step(bot, movements, here, goal, { goalRange: 0 });
  let plan = advance();
  while (plan.state === "searching" && plan.slices < 32) plan = advance();
  expect(plan).toMatchObject({ state: "ready", status: "success" });
  if (plan.state !== "ready") return;
  const step = advancePathCarrot(bot, here, plan.path, 0).carrot!;
  expect(step.z).toBeGreaterThan(here.z);
  expect(resolveStride(bot, here, step.minus(here), true)).not.toBeNull();
});

it("rechecks the entire raised body over a narrow lip and rejects unsupported steps", () => {
  const from = new Vec3(0.1, 64.125, 0.5);
  const to = new Vec3(1.5, 64, 0.5);
  let ceiling = false;
  const bot = makeVoxelBot({
    pos: from,
    blockAtName: (_, y) => y < 64 || (ceiling && y === 66) ? "stone" : "air",
  });
  const read = bot.blockAt.bind(bot);
  const support = read(from.floored())!;
  support.shapes = [[0, 0, 0, 1, 0.125, 1], [0.5, 0.125, 0.25, 0.75, 0.5, 0.75]];
  bot.blockAt = (p) => p.floored().equals(support.position) ? support : read(p);
  expect(stepObstacle(bot, from, to)).toBeNull();
  ceiling = true;
  expect(stepObstacle(bot, from, to)).toBe("collision");
  ceiling = false;
  support.shapes[1]![4] = 0.875;
  expect(stepObstacle(bot, from, to)).toBe("collision");
  support.shapes = [[0.5, 0.125, 0.25, 0.75, 0.5, 0.75]];
  expect(stepObstacle(bot, from, to)).toBe("collision");
});

it("walks out from under a low beam before ascending, without walking through barriers", () => {
  const from = new Vec3(1.2, 60, 2.5);
  const step = new Vec3(1.3, 1, 0);
  let obstacle = false;
  const bot = makeVoxelBot({
    pos: from,
    blockAtName: (x, y) => y < 60 || (x === 0 && y === 62) || (x === 2 && y === 60) ||
      (obstacle && x === 2 && y === 61) ? "stone" : "air",
  });
  expect(hasClearance(bot, from, from.plus(step))).toBe(false);
  const approach = resolveStride(bot, from, step, true)!;
  expect(approach.x).toBeGreaterThan(0);
  expect(approach.y).toBe(0);
  expect(hasClearance(bot, from, from.plus(approach))).toBe(true);
  expect(resolveStride(bot, from, step, false)).toBeNull();
  obstacle = true;
  expect(resolveStride(bot, from, step, true)).toBeNull();
});

describe("evidence for departing a cell", () => {
  it("keeps adjacent space distinct from a physical exit at body height", () => {
    const pos = new Vec3(0.5, 20, 0.5);
    const bot = makeVoxelBot({
      pos,
      blockAtName: (x, y, z) => (y < 20 ? "stone" : !x && !z && y === 20 ? "oak_fence" : "air"),
    });
    const footing = assessCurrentFooting(bot, pos, []);
    expect(footing.adjacentStandingCells).toBe(8);
    expect(footing.walkableExits8Dir).toBe(0);
    expect(
      evaluateLocalCombatStep(bot, pos, {
        mode: "retreat",
        allThreats: [],
        primaryTargetPos: pos.offset(-1, 0, 0),
      }).stayInPlace,
    ).toBe(true);
    expect(stepObstacle(bot, pos, pos.offset(1, 0, 0))).toBe("collision");
    expect(resolveStride(bot, pos, new Vec3(1, 0, 0), true)).toBeNull();
  });

  it("follows a vertical climb one clear foothold at a time, without skipping a rung or crossing a beam", () => {
    const pos = new Vec3(0.5, 64.2, 0.5);
    let beam = false;
    const bot = makeVoxelBot({
      pos,
      blockAtName: (x, y) =>
        x !== 0 || y < 64 || (beam && y === 67) ? "stone" : y <= 68 ? "ladder" : "air",
    });
    const read = bot.blockAt.bind(bot);
    bot.blockAt = (cell) => {
      const block = read(cell);
      if (block?.name === "ladder") block.shapes = [[0.875, 0, 0, 1, 1, 1]];
      return block;
    };
    const search = [65, 66, 67, 68, 69].map((y) => new Vec3(0.93, y, 0.5));
    search.push(new Vec3(1.5, 69, 0.5));
    const path = routePositions(bot, search.map((node) => node.floored()));
    expect(search[0]).toEqual(new Vec3(0.93, 65, 0.5));
    expect(path.slice(0, 5).map((p) => p.x)).toEqual([0.5, 0.5, 0.5, 0.5, 0.5]);
    expect(path.map((p) => p.y)).toEqual([64, 65, 66, 67, 68, 69]);
    const climb = new Vec3(0.1, 3, 0);
    expect(climbStride(bot, pos, climb)).toEqual(new Vec3(0, 1, 0));
    expect(climbStride(bot, pos, climb.offset(1, 0, 0))).toBeNull();
    beam = true;
    expect(climbStride(bot, pos.offset(0, 0.1, 0), climb)).toBeNull();
  });

  it("never turns around to join a footstep already passed", () => {
    const pos = new Vec3(0.5, 64, 0.5);
    const player = { id: 4, uuid: "friend", position: pos.offset(1, 0, 0), onGround: true };
    const bot = makeVoxelBot({
      pos,
      players: { Friend: { entity: player } },
      blockAtName: (_, y) => (y < 64 ? "stone" : "air"),
    });
    const store = new ObservationStore();
    const trail = store.mobility.companion;
    observeFootstep(bot, store, "Friend", 1000);
    const owner = trail.owner!;
    expect(nextFootstep(bot, store, owner, 1010)).toEqual(player.position);
    bot.entity.position = player.position.clone();
    player.position = player.position.offset(2, 0, 0);
    observeFootstep(bot, store, "Friend", 1150);
    bot.entity.position = bot.entity.position.offset(0, 0, 1);
    expect(nextFootstep(bot, store, owner, 1200)).toBeUndefined();
    expect(trail.steps.map((p) => p.pos)).toEqual([player.position]);
  });

  it("records gaps and replacement, and never replays a different player's path", () => {
    const pos = new Vec3(0.5, 64, 0.5);
    const alice = { id: 2, uuid: "one", position: pos.offset(1, 0, 0), onGround: true };
    const bob = { id: 3, uuid: "two", position: pos.offset(0, 0, 1), onGround: true };
    let wall = false;
    const bot = makeVoxelBot({
      pos,
      players: { Alice: { entity: alice }, Bob: { entity: bob } },
      blockAtName: (x, y) => (y < 64 || (wall && x === 1 && y === 65) ? "stone" : "air"),
    });
    const store = new ObservationStore();
    const trail = store.mobility.companion;
    const owner = store.entityRef(alice.id, alice.uuid)!;
    observeFootstep(bot, store, "Alice", 1000);
    expect(nextFootstep(bot, store, owner, 1100)).toEqual(alice.position);
    wall = true;
    alice.position = pos.offset(2, 0, 0);
    observeFootstep(bot, store, "Alice", 1200);
    expect(trail.steps.length).toBe(1);
    wall = false;
    observeFootstep(bot, store, "Alice", 1300);
    expect(trail.steps.map((step) => step.segment)).toEqual([0, 1]);
    store.markBlockReplacement(new Vec3(1, 63, 0), 123);
    expect(nextFootstep(bot, store, owner, 1400)).toBeUndefined();
    expect(trail.steps).toHaveLength(1);
    observeFootstep(bot, store, "Bob", 1500);
    expect(nextFootstep(bot, store, owner, 1600)).toBeUndefined();
    expect(trail.steps).toHaveLength(1);
    bob.position = pos.offset(9, 0, 0);
    observeFootstep(bot, store, "Bob", 1650);
    expect(trail.steps).toHaveLength(1);
    expect(trail.steps[0]?.pos).toEqual(bob.position);
    expect(nextFootstep(bot, store, trail.owner!, 15000)).toBeUndefined();
    store.mobility.resetForWorld();
    expect(trail.steps).toHaveLength(0);
  });

  it("retains a bad edge when the goal moves but releases it when the edge changes", () => {
    const from = new Vec3(0.6, -11, 2.4);
    const to = from.offset(1, 0, 0);
    const store = new ObservationStore();
    const obstacles = store.mobility.obstacles;
    obstacles.record(from, to, 1000);
    store.markBlockReplacement(to.offset(20, 0, 0).floored(), 1);
    expect(obstacles.penalty(from, to, 2000)).toBeGreaterThan(0);
    expect(obstacles.penalty(to, from, 2000)).toBe(0);
    store.markBlockReplacement(to.floored(), 2);
    expect(obstacles.penalty(from, to, 2000)).toBe(0);
    const guard = new GoalProgressGuard();
    for (let i = 0; i < 2; i++) {
      guard.observePosition(from, to.offset(i * 5, 0, 0), 0, 0, i * 1000);
      guard.recordPlanResult(
        { state: "blocked", reason: "no_path", visitedNodes: 1, bestDistM: 9 },
        from,
        i * 1000,
      );
    }
    expect(guard.checkBlocked(2500).blocked).toBe(true);
  });

  it("protects a gate that was replaced after a verified opening", async () => {
    let open = false;
    const pos = new Vec3(1, 64, 0);
    const store = new ObservationStore();
    const bot = makeVoxelBot({
      pos: pos.offset(-1, 0, 0),
      blockAtName: () => "oak_fence_gate",
      blockProps: () => ({ open }),
    });
    bindRemovalRules(bot, {
      scope: () => ({ task: "test", protectedCells: new Set() }),
      ref: (p) => store.blockRef(p),
      notify: () => {},
    });
    const after = await toggleDoor(bot, readDoor(bot, bot.blockAt(pos))!, async () => {
      open = true;
    });
    expect(after?.open).toBe(true);
    store.markBlockReplacement(pos, 44);
    expect(sameDoor(bot, after!)).toBe(false);
    const click = vi.fn();
    expect(await toggleDoor(bot, after!, click)).toBeUndefined();
    expect(click).not.toHaveBeenCalled();
  });
});

it.each(["1.21.4", "26.1"])("plans and verifies a stop on the actual tread in %s", async (version) => {
  const blocks = (await import("prismarine-block")).default(version);
  const here = new Vec3(0.5, 32, 0.5);
  const bot = makeVoxelBot({
    pos: here,
    attachRealPathfinder: true,
    blockAtName: (_, y) => y < 32 ? "stone" : "air",
  });
  const stair = blocks.fromProperties("stone_brick_stairs", {
    facing: "east", half: "bottom", shape: "straight", waterlogged: "false",
  }, 0);
  const target = new Vec3(2, 32, 0);
  stair.position = target;
  const read = bot.blockAt.bind(bot);
  bot.blockAt = (p) => p.floored().equals(target) ? stair : read(p);
  const planner = new Incremental3DPathPlanner();
  const movements = buildDoorAwareMovements(bot, "cautious");
  const advance = () => planner.step(bot, movements, here, target, { goalRange: 0 });
  let plan = advance();
  while (plan.state === "searching" && plan.slices < 32) plan = advance();
  expect(plan).toMatchObject({ state: "ready", status: "success" });
  if (plan.state !== "ready") return;
  expect(plan.path.at(-1)?.floored()).toEqual(target.offset(0, 1, 0));
  bot.entity.position = target.offset(0.6, 1, 0.5);
  expect(occupiesLanding(bot, target)).toBe(true);
  const outcome = await executeAtomicAction(bot, { action: "move_to", pos: target, mode: "exact" }, actionContext());
  expect(outcome.data).toMatchObject({ target_cell_reached: true, arrived: true });
  bot.entity.position = target.offset(0.12, 1, 0.5);
  expect(occupiesLanding(bot, target)).toBe(false);
  bot.entity.position = target.offset(0.6, 2, 0.5);
  expect(occupiesLanding(bot, target)).toBe(false);
});
