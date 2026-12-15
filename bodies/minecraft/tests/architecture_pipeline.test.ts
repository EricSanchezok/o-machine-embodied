import minecraftData from "minecraft-data";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";

const mcData1214 = minecraftData("1.21.4");
import { UnreachableBlocks } from "../src/action/reachability.js";
import { BlueprintBuilder } from "../src/action/skills/building/building.js";
import { executeAtomicAction } from "../src/action/space.js";
import { executeWorldQuery } from "../src/observation/read/query.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { ObservationStore } from "../src/observation/record/store.js";
import {
  renderBlueprintAsciiSummary,
  renderBlueprintPreviewPng,
} from "../src/observation/view/blueprint_preview.js";
import { OptionHistory } from "../src/policy/cerebellum/option_history.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView } from "../src/projection/perception_frame.js";

function createTestBot(options: {
  pos?: Vec3;
  world?: (p: Vec3) => { name: string; boundingBox?: string; props?: Record<string, unknown> } | null;
  inventory?: Array<{ name: string; count: number }>;
}): Bot {
  const pos = options.pos ?? new Vec3(0.5, 64, 0.5);
  const inv = options.inventory ?? [];
  const blockAt = (p: Vec3) => {
    const cell = p.floored();
    const res = options.world
      ? options.world(cell)
      : { name: cell.y < 64 ? "grass_block" : "air", boundingBox: cell.y < 64 ? "block" : "empty" };
    if (!res) return null;
    const isAir = res.name === "air" || res.name === "cave_air" || res.name === "void_air";
    return {
      name: res.name,
      position: cell,
      boundingBox: res.boundingBox ?? (isAir ? "empty" : "block"),
      shapes: isAir ? [] : [[0, 0, 0, 1, 1, 1]],
      getProperties: () => res.props ?? {},
    };
  };
  const slots: Array<unknown> = new Array(46).fill(null);
  const invItems = inv.map((item, i) => {
    const type = mcData1214.itemsByName[item.name]?.id ?? i + 1;
    const entry = { ...item, type, slot: 36 + i };
    slots[36 + i] = entry;
    return entry;
  });
  return {
    username: "ArchBot",
    version: "1.21.4",
    game: { dimension: "overworld", minY: -64, height: 384 },
    time: { timeOfDay: 6000 },
    health: 20,
    food: 20,
    foodSaturation: 5,
    oxygenLevel: 20,
    isRaining: false,
    thunderState: 0,
    isSleeping: false,
    entity: {
      id: 1,
      position: pos,
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      height: 1.8,
      isValid: true,
    },
    entities: {},
    players: {},
    inventory: {
      slots,
      items: () => invItems,
    },
    heldItem: null,
    currentWindow: null,
    registry: mcData1214,
    recipesFor: () => [],
    blockAt,
    findBlock: () => null,
    findBlocks: (opts: { matching?: number | number[] | ((b: unknown) => boolean); maxDistance?: number; count?: number }) => {
      const r = Math.min(8, Math.ceil(opts.maxDistance ?? 6));
      const base = pos.floored();
      const found: Vec3[] = [];
      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -2; dy <= 2; dy++) {
          for (let dz = -r; dz <= r; dz++) {
            const cell = base.offset(dx, dy, dz);
            const blk = blockAt(cell);
            if (!blk) continue;
            const id = mcData1214.blocksByName[blk.name]?.id;
            const matched =
              typeof opts.matching === "function"
                ? opts.matching({ ...blk, type: id })
                : Array.isArray(opts.matching)
                  ? id !== undefined && opts.matching.includes(id)
                  : opts.matching !== undefined
                    ? id === opts.matching
                    : true;
            if (matched) found.push(cell);
          }
        }
      }
      return found.slice(0, opts.count ?? 64);
    },
  } as unknown as Bot;
}

describe("Architectural compiler, linter, and 4-panel 3D PNG preview", () => {
  it("compiles all high-level primitives (foundation, walls, pitched_roof, opening, arch, cone, dome, staircase, mirror, layers)", () => {
    const bot = createTestBot({
      world: (p) => ({
        name: p.y < (p.x >= 5 ? 61 : 64) ? "grass_block" : "air",
      }),
    });
    const builder = new BlueprintBuilder();
    const plan = builder.registerBlueprint(bot, {
      name: "grand_villa",
      originX: 0,
      originY: 64,
      originZ: 0,
      shapes: [
        // Adaptive foundation drops down over the eastern slope (y=61..63).
        {
          shape: "foundation",
          from: [0, -1, 0],
          to: [8, -1, 6],
          block: "cobblestone",
          corner_block: "stone_bricks",
          max_depth: 6,
        },
        // Perimeter walls with oak_log corners.
        {
          shape: "walls",
          from: [0, 0, 0],
          to: [8, 4, 6],
          block: "oak_planks",
          corner_block: "oak_log",
        },
        // Gable roof with overhang & ridge cap.
        {
          shape: "pitched_roof",
          from: [0, 5, 0],
          to: [8, 9, 6],
          block: "spruce_stairs",
          style: "gable",
          ridge_axis: "x",
          overhang: 1,
          ridge_block: "spruce_slab",
          gable_block: "oak_planks",
        },
        // Front doorway opening with oak_door.
        {
          shape: "opening",
          from: [4, 0, 6],
          to: [4, 1, 6],
          door_block: "oak_door",
          door_facing: "south",
          frame_block: "oak_log",
        },
        // Mirrored glazed window on south wall (dx=2 mirrors across x=4 to dx=6).
        {
          shape: "opening",
          from: [2, 1, 6],
          to: [2, 2, 6],
          fill_block: "glass_pane",
          sill_block: "spruce_slab",
          mirror: "x",
          mirror_pivot: [4, 3],
        },
        // Interior straight staircase.
        {
          shape: "staircase",
          from: [1, 0, 1],
          to: [1, 3, 4],
          block: "oak_stairs",
          style: "straight",
          support_block: "oak_planks",
          clear_headroom: true,
        },
        // Exterior stone arch portal.
        {
          shape: "arch",
          from: [10, 0, 1],
          to: [10, 4, 5],
          block: "stone_bricks",
          axis: "z",
          thickness: 1,
          spandrel_block: "cobblestone",
        },
        // Side tower hollow cone & dome.
        {
          shape: "cone",
          from: [12, 5, 0],
          to: [16, 8, 4],
          block: "deepslate_tile_stairs",
          hollow: true,
          tip_block: "lightning_rod",
        },
        {
          shape: "dome",
          from: [12, 0, 8],
          to: [16, 3, 12],
          block: "stone_bricks",
          hollow: true,
        },
      ],
      layers: [
        {
          y: 0,
          origin_xz: [1, 1],
          palette: { ".": null, "L": "lantern", "C": "crafting_table" },
          grid: ["..L..", "..C.."],
        },
      ],
    });

    expect(plan.voxels.length).toBeGreaterThan(250);
    // Adaptive foundation filled below dy=-1 on the sloped eastern side (dx=6, dy=-2).
    expect(plan.voxels.some((v) => v.dx === 6 && v.dy === -2 && v.dz === 3)).toBe(true);
    // Door lower + upper placed with facing="south".
    expect(
      plan.voxels.find((v) => v.dx === 4 && v.dy === 0 && v.dz === 6 && v.block === "oak_door")
        ?.properties,
    ).toMatchObject({ facing: "south", half: "lower" });
    expect(
      plan.voxels.find((v) => v.dx === 4 && v.dy === 1 && v.dz === 6 && v.block === "oak_door")
        ?.properties,
    ).toMatchObject({ facing: "south", half: "upper" });
    // Mirrored window placed at BOTH dx=2 and dx=6.
    expect(plan.voxels.some((v) => v.dx === 2 && v.dy === 1 && v.dz === 6 && v.block === "glass_pane")).toBe(true);
    expect(plan.voxels.some((v) => v.dx === 6 && v.dy === 1 && v.dz === 6 && v.block === "glass_pane")).toBe(true);
    // Roof stairs have outward facing (north on north slope, south on south slope).
    const roofStairs = plan.voxels.filter((v) => v.block === "spruce_stairs");
    expect(roofStairs.length).toBeGreaterThan(20);
    expect(roofStairs.some((v) => v.properties?.facing === "north")).toBe(true);
    expect(roofStairs.some((v) => v.properties?.facing === "south")).toBe(true);
    // Cone apex finial placed.
    expect(plan.voxels.some((v) => v.block === "lightning_rod")).toBe(true);
    // 2D ASCII layer placed lantern & crafting table.
    expect(plan.voxels.some((v) => v.dx === 3 && v.dy === 0 && v.dz === 1 && v.block === "lantern")).toBe(true);
    expect(plan.voxels.some((v) => v.dx === 3 && v.dy === 0 && v.dz === 2 && v.block === "crafting_table")).toBe(true);
  });

  it("prices only measured remaining work and keeps distant stock and unobserved cells separate", () => {
    const store = new ObservationStore();
    store.worldRecord.recordContainerContents(new Vec3(150, 64, 1), { stone: 10 });
    const bot = createTestBot({
      inventory: [{ name: "stone", count: 1 }],
      world: (p) => p.x === 3 ? null : { name: p.x === 0 ? "stone" : "air" },
    });
    const builder = new BlueprintBuilder();
    builder.registerBlueprint(bot, {
      name: "repair",
      originX: 0,
      originY: 64,
      originZ: 0,
      voxels: [0, 1, 2, 3].map((dx) => ({ dx, dy: 0, dz: 0, block: "stone" })),
    });
    const materials = builder.lintActive(bot, store)!.materials;
    expect(materials.total_needed).toEqual({ stone: 4 });
    expect(materials.remaining_needed).toEqual({ stone: 2 });
    expect(materials.unknown_cells).toBe(1);
    expect(materials.in_inventory).toEqual({ stone: 1 });
    expect(materials.in_known_chests).toEqual({});
    expect(materials.raw_shortage).toEqual({ stone: 1 });
  });

  it("runs deterministic linter catching floating blocks, blocked doors, dark interiors, chest collisions, and 4-way material readiness", () => {
    const store = new ObservationStore();
    store.worldRecord.recordContainerContents(new Vec3(10, 64, 10), { oak_planks: 30 });
    const bot = createTestBot({
      inventory: [{ name: "oak_planks", count: 10 }],
      world: (p) => {
        if (p.equals(new Vec3(2, 64, 2))) return { name: "chest" };
        return { name: p.y < 64 ? "grass_block" : "air" };
      },
    });
    const builder = new BlueprintBuilder();
    builder.registerBlueprint(bot, {
      name: "flawed_box",
      originX: 0,
      originY: 64,
      originZ: 0,
      shapes: [
        { shape: "walls", from: [0, 0, 0], to: [4, 3, 4], block: "oak_planks" },
        { shape: "box", from: [0, 4, 0], to: [4, 4, 4], block: "oak_planks" },
      ],
      voxels: [
        // Floating isolated block 5 blocks above roof
        { dx: 2, dy: 9, dz: 2, block: "stone_bricks" },
        // Overwrites chest at (2, 64, 2)
        { dx: 2, dy: 0, dz: 2, block: "oak_planks" },
        // Door whose upper cell is blocked by stone
        { dx: 2, dy: 0, dz: 4, block: "oak_door", properties: { facing: "south", half: "lower" } },
        { dx: 2, dy: 1, dz: 4, block: "stone" },
      ],
    });

    const report = builder.lintActive(bot, store)!;
    expect(report.ok).toBe(false);
    expect(report.metrics.floating_cells).toBeGreaterThanOrEqual(1);
    expect(report.metrics.protected_collisions).toBe(1);
    expect(report.warnings.some((w) => /float/i.test(w))).toBe(true);
    expect(report.errors.some((e) => /door/i.test(e))).toBe(true);
    expect(report.warnings.some((w) => /light/i.test(w))).toBe(true);
    // 4-way material readiness sees inventory (10) AND known chest (30).
    expect(report.materials.in_inventory.oak_planks).toBe(10);
    expect(report.materials.in_known_chests.oak_planks).toBe(30);
    expect(report.materials.total_needed.oak_planks).toBeGreaterThan(40);
  });

  it("renders a valid 960x640 4-panel PNG preview and readable ASCII summary in pure TypeScript", () => {
    const bot = createTestBot({});
    const builder = new BlueprintBuilder();
    const plan = builder.registerBlueprint(bot, {
      name: "stone_tower",
      originX: 0,
      originY: 64,
      originZ: 0,
      shapes: [
        { shape: "walls", from: [0, 0, 0], to: [6, 8, 6], block: "stone_bricks", corner_block: "deepslate_bricks" },
        { shape: "pitched_roof", from: [0, 9, 0], to: [6, 12, 6], block: "spruce_stairs", style: "pyramid", overhang: 1 },
      ],
    });

    const t0 = Date.now();
    const rendered = renderBlueprintPreviewPng({
      name: plan.name,
      revision: plan.revision,
      mode: plan.mode,
      voxels: plan.voxels,
    });
    const elapsedMs = Date.now() - t0;

    expect(rendered.width).toBe(960);
    expect(rendered.height).toBe(640);
    expect(rendered.png.length).toBeGreaterThan(4000);
    // Valid PNG magic header + IHDR width=960, height=640.
    expect([...rendered.png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(rendered.png.readUInt32BE(16)).toBe(960);
    expect(rendered.png.readUInt32BE(20)).toBe(640);
    expect(elapsedMs).toBeLessThan(2000);

    const ascii = renderBlueprintAsciiSummary({
      name: plan.name,
      revision: plan.revision,
      voxels: plan.voxels,
    });
    expect(ascii).toContain("Front Elevation");
    expect(ascii).toContain("Top Plan");
  });
});

describe("2D ASCII slices and terrain heightmap with flattest_origins", () => {
  it("renders horizontal and vertical 2D ASCII slices with @ marker and unique block legend", () => {
    const store = new ObservationStore();
    const bot = createTestBot({
      pos: new Vec3(0.5, 64, 0.5),
      world: (p) => {
        if (p.x > 3) return null;
        if (p.y === 64 && p.x === 2 && p.z === 0) return { name: "oak_door" };
        if (p.y === 64 && Math.abs(p.x) === 2 && Math.abs(p.z) <= 2) return { name: "stone_bricks" };
        return { name: p.y < 64 ? "grass_block" : "air" };
      },
    });

    const res = executeWorldQuery(
      { kind: "slice", center: { x: 0, y: 64, z: 0 }, axis: "y", radius: 4, layers: 2 },
      { bot, store },
    );
    expect(res.ascii).toBeDefined();
    expect(res.ascii).toContain("=== Y=64");
    expect(res.ascii).toContain("=== Y=65");
    expect(res.ascii).toContain("@");
    expect(res.ascii).toContain("?");
    expect(res.ascii).toContain("D=oak_door");
    expect(res.ascii).toContain("#=stone_bricks");

    const vertical = executeWorldQuery(
      { kind: "slice", center: { x: 0, y: 64, z: 0 }, axis: "z", radius: 3, layers: 1 },
      { bot, store },
    );
    expect(vertical.ascii).toContain("=== Z=0");
  });

  it("surveys terrain into an ASCII heightmap and ranks flattest dry build pads", () => {
    const store = new ObservationStore();
    const bot = createTestBot({
      pos: new Vec3(0.5, 64, 0.5),
      world: (p) => {
        // West half x < -2 is water; East half x >= 0 is flat grass at y=63.
        if (p.x < -2) {
          if (p.y <= 63) return { name: "water" };
          return { name: "air" };
        }
        return { name: p.y <= 63 ? "grass_block" : "air" };
      },
    });

    const res = executeWorldQuery(
      { kind: "terrain", center: { x: 0, y: 64, z: 0 }, radius: 10, height: 6 },
      { bot, store },
    );
    expect(res.ascii).toContain("Terrain heightmap");
    expect(res.ascii).toContain("~");
    expect(res.ascii).toContain("=");
    const origins = res.data.flattest_origins as Array<{
      height_span: number;
      size: number;
      floor_y: number;
      corner: { x: number; y: number; z: number };
    }>;
    expect(origins.length).toBeGreaterThan(0);
    expect(origins[0]!.height_span).toBe(0);
    expect(origins[0]!.floor_y).toBe(64);
    expect(origins[0]!.corner.x).toBeGreaterThanOrEqual(-2);

    // Machine-readable grid format omits ASCII and returns exact numeric 2D heights + surface_blocks.
    const gridRes = executeWorldQuery(
      { kind: "terrain", format: "grid", center: { x: 0, y: 64, z: 0 }, radius: 4, height: 6 },
      { bot, store },
    );
    expect(gridRes.rawJsonOnly).toBe(true);
    expect(gridRes.ascii).toBeUndefined();
    expect(gridRes.data.format).toBe("grid");
    expect(gridRes.data.origin).toEqual({ x: -4, z: -4 });
    expect(gridRes.data.width).toBe(9);
    expect(gridRes.data.depth).toBe(9);
    const heights = gridRes.data.heights as Array<Array<number | null>>;
    const surfaceBlocks = gridRes.data.surface_blocks as Array<Array<string | null>>;
    expect(heights).toHaveLength(9);
    expect(heights[0]).toHaveLength(9);
    expect(heights[4]![4]).toBe(63);
    expect(surfaceBlocks[4]![0]).toBe("water");
    expect(surfaceBlocks[4]![4]).toBe("grass_block");
    expect(() =>
      executeWorldQuery({ kind: "blocks", format: "grid" }, { bot, store }),
    ).toThrow(/Omit 'format'/);
  });
});

describe("Multi-sector construction, scaffolding, menu de-noising, XYZ runs, and container-safe demolition", () => {
  it("budgets bulk ingredient crafts after reserving direct beams", () => {
    const bot = createTestBot({
      pos: new Vec3(0.5, 64, 0.5),
      inventory: [{ name: "oak_log", count: 3 }],
      world: (p) => ({ name: p.y < 64 ? "grass_block" : "air" }),
    });
    const builder = new BlueprintBuilder();
    const store = new ObservationStore();
    builder.registerBlueprint(bot, {
      name: "beams",
      originX: 2,
      originY: 64,
      originZ: 0,
      shapes: [
        { shape: "box", from: [0, 0, 0], to: [1, 0, 0], block: "oak_log" },
        { shape: "box", from: [2, 0, 0], to: [13, 0, 0], block: "oak_planks" },
      ],
    });
    const progress = builder.evaluateProgress(bot, store)!;
    const params = { build_revision: 1, until: { built: true } };
    const snapshot = readWorldSnapshot({
      sequence: 1, bot, serverLabel: "test", store, assignmentParams: params, blueprintMissing: progress.missing,
    });
    if (!snapshot.connected) throw new Error("expected connected");
    const menu = buildDecisionMenu(buildProjectedWorldView(snapshot, progress), {
      directive_revision: 1,
      intent: "Build with carried supplies",
      rules: [],
      params,
    });
    const craft = menu.actions.get("craft:oak_planks")?.operation;
    expect(craft?.kind === "act" && craft.params.count).toBe(1);
  });

  it("never skips standing cell, collapses active build across near/far/tall/scaffold-clear phases into build:advance, and requires 0 scaffolds for until.built", () => {
    const store = new ObservationStore();
    const bot = createTestBot({
      pos: new Vec3(0.5, 64, 0.5),
      inventory: [
        { name: "stone_bricks", count: 64 },
        { name: "dirt", count: 32 },
        { name: "oak_planks", count: 64 },
      ],
      world: (p) => ({ name: p.y < 64 ? "grass_block" : "air" }),
    });
    const builder = new BlueprintBuilder();

    // 1. Standing right on top of cell (0,64,0) MUST stay actionable in progress.cells
    // and active build collapses into one focused `build:advance` choice without equip clutter.
    builder.registerBlueprint(bot, {
      name: "floor_strip",
      originX: 0,
      originY: 64,
      originZ: 0,
      shapes: [{ shape: "box", from: [0, 0, 0], to: [19, 0, 0], block: "stone_bricks" }],
    });
    const progress1 = builder.evaluateProgress(bot, store)!;
    expect(progress1.cells.some((c) => c.pos.x === 0 && c.pos.y === 64 && c.pos.z === 0)).toBe(true);
    const snap1 = readWorldSnapshot({ sequence: 1, bot, serverLabel: "test", store });
    if (!snap1.connected) throw new Error("expected connected");
    const menu1 = buildDecisionMenu(buildProjectedWorldView(snap1, progress1), {
      directive_revision: 1,
      intent: "Build strip",
      rules: [],
      params: { build_revision: 1, until: { built: true } },
    });
    expect(menu1.actions.has("build:advance")).toBe(true);
    expect([...menu1.actions.keys()].filter((k) => k.startsWith("place:") || k.startsWith("row:"))).toHaveLength(0);
    // Plain building block equip is suppressed during active construction.
    expect(menu1.actions.has("equip:stone_bricks")).toBe(false);

    // 2. Distant blueprint 30 blocks away keeps nearestActionableCell and emits `build:advance` (no 16m truncation deadlock).
    builder.registerBlueprint(bot, {
      name: "far_bridge",
      originX: 30,
      originY: 64,
      originZ: 0,
      shapes: [{ shape: "box", from: [0, 0, 0], to: [3, 0, 0], block: "stone_bricks" }],
    });
    const progressFar = builder.evaluateProgress(bot, store)!;
    expect(progressFar.nearestActionableCell).not.toBeNull();
    const menuFar = buildDecisionMenu(buildProjectedWorldView(snap1, progressFar), {
      directive_revision: 2,
      intent: "Build far bridge",
      rules: [],
      params: { build_revision: 2, allowed: ["place"], until: { built: true } },
    });
    expect(menuFar.actions.has("build:advance")).toBe(true);

    // 3. Tall tower with base already built (y=64..69) and upper cell at y=70 (> feet+4) sets needsScaffoldAt and emits `build:advance`.
    const tallBot = createTestBot({
      pos: new Vec3(0.5, 64, 0.5),
      inventory: [
        { name: "stone_bricks", count: 64 },
        { name: "dirt", count: 32 },
      ],
      world: (p) => {
        if (p.y < 64) return { name: "grass_block" };
        if (p.x === 2 && p.z === 0 && p.y >= 64 && p.y <= 69) return { name: "stone_bricks" };
        return { name: "air" };
      },
    });
    builder.registerBlueprint(tallBot, {
      name: "tall_pillar",
      originX: 2,
      originY: 64,
      originZ: 0,
      shapes: [{ shape: "box", from: [0, 0, 0], to: [0, 6, 0], block: "stone_bricks" }],
    });
    const progressTall = builder.evaluateProgress(tallBot, store)!;
    expect(progressTall.needsScaffoldAt).toEqual(new Vec3(2, 70, 0));
    const snapTall = readWorldSnapshot({ sequence: 2, bot: tallBot, serverLabel: "test", store });
    if (!snapTall.connected) throw new Error("expected connected");
    const menuTall = buildDecisionMenu(buildProjectedWorldView(snapTall, progressTall), {
      directive_revision: 3,
      intent: "Build pillar",
      rules: [],
      params: { build_revision: 3, until: { built: true } },
    });
    expect(menuTall.actions.has("build:advance")).toBe(true);
    expect(menuTall.options.find((o) => o.id === "build:advance")?.label).toMatch(/scaffold/i);

    // 4. Finished structure with a leftover scaffold block refuses `until.built` completion and offers `build:advance` teardown.
    const doneWithScaffoldBot = createTestBot({
      pos: new Vec3(0.5, 64, 0.5),
      inventory: [{ name: "stone_bricks", count: 10 }],
      world: (p) => {
        if (p.y < 64) return { name: "grass_block" };
        if (p.x === 2 && p.z === 0 && p.y >= 64 && p.y <= 70) return { name: "stone_bricks" };
        if (p.x === 1 && p.z === 0 && p.y === 64) return { name: "dirt" };
        return { name: "air" };
      },
    });
    builder.getScaffoldCells().add("1,64,0");
    builder.invalidateSurveyCache();
    // Verify scaffoldCells survives JSON serialization & restore (reconnect durability).
    const serializedDesign = JSON.parse(JSON.stringify(builder.getActive()));
    expect(serializedDesign.scaffoldCells).toContain("1,64,0");
    const restoredBuilder = new BlueprintBuilder();
    restoredBuilder.restore(doneWithScaffoldBot, serializedDesign);
    const progressScaffold = restoredBuilder.evaluateProgress(doneWithScaffoldBot, store)!;
    expect(progressScaffold.placed).toBe(progressScaffold.total);
    expect(progressScaffold.scaffoldCount).toBe(1);
    expect(progressScaffold.complete).toBe(false);
    expect(progressScaffold.nextScaffoldClearCell).toEqual(new Vec3(1, 64, 0));

    const history = new OptionHistory();
    const snapScaffold = readWorldSnapshot({
      sequence: 3,
      bot: doneWithScaffoldBot,
      serverLabel: "test",
      store,
    });
    if (!snapScaffold.connected) throw new Error("expected connected");
    expect(
      history.finishIfObserved(
        { build_revision: 3, until: { built: true } },
        snapScaffold,
        progressScaffold,
      ),
    ).toBeUndefined();

    const menuClear = buildDecisionMenu(buildProjectedWorldView(snapScaffold, progressScaffold), {
      directive_revision: 3,
      intent: "Finish pillar",
      rules: [],
      params: { build_revision: 3, until: { built: true } },
    });
    expect(menuClear.actions.has("build:advance")).toBe(true);
    expect(menuClear.options.find((o) => o.id === "build:advance")?.label).toMatch(/scaffold/i);
  });

  it("protects uninspected and non-empty chests during demolition and de-noises chest menus with smart batch restock", async () => {
    const store = new ObservationStore();
    const fullChestPos = new Vec3(2, 64, 0);
    const supplyChestPos = new Vec3(-2, 64, 0);
    store.worldRecord.recordContainerContents(fullChestPos, { diamond: 5 });
    store.worldRecord.recordContainerContents(supplyChestPos, { stone_bricks: 48, feather: 12 });

    const bot = createTestBot({
      pos: new Vec3(0.5, 64, 0.5),
      inventory: [
        { name: "oak_planks", count: 12 },
        { name: "dirt", count: 16 },
        { name: "stick", count: 8 },
        { name: "apple", count: 4 },
        { name: "coal", count: 8 },
        { name: "cobblestone", count: 32 },
        { name: "sand", count: 16 },
        { name: "gravel", count: 16 },
        { name: "torch", count: 16 },
      ],
      world: (p) => {
        if (p.equals(fullChestPos) || p.equals(supplyChestPos)) return { name: "chest" };
        if (p.y < 64) return { name: "grass_block" };
        return { name: "air" };
      },
    });

    // 1. Atomic mine(mode="clear") refuses breaking non-empty chest.
    const refused = await executeAtomicAction(
      bot,
      { action: "mine", mode: "clear", target: "chest", pos: { x: 2, y: 64, z: 0 } },
      {
        worldRecord: store.worldRecord,
        unreachable: new UnreachableBlocks(),
        store,
        isCancelled: () => false,
      },
    );
    expect(refused.ok).toBe(false);
    expect(refused.summary).toMatch(/non-empty/i);

    // 2. Demolition blueprint targeting fullChestPos offers `take:` to empty it instead of `clear:`.
    const builder = new BlueprintBuilder();
    builder.registerBlueprint(bot, {
      name: "demo_annex",
      originX: 2,
      originY: 64,
      originZ: 0,
      mode: "demolish",
      shapes: [{ shape: "box", from: [0, 0, 0], to: [0, 0, 0], block: "air" }],
    });
    const demoProgress = builder.evaluateProgress(bot, store)!;
    const snap = readWorldSnapshot({ sequence: 4, bot, serverLabel: "test", store });
    if (!snap.connected) throw new Error("expected connected");
    const demoMenu = buildDecisionMenu(buildProjectedWorldView(snap, demoProgress), {
      directive_revision: 4,
      intent: "Demolish annex safely",
      rules: [],
      params: { build_revision: 1, until: { built: true } },
    });
    expect(demoMenu.actions.has("clear:2,64,0")).toBe(false);
    expect(demoMenu.actions.has("take:2,64,0:diamond")).toBe(true);

    // 3. During active build missing 20 stone_bricks, menu offers consolidated warehouse:restock for stone_bricks=20 ONLY (not feather, not per-chest duplicates, not 9× store bloat!).
    builder.registerBlueprint(bot, {
      name: "wall_build",
      originX: 4,
      originY: 64,
      originZ: 0,
      shapes: [{ shape: "box", from: [0, 0, 0], to: [19, 0, 0], block: "stone_bricks" }],
    });
    const buildProgress = builder.evaluateProgress(bot, store)!;
    const buildMenu = buildDecisionMenu(buildProjectedWorldView(snap, buildProgress), {
      directive_revision: 5,
      intent: "Build wall",
      rules: [],
      params: { build_revision: 2, until: { built: true } },
    });
    const restockChoice = buildMenu.actions.get("warehouse:restock");
    expect(restockChoice).toBeDefined();
    expect(
      restockChoice?.operation.kind === "act" &&
        restockChoice.operation.params.items,
    ).toEqual({ stone_bricks: 20 });
    expect(buildMenu.actions.has("take:-2,64,0:feather")).toBe(false);
    expect([...buildMenu.actions.keys()].filter((k) => k.startsWith("store:"))).toHaveLength(0);
  });
});
