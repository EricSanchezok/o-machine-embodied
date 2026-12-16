/**
 * Unit & Regression Tests for ADR 0034:
 * 1. General multi-crop farming physics (sub-full-height soil overlap, dynamic soil top-Y,
 *    large-field 3D band planting beyond 160 planted soil cells, uncapped crop drop sweeping,
 *    decorative torchflower protection).
 * 2. Physics-true drop air-cell resolution (`farmland`, `soul_sand`, open-air terraces never
 *    misclassified as `behind_solid_wall`, while genuinely sealed cave pockets still are).
 * 3. Zero-cursor native `ClickType.THROW` (`mode=4`) drops in `tossItemStacksSafe` / `drop` /
 *    `give` + non-locking `give`/`drop` (eliminating 15s self-lock).
 * 4. Pure objective container perception (multi-sign preservation without overwriting overhead
 *    signs, anvil `custom_name` extraction, single-pass `nearby_signs` for 3-high stacked chest
 *    racks + 4th-row headers + beam signs, and zero unsolicited `warehouse:deposit_sorted` /
 *    `warehouse:audit` during casual follow).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";

import {
  getBlockTopSurfaceY,
  harvestFarmArea,
  isEntityOverlappingPlantCell,
  plantFarmArea,
} from "../src/action/skills/life/farming.js";
import {
  dropInventoryItem,
  tossItemStacksSafe,
} from "../src/action/skills/logistics/inventory_ops.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { WorldProject } from "../src/interface/project.js";
import { executeWorldQuery } from "../src/observation/read/query.js";
import { findNearbyDrops, resolveDropAirCell } from "../src/observation/read/sensors.js";
import {
  extractCustomContainerTitle,
  findAttachedContainerLabels,
} from "../src/observation/read/warehouse.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import type { ProjectedWorldView } from "../src/projection/menu/context.js";
import { NON_LOCKING_ACTION_SET } from "../src/shared/actions.js";

const registry = minecraftData("1.21.4");

type MockBlock = {
  name: string;
  position: Vec3;
  boundingBox: "block" | "empty";
  shapes?: number[][];
  metadata?: number;
  stateId?: number;
  entity?: unknown;
  transparent?: boolean;
  getProperties: () => Record<string, string | number | boolean>;
};

function makeSignNbt(frontLines: string[], backLines: string[] = []): unknown {
  const pad = (lines: string[]) => {
    const out = [...lines];
    while (out.length < 4) out.push("");
    return out.slice(0, 4).map((l) => JSON.stringify({ text: l }));
  };
  return {
    type: "compound",
    value: {
      front_text: {
        type: "compound",
        value: {
          messages: {
            type: "list",
            value: { type: "string", value: pad(frontLines) },
          },
        },
      },
      back_text: {
        type: "compound",
        value: {
          messages: {
            type: "list",
            value: { type: "string", value: pad(backLines) },
          },
        },
      },
    },
  };
}

function createInteractiveFarmBot(options: {
  pos?: Vec3;
  blocks?: Record<string, Partial<MockBlock> & { name: string }>;
  slots?: Record<number, { name: string; count: number; stackSize?: number }>;
  selectedItem?: { name: string; count: number } | null;
  entities?: Record<number, Record<string, unknown>>;
}) {
  const blockMap = new Map<string, MockBlock>();
  const setBlock = (x: number, y: number, z: number, def: Partial<MockBlock> & { name: string }) => {
    const isEmpty =
      def.name === "air" ||
      def.name === "water" ||
      def.name.includes("sign") ||
      def.name === "wheat" ||
      def.name === "carrots" ||
      def.name === "potatoes" ||
      def.name === "beetroots" ||
      def.name === "nether_wart" ||
      def.name === "torchflower";
    const defaultShapes =
      def.name === "farmland" || def.name === "dirt_path"
        ? [[0, 0, 0, 1, 0.9375, 1]]
        : def.name === "soul_sand" || def.name === "mud"
          ? [[0, 0, 0, 1, 0.875, 1]]
          : isEmpty
            ? []
            : [[0, 0, 0, 1, 1, 1]];
    blockMap.set(`${x},${y},${z}`, {
      name: def.name,
      position: new Vec3(x, y, z),
      boundingBox: def.boundingBox ?? (isEmpty ? "empty" : "block"),
      shapes: def.shapes ?? defaultShapes,
      metadata: def.metadata ?? 0,
      stateId: def.stateId ?? 1,
      entity: def.entity,
      transparent: def.transparent,
      getProperties: def.getProperties ?? (() => ({})),
    });
  };
  for (const [k, def] of Object.entries(options.blocks ?? {})) {
    const [x, y, z] = k.split(",").map(Number);
    setBlock(x!, y!, z!, def);
  }

  const slots: Array<{ name: string; count: number; slot: number; type: number; stackSize: number } | null> =
    new Array(46).fill(null);
  for (const [slotStr, entry] of Object.entries(options.slots ?? {})) {
    const slot = Number(slotStr);
    slots[slot] = {
      name: entry.name,
      count: entry.count,
      slot,
      type: registry.itemsByName[entry.name]?.id ?? 1,
      stackSize: entry.stackSize ?? 64,
    };
  }

  const clicks: Array<{ slot: number; mouseButton: number; mode: number }> = [];
  const placedBlocks: Array<{ pos: Vec3; seed: string }> = [];
  const entities: Record<number, Record<string, unknown>> = { ...(options.entities ?? {}) };
  let heldName: string | null = null;

  const botPos = (options.pos ?? new Vec3(0.5, 64, 0.5)).clone();
  const bot = {
    version: "1.21.4",
    registry,
    game: { minY: -64, height: 384, dimension: "minecraft:overworld" },
    entity: { id: 1, position: botPos, yaw: 0, pitch: 0, height: 1.62 },
    entities,
    players: {},
    currentWindow: null,
    quickBarSlot: 0,
    inventory: {
      slots,
      selectedItem: options.selectedItem ?? null,
      items: () => slots.filter((s): s is NonNullable<typeof s> => s !== null),
    },
    _client: {
      on: () => {},
      once: () => {},
      off: () => {},
    },
    pathfinder: {
      setMovements: () => {},
      goto: async (goal: { x?: number; y?: number; z?: number; rangeSq?: number } | null) => {
        if (!goal || typeof goal.x !== "number" || typeof goal.y !== "number" || typeof goal.z !== "number") {
          return;
        }
        // `GoalBlock` moves to block center `(x+0.5, y, z+0.5)`; `GoalNear` moves inside `range`.
        const isGoalBlock = goal.rangeSq === undefined;
        bot.entity.position.set(
          isGoalBlock ? goal.x + 0.5 : goal.x,
          goal.y,
          isGoalBlock ? goal.z + 0.5 : goal.z,
        );
        for (const ent of Object.values(entities)) {
          if (ent?.name === "item" && ent.isValid !== false && ent.position instanceof Vec3) {
            if (ent.position.distanceTo(bot.entity.position) <= 1.5) {
              ent.isValid = false;
            }
          }
        }
      },
      setGoal: (goal: { x?: number; y?: number; z?: number; rangeSq?: number } | null) => {
        if (!goal || typeof goal.x !== "number" || typeof goal.y !== "number" || typeof goal.z !== "number") {
          return;
        }
        const isGoalBlock = goal.rangeSq === undefined;
        bot.entity.position.set(
          isGoalBlock ? goal.x + 0.5 : goal.x,
          goal.y,
          isGoalBlock ? goal.z + 0.5 : goal.z,
        );
        for (const ent of Object.values(entities)) {
          if (ent?.name === "item" && ent.isValid !== false && ent.position instanceof Vec3) {
            if (ent.position.distanceTo(bot.entity.position) <= 1.5) {
              ent.isValid = false;
            }
          }
        }
      },
      stop: () => {},
    },
    findBlocks: () => [],
    once: (ev: string, cb: () => void) => {
      if (ev === "physicsTick") queueMicrotask(cb);
    },
    on: () => {},
    off: () => {},
    setControlState: () => {},
    look: async () => {},
    lookAt: async () => {},
    equip: async (item: { name: string }) => {
      heldName = item.name;
    },
    dig: async (blk: MockBlock) => {
      setBlock(blk.position.x, blk.position.y, blk.position.z, { name: "air" });
    },
    placeBlock: async (refBlock: MockBlock, faceVec: Vec3) => {
      const target = refBlock.position.plus(faceVec);
      // Reject placement if bot overlaps target crop cell (mirrors real Paper collision rejection).
      if (isEntityOverlappingPlantCell(bot.entity.position, refBlock.position, target)) {
        throw new Error("Blocked by entity hitbox");
      }
      const plantedBlock =
        heldName === "wheat_seeds"
          ? "wheat"
          : heldName === "carrot"
            ? "carrots"
            : heldName === "nether_wart"
              ? "nether_wart"
              : (heldName ?? "wheat");
      setBlock(target.x, target.y, target.z, { name: plantedBlock });
      placedBlocks.push({ pos: target.clone(), seed: heldName ?? "unknown" });
      for (let i = 9; i < 45; i++) {
        if (slots[i]?.name === heldName) {
          slots[i]!.count -= 1;
          if (slots[i]!.count <= 0) slots[i] = null;
          break;
        }
      }
    },
    activateBlock: async () => {},
    clickWindow: async (slot: number, mouseButton: number, mode: number) => {
      clicks.push({ slot, mouseButton, mode });
      if (mode === 0 && mouseButton === 0 && bot.inventory.selectedItem && !slots[slot]) {
        slots[slot] = {
          name: bot.inventory.selectedItem.name,
          count: bot.inventory.selectedItem.count,
          slot,
          type: registry.itemsByName[bot.inventory.selectedItem.name]?.id ?? 1,
          stackSize: 64,
        };
        bot.inventory.selectedItem = null;
        return;
      }
      if (mode === 4) {
        if (bot.inventory.selectedItem) return; // Mirrors prismarine-windows dropClick guard!
        const cur = slots[slot];
        if (!cur) return;
        if (mouseButton === 1) {
          slots[slot] = null;
        } else if (mouseButton === 0) {
          cur.count -= 1;
          if (cur.count <= 0) slots[slot] = null;
        }
      }
    },
    blockAt: (p: Vec3) => {
      const f = p.floored();
      return (
        blockMap.get(`${f.x},${f.y},${f.z}`) ?? {
          name: "air",
          position: f,
          boundingBox: "empty" as const,
          shapes: [],
          metadata: 0,
          stateId: 0,
          getProperties: () => ({}),
        }
      );
    },
  };

  return {
    bot: bot as unknown as import("mineflayer").Bot,
    clicks,
    placedBlocks,
    setBlock,
    entities,
    slots,
  };
}

describe("ADR 0034 Pillar 1: General Multi-Crop Farming & Surface Drop Physics", () => {
  it("detects player overlap across all soil heights (farmland 0.9375, soul_sand/mud 0.875, full 1.0) and reads dynamic top-Y", () => {
    const soil = new Vec3(10, 74, 5);
    const crop = new Vec3(10, 75, 5);

    // Standing on farmland (0.9375) -> floored().y === 74, yet overlaps crop cell (10, 75, 5)!
    expect(isEntityOverlappingPlantCell(new Vec3(10.5, 74.9375, 5.5), soil, crop)).toBe(true);
    // Standing on soul_sand / mud (0.875) -> overlaps!
    expect(isEntityOverlappingPlantCell(new Vec3(10.5, 74.875, 5.5), soil, crop)).toBe(true);
    // Standing on grass_block / sand (1.0) -> overlaps!
    expect(isEntityOverlappingPlantCell(new Vec3(10.5, 75.0, 5.5), soil, crop)).toBe(true);
    // Toes intruding 0.25m from neighboring cell -> overlaps!
    expect(isEntityOverlappingPlantCell(new Vec3(11.1, 74.9375, 5.5), soil, crop)).toBe(true);
    // Cleanly centered on adjacent cell -> does NOT overlap!
    expect(isEntityOverlappingPlantCell(new Vec3(11.5, 74.9375, 5.5), soil, crop)).toBe(false);

    expect(getBlockTopSurfaceY({ shapes: [[0, 0, 0, 1, 0.9375, 1]] })).toBe(0.9375);
    expect(getBlockTopSurfaceY({ shapes: [[0, 0, 0, 1, 0.875, 1]] })).toBe(0.875);
    expect(getBlockTopSurfaceY({ shapes: [[0, 0, 0, 1, 1, 1]] })).toBe(1.0);
    expect(getBlockTopSurfaceY(null)).toBe(1.0);
  });

  it("steps aside on sub-full-height soul_sand/farmland to replant carrots & nether_wart, sweeps >10 drops, and protects decorative torchflower", async () => {
    const blocks: Record<string, Partial<MockBlock> & { name: string }> = {
      // Carrot on farmland (0.9375), bot standing directly on top of it!
      "0,63,0": { name: "farmland" },
      "0,64,0": { name: "carrots", getProperties: () => ({ age: 7 }) },
      // Adjacent walkway to step aside onto
      "0,63,1": { name: "dirt" },
      "1,63,0": { name: "dirt" },
      // Nether wart on soul_sand (0.875)
      "1,63,1": { name: "soul_sand" },
      "1,64,1": { name: "nether_wart", getProperties: () => ({ age: 3 }) },
      // Decorative torchflower on grass_block (NOT farmland) -> must NOT be harvested!
      "2,63,0": { name: "grass_block" },
      "2,64,0": { name: "torchflower" },
    };

    // Seed 14 ground drops nearby to verify sweep exceeds the old `.slice(0, 10)` cap!
    const entities: Record<number, Record<string, unknown>> = {};
    for (let i = 0; i < 14; i++) {
      entities[100 + i] = {
        id: 100 + i,
        name: "item",
        isValid: true,
        position: new Vec3(3 + (i % 7), 64, Math.floor(i / 7)),
      };
    }

    const { bot, placedBlocks } = createInteractiveFarmBot({
      pos: new Vec3(0.5, 63.9375, 0.5),
      blocks,
      slots: {
        9: { name: "carrot", count: 8 },
        10: { name: "nether_wart", count: 8 },
      },
      entities,
    });

    const outcome = await harvestFarmArea(bot, {
      radius: 8,
      replant: true,
      unreachable: new UnreachableBlocks(),
      isCancelled: () => false,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.data?.harvested_total).toBe(2);
    expect(outcome.data?.replanted_total).toBe(2);
    expect(placedBlocks.map((p) => p.seed).sort()).toEqual(["carrot", "nether_wart"]);
    // Decorative torchflower on grass_block must remain intact!
    expect(bot.blockAt(new Vec3(2, 64, 0))?.name).toBe("torchflower");
    // All 14 drops swept cleanly (previously capped at 10).
    const remainingDrops = Object.values(entities).filter((e) => e.isValid !== false);
    expect(remainingDrops).toHaveLength(0);
  });

  it("plantFarmArea finds empty soil spots even when >180 closer soil blocks are already planted", async () => {
    const blocks: Record<string, Partial<MockBlock> & { name: string }> = {};
    // Build a 15x15 = 225 soul_sand field where 220 blocks are already planted with nether_wart
    // and only 5 outer cells are empty! Old `findBlocks(..., count: 160)` would return 0 planted.
    for (let dx = -7; dx <= 7; dx++) {
      for (let dz = -7; dz <= 7; dz++) {
        blocks[`${dx},63,${dz}`] = { name: "soul_sand" };
        const isEmptySpot = dx === 7 && dz >= 3 && dz <= 7;
        if (!isEmptySpot) {
          blocks[`${dx},64,${dz}`] = { name: "nether_wart", getProperties: () => ({ age: 1 }) };
        }
      }
    }
    // Add adjacent walkway outside edge so step-aside works cleanly.
    for (let dz = 2; dz <= 8; dz++) {
      blocks[`8,63,${dz}`] = { name: "stone" };
    }

    const { bot } = createInteractiveFarmBot({
      pos: new Vec3(0.5, 63.875, 0.5),
      blocks,
      slots: { 9: { name: "nether_wart", count: 16 } },
    });

    const outcome = await plantFarmArea(bot, {
      target: "nether_wart",
      radius: 12,
      count: 10,
      isCancelled: () => false,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.data?.planted).toBe(5);
    expect(outcome.data?.remaining_empty_spots).toBe(0);
  });

  it("never misclassifies drops on farmland, soul_sand, or open-air lower terraces as behind_solid_wall, while keeping sealed pockets flagged", () => {
    const blocks: Record<string, Partial<MockBlock> & { name: string }> = {
      // Terrace wall blocking straight eye-ray from bot at (0.5, 68, 0.5) to lower terrace at (5, 64, 0)
      "2,67,0": { name: "dirt", boundingBox: "block" },
      "2,66,0": { name: "dirt", boundingBox: "block" },
      "2,65,0": { name: "dirt", boundingBox: "block" },
      // Farmland patch at y=63 around (5, 63, 0) -> drop rests at y=63.9375 (open air above!)
      "5,63,0": { name: "farmland", boundingBox: "block" },
      "4,63,0": { name: "farmland", boundingBox: "block" },
      "6,63,0": { name: "farmland", boundingBox: "block" },
      "5,63,1": { name: "farmland", boundingBox: "block" },
      "5,63,-1": { name: "farmland", boundingBox: "block" },
      // Truly sealed stone pocket at (-5, 64, 0): surrounded on all 4 sides + ceiling + rock roof!
      "-5,63,0": { name: "stone", boundingBox: "block" },
      "-4,64,0": { name: "stone", boundingBox: "block" },
      "-4,65,0": { name: "stone", boundingBox: "block" },
      "-4,66,0": { name: "stone", boundingBox: "block" },
      "-6,64,0": { name: "stone", boundingBox: "block" },
      "-5,64,1": { name: "stone", boundingBox: "block" },
      "-5,64,-1": { name: "stone", boundingBox: "block" },
      "-5,65,0": { name: "stone", boundingBox: "block" },
      "-5,66,0": { name: "stone", boundingBox: "block" },
    };

    const { bot } = createInteractiveFarmBot({
      pos: new Vec3(0.5, 68, 0.5),
      blocks,
      entities: {
        201: {
          id: 201,
          name: "item",
          isValid: true,
          position: new Vec3(5.5, 63.9375, 0.5),
        },
        202: {
          id: 202,
          name: "item",
          isValid: true,
          position: new Vec3(-4.5, 64.1, 0.5),
        },
      },
    });

    // Drop on farmland (y=63.9375) lifts into air cell (5, 64, 0) instead of inside farmland (5, 63, 0).
    expect(resolveDropAirCell(bot, new Vec3(5.5, 63.9375, 0.5))).toEqual(new Vec3(5, 64, 0));

    const drops = findNearbyDrops(bot, undefined, 16);
    const terraceDrop = drops.find((d) => d.id === 201);
    const sealedDrop = drops.find((d) => d.id === 202);
    expect(terraceDrop?.behind_solid_wall).toBeUndefined();
    expect(sealedDrop?.behind_solid_wall).toBe(true);
  });
});

describe("ADR 0034 Pillar 2: Zero-Cursor Native Mode-4 Drops & Non-Locking Give/Drop", () => {
  it("drops exact full stacks via Ctrl+Q (mode=4, button=1) ahead of partial stacks, and partial remainders via Q (mode=4, button=0) with zero cursor usage", async () => {
    // Reproduces Emily's exact inventory layout: [49, 64, 64, 64] requesting 128!
    const { bot, clicks } = createInteractiveFarmBot({
      slots: {
        9: { name: "wheat_seeds", count: 49 },
        10: { name: "wheat_seeds", count: 64 },
        11: { name: "wheat_seeds", count: 64 },
        12: { name: "wheat_seeds", count: 64 },
      },
    });

    const res128 = await dropInventoryItem(bot, {
      target: "wheat_seeds",
      count: 128,
      isCancelled: () => false,
    });
    expect(res128.ok).toBe(true);
    expect(res128.data?.dropped).toBe(128);
    expect(res128.data?.remaining).toBe(113);
    // Must drop the two exact 64-stacks (slots 10 & 11) in 2 mode=4 button=1 packets — zero split!
    expect(clicks).toEqual([
      { slot: 10, mouseButton: 1, mode: 4 },
      { slot: 11, mouseButton: 1, mode: 4 },
    ]);
    expect(bot.inventory.selectedItem).toBeNull();

    // Now drop a partial remainder (5) -> 5 single-item mode=4 button=0 clicks from smallest slot (9).
    clicks.length = 0;
    const res5 = await tossItemStacksSafe(bot, "wheat_seeds", 5, () => false);
    expect(res5).toEqual({ dropped: 5, remaining: 108 });
    expect(clicks).toHaveLength(5);
    expect(clicks.every((c) => c.slot === 9 && c.mouseButton === 0 && c.mode === 4)).toBe(true);
    expect(bot.inventory.selectedItem).toBeNull();
  });

  it("parks a dirty selectedItem cursor before issuing mode=4 drops so clicks never no-op", async () => {
    const { bot, clicks } = createInteractiveFarmBot({
      slots: {
        9: { name: "dirt", count: 5 },
      },
      selectedItem: { name: "wheat_seeds", count: 12 },
    });

    const res = await tossItemStacksSafe(bot, "dirt", 5, () => false);
    expect(res).toEqual({ dropped: 5, remaining: 0 });
    expect(clicks[0]).toEqual({ slot: 10, mouseButton: 0, mode: 0 }); // parked cursor into empty slot 10
    expect(clicks[1]).toEqual({ slot: 9, mouseButton: 1, mode: 4 }); // Ctrl+Q dropped dirt×5
    expect(bot.inventory.selectedItem).toBeNull();
  });

  it("marks give and drop as non-locking so interrupted or uncollected gifts never impose a 15s lock", () => {
    expect(NON_LOCKING_ACTION_SET.has("give")).toBe(true);
    expect(NON_LOCKING_ACTION_SET.has("drop")).toBe(true);

    const dir = mkdtempSync(path.join(tmpdir(), "om-project-test-"));
    try {
      const { bot } = createInteractiveFarmBot({});
      const project = new WorldProject(dir);
      const receipt = project.submit(bot, { action: "give", player: "Eric", target: "wheat_seeds", count: 64 });
      receipt(false, "Tossed 64x wheat_seeds toward Eric (still on ground / uncollected so far).");

      // Immediate retry must NOT throw `remains uncertain or in progress`.
      expect(() =>
        project.submit(bot, { action: "give", player: "Eric", target: "wheat_seeds", count: 64 }),
      ).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ADR 0034 Pillar 3: Objective Multi-Sign, Custom Name & Spatial nearby_signs Perception", () => {
  it("preserves ALL attached signs (multiple direct + overhead) without dropping or guessing categories", () => {
    const { bot } = createInteractiveFarmBot({
      blocks: {
        "0,64,0": { name: "chest", getProperties: () => ({ facing: "south", type: "right" }) },
        "1,64,0": { name: "chest", getProperties: () => ({ facing: "south", type: "left" }) },
        "0,64,1": {
          name: "oak_wall_sign",
          getProperties: () => ({ facing: "south" }),
          entity: makeSignNbt(["M08 左", "工具与备用装"]),
        },
        "1,64,1": {
          name: "oak_wall_sign",
          getProperties: () => ({ facing: "south" }),
          entity: makeSignNbt(["M08 右", "附魔装备"]),
        },
        "0,65,0": {
          name: "oak_sign",
          entity: makeSignNbt(["总览", "勿乱放杂物"]),
        },
      },
    });

    const labels = findAttachedContainerLabels(bot, new Vec3(0, 64, 0), new Vec3(1, 64, 0));
    expect(labels.signs).toHaveLength(3);
    expect(labels.signs.filter((s) => s.placement === "direct")).toHaveLength(2);
    expect(labels.signs.filter((s) => s.placement === "above")).toHaveLength(1);
    expect(labels.signLines).toEqual([
      "M08 左",
      "工具与备用装",
      "M08 右",
      "附魔装备",
      "总览",
      "勿乱放杂物",
    ]);
  });

  it("surfaces 4th-row stacked-rack header signs, beam signs, and anvil custom_name via query(kind='containers')", () => {
    const { bot } = createInteractiveFarmBot({
      pos: new Vec3(0.5, 64, 3.5),
      blocks: {
        // 3 stacked chests at y = 64, 65, 66
        "0,64,0": { name: "chest", getProperties: () => ({ facing: "south", type: "single" }) },
        "0,65,0": { name: "chest", getProperties: () => ({ facing: "south", type: "single" }) },
        "0,66,0": { name: "chest", getProperties: () => ({ facing: "south", type: "single" }) },
        // 4th-row beam at y=67 with wall sign mounted on the beam front (0, 67, 1)!
        "0,67,0": { name: "spruce_planks" },
        "0,67,1": {
          name: "spruce_wall_sign",
          getProperties: () => ({ facing: "south" }),
          entity: makeSignNbt(["M01", "上: 铁锭", "中: 煤炭", "下: 圆石"]),
        },
        // Roadside sharing barrel with text containing "粮" — must carry zero hardcoded category!
        "2,64,0": { name: "barrel", getProperties: () => ({ facing: "south" }) },
        "2,64,1": {
          name: "oak_wall_sign",
          getProperties: () => ({ facing: "south" }),
          entity: makeSignNbt(["麦香小摊", "下方自取", "余粮请分享"]),
        },
      },
    });

    const store = new ObservationStore();
    store.worldRecord.recordContainerContents(
      new Vec3(0, 66, 0),
      { iron_ingot: 64 },
      { customName: "主仓铁锭箱" },
    );

    const queryRes = executeWorldQuery(
      {
        kind: "containers",
        center: { x: 0, y: 65, z: 0 },
        radius: 4,
      },
      { bot, store },
    );
    const res = queryRes.data;

    const rows = res.containers as Array<Record<string, unknown>>;
    const topChest = rows.find((r) => (r.pos as { y: number }).y === 66);
    const stallBarrel = rows.find((r) => r.name === "barrel");
    expect(topChest?.custom_name).toBe("主仓铁锭箱");
    expect(stallBarrel).toBeDefined();
    expect(stallBarrel?.warehouse_category).toBeUndefined();
    expect(stallBarrel?.inferred_category).toBeUndefined();

    // Top-level `nearby_signs` includes BOTH the 4th-row beam header sign AND the stall sign!
    const nearbySigns = res.nearby_signs as Array<{ pos: { x: number; y: number; z: number }; lines: string[] }>;
    expect(Array.isArray(nearbySigns)).toBe(true);
    const headerSign = nearbySigns.find((s) => s.pos.x === 0 && s.pos.y === 67 && s.pos.z === 1);
    expect(headerSign?.lines).toEqual(["M01", "上: 铁锭", "中: 煤炭", "下: 圆石"]);
    expect(extractCustomContainerTitle({ translate: "container.barrel" })).toBeUndefined();
    expect(extractCustomContainerTitle("§a麦香分享桶")).toBe("麦香分享桶");
  });

  it("never offers warehouse:deposit_sorted, and suppresses warehouse:audit during casual follow", () => {
    const interactables = Array.from({ length: 5 }, (_, i) => ({
      ref: `1:0:${i},64,2:1`,
      kind: "block" as const,
      target: "barrel",
      category: "container" as const,
      pos: { x: i, y: 64, z: 2 },
      distance_m: 3 + i,
    }));
    const view = {
      nowMs: 2_000,
      position: new Vec3(0, 64, 0),
      viewAngles: { yaw: 0, pitch: 0 },
      dimension: "overworld",
      depthBand: "surface",
      health: 20,
      maxHealth: 20,
      food: 20,
      oxygen: 20,
      isInWater: false,
      isInLava: false,
      isOnFire: false,
      isSneaking: false,
      isMounted: false,
      isGliding: false,
      freeSlots: 17,
      carriedCount: 19,
      inventoryCounts: { wheat_seeds: 384, bread: 4 },
      stacks: [],
      armorSlots: {},
      offhandItem: null,
      heldItem: null,
      bestSafeFood: "bread",
      placeable: [],
      craftableRecipes: [],
      craftableNow: [],
      smeltableNow: [],
      bestWeapon: "iron_sword",
      bestPickaxe: { name: "iron_pickaxe", durabilityPct: 80 },
      threats: [],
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
      effects: [],
      light: 15,
      neutralMobs: [],
      passiveMobs: [],
      villagers: [],
      vehicles: [],
      players: [{ username: "Eric", pos: new Vec3(2, 64, 0), distance_m: 2, ref: "e1", entity_id: 2 }],
      drops: [],
      survival: {
        canEat: false,
        bestFood: "bread",
        canExtinguish: false,
        canEquipGear: false,
        canEquipShield: false,
        canEquipTotem: false,
      },
      interactables,
      containers: [],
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

    const casualFollowMenu = buildDecisionMenu(view, {
      directive: "Follow Eric and explore the town",
      params: { partner: "Eric" },
    });
    const ids = [...casualFollowMenu.actions.keys()];
    expect(ids).not.toContain("warehouse:deposit_sorted");
    expect(ids).not.toContain("warehouse:audit");
  });
});
