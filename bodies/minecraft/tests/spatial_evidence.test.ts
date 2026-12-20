import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import { expect, it } from "vitest";
import {
  hasLineOfSightBetween,
  hasOpenPathWithoutBarrier,
} from "../src/observation/read/tactical_terrain.js";

function world(height: (x: number) => number, hole?: number): Bot {
  return {
    blockAt: (p: Vec3) => {
      if (p.x === hole) return null;
      const solid = p.y <= height(p.x);
      return {
        position: p,
        name: solid ? "stone" : "air",
        boundingBox: solid ? "block" : "empty",
        shapes: solid ? [[0, 0, 0, 1, 1, 1]] : [],
      };
    },
  } as unknown as Bot;
}
const low = new Vec3(0, 1, 0);
it("charges one step for simultaneous horizontal travel and ascent", () => {
  expect(
    hasOpenPathWithoutBarrier(
      world((x) => x),
      low,
      new Vec3(10, 11, 0),
      10,
    ),
  ).toBe(true);
});
it("distinguishes directed drops from climbs and incomplete exploration", () => {
  const cliff = world((x) => (x < 3 ? 0 : 2));
  const high = new Vec3(5, 3, 0);
  expect(hasOpenPathWithoutBarrier(cliff, high, low)).toBe(true);
  expect(hasOpenPathWithoutBarrier(cliff, low, high)).not.toBe(true);
  expect(hasOpenPathWithoutBarrier(cliff, high, low, 3)).toBeNull();
});
it.each([0, -7])("stops at the target on a mixed-direction voxel boundary from x=%i", (x) => {
  const eye = new Vec3(x + 0.5, 2.2, 0.5);
  const target = new Vec3(x + 3, 2, 0.5);
  const open = world(() => 0, x + 4);
  expect(hasLineOfSightBetween(open, eye, target)).toBe(true);
  expect(hasLineOfSightBetween(open, eye.offset(0, 3, 0), target)).toBe(true);
  expect(hasLineOfSightBetween(open, target, eye)).toBe(true);
  expect(
    hasLineOfSightBetween(
      world(() => 0, x + 3),
      eye,
      target,
    ),
  ).toBeNull();
  expect(
    hasLineOfSightBetween(
      world((px) => (px === x + 3 ? 2 : 0)),
      eye,
      target,
    ),
  ).toBe(false);
});

it("preserves unknown ray segments and path evidence", () => {
  const partial = world(() => 0, 2);
  expect(hasLineOfSightBetween(partial, low, low.offset(4, 0, 0))).toBeNull();
  expect(hasOpenPathWithoutBarrier(partial, low, low.offset(4, 0, 0))).toBeNull();
});

it("defers a temporary support in planned air without counting it as completed", async () => {
  const { BlueprintBuilder } = await import("../src/action/skills/building/building.js");
  const { ObservationStore } = await import("../src/observation/record/store.js");
  const { createFakeBot } = await import("./fixtures/world.js");
  const bot = createFakeBot();
  const setBlock = bot.__setBlock;
  const b = new BlueprintBuilder();
  b.registerBlueprint(bot, {
    name: "roof",
    originX: 0,
    originY: 64,
    originZ: 0,
    voxels: [
      { dx: 1, dy: 0, dz: 0, block: "air" },
      { dx: 1, dy: 5, dz: 0, block: "oak_planks", phase: 1 },
    ],
  });
  setBlock(1, 64, 0, "dirt");
  setBlock(1, 69, 0, "air");
  b.getScaffoldCells().add("1,64,0");
  const store = new ObservationStore();
  expect(b.evaluateProgress(bot, store)).toMatchObject({
    placed: 0,
    activePhase: 1,
    activeLayerY: 69,
    cleanupOnly: false,
  });
  setBlock(1, 69, 0, "oak_planks");
  expect(b.evaluateProgress(bot, store)).toMatchObject({
    placed: 1,
    cleanupOnly: true,
    complete: false,
  });
  setBlock(1, 64, 0, "air");
  expect(b.evaluateProgress(bot, store)).toMatchObject({ complete: true, scaffoldCount: 0 });
});

it("accepts serialised block states on both door halves, adjusting an open door in place", async () => {
  const { BlueprintBuilder } = await import("../src/action/skills/building/building.js");
  const { ObservationStore } = await import("../src/observation/record/store.js");
  const { createFakeBot } = await import("./fixtures/world.js");
  const bot = createFakeBot();
  const store = new ObservationStore();
  const builder = new BlueprintBuilder();
  const door = ["lower", "upper"].map((half, dy) => ({
    dx: 1,
    dy,
    dz: 1,
    block: "oak_door",
    properties: { facing: "north", hinge: "left", half, open: "false" },
  }));
  builder.registerBlueprint(bot, {
    name: "gate",
    originX: 0,
    originY: 64,
    originZ: 0,
    voxels: door,
  });
  const swing = (open: boolean) => {
    for (const cell of door) {
      bot.__setBlock(1, 64 + cell.dy, 1, cell.block, 15, 0, { ...cell.properties, open });
    }
  };
  swing(true);
  const progress = builder.evaluateProgress(bot, store)!;
  expect(progress).toMatchObject({ placed: 0, conflicts: 0, missing: {} });
  expect(progress.cells.map((cell) => cell.state)).toEqual(["toggle_open", "toggle_open"]);
  swing(false);
  expect(builder.evaluateProgress(bot, store)).toMatchObject({ placed: 2, complete: true });
});

it("keeps a supported high block within the server reach and recognises the return down a tracked pillar", async () => {
  const { BlueprintBuilder } = await import("../src/action/skills/building/building.js");
  const { ObservationStore } = await import("../src/observation/record/store.js");
  const { createFakeBot } = await import("./fixtures/world.js");
  const bot = createFakeBot();
  Object.assign(bot.entity, {
    position: new Vec3(0.5, 67, 0.5),
    attributes: { "minecraft:block_interaction_range": { value: 12, modifiers: [] } },
  });
  Object.assign(bot.inventory, { items: () => [{ name: "oak_planks", count: 1 }] });
  const builder = new BlueprintBuilder();
  builder.registerBlueprint(bot, {
    name: "upper floor",
    originX: 0,
    originY: 64,
    originZ: 0,
    voxels: [{ dx: 2, dy: 9, dz: 1, block: "oak_planks" }],
  });
  bot.__setBlock(0, 66, 0, "dirt");
  builder.getScaffoldCells().add("0,66,0");
  bot.__setBlock(2, 72, 1, "stone");
  bot.__setBlock(2, 73, 1, "air");
  const progress = builder.evaluateProgress(bot, new ObservationStore())!;
  expect(progress.standingOnScaffold).toBe(true);
  expect(progress.needsScaffoldAt).toBeNull();
  expect(progress.cells[0]?.supported).toBe(true);
});

it("observes a vertical section below the feet without substituting air for missing terrain", async () => {
  const { readWorldSnapshot } = await import("../src/observation/read/snapshot.js");
  const { ObservationStore } = await import("../src/observation/record/store.js");
  const { createFakeBot } = await import("./fixtures/world.js");
  const bot = createFakeBot();
  const cell = bot.entity.position.floored();
  const original = bot.blockAt.bind(bot);
  bot.blockAt = (p, extra) => (p.y === cell.y - 4 ? null : original(p, extra));
  bot.__setBlock(cell.x, cell.y - 1, cell.z, "spruce_planks");
  bot.__setBlock(cell.x, cell.y - 2, cell.z, "air");
  bot.__setBlock(cell.x, cell.y - 3, cell.z, "stone");
  const snapshot = readWorldSnapshot({
    bot,
    store: new ObservationStore(),
    sequence: 1,
    serverLabel: "test",
  });
  expect(snapshot.connected && snapshot.blocksBelowFeet).toEqual([
    "spruce_planks",
    "air",
    "stone",
    null,
  ]);
});

it("reports a repeated assignment failure once and only for the active observed state", async () => {
  const { OptionHistory } = await import("../src/policy/cerebellum/option_history.js");
  const h = new OptionHistory();
  h.observeProgress("here");
  h.recordOutcome("build:advance", false, "Missing support.", 5, 1000);
  expect(h.takeStallAlert(5, 1001)).toBe(false);
  h.recordOutcome("build:advance", false, "Missing support.", 5, 2000);
  expect(h.takeStallAlert(5, 2000)).toBe(true);
  expect(h.takeStallAlert(5, 2500)).toBe(false);
  h.observeProgress("moved");
  expect(h.getActiveStallNotice(5, 3000)).toBeUndefined();
  h.recordOutcome("build:advance", false, "Interrupted by a player.", 5, 3100);
  expect(h.takeStallAlert(5, 3100)).toBe(false);
  h.beginAssignment();
  expect(h.takeStallAlert(6, 52000)).toBe(false);
});

it("checks the permanent attachment face even for a connected, scaffoldable plan", async () => {
  const { BlueprintBuilder } = await import("../src/action/skills/building/building.js");
  const { ObservationStore } = await import("../src/observation/record/store.js");
  const { createFakeBot } = await import("./fixtures/world.js");
  const bot = createFakeBot();
  const b = new BlueprintBuilder();
  const check = (hanging: string) => {
    b.registerBlueprint(bot, {
      name: "lighting",
      originX: 1,
      originY: 64,
      originZ: 0,
      voxels: [
        { dx: 0, dy: 0, dz: 0, block: "air" },
        { dx: 0, dy: 1, dz: 0, block: "lantern", properties: { hanging } },
        { dx: 0, dy: 2, dz: 0, block: "stone" },
      ],
    });
    return b.lintActive(bot, new ObservationStore())!.errors;
  };
  expect(check("false").join()).toMatch(/permanent support.*lantern/);
  expect(check("true").join()).not.toContain("permanent support");
});

it("finds ingredients in nearby storage without spending a direct beam, reserves or distant supplies twice", async () => {
  const { readBuildingSupplies } = await import("../src/observation/read/building_supplies.js");
  const { ObservationStore } = await import("../src/observation/record/store.js");
  const { createFakeBot } = await import("./fixtures/world.js");
  const bot = createFakeBot();
  const store = new ObservationStore();
  store.worldRecord.recordContainerContents(new Vec3(4, 64, 1), { oak_log: 4 });
  store.worldRecord.recordContainerContents(new Vec3(143, 64, 1), { oak_log: 100 });
  const goal = { oak_log: 2, oak_planks: 12 };
  const held = { oak_log: 1 };
  const available = readBuildingSupplies(bot, store, held, goal, held);
  expect(available.in_known_chests).toEqual({ oak_log: 2 });
  expect(available.ingredients_in_known_chests).toEqual({ oak_log: 2 });
  expect(available.recipe_outputs.oak_planks).toBe(12);
  expect(available.raw_shortage).toEqual({ oak_log: 1 });
  const carried = readBuildingSupplies(bot, store, held, goal, held, false);
  expect(carried.ingredients_in_known_chests).toEqual({});
  expect(carried.in_known_chests).toEqual({});
});
