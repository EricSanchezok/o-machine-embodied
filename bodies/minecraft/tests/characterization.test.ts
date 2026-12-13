/**
 * Characterization baselines for `@omachine/body-minecraft`.
 *
 * Pins exact observable outputs for:
 * 1. `buildPerceptionFrame` (connected world + lobby) — summary, full state, cues, and dynamic options
 * 2. `executeWorldQuery` across all 13 query kinds (`recipes`, `blocks`, `entities`, `containers`,
 *    `inventory`, `commands`, `hud`, `window`, `world`, `self`, `players`, `server`, `changes`)
 * 3. `buildHandshake` — full `om-body/0-beta` handshake contract (8 tools, 3 media streams, skill)
 *
 * Any structural refactor MUST preserve these golden outputs byte-for-byte.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BlueprintBuilder } from "../src/action/skills/building/building.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { executeWorldQuery, type QueryKind } from "../src/observation/read/query.js";
import { DynamicRecipeRegistry } from "../src/observation/record/server_recipes.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { WorldRecord } from "../src/observation/record/world_record.js";
import { filterTabuOptions, OptionHistory } from "../src/policy/cerebellum/option_history.js";
import { readWorldSnapshot } from "../src/observation/read/snapshot.js";
import { projectPerceptionFrame } from "../src/projection/perception_frame.js";
import { buildHandshake } from "../src/interface/handshake.js";
import { SecretRedactor } from "../src/shared/redaction.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = path.resolve(__dirname, "fixtures/characterization.golden.json");
const FIXED_TIME_MS = Date.parse("2026-12-12T12:00:00.000Z");

function createDeterministicFakeBot(): Bot {
  const registry = getMinecraftRegistry(null);
  const blocks = new Map<
    string,
    {
      name: string;
      position: Vec3;
      light: number;
      skyLight: number;
      metadata: number;
      boundingBox: string;
      shapes: number[][];
      properties: Record<string, unknown>;
      getProperties: () => Record<string, unknown>;
    }
  >();

  const keyOf = (pos: Vec3) => `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
  const setBlock = (
    x: number,
    y: number,
    z: number,
    name: string,
    light = 15,
    metadata = 0,
    properties: Record<string, unknown> = {},
  ) => {
    const pos = new Vec3(x, y, z);
    const boundingBox =
      name === "air" || name === "cave_air" || name === "water" || name === "lava"
        ? "empty"
        : "block";
    blocks.set(keyOf(pos), {
      name,
      position: pos,
      light,
      skyLight: 15,
      metadata,
      boundingBox,
      shapes: boundingBox === "block" ? [[0, 0, 0, 1, 1, 1]] : [],
      properties,
      getProperties: () => properties,
    });
  };

  for (let x = -8; x <= 8; x++) {
    for (let z = -8; z <= 8; z++) {
      setBlock(x, 63, z, "grass_block", 15);
      setBlock(x, 64, z, "air", 5);
      setBlock(x, 65, z, "air", 15);
      setBlock(x, 66, z, "air", 15);
    }
  }
  setBlock(0, 64, -5, "birch_log", 5);
  setBlock(-2, 64, 2, "wheat", 15, 7);
  setBlock(-4, 63, 0, "water", 15);
  setBlock(2, 64, 2, "poppy", 15);
  setBlock(3, 64, 3, "chest", 15);
  setBlock(2, 64, 0, "acacia_door", 15, 0, { open: false, facing: "north" });

  const componentMap = new Map<string, { type: string; data: unknown }>([
    ["custom_name", { type: "custom_name", data: '{"text":"§6Sunblade"}' }],
    ["lore", { type: "lore", data: ['{"text":"§7Forged in testing"}'] }],
    ["enchantments", { type: "enchantments", data: { levels: { sharpness: 2 } } }],
  ]);

  const invItems = [
    { name: "stone_pickaxe", count: 1, slot: 36, type: registry.itemsByName["stone_pickaxe"]!.id },
    {
      name: "iron_sword",
      count: 1,
      slot: 37,
      type: registry.itemsByName["iron_sword"]!.id,
      componentMap,
      maxDurability: 250,
      durabilityUsed: 50,
    },
    { name: "cooked_beef", count: 6, slot: 38, type: registry.itemsByName["cooked_beef"]!.id },
    { name: "torch", count: 8, slot: 39, type: registry.itemsByName["torch"]!.id },
    { name: "acacia_log", count: 11, slot: 40, type: registry.itemsByName["acacia_log"]!.id },
    { name: "oak_planks", count: 24, slot: 41, type: registry.itemsByName["oak_planks"]!.id },
    { name: "white_bed", count: 1, slot: 42, type: registry.itemsByName["white_bed"]!.id },
    { name: "bow", count: 1, slot: 43, type: registry.itemsByName["bow"]!.id },
    { name: "arrow", count: 12, slot: 44, type: registry.itemsByName["arrow"]!.id },
  ];

  const slots: Array<unknown> = new Array(46).fill(null);
  for (const item of invItems) slots[item.slot] = item;

  const ericPos = new Vec3(4, 64, 0);
  const zombiePos = new Vec3(6, 64, 0);
  const cowPos = new Vec3(-5, 64, -2);
  const labelPos = new Vec3(3, 66, 3);
  const dropPos = new Vec3(1, 64, 2);

  const bot = {
    username: "Emily",
    version: "1.21.4",
    health: 17,
    food: 15,
    foodSaturation: 4,
    oxygenLevel: 20,
    isSleeping: false,
    isRaining: false,
    thunderState: 0,
    game: { dimension: "overworld" },
    time: { timeOfDay: 12_400 },
    heldItem: invItems[1],
    entity: {
      id: 1,
      position: new Vec3(0, 64, 0),
      yaw: 0,
      pitch: 0,
      isInWater: false,
      isInLava: false,
    },
    players: {
      Emily: { username: "Emily", listed: true },
      Eric: {
        username: "Eric",
        listed: true,
        entity: {
          id: 2,
          type: "player",
          username: "Eric",
          name: "player",
          position: ericPos,
          yaw: Math.PI / 2,
          pitch: 0.05,
          heldItem: { name: "iron_sword" },
        },
      },
    },
    entities: {
      2: {
        id: 2,
        type: "player",
        username: "Eric",
        name: "player",
        position: ericPos,
      },
      3: {
        id: 3,
        type: "hostile",
        name: "zombie",
        position: zombiePos,
        customName: '{"text":"§cLv.4 Zombie"}',
      },
      4: {
        id: 4,
        type: "animal",
        name: "cow",
        position: cowPos,
      },
      5: {
        id: 5,
        type: "other",
        name: "text_display",
        position: labelPos,
        metadata: { 23: '{"text":"§eStorage Chest"}' },
      },
      6: {
        id: 6,
        type: "object",
        name: "item",
        position: dropPos,
        getDroppedItem: () => ({ name: "apple", count: 2 }),
      },
    },
    bossBars: {
      bar1: { title: '{"text":"§dBoss Event"}', health: 0.75 },
    },
    currentWindow: {
      id: 7,
      type: "minecraft:generic_9x3",
      title: '{"text":"§2Skills Menu"}',
      inventoryStart: 27,
      slots: [
        { name: "iron_pickaxe", count: 1, customName: '{"text":"§bMining"}' },
        null,
        { name: "diamond_sword", count: 1, customName: '{"text":"§cFighting"}' },
      ],
    },
    inventory: {
      slots,
      items: () => invItems,
    },
    world: {
      getBiome: () => 1,
    },
    blockAt: (pos: Vec3) => blocks.get(keyOf(pos)) ?? null,
    findBlock: (opts: {
      matching: number | number[] | ((b: { name: string }) => boolean);
      maxDistance?: number;
    }) => {
      const matches = (blk: { name: string }) => {
        if (typeof opts.matching === "function") return opts.matching(blk);
        const id = registry.blocksByName[blk.name]?.id;
        if (id === undefined) return false;
        return Array.isArray(opts.matching) ? opts.matching.includes(id) : opts.matching === id;
      };
      const maxDist = opts.maxDistance ?? 16;
      let best: ReturnType<typeof blocks.get> | null = null;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const blk of blocks.values()) {
        const d = blk.position.distanceTo(new Vec3(0, 64, 0));
        if (d <= maxDist && matches(blk) && d < bestDist) {
          best = blk;
          bestDist = d;
        }
      }
      return best;
    },
    findBlocks: (opts: {
      matching: number | number[] | ((b: { name: string }) => boolean);
      maxDistance?: number;
      count?: number;
    }) => {
      const matches = (blk: { name: string }) => {
        if (typeof opts.matching === "function") return opts.matching(blk);
        const id = registry.blocksByName[blk.name]?.id;
        if (id === undefined) return false;
        return Array.isArray(opts.matching) ? opts.matching.includes(id) : opts.matching === id;
      };
      const maxDist = opts.maxDistance ?? 16;
      const maxCount = opts.count ?? 64;
      const out: Vec3[] = [];
      for (const blk of blocks.values()) {
        if (blk.position.distanceTo(new Vec3(0, 64, 0)) <= maxDist && matches(blk)) {
          out.push(blk.position.clone());
          if (out.length >= maxCount) break;
        }
      }
      return out;
    },
    recipesFor: (itemId: number) => {
      const stickId = registry.itemsByName["stick"]?.id;
      const tableId = registry.itemsByName["crafting_table"]?.id;
      if (itemId === stickId || itemId === tableId) {
        return [{ result: { id: itemId, count: itemId === stickId ? 4 : 1 } }];
      }
      return [];
    },
  };

  return bot as unknown as Bot;
}

async function captureBaselineBundle() {
  const bot = createDeterministicFakeBot();
  const worldRecord = new WorldRecord();
  worldRecord.setLandmark("cave_base", new Vec3(30, 64, 30), "waypoint", "Iron cave");
  worldRecord.recordContainerContents(new Vec3(3, 64, 3), { cooked_beef: 12, iron_pickaxe: 1 });

  const optionHistory = new OptionHistory();
  optionHistory.recordOutcome(
    "mine:birch_log",
    true,
    "Harvested 1x birch_log",
    3,
    FIXED_TIME_MS - 4_000,
  );
  optionHistory.recordOutcome("explore:N", false, "Blocked", 3, FIXED_TIME_MS - 3_000);
  optionHistory.recordOutcome("explore:N", false, "Blocked again", 3, FIXED_TIME_MS - 2_000);

  const blueprints = new BlueprintBuilder();
  blueprints.registerBlueprint(bot, {
    name: "tower",
    shapes: [{ shape: "shell", from: [0, 1, 0], to: [4, 5, 4], block: "oak_planks" }],
    originX: 8,
    originY: 63,
    originZ: 8,
  });

  const serverRecipes = new DynamicRecipeRegistry();
  serverRecipes.ingestPacket(
    "declare_recipes",
    {
      recipes: [
        {
          id: "custom:apple_pie",
          type: "crafting",
          result: { id: "minecraft:pumpkin_pie", count: 2 },
          ingredients: ["minecraft:oak_planks", "minecraft:cooked_beef"],
        },
      ],
    },
    getMinecraftRegistry(bot),
  );

  const redactor = new SecretRedactor();
  redactor.register("SuperSecretPass");

  const store = new ObservationStore({
    redactor,
    worldRecord,
    serverRecipes,
  });
  store.sidebar = "survival";
  store.objectives.set("survival", {
    title: "Survival",
    scores: new Map([
      ["day", { label: "Day 12", value: 2 }],
      ["online", { label: "Online: 2", value: 1 }],
    ]),
  });
  store.eventLog.push(
    "<Eric> grab oak planks and check SuperSecretPass",
    true,
    FIXED_TIME_MS - 2_000,
  );
  store.setActionBar("20/20 HP  20/20 Mana", FIXED_TIME_MS - 1_200);
  store.setAvailableCommands(["help", "sit", "skills", "tpa <player>", "tpahere <player>"], 5);

  const connectedFrame = projectPerceptionFrame({
    controlRevision: 0,
    snapshot: readWorldSnapshot({
      sequence: 12,
      bot,
      serverLabel: "play.example.test:25565",
      store,
    }),
    blueprintProgress: blueprints.evaluateProgress(bot, store),
    activeExecution: {
      action_id: "follow:Eric",
      elapsed_ms: 1_500,
      interruptible: true,
      stalled: false,
    },
    recentOutcomes: optionHistory.getRecentOutcomes(6, 3, 35_000, FIXED_TIME_MS),
    lastGiftTossAtMs: FIXED_TIME_MS - 15_000,
    redactor,
    filterOptions: (candidates, nowMs) => filterTabuOptions(candidates, optionHistory, nowMs),
  });

  const lobbyFrame = projectPerceptionFrame({
    controlRevision: 0,
    snapshot: readWorldSnapshot({
      sequence: 1,
      bot: null,
      serverLabel: null,
      store,
    }),
    blueprintProgress: null,
    activeExecution: null,
    redactor,
  });

  const queryContext = {
    bot,
    store,
  };

  const kinds: QueryKind[] = [
    "recipes",
    "blocks",
    "entities",
    "containers",
    "inventory",
    "commands",
    "hud",
    "window",
    "self",
    "world",
    "server",
    "players",
    "changes",
  ];
  const queries: Record<string, unknown> = {};
  for (const kind of kinds) {
    queries[kind] = await executeWorldQuery(
      kind === "recipes"
        ? { kind, query: "stick", limit: 10 }
        : kind === "blocks"
          ? { kind, interactable_only: true, radius: 16, limit: 20 }
          : { kind, limit: 20 },
      queryContext,
    );
  }

  const handshake = buildHandshake("minecraft");
  return {
    connectedFrame,
    lobbyFrame,
    queries,
    handshake,
  };
}

describe("Minecraft Body characterization baselines", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_TIME_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("projects a detached version regardless of later movement, tasks and menu budget", () => {
    const bot = createDeterministicFakeBot();
    const store = new ObservationStore();
    const redactor = new SecretRedactor();
    store.eventLog.push("<Eric> gather wood", true, FIXED_TIME_MS - 1);
    const snapshot = readWorldSnapshot({ bot, store, sequence: 1, serverLabel: "local" });
    const render = () =>
      projectPerceptionFrame({
        controlRevision: 0,
        snapshot,
        redactor,
        blueprintProgress: null,
        activeExecution: null,
      });
    const original = JSON.stringify(render());
    const originalFacts = JSON.stringify(snapshot);
    const observe = () =>
      executeWorldQuery({ kind: "blocks", query: "chest", radius: 16 }, { bot, store }).data;
    const before = observe();
    store.eventLog.push("<Eric> look for a village", true, FIXED_TIME_MS);
    const alternative = readWorldSnapshot({ bot, store, sequence: 2, serverLabel: "local" });
    const compact = projectPerceptionFrame({
      controlRevision: 0,
      snapshot: alternative,
      redactor,
      blueprintProgress: null,
      activeExecution: null,
      filterOptions: (items) => items.slice(0, 1),
    });
    expect(compact.options.length).toBeLessThanOrEqual(1);
    expect(observe()).toEqual(before);
    bot.entity.position.set(30, 80, 30);
    bot.health = 3;
    store.reset();
    bot.blockAt = () => {
      throw new Error("late world read");
    };
    expect(JSON.stringify(render())).toBe(original);
    expect(JSON.stringify(snapshot)).toBe(originalFacts);
  });

  it("matches golden outputs for perception frames, all 13 query kinds, and handshake", async () => {
    const actual = await captureBaselineBundle();
    const serialized = `${JSON.stringify(actual, null, 2)}\n`;

    if (process.env["UPDATE_CHARACTERIZATION"] === "1" || !existsSync(GOLDEN_PATH)) {
      mkdirSync(path.dirname(GOLDEN_PATH), { recursive: true });
      writeFileSync(GOLDEN_PATH, serialized, "utf8");
    }

    const expected = readFileSync(GOLDEN_PATH, "utf8");
    expect(serialized).toBe(expected);
  });
});
