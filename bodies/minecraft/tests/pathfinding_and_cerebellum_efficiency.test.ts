import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { moveContinuously } from "../src/action/skills/mobility/locomotion.js";
import { travelToTarget } from "../src/action/skills/mobility/travel.js";
import {
  buildDoorAwareMovements,
  openClosedDoorAlongPath,
} from "../src/action/skills/primitives/navigation.js";
import { executeAtomicAction } from "../src/action/space.js";
import { rejectAction } from "../src/action/evidence.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView, projectPerceptionFrame } from "../src/projection/perception_frame.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { createFakeBot } from "./fixtures/world.js";

function createTestWorldBot(options: {
  startPos: Vec3;
  floorY?: number;
  overrides?: Map<string, { name: string; props?: Record<string, unknown> }>;
  inventory?: Array<{ name: string; count: number; slot?: number }>;
  heldItem?: { name: string; count: number } | null;
  entities?: Record<string, unknown>;
  players?: Record<string, unknown>;
  isSleeping?: boolean;
  onActivateBlock?: (block: { name: string; position: Vec3; props: Record<string, unknown> }) => void;
}): Bot {
  const floorY = options.floorY ?? 64;
  const overrides = options.overrides ?? new Map();
  const EMPTY = new Set(["air", "cave_air", "void_air", "water", "lava", "torch", "wheat", "carrots"]);
  const mcData = getMinecraftRegistry(null);

  const invItems = (options.inventory ?? [{ name: "iron_sword", count: 1 }]).map((item, idx) => ({
    name: item.name,
    count: item.count,
    type: mcData.itemsByName[item.name]?.id ?? 700 + idx,
    slot: item.slot ?? 36 + idx,
  }));
  const bot = createFakeBot({ invItems });
  bot.entity.position = options.startPos.clone();
  bot.health = 20;
  bot.food = 20;
  bot.foodSaturation = 5;
  (bot as unknown as { isSleeping: boolean }).isSleeping = options.isSleeping ?? false;
  if (options.heldItem !== undefined) {
    (bot as unknown as { heldItem: unknown }).heldItem = options.heldItem
      ? {
          name: options.heldItem.name,
          count: options.heldItem.count,
          type: mcData.itemsByName[options.heldItem.name]?.id ?? 950,
          slot: 36,
        }
      : null;
  }

  const controlState: Record<string, boolean> = {
    forward: false,
    back: false,
    left: false,
    right: false,
    jump: false,
    sprint: false,
    sneak: false,
  };
  (bot as unknown as { controlState: Record<string, boolean> }).controlState = controlState;
  (bot as unknown as { setControlState: (s: string, v: boolean) => void }).setControlState = (
    state: string,
    value: boolean,
  ) => {
    controlState[state] = value;
  };
  (bot as unknown as { lookAt: (p: Vec3) => Promise<void> }).lookAt = async () => {};
  (bot as unknown as { look: (y: number, p: number) => Promise<void> }).look = async () => {};
  (bot as unknown as { activateBlock: (b: unknown) => Promise<void> }).activateBlock = async (
    block: unknown,
  ) => {
    const b = block as { name: string; position: Vec3 };
    const key = `${Math.floor(b.position.x)},${Math.floor(b.position.y)},${Math.floor(b.position.z)}`;
    const entry = overrides.get(key);
    if (entry && entry.props) {
      entry.props.open = true;
    }
    options.onActivateBlock?.({
      name: b.name,
      position: b.position,
      props: entry?.props ?? {},
    });
  };
  (bot as unknown as { equip: (item: unknown, dest?: string) => Promise<void> }).equip = async (
    item: unknown,
    dest?: string,
  ) => {
    if (!dest || dest === "hand") {
      (bot as unknown as { heldItem: unknown }).heldItem = item;
    }
  };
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

  (bot as unknown as { blockAt: (p: Vec3) => unknown }).blockAt = (pos: Vec3) => {
    const x = Math.floor(pos.x);
    const y = Math.floor(pos.y);
    const z = Math.floor(pos.z);
    const entry = overrides.get(`${x},${y},${z}`);
    const name = entry?.name ?? (y < floorY ? "stone" : "air");
    const isEmpty = EMPTY.has(name);
    const isFarmland = name === "farmland" || name === "dirt_path";
    const isDoor = name.endsWith("_door") || name.endsWith("_fence_gate") || name.endsWith("_trapdoor");
    const props = entry?.props ?? {};
    const open = props.open === true;
    return {
      name,
      type: mcData.blocksByName[name]?.id ?? (isEmpty ? 0 : 1),
      boundingBox: isEmpty || (isDoor && open) ? "empty" : "block",
      shapes: isEmpty || (isDoor && open)
        ? []
        : isFarmland
          ? [[0, 0, 0, 1, 0.9375, 1]]
          : [[0, 0, 0, 1, 1, 1]],
      position: new Vec3(x, y, z),
      skyLight: isEmpty ? 15 : 0,
      light: isEmpty ? 15 : 4,
      getProperties: () => ({ ...props }),
    };
  };

  return bot;
}

describe("Pathfinding fixes and Cerebellum efficiency (ADR 0033)", () => {
  it("1. openClosedDoorAlongPath automatically opens closed wooden doors and fence gates along an S1 path", async () => {
    const activated: string[] = [];
    const overrides = new Map<string, { name: string; props?: Record<string, unknown> }>([
      ["3,64,0", { name: "oak_door", props: { open: false, half: "lower", facing: "east" } }],
      ["3,65,0", { name: "oak_door", props: { open: false, half: "upper", facing: "east" } }],
      ["5,64,0", { name: "oak_fence_gate", props: { open: false, facing: "north" } }],
    ]);
    const bot = createTestWorldBot({
      startPos: new Vec3(1.5, 64, 0.5),
      overrides,
      onActivateBlock: (b) => {
        activated.push(`${b.name}@${b.position.x},${b.position.y},${b.position.z}`);
      },
    });
    const cooldown = new Map<string, number>();
    const state = { openingInFlight: false, lastPruneMs: 0 };

    const pathNodes = [
      { x: 1, y: 64, z: 0 },
      { x: 2, y: 64, z: 0 },
      { x: 3, y: 64, z: 0 },
      { x: 4, y: 64, z: 0 },
      { x: 5, y: 64, z: 0 },
    ];
    const openedFirst = openClosedDoorAlongPath(bot, pathNodes, 0, cooldown, state, 1_000);
    expect(openedFirst).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(activated).toEqual(["oak_door@3,64,0"]);
    expect(overrides.get("3,64,0")?.props?.open).toBe(true);

    // Move closer to the fence gate and verify it opens on the next tick too.
    bot.entity.position = new Vec3(4.2, 64, 0.5);
    const openedGate = openClosedDoorAlongPath(bot, pathNodes, 2, cooldown, state, 2_500);
    expect(openedGate).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(activated).toEqual(["oak_door@3,64,0", "oak_fence_gate@5,64,0"]);
    expect(overrides.get("5,64,0")?.props?.open).toBe(true);
  });

  it("2. buildDoorAwareMovements removes farmland from blocksToAvoid and applies soft +2.5 step penalty without blocking S1 on y=63.9375", async () => {
    const overrides = new Map<string, { name: string; props?: Record<string, unknown> }>();
    for (let x = 0; x <= 6; x++) {
      overrides.set(`${x},63,0`, { name: "farmland" });
    }
    const bot = createTestWorldBot({
      startPos: new Vec3(0.5, 63.9375, 0.5),
      floorY: 64,
      overrides,
    });
    const mcData = getMinecraftRegistry(bot);
    const movements = buildDoorAwareMovements(bot, "normal");
    const farmlandId = mcData.blocksByName["farmland"]?.id;
    expect(farmlandId).toBeDefined();
    expect(movements.blocksToAvoid.has(farmlandId!)).toBe(false);

    // Soft step penalty for standing on farmland (air block directly above farmland) is +2.5
    const stepBlock = bot.blockAt(new Vec3(2, 64, 0));
    expect(stepBlock?.name).toBe("air");
    const penalty = movements.exclusionAreasStep.reduce(
      (sum, fn) => sum + fn(stepBlock as never),
      0,
    );
    expect(penalty).toBeGreaterThanOrEqual(2.5);

    // Verify S1 moveContinuously on farmland y=63.9375 walks forward without sprint-jumping or instant false block
    const jumpSeen: boolean[] = [];
    const origSetControl = bot.setControlState.bind(bot);
    (bot as unknown as { setControlState: (s: string, v: boolean) => void }).setControlState = (
      s: string,
      v: boolean,
    ) => {
      if (s === "jump" && v) jumpSeen.push(true);
      origSetControl(s, v);
    };

    const controller = new AbortController();
    let tick = 0;
    const timer = setInterval(() => {
      tick += 1;
      bot.entity.position = new Vec3(0.5 + tick * 0.8, 63.9375, 0.5);
      if (tick >= 4) {
        clearInterval(timer);
      }
    }, 35);

    const attentionStub = {
      clearAmbientTarget: () => {},
      request: () => {},
      release: () => {},
      setAmbientTarget: () => {},
      step: () => ({ yaw: 0, pitch: 0 }),
    } as never;
    const outcome = await moveContinuously(
      bot,
      "travel",
      () => ({ pos: new Vec3(3.5, 63.9375, 0.5), name: "farmland_edge" }),
      () => ({
        gait: "run",
        spacing: "normal",
        attention: attentionStub,
        allowAmbientDrift: false,
      }),
      () => controller.signal.aborted,
    );
    clearInterval(timer);

    expect(outcome.reason).toBe("arrived");
    expect(jumpSeen.length).toBe(0);
  });

  it("3. travelToTarget exits quickly after 2 consecutive zero-progress hops instead of spinning 8 hops", async () => {
    const bot = createTestWorldBot({
      startPos: new Vec3(0.5, 64, 0.5),
    });
    let gotoCalls = 0;
    (bot as unknown as { pathfinder: unknown }).pathfinder = {
      setMovements: vi.fn(),
      setGoal: vi.fn(),
      stop: vi.fn(),
      isMoving: () => false,
      getPathTo: () => ({ status: "noPath", path: [] }),
      goto: async () => {
        gotoCalls += 1;
      },
    };
    const res = await travelToTarget(bot, new Vec3(45, 64, 0), {
      arrivalRange: 2,
      timeoutMs: 8_000,
      isCancelled: () => false,
    });
    expect(res.ok).toBe(false);
    expect(gotoCalls).toBeLessThanOrEqual(4);
  });

  it("does not load the packet catalog for actions without manual packet requirements", () => {
    const bot = createTestWorldBot({ startPos: new Vec3(0.5, 64, 0.5), floorY: 64 });
    let reads = 0;
    Object.defineProperty(bot, "registry", {
      value: {
        get protocol() {
          reads++;
          return null;
        },
      },
    });
    Object.defineProperty(bot, "protocolVersion", { value: 769 });
    expect(rejectAction(bot, { action: "move_to", pos: { x: 0, y: 68, z: 0 } })).toBeUndefined();
    expect(reads).toBe(0);
    expect(rejectAction(bot, { action: "look", yaw: 1 })).toContain("unavailable");
    expect(reads).toBeGreaterThan(0);
  });

  it("4. act(move_to) fast-fails in <50ms on floating mid-air targets and returns suggested_pos on solid ground", async () => {
    const bot = createTestWorldBot({
      startPos: new Vec3(0.5, 64, 0.5),
      floorY: 64,
    });
    const store = new ObservationStore();
    const t0 = Date.now();
    const outcome = await executeAtomicAction(
      bot,
      {
        action: "move_to",
        pos: { x: 10, y: 68, z: 0 }, // 4 blocks above solid stone floor at y=63 (standing y=64)
      },
      {
        store,
        isCancelled: () => false,
        markProgress: () => {},
      },
    );
    const elapsedMs = Date.now() - t0;

    expect(outcome.ok).toBe(false);
    expect(elapsedMs).toBeLessThan(100);
    const moveData = outcome.data as {
      blocked_reason?: string;
      suggested_pos?: { x: number; y: number; z: number };
    };
    expect(moveData.blocked_reason).toContain("no solid floor under");
    expect(moveData.suggested_pos).toEqual({
      x: 10,
      y: 64,
      z: 0,
    });
  });

  it("5. holding filled_map does NOT emit use:filled_map while empty map still emits use:map", () => {
    const botFilled = createTestWorldBot({
      startPos: new Vec3(0.5, 64, 0.5),
      inventory: [{ name: "filled_map", count: 1, slot: 36 }],
      heldItem: { name: "filled_map", count: 1 },
    });
    const snapFilled = readWorldSnapshot({
      sequence: 1,
      bot: botFilled,
      serverLabel: "smp",
      store: new ObservationStore(),
    });
    if (!snapFilled.connected) throw new Error("expected connected snapshot");
    const viewFilled = buildProjectedWorldView(snapFilled, null);
    const menuFilled = buildDecisionMenu(viewFilled, {
      intent: "Explore nearby",
      rules: [],
      params: {},
      directive_revision: 1,
    });
    expect(menuFilled.options.some((o) => o.id === "use:filled_map")).toBe(false);

    const botEmptyMap = createTestWorldBot({
      startPos: new Vec3(0.5, 64, 0.5),
      inventory: [{ name: "map", count: 1, slot: 36 }],
      heldItem: { name: "map", count: 1 },
    });
    const snapEmpty = readWorldSnapshot({
      sequence: 1,
      bot: botEmptyMap,
      serverLabel: "smp",
      store: new ObservationStore(),
    });
    if (!snapEmpty.connected) throw new Error("expected connected snapshot");
    const viewEmpty = buildProjectedWorldView(snapEmpty, null);
    const menuEmpty = buildDecisionMenu(viewEmpty, {
      intent: "Map the area",
      rules: [],
      params: {},
      directive_revision: 1,
    });
    expect(menuEmpty.options.some((o) => o.id === "use:map")).toBe(true);
  });

  it("6. omits gait when stationary, omits both gait and gaze while sleeping safely, and keeps gaze when awake standing", () => {
    const botAwake = createTestWorldBot({
      startPos: new Vec3(0.5, 64, 0.5),
      isSleeping: false,
    });
    const snapAwake = readWorldSnapshot({
      sequence: 1,
      bot: botAwake,
      serverLabel: "smp",
      store: new ObservationStore(),
    });
    if (!snapAwake.connected) throw new Error("expected connected snapshot");
    const viewAwake = buildProjectedWorldView(snapAwake, null);
    const menuAwake = buildDecisionMenu(viewAwake, {
      intent: "Wait right here calmly",
      rules: [],
      params: { allowed: ["hold"] },
      directive_revision: 1,
    });
    expect(menuAwake.options.map((o) => o.id)).toEqual(["hold_position"]);
    expect(menuAwake.axes.some((a) => a.name === "gait")).toBe(false);
    expect(menuAwake.axes.some((a) => a.name === "gaze")).toBe(true);

    const botSleeping = createTestWorldBot({
      startPos: new Vec3(0.5, 64, 0.5),
      isSleeping: true,
    });
    const snapSleep = readWorldSnapshot({
      sequence: 1,
      bot: botSleeping,
      serverLabel: "smp",
      store: new ObservationStore(),
    });
    if (!snapSleep.connected) throw new Error("expected connected snapshot");
    const viewSleep = buildProjectedWorldView(snapSleep, null);
    const menuSleep = buildDecisionMenu(viewSleep, {
      intent: "Sleep through the night",
      rules: [],
      params: {},
      directive_revision: 1,
    });
    expect(menuSleep.options.map((o) => o.id)).toEqual(["hold_position"]);
    expect(menuSleep.axes).toEqual([]);
  });

  it("7. buckets recover_corpse despawn ETA to 30s steps and keeps far-underground unknown mobs out of summary_text churn", () => {
    const nowMs = Date.now();
    const store = new ObservationStore();
    store.lastDeath = {
      pos: new Vec3(12, 64, 0),
      dimension: "overworld",
      at: nowMs - 17_000,
      despawnAtMs: nowMs + 283_000,
      inventory: { iron_pickaxe: 1 },
      recovered: false,
    };
    const undergroundSkeleton = {
      id: 777,
      name: "skeleton",
      type: "mob",
      position: new Vec3(14.3, 52, 0.2), // dy = -12, dist > 12m, blocked underground
      velocity: new Vec3(0, 0, 0),
      height: 1.99,
      isValid: true,
    };
    const bot = createTestWorldBot({
      startPos: new Vec3(0.5, 64, 0.5),
      floorY: 64,
      entities: { "777": undergroundSkeleton },
    });

    const snap1 = readWorldSnapshot({ sequence: 1, bot, serverLabel: "smp", store });
    const frame1 = projectPerceptionFrame({
      snapshot: snap1,
      blueprintProgress: null,
      activeExecution: null,
      controlRevision: 0,
      redactor: new SecretRedactor([]),
      assignment: {
        directive_revision: 1,
        intent: "Wait indoors",
        rules: [],
        params: {},
      },
    });

    undergroundSkeleton.position = new Vec3(14.7, 52, 0.2);
    const snap2 = readWorldSnapshot({ sequence: 2, bot, serverLabel: "smp", store });
    const frame2 = projectPerceptionFrame({
      snapshot: snap2,
      blueprintProgress: null,
      activeExecution: null,
      controlRevision: 0,
      redactor: new SecretRedactor([]),
      assignment: {
        directive_revision: 1,
        intent: "Wait indoors",
        rules: [],
        params: {},
      },
    });

    expect(frame1.summary_text).not.toContain("skeleton");
    expect(frame2.summary_text).not.toContain("skeleton");
    const threats1 = (frame1.state as { threats?: Array<{ name: string; distance_m: number }> }).threats ?? [];
    expect(threats1.some((t) => t.name === "skeleton" && Number.isInteger(t.distance_m))).toBe(true);

    const corpseOpt = frame1.options.find((o) => o.id === "recover_corpse");
    expect(corpseOpt).toBeDefined();
    expect(corpseOpt!.label).toMatch(/despawn ~\d+s/);
    const etaMatch = corpseOpt!.label.match(/despawn ~(\d+)s/);
    expect(Number(etaMatch![1]) % 30).toBe(0);
  });
});
