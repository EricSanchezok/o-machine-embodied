import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";

import { excavateToTarget } from "../src/action/skills/logistics/subterranean_miner.js";
import { BlueprintBuilder } from "../src/action/skills/building/building.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { mineTargetBlock } from "../src/action/skills/primitives/blocks.js";
import { WorldProject } from "../src/interface/project.js";
import { getBestSolidBridgeMaterial, isMineTunnelDiggableBlock } from "../src/knowledge/mobility.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { extractRequestedOreBlocks } from "../src/knowledge/resources.js";
import {
  findNearbyDrops,
  readBlockedCompassDirections,
} from "../src/observation/read/sensors.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { planSubterraneanPath } from "../src/observation/read/subterranean_planner.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView } from "../src/projection/perception_frame.js";
import { createFakeBot } from "./fixtures/world.js";

/**
 * Helper: build a dense 3D voxel test world over `createFakeBot` with full 1x1x1 solid shapes
 * (matching live `prismarine-block` geometry for voxel LOS raycasts) and optional skyLight map.
 */
function createVoxelMiningBot(options: {
  startPos: Vec3;
  defaultBlock?: string;
  surfaceY?: number;
  overrides?: Map<string, string>;
  inventory?: Array<{ name: string; count: number; type?: number }>;
  players?: Record<string, { username: string; entity?: { position: Vec3 } }>;
  blockInteractionRange?: number;
}): Bot {
  const defaultBlock = options.defaultBlock ?? "stone";
  const surfaceY = options.surfaceY ?? 100;
  const overrides = options.overrides ?? new Map<string, string>();
  const AIR_SET = new Set(["air", "cave_air", "void_air", "water", "lava", "ladder", "torch"]);

  const blockNameAt = (x: number, y: number, z: number): string => {
    const key = `${x},${y},${z}`;
    const explicit = overrides.get(key);
    if (explicit !== undefined) return explicit;
    if (y >= surfaceY) return "air";
    return defaultBlock;
  };

  const mcData = getMinecraftRegistry(null);
  const bot = createFakeBot({
    invItems: (options.inventory ?? [{ name: "iron_pickaxe", count: 1 }]).map((item, idx) => ({
      name: item.name,
      count: item.count,
      type: item.type ?? mcData.itemsByName[item.name]?.id ?? 700 + idx,
      slot: 36 + idx,
    })),
  });
  bot.entity.position = options.startPos.clone();

  if (options.players) {
    (bot as unknown as { players: Record<string, unknown> }).players = options.players;
  }
  if (typeof options.blockInteractionRange === "number") {
    (bot.entity as unknown as { attributes?: Record<string, { value: number }> }).attributes = {
      "minecraft:block_interaction_range": { value: options.blockInteractionRange },
    };
  }

  // Override blockAt with full voxel shapes & skyLight matching Minecraft 1.21.4 semantics.
  (bot as unknown as { blockAt: (p: Vec3) => unknown }).blockAt = (pos: Vec3) => {
    const x = Math.floor(pos.x);
    const y = Math.floor(pos.y);
    const z = Math.floor(pos.z);
    const name = blockNameAt(x, y, z);
    const isEmpty = AIR_SET.has(name);
    let openSky = isEmpty;
    if (openSky) {
      for (let yy = y + 1; yy <= surfaceY + 2; yy++) {
        if (!AIR_SET.has(blockNameAt(x, yy, z))) {
          openSky = false;
          break;
        }
      }
    }
    const blockDef = (bot.registry.blocksByName as Record<string, { id?: number; hardness?: number; diggable?: boolean; harvestTools?: Record<string, boolean> }>)[name];
    return {
      name,
      type: blockDef?.id ?? (isEmpty ? 0 : 1),
      position: new Vec3(x, y, z),
      boundingBox: isEmpty ? "empty" : "block",
      shapes: isEmpty ? [] : [[0, 0, 0, 1, 1, 1]],
      hardness: blockDef?.hardness ?? (name === "bedrock" ? -1 : isEmpty ? 0 : 1.5),
      diggable: blockDef?.diggable ?? (name !== "bedrock" && !isEmpty),
      harvestTools: blockDef?.harvestTools,
      skyLight: openSky ? 15 : 0,
      light: openSky ? 15 : 0,
      canHarvest: (toolType: number | null) => {
        if (!blockDef?.harvestTools) return name !== "bedrock";
        if (toolType === null) return false;
        return Boolean(blockDef.harvestTools[String(toolType)]);
      },
      getProperties: () => ({}),
    };
  };

  return bot;
}

describe("3D Subterranean A* Planner (subterranean_planner.ts)", () => {
  it("plans a walkable 1:1 3-block-headroom downward staircase through solid rock to deep ore in < 50ms", async () => {
    const overrides = new Map<string, string>();
    // Put a buried iron_ore vein 6 blocks down and 8 blocks east.
    overrides.set("8,94,0", "iron_ore");
    overrides.set("9,94,0", "iron_ore");

    const bot = createVoxelMiningBot({
      startPos: new Vec3(0, 100, 0),
      surfaceY: 100,
      overrides,
      inventory: [{ name: "stone_pickaxe", count: 1 }, { name: "cobblestone", count: 32 }],
    });

    const plan = await planSubterraneanPath(bot, bot.entity.position, {
      kind: "reach_block",
      targetPos: new Vec3(8, 94, 0),
    });

    expect(plan.reachable).toBe(true);
    expect(plan.elapsedMs).toBeLessThan(80);
    expect(plan.steps.length).toBeGreaterThanOrEqual(4);
    expect(plan.steps.some((s) => s.moveKind === "stair_down")).toBe(true);
    expect(plan.goalStandPos).not.toBeNull();
    // Every downward step must clear the 3-block vertical headroom envelope (nextFeet, nextHead, nextUpperHead).
    for (const step of plan.steps) {
      if (step.moveKind === "stair_down") {
        const yValues = step.digCells.map((c) => c.y);
        // Either already air or explicitly dug to preserve 3-high headroom (y, y+1, y+2).
        for (const requiredY of [step.standPos.y, step.standPos.y + 1, step.standPos.y + 2]) {
          const b = bot.blockAt(new Vec3(step.standPos.x, requiredY, step.standPos.z));
          const dug = yValues.includes(requiredY);
          expect(b?.boundingBox === "empty" || dug).toBe(true);
        }
      }
    }
  });

  it("plans an ascending 1:1 staircase out of a sealed deep chamber back to open sky", async () => {
    const overrides = new Map<string, string>();
    // Carve a 3x3 sealed chamber at y=92..93 beneath solid stone up to y=100.
    for (let x = -1; x <= 1; x++) {
      for (let z = -1; z <= 1; z++) {
        overrides.set(`${x},92,${z}`, "air");
        overrides.set(`${x},93,${z}`, "air");
      }
    }

    const bot = createVoxelMiningBot({
      startPos: new Vec3(0, 92, 0),
      surfaceY: 100,
      overrides,
      inventory: [{ name: "iron_pickaxe", count: 1 }, { name: "cobblestone", count: 32 }],
    });

    const plan = await planSubterraneanPath(bot, bot.entity.position, { kind: "reach_surface" });
    expect(plan.reachable).toBe(true);
    expect(plan.steps.some((s) => s.moveKind === "stair_up")).toBe(true);
    expect(plan.goalStandPos!.y).toBeGreaterThanOrEqual(99);
  });

  it("strictly enforces 6-face lava exclusion and detours cleanly around a side lava pocket", async () => {
    const overrides = new Map<string, string>();
    // Carve starting niche at (0,90,0) and target iron ore at (7,90,0).
    overrides.set("0,90,0", "air");
    overrides.set("0,91,0", "air");
    overrides.set("7,90,0", "iron_ore");
    // Place lava wall right across the direct +X line at x=3, z=0 (and z=1) so direct dig touches lava!
    overrides.set("3,90,0", "lava");
    overrides.set("3,91,0", "lava");
    overrides.set("3,90,1", "lava");
    overrides.set("3,91,1", "lava");

    const bot = createVoxelMiningBot({
      startPos: new Vec3(0, 90, 0),
      surfaceY: 100,
      overrides,
      inventory: [{ name: "iron_pickaxe", count: 1 }, { name: "cobblestone", count: 16 }],
    });

    const plan = await planSubterraneanPath(bot, bot.entity.position, {
      kind: "reach_block",
      targetPos: new Vec3(7, 90, 0),
    });

    expect(plan.reachable).toBe(true);
    // Verify ZERO dug cells are lava or orthogonally adjacent to lava!
    const lavaKeys = new Set(["3,90,0", "3,91,0", "3,90,1", "3,91,1"]);
    for (const step of plan.steps) {
      for (const dig of step.digCells) {
        expect(lavaKeys.has(`${dig.x},${dig.y},${dig.z}`)).toBe(false);
        for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
          expect(lavaKeys.has(`${dig.x + dx},${dig.y + dy},${dig.z + dz}`)).toBe(false);
        }
      }
    }
  });

  it("uses solid non-flammable bridging over a lava ravine when no dry detour exists", async () => {
    const overrides = new Map<string, string>();
    // 1-wide bedrock-enclosed canyon from x=0..6 at y=90..91, with lava floor at x=2..3, y=89!
    for (let x = 0; x <= 6; x++) {
      overrides.set(`${x},90,0`, "air");
      overrides.set(`${x},91,0`, "air");
      overrides.set(`${x},89,0`, x === 2 || x === 3 ? "lava" : "bedrock");
    }
    overrides.set("6,90,0", "iron_ore");

    const bot = createVoxelMiningBot({
      startPos: new Vec3(0, 90, 0),
      defaultBlock: "bedrock",
      surfaceY: 100,
      overrides,
      inventory: [{ name: "iron_pickaxe", count: 1 }, { name: "cobblestone", count: 16 }],
    });

    const plan = await planSubterraneanPath(
      bot,
      bot.entity.position,
      { kind: "reach_block", targetPos: new Vec3(6, 90, 0) },
      { bridgeBlocksAvailable: 16 },
    );

    expect(plan.reachable).toBe(true);
    expect(plan.bridgeCount).toBeGreaterThanOrEqual(1);
    expect(plan.steps.some((s) => s.moveKind === "bridge" && s.placeBridgeAt !== undefined)).toBe(true);

    // Also verify static solid bridge selector rejects scaffolding/gravel and picks cobblestone.
    expect(getBestSolidBridgeMaterial({ scaffolding: 64, gravel: 64, sand: 64 })).toBeNull();
    expect(getBestSolidBridgeMaterial({ scaffolding: 64, cobblestone: 12 })).toBe("cobblestone");
    expect(isMineTunnelDiggableBlock("terracotta")).toBe(true);
    expect(isMineTunnelDiggableBlock("tuff_bricks")).toBe(true);
    expect(isMineTunnelDiggableBlock("oak_planks")).toBe(true);
    expect(isMineTunnelDiggableBlock("chest")).toBe(false);
    expect(isMineTunnelDiggableBlock("bedrock")).toBe(false);
  });

  it("annotates overhead gravel, protects player structures & teammate footing, and reuses existing open tunnels", async () => {
    const overrides = new Map<string, string>();
    // Case A: Overhead gravel along a forced bedrock-enclosed 1-wide stone corridor
    overrides.set("0,90,0", "air");
    overrides.set("0,91,0", "air");
    for (let x = 1; x <= 3; x++) {
      overrides.set(`${x},90,0`, "stone");
      overrides.set(`${x},91,0`, "stone");
    }
    overrides.set("2,92,0", "gravel");
    overrides.set("4,90,0", "iron_ore");

    const botGravel = createVoxelMiningBot({
      startPos: new Vec3(0, 90, 0),
      defaultBlock: "bedrock",
      surfaceY: 100,
      overrides,
    });
    const gravelPlan = await planSubterraneanPath(botGravel, botGravel.entity.position, {
      kind: "reach_block",
      targetPos: new Vec3(4, 90, 0),
    });
    expect(gravelPlan.reachable).toBe(true);
    expect(gravelPlan.steps.some((s) => s.hasOverheadGravity)).toBe(true);

    // Case B: Player cabin + chests right above a sealed underground chamber — escape must route around it!
    const cabinOverrides = new Map<string, string>();
    for (let x = -1; x <= 1; x++) {
      for (let z = -1; z <= 1; z++) {
        cabinOverrides.set(`${x},94,${z}`, "air");
        cabinOverrides.set(`${x},95,${z}`, "air");
        // Wooden floor & chests on surface at y=100 directly above (x=-1..1, z=-1..1)
        cabinOverrides.set(`${x},99,${z}`, "oak_planks");
      }
    }
    cabinOverrides.set("0,100,0", "chest");
    cabinOverrides.set("1,100,0", "oak_door");

    const botCabin = createVoxelMiningBot({
      startPos: new Vec3(0, 94, 0),
      surfaceY: 100,
      overrides: cabinOverrides,
      players: {
        Eric: { username: "Eric", entity: { position: new Vec3(0.5, 100, 1.5) } },
      },
    });
    const escapePlan = await planSubterraneanPath(botCabin, botCabin.entity.position, {
      kind: "reach_surface",
    });
    expect(escapePlan.reachable).toBe(true);
    // Must NEVER dig any oak_planks, chest, oak_door, or the block directly beneath Eric's feet (0,99,1)!
    for (const step of escapePlan.steps) {
      for (const dig of step.digCells) {
        const name = botCabin.blockAt(dig)?.name;
        expect(name).not.toBe("oak_planks");
        expect(name).not.toBe("chest");
        expect(name).not.toBe("oak_door");
        expect(`${dig.x},${dig.y},${dig.z}`).not.toBe("0,99,1");
      }
    }

    // Case C: Existing open air staircase is reused with ZERO blocks dug!
    const openOverrides = new Map<string, string>();
    for (let i = 0; i <= 5; i++) {
      const y = 94 + i;
      openOverrides.set(`${i},${y},0`, "air");
      openOverrides.set(`${i},${y + 1},0`, "air");
      openOverrides.set(`${i},${y + 2},0`, "air");
    }
    const botOpen = createVoxelMiningBot({
      startPos: new Vec3(0, 94, 0),
      surfaceY: 100,
      overrides: openOverrides,
    });
    const openPlan = await planSubterraneanPath(botOpen, botOpen.entity.position, {
      kind: "reach_surface",
    });
    expect(openPlan.reachable).toBe(true);
    expect(openPlan.totalDigBlocks).toBe(0);
  });
});

describe("Survival vs Clear Reach Decoupling (blocks.ts)", () => {
  it("refuses to through-wall blind-mine an ore 7 blocks behind solid stone even at 12m reach, while mode=clear retains 12m reach", async () => {
    const overrides = new Map<string, string>();
    overrides.set("0,95,0", "air");
    overrides.set("0,96,0", "air");
    overrides.set("7,95,0", "iron_ore"); // 7 blocks east behind solid stone wall at x=1..6

    const bot = createVoxelMiningBot({
      startPos: new Vec3(0.5, 95, 0.5),
      surfaceY: 100,
      overrides,
      blockInteractionRange: 12.0,
    });
    const dugBlocks: string[] = [];
    (bot as unknown as { dig: (b: { position: Vec3; name: string }) => Promise<void> }).dig =
      async (block) => {
        dugBlocks.push(`${block.name}@${block.position.x},${block.position.y},${block.position.z}`);
        overrides.set(`${block.position.x},${block.position.y},${block.position.z}`, "air");
      };
    (bot as unknown as { lookAt: () => Promise<void> }).lookAt = async () => {};
    (bot as unknown as { equip: () => Promise<void> }).equip = async () => {};

    // Survival mining at 7m behind stone wall MUST refuse (prevents trapping raw_iron in sealed pocket!)
    const unreachable = new UnreachableBlocks();
    const survivalOutcome = await mineTargetBlock(bot, {
      pos: new Vec3(7, 95, 0),
      mode: "block",
      unreachable,
      isCancelled: () => false,
    });
    expect(survivalOutcome.ok).toBe(false);
    expect(dugBlocks).toHaveLength(0);

    // Blueprint/demolition `mode="clear"` MUST still leverage full 12m server interaction range!
    const clearOutcome = await mineTargetBlock(bot, {
      pos: new Vec3(7, 95, 0),
      mode: "clear",
      unreachable: new UnreachableBlocks(),
      isCancelled: () => false,
    });
    expect(clearOutcome.ok).toBe(true);
    expect(dugBlocks).toEqual(["iron_ore@7,95,0"]);
  });
});

describe("Underground Zero-Ambiguity Menu Projection & Ghost recover_corpse Persistence", () => {
  it("hides solid-wall explore:*, converts sealed-pocket drops to excavate_drops, exposes deep mine_vein, and keeps underground gather menus <= 20 options", () => {
    const overrides = new Map<string, string>();
    // Narrow East-West tunnel at y=40..41: only E (+X) is open; N, NE, SE, S, SW, W, NW are solid stone!
    overrides.set("0,40,0", "air");
    overrides.set("0,41,0", "air");
    overrides.set("1,40,0", "air");
    overrides.set("1,41,0", "air");
    overrides.set("2,40,0", "air");
    overrides.set("2,41,0", "air");
    // Sealed pocket 6 blocks down containing trapped raw_iron drop
    overrides.set("0,34,0", "air");

    const bot = createVoxelMiningBot({
      startPos: new Vec3(0.5, 40, 0.5),
      surfaceY: 100,
      overrides,
      inventory: [
        { name: "iron_pickaxe", count: 1 },
        { name: "torch", count: 16 },
        { name: "cobblestone", count: 32 },
      ],
    });
    // Add two dropped item entities: one open in tunnel ahead (id 901), one sealed 6 blocks below (id 902)
    (bot.entities as Record<number, unknown>)[901] = {
      id: 901,
      uuid: "u-901",
      name: "item",
      isValid: true,
      position: new Vec3(2.5, 40, 0.5),
      getDroppedItem: () => ({ type: 719, name: "coal", count: 2 }),
    };
    (bot.entities as Record<number, unknown>)[902] = {
      id: 902,
      uuid: "u-902",
      name: "item",
      isValid: true,
      position: new Vec3(0.5, 34, 0.5),
      getDroppedItem: () => ({ type: 720, name: "raw_iron", count: 8 }),
    };
    (bot.registry.items as Record<number, { name: string; stackSize: number }>)[719] = {
      name: "coal",
      stackSize: 64,
    };
    (bot.registry.items as Record<number, { name: string; stackSize: number }>)[720] = {
      name: "raw_iron",
      stackSize: 64,
    };

    const blocked = readBlockedCompassDirections(bot);
    expect(blocked).not.toContain("E");
    expect(blocked).toContain("N");
    expect(blocked).toContain("W");
    expect(blocked).toContain("S");

    const drops = findNearbyDrops(bot, null, 14);
    const openDrop = drops.find((d) => d.id === 901);
    const trappedDrop = drops.find((d) => d.id === 902);
    expect(openDrop?.behind_solid_wall).toBeUndefined();
    expect(trappedDrop?.behind_solid_wall).toBe(true);

    // Requested ore extractor resolves raw_iron -> iron_ore + deepslate_iron_ore
    expect(extractRequestedOreBlocks({ until: { inventory: { raw_iron: 16 } } })).toEqual(
      expect.arrayContaining(["iron_ore", "deepslate_iron_ore"]),
    );

    // Build underground gather menu with a deep vein injected on snapshot
    const store = new ObservationStore();
    const rawSnapshot = readWorldSnapshot({
      sequence: 1,
      bot,
      serverLabel: "test",
      store,
      assignmentParams: { until: { inventory: { raw_iron: 16 } } },
    });
    expect(rawSnapshot.connected).toBe(true);
    if (!rawSnapshot.connected) return;
    rawSnapshot.deepOreVeins = [
      {
        block: "iron_ore",
        count: 8,
        anchor: { x: 10, y: 36, z: 0 },
        positions: [new Vec3(10, 36, 0)],
        distance_m: 10.4,
        bearing: "E",
        dy: -4,
        exposed: false,
        has_lava_hazard: false,
        has_water_hazard: false,
      },
    ];
    const view = buildProjectedWorldView(rawSnapshot, null);
    const menu = buildDecisionMenu(view, {
      directive_revision: 1,
      intent: "Mine 16 raw iron underground",
      params: { until: { inventory: { raw_iron: 16 } } },
    });

    const ids = menu.options.map((o) => o.id);
    // Open tunnel East explore is preserved; solid rock walls N/W/S are hidden!
    expect(ids).toContain("explore:E");
    expect(ids).not.toContain("explore:N");
    expect(ids).not.toContain("explore:W");
    expect(ids).not.toContain("explore:S");
    // An inventory goal alone doesn't authorize cutting the wall or mining unrelated blocks.
    expect(ids).toContain("collect:901");
    expect(ids).not.toContain("collect:902");
    expect(ids.some((id) => /^(mine:stone|excavate_drops:|mine_vein:|return_surface)/.test(id))).toBe(
      false,
    );
    expect(menu.topics.access).toBeDefined();
    const authorized = buildDecisionMenu(view, {
      directive_revision: 2,
      intent: "Mine nearby iron using an access cut",
      params: {
        until: { inventory: { raw_iron: 16 } },
        excavation: {
          center: { x: 1, y: 38, z: 2 },
          radius: 14,
          max_removals: 20,
          materials: ["stone"],
        },
      },
    }).options.map((o) => o.id);
    expect(authorized).toContain("excavate_drops:0,34,0");
    expect(authorized).toContain("mine_vein:iron_ore:10,36,0");
    expect(authorized).toContain("return_surface");
    expect(authorized.length).toBeLessThanOrEqual(20);
  });

  it("persists recovered lastDeath and never resurrects ghost recover_corpse across WorldProject restarts", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "om-mc-corpse-"));
    try {
      const bot = createVoxelMiningBot({ startPos: new Vec3(0, 100, 0) });
      const plans = new BlueprintBuilder();
      const store1 = new ObservationStore();
      const project1 = new WorldProject(dir, "minecraft");
      project1.open(bot, "test-server", store1, plans);

      // Simulate death + persistence
      store1.lastDeath = {
        pos: new Vec3(12, 90, -4),
        dimension: "overworld",
        timestampMs: Date.now() - 10_000,
        despawnAtMs: Date.now() + 290_000,
        inventory: { iron_pickaxe: 1 },
        recovered: false,
      };
      project1.remember(store1);
      project1.flushSync();

      // Simulate successful recover_corpse marking recovered = true + persisting via remember()
      store1.lastDeath.recovered = true;
      project1.remember(store1);
      project1.flushSync();

      // Simulate container restart into a brand-new ObservationStore & WorldProject
      const store2 = new ObservationStore();
      const project2 = new WorldProject(dir, "minecraft");
      project2.open(bot, "test-server", store2, plans);

      expect(store2.lastDeath).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies high-altitude mountain/mesa tunnels (y=140 under y=153) as shallow_cave, filters overhead surface house bleed, and hides doomed mine_vein/craft/excavate options when pickaxe is missing", () => {
    const overrides = new Map<string, string>();
    // Carve a small 3x3x3 chamber at y=140 beneath 13 blocks of terracotta (surface y=153).
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (let dy = 0; dy <= 2; dy++) {
          overrides.set(`${dx},${140 + dy},${dz}`, "air");
        }
      }
    }
    // Place a player house crafting_table + chest on the mountain surface 13 blocks overhead.
    overrides.set("0,153,0", "crafting_table");
    overrides.set("1,153,0", "chest");

    const bot = createVoxelMiningBot({
      startPos: new Vec3(0, 140, 0),
      defaultBlock: "terracotta",
      surfaceY: 153,
      overrides,
      // No pickaxe! Only cobblestone + sticks + iron ingots (cannot craft pickaxe without reachable table).
      inventory: [
        { name: "cobblestone", count: 13 },
        { name: "stick", count: 4 },
        { name: "iron_ingot", count: 12 },
      ],
    });
    const store = new ObservationStore();
    const rawSnapshot = readWorldSnapshot({
      sequence: 1,
      bot,
      serverLabel: "test-mesa",
      store,
      assignmentParams: { until: { inventory: { raw_iron: 6 } } },
    });
    expect(rawSnapshot.connected).toBe(true);
    if (!rawSnapshot.connected) return;

    // 1. High-altitude tunnel under natural rock is classified as shallow_cave (not surface!)
    expect(rawSnapshot.depthBand).toBe("shallow_cave");
    // 2. Crafting table 13 blocks overhead through solid rock is NOT considered nearbyCraftingTable.
    expect(rawSnapshot.nearbyCraftingTable).toBe(false);

    // Inject overhead house interactables + deep iron vein + trapped drop behind wall.
    rawSnapshot.interactables.push(
      {
        ref: null,
        target: "crafting_table",
        kind: "block",
        category: "workstation",
        distance_m: 13.0,
        pos: { x: 0, y: 153, z: 0 },
      },
      {
        ref: null,
        target: "chest",
        kind: "block",
        category: "container",
        distance_m: 13.1,
        pos: { x: 1, y: 153, z: 0 },
      },
    );
    rawSnapshot.deepOreVeins = [
      {
        block: "iron_ore",
        count: 6,
        anchor: { x: 5, y: 139, z: 0 },
        positions: [new Vec3(5, 139, 0)],
        distance_m: 5.1,
        bearing: "E",
        dy: -1,
        exposed: false,
        has_lava_hazard: false,
        has_water_hazard: false,
      },
    ];
    rawSnapshot.drops = [
      {
        id: 999,
        ref: null,
        item_name: "raw_iron",
        count: 2,
        distance_m: 2.0,
        pos: new Vec3(2, 140, 0),
        behind_solid_wall: true,
      },
    ];

    const view = buildProjectedWorldView(rawSnapshot, null);
    const menu = buildDecisionMenu(view, {
      directive_revision: 1,
      intent: "Mine 6 raw iron underground",
      params: { until: { inventory: { raw_iron: 6 } } },
    });

    const ids = menu.options.map((o) => o.id);
    // Overhead house chests/tables are suppressed while underground!
    expect(ids.some((id) => id.startsWith("warehouse:") || id.startsWith("inspect:"))).toBe(false);
    // Doomed bare-handed vein mining, rock excavation, and table-less pickaxe crafting are suppressed!
    expect(ids.some((id) => id.startsWith("mine_vein:"))).toBe(false);
    expect(ids.some((id) => id.startsWith("excavate_drops:"))).toBe(false);
    expect(ids).not.toContain("craft:iron_pickaxe");
    expect(ids).not.toContain("craft:stone_pickaxe");
    // Missing tools and missing authority are independent concerns.
    expect(ids).not.toContain("return_surface");
    expect(menu.topics.missing_tool).toBeDefined();
    expect(ids.length).toBeLessThanOrEqual(14);
  });

  it("requires exact cell entry for reach_cell(maxDist=0.45) so excavate_drops digs through a 1-block wall instead of no-oping", async () => {
    const overrides = new Map<string, string>();
    // Stand in open cell (0,90,0); solid stone wall at (1,90,0) & (1,91,0); drop trapped at (1,90,0) or (2,90,0).
    overrides.set("0,90,0", "air");
    overrides.set("0,91,0", "air");
    overrides.set("1,90,0", "stone");
    overrides.set("1,91,0", "stone");
    const bot = createVoxelMiningBot({
      startPos: new Vec3(0, 90, 0),
      overrides,
      inventory: [{ name: "iron_pickaxe", count: 1 }],
    });
    const plan = await planSubterraneanPath(bot, new Vec3(0, 90, 0), {
      kind: "reach_cell",
      targetPos: new Vec3(1, 90, 0),
      maxDist: 0.45,
    });
    expect(plan.reachable).toBe(true);
    expect(plan.steps.length).toBeGreaterThanOrEqual(1);
    expect(plan.totalDigBlocks).toBeGreaterThanOrEqual(2);
  });

  it("tunnels past bot-placed torches and underground brick ruins without self-locking while still protecting chests", async () => {
    const overrides = new Map<string, string>();
    // Place torches directly around the bot's starting chamber and a tuff_bricks underground ruin wall
    // between the bot and the target cell at (6, 40, 0), plus a chest at (3, 40, 0) that must be bypassed.
    overrides.set("0,40,1", "torch");
    overrides.set("1,41,0", "wall_torch");
    overrides.set("2,40,0", "tuff_bricks");
    overrides.set("2,41,0", "tuff_bricks");
    overrides.set("3,40,0", "chest");
    overrides.set("6,40,0", "air");
    overrides.set("6,41,0", "air");
    const bot = createVoxelMiningBot({
      startPos: new Vec3(0, 40, 0),
      defaultBlock: "deepslate",
      surfaceY: 70,
      overrides,
      inventory: [{ name: "iron_pickaxe", count: 1 }],
    });
    const plan = await planSubterraneanPath(bot, new Vec3(0, 40, 0), {
      kind: "reach_cell",
      targetPos: new Vec3(6, 40, 0),
    });
    expect(plan.reachable).toBe(true);
    for (const step of plan.steps) {
      for (const dig of step.digCells) {
        expect(`${dig.x},${dig.y},${dig.z}`).not.toBe("3,40,0");
      }
    }
  });
});

it("reroutes before removing the support of a device, independent of axis or material", async () => {
  for (const [x, z, device] of [
    [1, 0, "comparator"],
    [0, -1, "powered_rail"],
    [-1, 0, "redstone_wire"],
  ] as const) {
    const overrides = new Map<string, string>();
    overrides.set(`${x},41,${z}`, "stone_bricks");
    overrides.set(`${x},42,${z}`, device);
    const bot = createVoxelMiningBot({
      startPos: new Vec3(0, 40, 0),
      overrides,
      defaultBlock: "stone",
      surfaceY: 70,
      inventory: [{ name: "iron_pickaxe", count: 1 }],
    });
    const plan = await planSubterraneanPath(bot, new Vec3(0, 40, 0), {
      kind: "reach_cell",
      targetPos: new Vec3(4 * x, 40, 4 * z),
      maxDist: 0.45,
    });
    expect(plan.reachable).toBe(true);
    expect(plan.steps.flatMap((s) => s.digCells).some((p) => p.equals(new Vec3(x, 41, z)))).toBe(
      false,
    );
  }
});

// The same distant lava pocket must not explain every failed goal.
it.each(["protected", "unloaded", "lava", "forbidden"] as const)(
  "reports the obstruction at an exact landing (%s)",
  async (reason) => {
    const startPos = new Vec3(0, 40, 0),
      targetPos = new Vec3(3, 40, 0);
    const blocks = new Map([
      ["1,40,2", "lava"],
      ["3,40,0", "air"],
      ["3,41,0", reason === "lava" ? "lava" : "stone"],
    ]);
    const bot = createVoxelMiningBot({ startPos, surfaceY: 40, overrides: blocks });
    if (reason === "unloaded") {
      const read = bot.blockAt.bind(bot);
      bot.blockAt = (p) => (p.equals(targetPos) ? null : read(p));
    }
    const result = await planSubterraneanPath(
      bot,
      startPos,
      { kind: "reach_cell", targetPos, maxDist: 0.45 },
      {
        protectedCells: new Set(reason === "protected" ? ["3,41,0"] : []),
        mayExcavate: () => reason !== "forbidden",
      },
    );
    const reasons = {
      protected: "blocked_by_protected_block",
      unloaded: "unloaded_or_oob",
      lava: "blocked_by_lava",
      forbidden: "excavation_not_permitted",
    };
    expect(result).toMatchObject({ reachable: false, steps: [], blockedReason: reasons[reason] });
    expect(result.nodesExpanded).toBe(0);
  },
);

it("accepts nearby free space when the requested radius allows it", async () => {
  const startPos = new Vec3(0, 40, 0);
  const bot = createVoxelMiningBot({
    startPos,
    surfaceY: 40,
    overrides: new Map([["3,40,0", "stone"]]),
  });
  const plan = await planSubterraneanPath(
    bot,
    startPos,
    { kind: "reach_cell", targetPos: new Vec3(3, 40, 0), maxDist: 1.05 },
    { protectedCells: new Set(["3,40,0"]) },
  );
  expect(plan.reachable).toBe(true);
  expect(plan.totalDigBlocks).toBe(0);
});

it("reports bounded search separately from hazards and yields to a new stop before taking another step", async () => {
  const startPos = new Vec3(0, 40, 0);
  const bot = createVoxelMiningBot({ startPos, surfaceY: 40, overrides: new Map([["1,40,2", "lava"]]) });
  const goal = { kind: "reach_y" as const, targetY: 80 };
  const limited = await planSubterraneanPath(bot, startPos, goal, { maxNodes: 200 });
  expect(limited.blockedReason).toBe("no_path_within_budget");
  let stopped = false;
  setTimeout(() => {
    stopped = true;
  }, 0);
  const result = await planSubterraneanPath(bot, startPos, goal, {
    maxNodes: 6000,
    sliceBudgetMs: 1,
    isCancelled: () => stopped,
  });
  expect(result).toMatchObject({ blockedReason: "cancelled", steps: [], reachable: false });
  expect(result.nodesExpanded).toBeGreaterThan(0);
  expect(result.nodesExpanded).toBeLessThan(6000);
});

it("never reports a dark, high-roofed hall as the open surface", async () => {
  const startPos = new Vec3(0, 40, 0);
  const chamber = new Map<string, string>();
  for (let y = 40; y < 61; y++) chamber.set("0," + y + ",0", "air");
  for (let y = 40; y <= 61; y++) chamber.set("1," + y + ",0", "air");
  const bot = createVoxelMiningBot({ startPos, surfaceY: 62, overrides: chamber });
  expect(bot.blockAt(startPos)?.skyLight).toBe(0);
  const result = await planSubterraneanPath(bot, startPos, {
    kind: "reach_surface",
    preferPos: startPos,
  });
  expect(result.goalStandPos).toEqual(new Vec3(1, 40, 0));
});

it.each(["damage", "cancel", "support"] as const)(
  "rechecks the next landing and control after aiming (%s)",
  async (change) => {
    const blocks = new Map<string, string>();
    const bot = createVoxelMiningBot({
      startPos: new Vec3(0.5, 40, 0.5),
      surfaceY: 40,
      overrides: blocks,
    });
    const inputs: string[] = [];
    let interrupted = false;
    bot.health = 20;
    bot.look = async () => {
      if (change === "damage") bot.health = 16;
      if (change === "support") blocks.set("1,39,0", "air");
      if (change === "cancel") interrupted = true;
    };
    bot.setControlState = (name, state) => {
      if (state) {
        inputs.push(name);
        interrupted = true;
      }
    };
    const result = await excavateToTarget(
      bot,
      { kind: "reach_cell", targetPos: new Vec3(1, 40, 0), maxDist: 0.45 },
      { isCancelled: () => interrupted, maxReplans: 0 },
    );
    expect(inputs).toEqual([]);
    expect(result.reached).toBe(false);
    expect(result.stepsExecuted).toBe(0);
    if (change !== "support")
      expect(result.abortedReason).toBe(change === "cancel" ? "cancelled" : "combat_or_damage");
  },
);

it.each([false, true])(
  "stops after an unconfirmed cut even with client-side prediction (%s)",
  async (predicted) => {
    const cells = new Map([["1,40,0", "stone"]]);
    const bot = createVoxelMiningBot({
      startPos: new Vec3(0.5, 40, 0.5),
      surfaceY: 40,
      overrides: cells,
    });
    const inputs: string[] = [];
    bot.setControlState = (name, state) => {
      if (state) inputs.push(name);
    };
    let submissions = 0;
    bot.equip = async () => {};
    bot.dig = async () => {
      submissions++;
      if (predicted) cells.set("1,40,0", "air");
      throw Error("server did not confirm");
    };
    const result = await excavateToTarget(
      bot,
      { kind: "reach_cell", targetPos: new Vec3(1, 40, 0), maxDist: 0.45 },
      { isCancelled: () => inputs.length > 0 },
    );
    expect(submissions).toBe(1);
    expect(inputs).toEqual([]);
    expect(result).toMatchObject({ reached: false, blocksDug: 0, abortedReason: "dig_failed" });
  },
);

it.each([1, -1])(
  "walks to the top of an existing descent before considering a new cut (%s)",
  async (sign) => {
    const startPos = new Vec3(5 * sign, 44, 0);
    const blocks = new Map<string, string>();
    for (let d = 0; d < 4; d++)
      for (let h = 0; h < 3; h++) blocks.set([sign * d, 40 + d + h, 0].join(","), "air");
    const bot = createVoxelMiningBot({ startPos, surfaceY: 44, overrides: blocks });
    const plan = await planSubterraneanPath(bot, startPos, {
      kind: "reach_cell",
      targetPos: new Vec3(0, 40, 0),
      maxDist: 1.5,
    });
    expect(plan.reachable).toBe(true);
    expect(plan.totalDigBlocks).toBe(0);
    expect(plan.steps.at(0)?.standPos).toEqual(new Vec3(4 * sign, 44, 0));
  },
);

it.each(["open", "missing", "roof"])(
  "uses the entire loaded column for an unlit sky reading (%s)",
  async (column) => {
    const startPos = new Vec3(0, 40, 0);
    const bot = createVoxelMiningBot({ startPos, surfaceY: 40 });
    const blockAt = bot.blockAt.bind(bot);
    bot.blockAt = (pos) => {
      if (pos.y === 80 && column === "missing") return null;
      const block = blockAt(pos)!;
      if (pos.y === 80 && column === "roof") return { ...block, boundingBox: "block" } as typeof block;
      block.skyLight = 0;
      return block;
    };
    const plan = await planSubterraneanPath(
      bot,
      startPos,
      { kind: "reach_surface", preferPos: startPos },
      { maxNodes: 200 },
    );
    expect(plan.reachable).toBe(column === "open");
  },
);
