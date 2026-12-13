/**
 * Substrate C2 Unit Tests — Java 1.21.4 sign decoding/sanitization, mod-friendly 10-category
 * warehouse classification & Decision 1A inference, double-chest canonicalization + lid occlusion,
 * warehouse scoring & gear protection, phased fluid/sign blueprint compilation/linting/progress,
 * and S1 warehouse menu anti-Cartesian compactness.
 */

import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";

import { BlueprintBuilder } from "../src/action/skills/building/building.js";
import {
  computeProtectedKeepCounts,
  scoreWarehouseBayForItem,
} from "../src/action/skills/logistics/warehouse.js";
import {
  classifyItemCategory,
  inferCategoryFromItems,
  parseSignWarehouseCategory,
} from "../src/knowledge/categories.js";
import {
  decodeSignBlockEntity,
  readBlockSignText,
  sanitizeSignLines,
  signLinesMatch,
} from "../src/observation/decode/signs.js";
import {
  findAttachedContainerLabels,
  isChestLidBlocked,
  resolveDoubleChestPair,
  type WarehouseContainerEntry,
} from "../src/observation/read/warehouse.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import type { ProjectedWorldView } from "../src/projection/menu/context.js";

const registry = minecraftData("1.21.4");

type MockBlock = {
  name: string;
  position: Vec3;
  boundingBox: "block" | "empty";
  transparent?: boolean;
  metadata?: number;
  entity?: unknown;
  getProperties: () => Record<string, string | number | boolean>;
};

function createFakeBot(
  blocks: Record<string, Partial<MockBlock> & { name: string }>,
  inventoryItems: Array<{ name: string; count: number }> = [],
  entities: Record<number, Record<string, unknown>> = {},
) {
  const blockMap = new Map<string, MockBlock>();
  for (const [k, def] of Object.entries(blocks)) {
    const [x, y, z] = k.split(",").map(Number);
    const props = (def as { props?: Record<string, string | number | boolean> }).props ?? {};
    blockMap.set(k, {
      name: def.name,
      position: new Vec3(x!, y!, z!),
      boundingBox:
        def.boundingBox ??
        (def.name === "air" || def.name === "water" || def.name === "lava" || def.name.includes("sign")
          ? "empty"
          : "block"),
      transparent: def.transparent,
      metadata: def.metadata ?? 0,
      entity: def.entity,
      getProperties: def.getProperties ?? (() => props),
    });
  }
  const pos = new Vec3(0, 64, 0);
  return {
    version: "1.21.4",
    registry,
    game: { minY: -64, height: 384, dimension: "minecraft:overworld" },
    entity: { id: 1, position: pos, yaw: 0, pitch: 0 },
    entities,
    inventory: {
      items: () => inventoryItems.map((it, i) => ({ ...it, slot: 9 + i, type: registry.itemsByName[it.name]?.id ?? 1 })),
      slots: new Array(46).fill(null),
    },
    blockAt: (p: Vec3) => {
      const f = p.floored();
      return (
        blockMap.get(`${f.x},${f.y},${f.z}`) ?? {
          name: "air",
          position: f,
          boundingBox: "empty",
          metadata: 0,
          getProperties: () => ({}),
        }
      );
    },
  } as unknown as import("mineflayer").Bot;
}

describe("Substrate C2: Java 1.21.4 sign NBT decoding & sanitization", () => {
  it("decodes 1.21.4 raw NBT front_text/back_text (JSON strings, plain strings, NBT compounds) and legacy Text1..4", () => {
    const raw1214 = {
      type: "compound",
      value: {
        is_waxed: { type: "byte", value: 1 },
        front_text: {
          type: "compound",
          value: {
            messages: {
              type: "list",
              value: {
                type: "string",
                value: [
                  '{"text":"[ORES]"}',
                  '"矿物金属"',
                  { type: "compound", value: { text: { type: "string", value: "iron_ingot" } } },
                  '{"text":""}',
                ],
              },
            },
          },
        },
        back_text: {
          type: "compound",
          value: {
            messages: {
              type: "list",
              value: { type: "string", value: ["Bay 1", "", "", ""] },
            },
          },
        },
      },
    };
    const decoded = decodeSignBlockEntity(raw1214);
    expect(decoded.front).toEqual(["[ORES]", "矿物金属", "iron_ingot"]);
    expect(decoded.back).toEqual(["Bay 1"]);
    expect(decoded.isWaxed).toBe(true);
    expect(decoded.hasText).toBe(true);

    // Legacy pre-1.20 Text1..Text4 fallback.
    const legacy = decodeSignBlockEntity({
      Text1: '{"text":"[WOOD]"}',
      Text2: '{"text":"木材"}',
      Text3: '{"text":""}',
      Text4: '{"text":""}',
    });
    expect(legacy.front).toEqual(["[WOOD]", "木材"]);

    // Never crashes even when prismarine-block's `.signText` throws SyntaxError.
    const throwingBlock = {
      entity: raw1214,
      get signText() {
        throw new SyntaxError("Unexpected token");
      },
    };
    expect(readBlockSignText(throwingBlock).front).toEqual(["[ORES]", "矿物金属", "iron_ingot"]);
  });

  it("sanitizes sign lines strictly to 4 lines x 45 chars and matches ignoring trailing blanks", () => {
    const longLine = "A".repeat(60);
    const sanitized = sanitizeSignLines([`${longLine}\nLine2`, "Line3", "Line4", "OverflowLine5"]);
    expect(sanitized).toHaveLength(4);
    expect(sanitized[0]).toHaveLength(45);
    expect(sanitized[1]).toBe("Line2");
    expect(sanitized[3]).toBe("Line4");
    expect(signLinesMatch(["[ORES]", "矿物"], ["[ORES]", "矿物", "", ""])).toBe(true);
    expect(signLinesMatch(["[ORES]"], ["[WOOD]"])).toBe(false);
  });
});

describe("Substrate C2: Mod-friendly 10-category classifier & Decision 1A inference", () => {
  it("classifies vanilla + modded items and parses bilingual EN/ZH sign labels", () => {
    expect(classifyItemCategory("raw_iron")).toBe("ores");
    expect(classifyItemCategory("create:brass_ingot")).toBe("ores");
    expect(classifyItemCategory("cobblestone")).toBe("stone");
    expect(classifyItemCategory("botania:livingrock_bricks")).toBe("stone");
    expect(classifyItemCategory("oak_log")).toBe("wood");
    expect(classifyItemCategory("bone")).toBe("mobs");
    expect(classifyItemCategory("cooked_beef")).toBe("food");
    expect(classifyItemCategory("diamond_pickaxe")).toBe("gear");
    expect(classifyItemCategory("piston")).toBe("redstone");
    expect(classifyItemCategory("obsidian")).toBe("nether_end");
    expect(classifyItemCategory("lava_bucket")).toBe("fluids");

    const known = new Set(Object.keys(registry.itemsByName));
    expect(parseSignWarehouseCategory(["[ORES]", "矿物金属"], known).category).toBe("ores");
    expect(parseSignWarehouseCategory(["木头 原木"], known).category).toBe("wood");
    const explicit = parseSignWarehouseCategory(["diamond iron_ingot"], known);
    expect(explicit.explicitItems).toEqual(["diamond", "iron_ingot"]);
    expect(explicit.category).toBe("ores");
  });

  it("infers category for unlabeled legacy player chests from content majority (Decision 1A)", () => {
    expect(inferCategoryFromItems({ raw_iron: 32, coal: 24, cobblestone: 4 })).toBe("ores");
    expect(inferCategoryFromItems({ oak_log: 40, spruce_planks: 20 })).toBe("wood");
    expect(inferCategoryFromItems({ bone: 18, string: 14, gunpowder: 12 })).toBe("mobs");
    expect(inferCategoryFromItems({})).toBeNull();
  });
});

describe("Substrate C2: Double-chest canonicalization, lid occlusion & warehouse routing", () => {
  it("canonicalizes left/right double chest halves identically and detects opaque vs transparent lid blocks", () => {
    const signNbt = {
      type: "compound",
      value: {
        front_text: {
          type: "compound",
          value: {
            messages: {
              type: "list",
              value: { type: "string", value: ['{"text":"[ORES]"}', '{"text":"矿物"}', '""', '""'] },
            },
          },
        },
      },
    };
    const bot = createFakeBot({
      // Facing south (+z): left half is at (1,64,0), partner (right) is west at (0,64,0)!
      "0,64,0": { name: "chest", getProperties: () => ({ facing: "south", type: "right" }) },
      "1,64,0": { name: "chest", getProperties: () => ({ facing: "south", type: "left" }) },
      // Wall sign mounted on front of (0,64,0) facing south (+z) -> sits at (0,64,1).
      "0,64,1": {
        name: "oak_wall_sign",
        getProperties: () => ({ facing: "south" }),
        entity: signNbt,
      },
      // Transparent glass over left half -> NOT blocked!
      "0,65,0": { name: "glass", boundingBox: "block", transparent: true },
      "1,65,0": { name: "oak_slab", boundingBox: "block" },
      // Second chest blocked by solid stone above!
      "4,64,0": { name: "chest", getProperties: () => ({ facing: "south", type: "single" }) },
      "4,65,0": { name: "stone", boundingBox: "block" },
    });

    const pFromRight = resolveDoubleChestPair(bot, new Vec3(0, 64, 0));
    const pFromLeft = resolveDoubleChestPair(bot, new Vec3(1, 64, 0));
    expect(pFromRight.isDouble).toBe(true);
    expect(pFromRight.canonicalPos).toEqual(new Vec3(0, 64, 0));
    expect(pFromRight.otherHalfPos).toEqual(new Vec3(1, 64, 0));
    expect(pFromLeft.canonicalPos).toEqual(pFromRight.canonicalPos);
    expect(pFromLeft.otherHalfPos).toEqual(pFromRight.otherHalfPos);

    expect(isChestLidBlocked(bot, pFromRight.canonicalPos, pFromRight.otherHalfPos)).toBe(false);
    expect(isChestLidBlocked(bot, new Vec3(4, 64, 0))).toBe(true);

    const labels = findAttachedContainerLabels(bot, pFromRight.canonicalPos, pFromRight.otherHalfPos);
    expect(labels.signLines).toEqual(["[ORES]", "矿物"]);
    expect(labels.explicitCategory).toBe("ores");
  });

  it("protects primary gear + reserve and ranks warehouse bays by Decision 1A precedence", () => {
    const keep = computeProtectedKeepCounts(
      {
        diamond_sword: 1,
        diamond_pickaxe: 2,
        iron_pickaxe: 1,
        cooked_beef: 32,
        torch: 40,
        water_bucket: 2,
        cobblestone: 128,
        emerald: 5,
      },
      { emerald: 5 },
    );
    expect(keep.diamond_sword).toBe(1);
    expect(keep.diamond_pickaxe).toBe(1);
    expect(keep.cooked_beef).toBe(16);
    expect(keep.torch).toBe(16);
    expect(keep.water_bucket).toBe(1);
    expect(keep.emerald).toBe(5);
    expect(keep.cobblestone).toBeUndefined();

    const makeBay = (overrides: Partial<WarehouseContainerEntry>): WarehouseContainerEntry => ({
      key: "0,64,0",
      pos: new Vec3(0, 64, 0),
      blockName: "chest",
      isDouble: true,
      lidBlocked: false,
      distance_m: 3,
      signLines: [],
      framedItems: [],
      label: "",
      explicitCategory: null,
      explicitItems: [],
      inferredCategory: null,
      effectiveCategory: null,
      inspected: true,
      knownItems: {},
      totalItems: 0,
      occupiedStacksEst: 0,
      capacitySlots: 54,
      ...overrides,
    });

    const explicitItemBay = makeBay({ explicitItems: ["diamond"], explicitCategory: "ores" });
    const explicitCatBay = makeBay({ explicitCategory: "ores" });
    const inferredBay = makeBay({ inferredCategory: "ores", knownItems: { raw_iron: 20 }, totalItems: 20 });
    const miscBay = makeBay({ explicitCategory: "misc" });
    const blockedBay = makeBay({ explicitCategory: "ores", lidBlocked: true });

    expect(scoreWarehouseBayForItem(blockedBay, "diamond", "ores")).toBe(-Infinity);
    expect(scoreWarehouseBayForItem(explicitItemBay, "diamond", "ores")).toBeGreaterThan(
      scoreWarehouseBayForItem(explicitCatBay, "diamond", "ores"),
    );
    expect(scoreWarehouseBayForItem(explicitCatBay, "diamond", "ores")).toBeGreaterThan(
      scoreWarehouseBayForItem(inferredBay, "diamond", "ores"),
    );
    expect(scoreWarehouseBayForItem(inferredBay, "diamond", "ores")).toBeGreaterThan(
      scoreWarehouseBayForItem(miscBay, "diamond", "ores"),
    );
  });
});

describe("Substrate C2: Phased fluid & sign blueprints + Linter + Progress gating", () => {
  const buildCobbleGenVoxels = (waterPhase: number, lavaPhase: number, omitNorthWall = false) => {
    // Standard 5x3 cobble generator basin at dy=0 (floor) + dy=1 (walls, water@dx=1, pit@dx=2, cobble@dx=3, lava@dx=4)
    const voxels: Array<{ dx: number; dy: number; dz: number; block: string; phase?: number }> = [];
    // Solid floor at dy=0 (except pit bottom at dx=2, dy=0 is air, with solid floor under pit at dy=-1!)
    for (let dx = 0; dx <= 5; dx++) {
      for (let dz = 0; dz <= 2; dz++) {
        if (dx === 2 && dz === 1) {
          voxels.push({ dx, dy: -1, dz, block: "cobblestone", phase: 0 });
          voxels.push({ dx: 1, dy: 0, dz: 1, block: "cobblestone", phase: 0 });
          voxels.push({ dx: 3, dy: 0, dz: 1, block: "cobblestone", phase: 0 });
          voxels.push({ dx: 2, dy: 0, dz: 0, block: "cobblestone", phase: 0 });
          voxels.push({ dx: 2, dy: 0, dz: 2, block: "cobblestone", phase: 0 });
          voxels.push({ dx, dy: 0, dz, block: "air", phase: 0 });
        } else {
          voxels.push({ dx, dy: 0, dz, block: "cobblestone", phase: 0 });
        }
      }
    }
    // Perimeter walls at dy=1
    for (let dx = 0; dx <= 5; dx++) {
      for (let dz = 0; dz <= 2; dz++) {
        const isEdge = dx === 0 || dx === 5 || dz === 0 || dz === 2;
        if (!isEdge) continue;
        if (omitNorthWall && dx === 4 && dz === 0) continue;
        voxels.push({ dx, dy: 1, dz, block: "cobblestone", phase: 0 });
      }
    }
    // Interior channel at dy=1: water@dx=1 (phase 1), air@dx=2,3 (phase 0), lava@dx=4 (phase 2)
    voxels.push({ dx: 2, dy: 1, dz: 1, block: "air", phase: 0 });
    voxels.push({ dx: 3, dy: 1, dz: 1, block: "air", phase: 0 });
    voxels.push({ dx: 1, dy: 1, dz: 1, block: "water", phase: waterPhase });
    voxels.push({ dx: 4, dy: 1, dz: 1, block: "lava", phase: lavaPhase });
    return voxels;
  };

  it("rejects same-phase water/lava, uncontained lava walls, and stone-occluded chests, and passes valid phased cobble-gen", () => {
    const bot = createFakeBot({});
    const store = new ObservationStore();
    const builder = new BlueprintBuilder();

    // Bad 1: water and lava both in phase 1 -> Linter catches phase conflict!
    builder.registerBlueprint(bot, {
      name: "bad_phase_cobble",
      originX: 0,
      originY: 64,
      originZ: 0,
      voxels: buildCobbleGenVoxels(1, 1, false),
    });
    const badPhaseLint = builder.lintActive(bot, store)!;
    expect(badPhaseLint.ok).toBe(false);
    expect(badPhaseLint.errors.some((e) => e.includes("Fluid phase conflict"))).toBe(true);

    // Bad 2: missing containment wall beside lava -> Linter catches uncontained spill!
    builder.registerBlueprint(bot, {
      name: "bad_wall_cobble",
      originX: 0,
      originY: 64,
      originZ: 0,
      voxels: buildCobbleGenVoxels(1, 2, true),
    });
    const badWallLint = builder.lintActive(bot, store)!;
    expect(badWallLint.ok).toBe(false);
    expect(badWallLint.errors.some((e) => e.includes("uncontained"))).toBe(true);

    // Good: strict phase 0 containment -> phase 1 water -> phase 2 lava -> 0 errors!
    builder.registerBlueprint(bot, {
      name: "good_cobble_gen",
      originX: 0,
      originY: 64,
      originZ: 0,
      voxels: buildCobbleGenVoxels(1, 2, false),
    });
    const goodLint = builder.lintActive(bot, store)!;
    expect(goodLint.errors).toEqual([]);
    expect(goodLint.ok).toBe(true);
    expect(goodLint.metrics.phases).toBe(3);
    expect(goodLint.metrics.fluid_cells).toBe(2);
    expect(goodLint.materials.total_needed.water_bucket).toBe(1);
    expect(goodLint.materials.total_needed.lava_bucket).toBe(1);

    // Chest lid occlusion check: stone above chest fails; glass above chest passes!
    builder.registerBlueprint(bot, {
      name: "bad_chest_lid",
      originX: 0,
      originY: 64,
      originZ: 0,
      voxels: [
        { dx: 0, dy: 0, dz: 0, block: "chest" },
        { dx: 0, dy: 1, dz: 0, block: "stone" },
      ],
    });
    expect(builder.lintActive(bot, store)!.errors.some((e) => e.includes("blocked from opening"))).toBe(true);

    builder.registerBlueprint(bot, {
      name: "good_chest_lid",
      originX: 0,
      originY: 64,
      originZ: 0,
      voxels: [
        { dx: 0, dy: 0, dz: 0, block: "chest" },
        { dx: 0, dy: 1, dz: 0, block: "glass" },
      ],
    });
    expect(builder.lintActive(bot, store)!.errors).toEqual([]);
  });

  it("enforces strict activePhase progression and sign_text completion in evaluateProgress", () => {
    const store = new ObservationStore();
    const builder = new BlueprintBuilder();

    // Phase 0: stone floor + wall sign with text; Phase 1: water; Phase 2: lava.
    const worldBlocks: Record<string, Partial<MockBlock> & { name: string }> = {
      "0,63,0": { name: "stone" },
      "1,63,0": { name: "stone" },
      "2,63,0": { name: "stone" },
    };
    const bot = createFakeBot(worldBlocks, [
      { name: "stone", count: 16 },
      { name: "oak_sign", count: 4 },
      { name: "water_bucket", count: 1 },
      { name: "lava_bucket", count: 1 },
    ]);

    builder.registerBlueprint(bot, {
      name: "phased_sign_test",
      originX: 0,
      originY: 64,
      originZ: 0,
      voxels: [
        { dx: 0, dy: 0, dz: 0, block: "stone", phase: 0 },
        {
          dx: 0,
          dy: 0,
          dz: 1,
          block: "oak_wall_sign",
          properties: { facing: "south" },
          sign_text: ["[ORES]", "矿物"],
          phase: 0,
        },
        { dx: 1, dy: 0, dz: 0, block: "water", phase: 1 },
        { dx: 2, dy: 0, dz: 0, block: "lava", phase: 2 },
      ],
    });

    // Initially Phase 0 is active -> water (phase 1) and lava (phase 2) MUST NOT appear in live cells!
    const p0 = builder.evaluateProgress(bot, store)!;
    expect(p0.activePhase).toBe(0);
    expect(p0.totalPhases).toBe(3);
    expect(p0.cells.every((c) => (c.phase ?? 0) === 0)).toBe(true);

    // Place stone + blank sign (without text yet) -> sign emits state="sign_text" (still phase 0!).
    const botBlankSign = createFakeBot(
      {
        ...worldBlocks,
        "0,64,0": { name: "stone" },
        "0,64,1": { name: "oak_wall_sign", getProperties: () => ({ facing: "south" }) },
      },
      [
        { name: "water_bucket", count: 1 },
        { name: "lava_bucket", count: 1 },
      ],
    );
    const pSignText = builder.evaluateProgress(botBlankSign, store)!;
    expect(pSignText.activePhase).toBe(0);
    expect(pSignText.cells.some((c) => c.state === "sign_text" && c.signText?.[0] === "[ORES]")).toBe(true);

    // Once sign text matches, Phase 0 is done -> Phase 1 (water) unlocks, Phase 2 (lava) stays gated!
    const botPhase1 = createFakeBot(
      {
        ...worldBlocks,
        "0,64,0": { name: "stone" },
        "0,64,1": {
          name: "oak_wall_sign",
          getProperties: () => ({ facing: "south" }),
          entity: { front_text: { messages: ['{"text":"[ORES]"}', '{"text":"矿物"}', '""', '""'] } },
        },
        // Flowing water (level=2) must NOT count as a finished water source!
        "1,64,0": { name: "water", metadata: 2, getProperties: () => ({ level: 2 }) },
      },
      [
        { name: "water_bucket", count: 1 },
        { name: "lava_bucket", count: 1 },
      ],
    );
    const p1 = builder.evaluateProgress(botPhase1, store)!;
    expect(p1.activePhase).toBe(1);
    expect(p1.cells.map((c) => c.expectedBlock)).toEqual(["water"]);

    // Once water source (level=0) is placed, Phase 2 (lava) unlocks!
    const botPhase2 = createFakeBot(
      {
        ...worldBlocks,
        "0,64,0": { name: "stone" },
        "0,64,1": {
          name: "oak_wall_sign",
          getProperties: () => ({ facing: "south" }),
          entity: { front_text: { messages: ['{"text":"[ORES]"}', '{"text":"矿物"}', '""', '""'] } },
        },
        "1,64,0": { name: "water", metadata: 0, getProperties: () => ({ level: 0 }) },
      },
      [{ name: "lava_bucket", count: 1 }],
    );
    const p2 = builder.evaluateProgress(botPhase2, store)!;
    expect(p2.activePhase).toBe(2);
    // Flowing water entering a phase-0 carved air channel MUST NOT regress activePhase back from 2 to 0!
    builder.registerBlueprint(bot, {
      name: "fluid_channel_flow_guard",
      originX: 0,
      originY: 64,
      originZ: 0,
      voxels: [
        { dx: 0, dy: 0, dz: 0, block: "water", phase: 1 },
        { dx: 1, dy: 0, dz: 0, block: "air", phase: 0 },
        { dx: 2, dy: 0, dz: 0, block: "air", phase: 0 },
        { dx: 3, dy: 0, dz: 0, block: "lava", phase: 2 },
      ],
    });
    const botAfterWaterFlow = createFakeBot(
      {
        "0,63,0": { name: "stone" },
        "3,63,0": { name: "stone" },
        "0,64,0": { name: "water", metadata: 0, getProperties: () => ({ level: 0 }) },
        "1,64,0": { name: "water", metadata: 1, getProperties: () => ({ level: 1 }) },
        "2,64,0": { name: "air" },
      },
      [{ name: "lava_bucket", count: 1 }],
    );
    const pChannel = builder.evaluateProgress(botAfterWaterFlow, store)!;
    expect(pChannel.activePhase).toBe(2);
    expect(pChannel.cells.map((c) => c.expectedBlock)).toEqual(["lava"]);

    // Once lava is placed too and reaction produces cobblestone in dx=2, blueprint completes cleanly!
    const botAfterCobble = createFakeBot({
      "0,63,0": { name: "stone" },
      "3,63,0": { name: "stone" },
      "0,64,0": { name: "water", metadata: 0, getProperties: () => ({ level: 0 }) },
      "1,64,0": { name: "water", metadata: 1, getProperties: () => ({ level: 1 }) },
      "2,64,0": { name: "cobblestone" },
      "3,64,0": { name: "lava", metadata: 0, getProperties: () => ({ level: 0 }) },
    });
    expect(builder.evaluateProgress(botAfterCobble, store)!.complete).toBe(true);
  });
});

describe("Substrate C2: S1 Warehouse Menu Anti-Cartesian Compactness", () => {
  it("eliminates M x N store:* Cartesian explosion in a 6-bay warehouse with 20 carried items", () => {
    const interactables = Array.from({ length: 12 }, (_, idx) => ({
      kind: "block" as const,
      target: "chest",
      category: "container" as const,
      pos: { x: idx, y: 64, z: 2 },
      ref: `1:1:${idx},64,2:1`,
      distance_m: 3 + idx * 0.2,
    }));
    const inventoryCounts: Record<string, number> = {};
    for (let i = 0; i < 20; i++) inventoryCounts[`item_${i}`] = 16;

    const view = {
      nowMs: 1_000,
      world: 1,
      connection: 1,
      position: new Vec3(0, 64, 0),
      velocity: new Vec3(0, 0, 0),
      viewAngles: { yaw: 0, pitch: 0 },
      steadyViewMs: 1_000,
      health: 20,
      food: 20,
      oxygen: 20,
      inWater: false,
      inLava: false,
      onFire: false,
      onGround: true,
      isNightOrDusk: false,
      isRaining: false,
      biome: "plains",
      skyMood: "clear",
      vantage: "open",
      heldItem: null,
      bestSafeFood: null,
      freeSlots: 3,
      inventoryCounts,
      placeable: [],
      craftableRecipes: [],
      craftableNow: [],
      smeltableNow: [],
      players: [],
      hostiles: [],
      hazards: [],
      incomingProjectiles: [],
      isSubmerged: false,
      breathing: {
        feetInWater: false,
        headInWater: false,
        inBubbleColumn: false,
        airTicks: 300,
        maxAirTicks: 300,
        airPct: 100,
      },
      vehicle: null,
      nearbyVehicles: [],
      nearbyPortals: [],
      pendingDeathPos: null,
      nearbyTeammatesNeedingAid: [],
      elytraEquipped: false,
      fireworkCount: 0,
      enderPearlCount: 0,
      nearbyDrops: [],
      drops: [],
      exits: [],
      openDirections: [],
      vistas: [],
      smartObjects: [],
      recentStimuli: [],
      nearbyAnimals: [],
      ambientSpots: [],
      exploreTargets: [],
      portalLinks: [],
      companionUnderAttack: null,
      activeMount: null,
      nearbyMounts: [],
      lastDeath: null,
      foodItems: [],
      survivalConsumables: [],
      equipmentStatus: {
        needsArmorUpgrade: false,
        needsShieldEquip: false,
        canEquipTotem: false,
      },
      interactables,
      containers: [
        { pos: new Vec3(0, 64, 2), items: { iron_ingot: 32, oak_planks: 64 }, updatedAtMs: 900 },
      ],
      matureCrops: [],
      harvestableBlocks: [],
      harvestableResources: [],
      airSpaces: [],
      landmarks: [],
      worldLabels: [],
      recentKeywords: [],
      headings: { N: "flat", E: "flat", S: "flat", W: "flat" },
      terrain: { N: [], E: [], S: [], W: [] },
      blueprintProgress: null,
      flowersNearby: false,
      waterNearby: false,
      nearbyCraftingTable: false,
      window: null,
    } as unknown as ProjectedWorldView;

    const menu = buildDecisionMenu(view, {
      directive: "Organize warehouse and restock iron_ingot",
      params: { until: { inventory: { iron_ingot: 16 } } },
    });

    const ids = [...menu.actions.keys()];
    const storeOptions = ids.filter((id) => id.startsWith("store:"));
    expect(storeOptions).toHaveLength(0);
    expect(ids).toContain("warehouse:deposit_sorted");
    expect(ids).toContain("warehouse:restock");
    expect(ids).toContain("warehouse:audit");
  });
});
