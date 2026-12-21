import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { afterEach, expect, it, vi } from "vitest";
import { AttentionController } from "../src/action/attention.js";
import { applyMovementControls } from "../src/action/skills/mobility/movement_controls.js";
import { moveContinuously } from "../src/action/skills/mobility/locomotion.js";
import {
  advancePathCarrot,
  Incremental3DPathPlanner,
} from "../src/action/skills/mobility/path_planner.js";
import {
  buildDoorAwareMovements,
  routeNodePosition,
  routePositions,
} from "../src/action/skills/primitives/navigation.js";
import { observeFootstep } from "../src/observation/ingest/footsteps.js";
import {
  canWalkDirectly,
  hasClearance,
  resolveStride,
  routeDeparture,
} from "../src/observation/read/clearance.js";
import { reachedLanding } from "../src/observation/read/destination.js";
import { nextFootstep } from "../src/observation/read/footsteps.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { installTestPhysics } from "./fixtures/navigation.js";
import { gridStep, makeVoxelBot } from "./fixtures/voxel_navigation.js";

afterEach(() => {
  vi.useRealTimers();
});

it("uses the same live landing for a late walk and for its final step", () => {
  const feet = new Vec3(-0.25, 64, 2.5);
  const target = feet.offset(1.25, 0, 0);
  let loaded = true;
  const bot = makeVoxelBot({
    pos: feet,
    blockAtName: (x, y) => {
      if (!loaded && x === 1) return null;
      return y === 63 || y === 67 ? "stone" : "air";
    },
  });
  bot.entity.onGround = true;
  expect(reachedLanding(bot, target, 1.24)).toBe(false);
  expect(reachedLanding(bot, target, 1.25)).toBe(true);
  expect(reachedLanding(bot, target.offset(0, 4, 0), 5)).toBe(false);
  bot.entity.onGround = false;
  expect(reachedLanding(bot, target, 1.25)).toBe(false);
  bot.entity.onGround = true;
  loaded = false;
  expect(reachedLanding(bot, target, 1.25)).toBe(false);
});

it.each([
  ["stonecutter", 9 / 16, 1, 0],
  ["cake", 1 / 2, 0, 1],
  ["lantern", 9 / 16, -1, 0],
  ["flower_pot", 6 / 16, 0, -1],
] as const)("leaves the %s tread without steering back", async (name, height, x, z) => {
  const support = (await import("prismarine-block")).default("1.21.4")
    .fromProperties(name, name === "lantern" ? { hanging: "false" } : {}, 0);
  const cell = new Vec3(0, 64, 0);
  const landing = cell.offset(0.5, height, 0.5);
  const exit = cell.offset(x + 0.5, 0, z + 0.5);
  const here = landing.offset(z * 0.12, 0, -x * 0.12);
  const bot = makeVoxelBot({ pos: here, blockAtName: (_x, y) => (y < 64 ? "stone" : "air") });
  const read = bot.blockAt.bind(bot);
  support.position = cell;
  bot.blockAt = (p) => (p.floored().equals(cell) ? support : read(p));

  const node = cell.offset(0, 1, 0);
  const path = routePositions(bot, [node, exit.floored()]);
  expect(path).toEqual([landing, exit]);
  expect(advancePathCarrot(bot, here, path, 0)).toEqual({ pathIndex: 1, carrot: exit });

  bot.entity.position = exit;
  expect(routeNodePosition(bot, node)).toEqual(landing);
});

it.each(["1.21.4", "26.1"])("checks the same turn at departure and later in %s", async (version) => {
  const cell = new Vec3(0, 64, 0);
  const support = (await import("prismarine-block")).default(version)
    .fromProperties("flower_pot", {}, 0);
  support.position = cell;
  const bot = makeVoxelBot({
    pos: cell.offset(-1.5, 0, 0.5),
    blockAtName: (x, y, z) => y < 64 || (x === 1 && y === 64 && z === 0) ? "stone" : "air",
  });
  const read = bot.blockAt.bind(bot);
  bot.blockAt = (p) => (p.floored().equals(cell) ? support : read(p));
  const moves = buildDoorAwareMovements(bot, "cautious");
  const source = gridStep(cell.offset(0, 1, 0));
  for (const position of [bot.entity.position, cell.offset(0.5, 6 / 16, 0.5)]) {
    bot.entity.position = position;
    const steps = moves.getNeighbors(source);
    expect(steps.some((step) => step.x === 1 && step.z === 1)).toBe(false);
    expect(steps.some((step) => step.x === 0 && step.z === 1)).toBe(true);
  }
});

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
      expect(canWalkDirectly(bot, far.minus(here))).toBe(false);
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

it.each([[1, 0], [0, -1], [-1, 0], [0, 1]])(
  "keeps steering past a crossed downhill centre without consuming the landing (%i, %i)",
  (dx, dz) => {
    const landing = new Vec3(0.5, 64, 0.5);
    const here = landing.offset(dx * 0.14, 0.7, dz * 0.14);
    const exit = landing.offset(dx, -1, dz);
    const bot = makeVoxelBot({
      pos: here,
      blockAtName: (x, y, z) => (y < 64 - (x * dx + z * dz) ? "stone" : "air"),
    });
    bot.entity.onGround = false;
    bot.entity.velocity = new Vec3(dx * 0.15, -0.2, dz * 0.15);
    const advance = (path: Vec3[]) => advancePathCarrot(bot, here, path, 0);
    const drop = new Vec3(here.x, landing.y, here.z);
    expect(advance([landing, exit])).toEqual({ pathIndex: 0, carrot: exit });
    expect(advance([landing])).toEqual({ pathIndex: 0, carrot: drop });
    expect(advance([landing, exit.offset(dx, -1, dz)])).toEqual({ pathIndex: 0, carrot: drop });
    const read = bot.blockAt.bind(bot);
    bot.blockAt = point => point.floored().equals(exit.floored()) ? null : read(point);
    expect(advance([landing, exit])).toEqual({ pathIndex: 0, carrot: drop });
    const floor = exit.offset(0, -1, 0).floored();
    bot.blockAt = point => {
      const block = read(point);
      if (block && point.floored().equals(floor)) block.name = "magma_block";
      return block;
    };
    expect(advance([landing, exit])).toEqual({ pathIndex: 0, carrot: drop });
    bot.blockAt = read;
    bot.entity.velocity.y = 0.2;
    expect(advance([landing, exit]).carrot).toEqual(landing);
  },
);

it.each([[1, 0], [0, -1], [-1, 0], [0, 1]])(
  "steps off an overlapping tread before crossing a lower ceiling (%i, %i)",
  async (dx, dz) => {
    const landing = new Vec3(0.5, 64, 0.5);
    const here = landing.offset(-dx * 0.27, 0.5, -dz * 0.27);
    const exit = landing.offset(dx, -0.5, dz);
    const slab = (await import("prismarine-block")).default("1.21.4")
      .fromProperties("brick_slab", { type: "bottom", waterlogged: "false" }, 0);
    const bot = makeVoxelBot({
      pos: here,
      blockAtName: (x, y, z) => {
        const along = x * dx + z * dz;
        const floor = along > 0 ? 63 : 64;
        if (along !== 0 && y === floor) return "brick_slab";
        return y < floor || y >= floor + 3 ? "stone" : "air";
      },
    });
    const read = bot.blockAt.bind(bot);
    bot.blockAt = p => {
      const block = read(p);
      if (block?.name === "brick_slab") block.shapes = slab.shapes;
      return block;
    };
    expect(hasClearance(bot, here, exit)).toBe(false);
    expect(routeDeparture(bot, here, exit, {})).toEqual(landing);
    const path = routePositions(bot, [exit.floored().offset(0, 1, 0)]);
    expect(path).toEqual([landing, exit]);
    expect(advancePathCarrot(bot, here, path, 0).carrot).toEqual(landing);
    bot.entity.position = landing;
    expect(advancePathCarrot(bot, landing, path, 0).carrot).toEqual(exit);
    bot.entity.position = here;
    bot.blockAt = p => p.floored().equals(landing.offset(0, -1, 0)) ? null : read(p);
    expect(routeDeparture(bot, here, exit, {})).toBeNull();
  },
);

it("holds the approach through the jump apex and can turn while descending onto support", () => {
  const landing = new Vec3(0.5, 65, 0.5);
  const exit = landing.offset(1, 1, 0);
  const here = landing.offset(-0.4, 0.2, 0);
  const bot = makeVoxelBot({
    pos: here,
    blockAtName: (x, y) => y < x + 65 ? "stone" : "air",
  });
  bot.entity.onGround = false;
  const advance = () => advancePathCarrot(bot, here, [landing, exit], 0);
  bot.entity.velocity = new Vec3(0.1, 0, 0);
  expect(advance()).toEqual({ pathIndex: 0, carrot: landing });
  bot.entity.velocity.y = -0.08;
  expect(advance()).toEqual({ pathIndex: 1, carrot: exit });
});

function driveRises(bot: Bot, path: Vec3[], gait: "walk" | "run") {
  const tick = installTestPhysics(bot);
  const controls = { gait, spacing: "trail", attention: new AttentionController() };
  const sprint = { value: 0 };
  const landings: number[] = [];
  const destination = path.at(-1)!;
  let index = 0;
  for (let i = 0; i < 40; i++) {
    const here = bot.entity.position;
    const { pathIndex, carrot } = advancePathCarrot(bot, here, path, index);
    index = pathIndex;
    const stride = carrot && resolveStride(bot, here, carrot.minus(here), true);
    applyMovementControls(
      bot, stride, 6, controls, "follow", false, { pos: destination }, sprint, 10_000 + i * 50, false,
    );
    expect(bot.controlState.back).toBe(false);
    const airborne = !bot.entity.onGround;
    tick();
    if (airborne && bot.entity.onGround) landings.push(bot.entity.position.y);
    if (landings.at(-1) === destination.y) break;
  }
  return landings;
}

function course(dx: number, dz: number, side: number) {
  const sx = dz * side;
  const sz = -dx * side;
  const point = (along: number, rise: number, across: number) =>
    new Vec3(0.5 + dx * along + sx * across, 64 + rise, 0.5 + dz * along + sz * across);
  return { sx, sz, point };
}

it.each([[1, 0], [0, 1], [-1, 0], [0, -1]])(
  "lands two successive rises with lateral momentum before turning back (%i, %i)",
  (dx, dz) => {
    for (const side of [-1, 1]) {
      const { sx, sz, point } = course(dx, dz, side);
      const landing = point(1, 1, 0);
      for (const exit of [point(0, 2, 1), point(1, 2, 1)]) {
        const bot = makeVoxelBot({
          pos: point(0.2, 0, -0.22),
          blockAtName: (x, y, z) => {
            const level = x * sx + z * sz > 0 ? 66 : x * dx + z * dz > 0 ? 65 : 64;
            return y < level ? "stone" : "air";
          },
        });
        bot.entity.velocity.set(0.08 * sx, -0.0784, 0.08 * sz);
        bot.entity.yaw = Math.atan2(-dx, -dz);
        const path = [landing, exit, exit.offset(sx, 0, sz)];
        expect(driveRises(bot, path, "walk")).toEqual([landing.y, exit.y]);
      }
    }
  },
);

it.each([[1, 0], [0, 1], [-1, 0], [0, -1]])(
  "aligns a running takeoff across a narrow landing without drifting off its side (%i, %i)",
  (dx, dz) => {
    for (const side of [-1, 1]) {
      const { sx, sz, point } = course(dx, dz, side);
      const bot = makeVoxelBot({
        pos: point(0.2, 0, 0.07),
        blockAtName: (x, y, z) => {
          const ahead = x * dx + z * dz > 0;
          const beside = x * sx + z * sz > 0;
          const level = beside ? (ahead ? 68 : 62) : (ahead ? 65 : 64);
          return y < level ? "stone" : "air";
        },
      });
      bot.entity.velocity.set(0.125 * sx, -0.0784, 0.125 * sz);
      bot.entity.yaw = Math.atan2(-dx, -dz);
      const landing = point(1, 1, 0);
      expect(driveRises(bot, [landing], "run")).toEqual([landing.y]);
    }
  },
);

async function pairedTreads() {
  const here = new Vec3(0.5, 64.5, 0.8);
  const peer = { id: 4, uuid: "friend", position: here.clone(), onGround: true };
  const bot = makeVoxelBot({
    pos: here,
    players: { Friend: { entity: peer } },
    attachRealPathfinder: true,
    blockAtName: (_x, y, z) => {
      const level = z < 0 ? 65 : 64;
      if (y === level && (z === 0 || z === -1)) return "oak_stairs";
      return y < level ? "stone" : "air";
    },
  });
  const stair = (await import("prismarine-block")).default("1.21.4")
    .fromProperties("oak_stairs", { half: "bottom", facing: "north", shape: "straight", waterlogged: "false" }, 0);
  const read = bot.blockAt;
  bot.blockAt = pos => {
    const block = read(pos);
    if (block?.name === "oak_stairs") block.shapes = stair.shapes;
    return block;
  };
  return { bot, here, peer };
}

it.each([0.23, -0.04])("does not repeatedly route to a trail sample beyond the current tread at %f", async (z) => {
  const { bot, peer } = await pairedTreads();
  const store = new ObservationStore();
  peer.position = new Vec3(0.5, 65.5, z);
  observeFootstep(bot, store, "Friend", 1000);
  const trail = store.mobility.companion;
  expect(trail.steps.map(s => s.pos)).toEqual([peer.position]);
  expect(nextFootstep(bot, store, trail.owner!, 1010)).toBeUndefined();
});

it("still plans an adjacent landing when the solver starts above a partial floor", async () => {
  const { bot, here } = await pairedTreads();
  const target = new Vec3(0.5, 65.5, -0.04);
  const movements = buildDoorAwareMovements(bot, "cautious");
  const planner = new Incremental3DPathPlanner();
  const advance = () => planner.step(bot, movements, here, target);
  let plan = advance();
  while (plan.state === "searching" && plan.slices < 32) plan = advance();
  expect(plan).toMatchObject({ state: "ready", status: "success" });
  if (plan.state !== "ready") return;
  expect(advancePathCarrot(bot, here, plan.path, 0).carrot?.y).toBe(65);
  expect(plan.path.at(-1)?.z).toBeLessThan(0);
});

it("preserves measured foot height from direct trail validation to the first control tick", async () => {
  vi.useFakeTimers();
  const here = new Vec3(0.12, 64, 0.5);
  const join = here.offset(1, -0.5, 0);
  const slab = (await import("prismarine-block")).default("1.21.4")
    .fromProperties("stone_slab", { type: "bottom", waterlogged: "false" }, 0);
  const bot = makeVoxelBot({
    pos: here,
    attachRealPathfinder: true,
    blockAtName: (x, y) => {
      if (x === 0 && y === 63) return "stone_slab";
      return y < (x < 0 ? 64 : 63) ? "stone" : "air";
    },
  });
  const read = bot.blockAt;
  bot.blockAt = pos => {
    const block = read(pos);
    if (block?.name === "stone_slab") block.shapes = slab.shapes;
    return block;
  };
  bot.entity.yaw = -Math.PI / 2;
  expect(canWalkDirectly(bot, join.minus(here))).toBe(true);
  expect(canWalkDirectly(bot, new Vec3(1, 0, 0))).toBe(false);
  const attention = new AttentionController();
  let cancelled = false;
  const target = here.offset(6, -1, 0);
  const search = vi.spyOn(bot.pathfinder, "getPathFromTo");
  const work = moveContinuously(
    bot, "follow", () => ({ pos: target, name: "Traveller" }),
    () => ({ gait: "walk", spacing: "trail", attention }), () => cancelled,
    { followStep: () => join },
  );
  try {
    await vi.advanceTimersByTimeAsync(50);
    expect(bot.controlState.forward).toBe(true);
    expect(bot.controlState.jump).toBe(false);
    // Keep the feet still. If direct motion stalls, the search must find
    // the companion, even when the same trail sample is still available.
    await vi.advanceTimersByTimeAsync(1050);
    const goal = search.mock.calls[0]?.[2];
    expect(goal?.isEnd(gridStep(target.floored()))).toBe(true);
    expect(goal?.isEnd(gridStep(join.floored()))).toBe(false);
  } finally {
    cancelled = true;
    await vi.advanceTimersByTimeAsync(100);
    search.mockRestore();
    expect((await work).reason).toBe("interrupted");
  }
});

it("starts ground searches at contact and never reports a failed edge in flight", async () => {
  vi.useFakeTimers();
  const here = new Vec3(0.5, 64.7, 0.5);
  const bot = makeVoxelBot({
    pos: here,
    attachRealPathfinder: true,
    blockAtName: (x, y, z) => (z === 0 && y >= 64 - x && y < 67 - x ? "air" : "stone"),
  });
  bot.entity.onGround = false;
  bot.entity.velocity = new Vec3(0.05, -0.2, 0);
  const plan = vi.spyOn(bot.pathfinder, "getPathFromTo");
  const attention = new AttentionController();
  let cancelled = false;
  const work = moveContinuously(
    bot, "follow", () => ({ pos: new Vec3(5.5, 59, 0.5), name: "Traveller" }),
    () => ({ gait: "walk", spacing: "trail", attention }), () => cancelled,
  );
  try {
    await vi.advanceTimersByTimeAsync(150);
    expect(plan.mock.calls.length).toBe(0);
    bot.entity.position = new Vec3(0.5, 64, 0.5);
    bot.entity.onGround = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(plan.mock.calls[0]?.[1]).toEqual(bot.entity.position);
  } finally {
    cancelled = true;
    await vi.advanceTimersByTimeAsync(150);
    plan.mockRestore();
    expect((await work).reason).toBe("interrupted");
  }
});

it("records a footstep only at a supported height even with a stale ground flag", () => {
  const pos = new Vec3(0.5, 64, 0.5);
  const peer = { id: 2, uuid: "peer", position: pos.offset(1, 0.54, 0), onGround: true };
  const bot = makeVoxelBot({
    pos,
    players: { Friend: { entity: peer } },
    blockAtName: (_x, y) => y < 64 ? "stone" : "air",
  });
  const store = new ObservationStore();
  observeFootstep(bot, store, "Friend", 1000);
  expect(store.mobility.companion.steps).toHaveLength(0);
  peer.position = pos.offset(1, 0, 0);
  observeFootstep(bot, store, "Friend", 1120);
  expect(store.mobility.companion.steps.map(s => s.pos)).toEqual([peer.position]);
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
