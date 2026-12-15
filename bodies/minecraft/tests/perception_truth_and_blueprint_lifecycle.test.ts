import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { lintBlueprint } from "../src/action/skills/building/blueprint_linter.js";
import { BlueprintBuilder } from "../src/action/skills/building/building.js";
import { evaluateActiveBlueprintProgress } from "../src/interface/lifecycle.js";
import { WorldProject } from "../src/interface/project.js";
import { normalizeMobDisplayName } from "../src/observation/decode/entities.js";
import { attachWorldEventIngest } from "../src/observation/ingest/world_events.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { projectNearbyDoors } from "../src/projection/perception_frame.js";
import { formatHealthValue, getEntityMaxHealth } from "../src/shared/mineflayer_ext.js";

const require = createRequire(import.meta.url);
const registry1214 = require("prismarine-registry")("1.21.4");

describe("RPG vitals, low-health debounce, door dedup, LevelledMobs normalization & blueprint auto-archive", () => {
  it("computes server-authoritative max_health with modifiers and formats health cleanly", () => {
    const bot = {
      health: 20.8,
      entity: {
        attributes: {
          "generic.max_health": {
            value: 20,
            modifiers: [
              { amount: 0.8, operation: 0 },
              { amount: 0.1, operation: 1 },
            ],
          },
        },
      },
    } as unknown as Bot;
    expect(getEntityMaxHealth(bot)).toBeCloseTo(22.88, 2);
    expect(formatHealthValue(20.8)).toBe("20.8");
    expect(formatHealthValue(20.0)).toBe("20");
    expect(formatHealthValue(9.1815824508667)).toBe("9.2");
  });

  it("debounces 1-tick RPG low-health glitches and suppresses duplicate low_health_danger at 0 HP", async () => {
    vi.useFakeTimers();
    try {
      const botEmitter = new EventEmitter();
      const bot = Object.assign(botEmitter, {
        username: "Emily",
        registry: registry1214,
        health: 20.8,
        entity: {
          id: 1,
          position: new Vec3(0, 64, 0),
          attributes: { "generic.max_health": { value: 20.8, modifiers: [] } },
        },
        entities: {},
        players: {},
        inventory: { slots: Array(46).fill(null), items: () => [] },
      }) as unknown as Bot;

      const store = new ObservationStore();
      const onLowHealth = vi.fn();
      const detach = attachWorldEventIngest(bot, store, { onLowHealth });

      // 1-tick transient dip to 6 HP that rebounds to 20.8 HP 30ms later -> zero alert!
      bot.health = 6;
      botEmitter.emit("health");
      vi.advanceTimersByTime(30);
      bot.health = 20.8;
      botEmitter.emit("health");
      vi.advanceTimersByTime(200);
      expect(onLowHealth).not.toHaveBeenCalled();

      // Fatal 0 HP -> handled by death event, NEVER emits low_health_danger!
      bot.health = 0;
      botEmitter.emit("health");
      vi.advanceTimersByTime(200);
      expect(onLowHealth).not.toHaveBeenCalled();

      // Sustained low HP (6.4 HP for > 120ms) -> fires once with real maxHealth!
      bot.health = 6.4;
      botEmitter.emit("health");
      vi.advanceTimersByTime(150);
      expect(onLowHealth).toHaveBeenCalledTimes(1);
      expect(onLowHealth.mock.calls[0]?.[0]).toMatchObject({
        health: 6.4,
        maxHealth: 20.8,
      });

      detach();
    } finally {
      vi.useRealTimers();
    }
  });

  it("normalizes LevelledMobs Unicode homoglyphs & raw entity keys while keeping genuine player names untouched", () => {
    expect(
      normalizeMobDisplayName("ꓡꓦꓡ18 ༺ entity.minecraft.phantom༻ 38ꓧꓑ", "phantom"),
    ).toBe("phantom(Lv18, 38HP)");
    expect(normalizeMobDisplayName("Lv.4 Zombie", "zombie")).toBe("zombie(Lv4)");
    expect(normalizeMobDisplayName("Lvl 12 Skeleton 24/30 HP", "skeleton")).toBe(
      "skeleton(Lv12, 24/30HP)",
    );
    expect(normalizeMobDisplayName("Fluffy", "wolf")).toBe("Fluffy");
    expect(normalizeMobDisplayName("Skeleton King", "skeleton")).toBe("Skeleton King");
  });

  it("prioritizes real walkthrough doors/gates ahead of decorative trapdoors in projectNearbyDoors", () => {
    const projected = projectNearbyDoors(
      [
        { ref: null, target: "oak_trapdoor", kind: "block", category: "door", distance_m: 1.0, pos: { x: 1, y: 64, z: 0 }, open: false },
        { ref: null, target: "spruce_trapdoor", kind: "block", category: "door", distance_m: 1.2, pos: { x: 2, y: 64, z: 0 }, open: false },
        { ref: null, target: "dark_oak_trapdoor", kind: "block", category: "door", distance_m: 1.4, pos: { x: 3, y: 64, z: 0 }, open: false },
        { ref: null, target: "oak_door", kind: "block", category: "door", distance_m: 3.0, pos: { x: 4, y: 64, z: 0 }, open: true },
        { ref: null, target: "spruce_fence_gate", kind: "block", category: "door", distance_m: 4.5, pos: { x: 5, y: 64, z: 0 }, open: false },
      ],
      4,
    );
    expect(projected.map((d) => d.block)).toEqual([
      "oak_door",
      "spruce_fence_gate",
      "oak_trapdoor",
      "spruce_trapdoor",
    ]);
  });

  it("auto-archives completed blueprints, persists status='completed' across restart, and ignores later hopper renovations", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "om-bp-archive-"));
    try {
      const worldBlocks = new Map<string, string>([
        ["0,64,0", "oak_planks"],
        ["1,64,0", "oak_planks"],
      ]);
      const bot = {
        username: "Emily",
        registry: registry1214,
        game: { dimension: "overworld", minY: -64, height: 384 },
        player: { uuid: "00000000-0000-0000-0000-000000000001" },
        entity: { position: new Vec3(0, 65, 0) },
        inventory: { slots: Array(46).fill(null), items: () => [] },
        blockAt: (p: Vec3) => {
          const name = worldBlocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? "air";
          return { name, position: p.floored(), boundingBox: name === "air" ? "empty" : "block", getProperties: () => ({}) };
        },
      } as unknown as Bot;

      const store = new ObservationStore();
      const project = new WorldProject(tmpDir, "minecraft");
      const builder = new BlueprintBuilder();
      project.open(bot, "shanghai", store, builder);

      builder.registerBlueprint(bot, {
        name: "forge_floor",
        originX: 0,
        originY: 64,
        originZ: 0,
        voxels: [
          { dx: 0, dy: 0, dz: 0, block: "oak_planks" },
          { dx: 1, dy: 0, dz: 0, block: "oak_planks" },
        ],
      });
      project.saveDesign(builder);

      // Unassigned 100% matched blueprint auto-archives immediately!
      const activeProgress = evaluateActiveBlueprintProgress({
        bot,
        store,
        blueprints: builder,
        project,
        assignment: null,
      });
      expect(activeProgress).toBeNull();
      expect(builder.getActive()).toBeNull();
      expect(builder.getLastCompleted()?.status).toBe("completed");
      project.flushSync();

      // Co-builder later replaces one floor plank with a sorting hopper, then container restarts.
      worldBlocks.set("1,64,0", "hopper");
      const restartedBuilder = new BlueprintBuilder();
      const restartedProject = new WorldProject(tmpDir, "minecraft");
      restartedProject.open(bot, "shanghai", store, restartedBuilder);

      expect(restartedBuilder.getActive()).toBeNull();
      expect(restartedBuilder.getLastCompleted()?.name).toBe("forge_floor");
      expect(restartedBuilder.evaluateProgress(bot, store)).toBeNull();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("skips false dark-interior linter warnings when live world ambient light is already bright (>= 8)", () => {
    const bot = {
      registry: registry1214,
      game: { dimension: "overworld", minY: -64, height: 384 },
      inventory: { slots: Array(46).fill(null), items: () => [] },
      blockAt: (p: Vec3) => ({
        name: "air",
        position: p.floored(),
        light: 12,
        skyLight: 0,
        boundingBox: "empty",
        getProperties: () => ({}),
      }),
    } as unknown as Bot;

    const builder = new BlueprintBuilder();
    const plan = builder.registerBlueprint(bot, {
      name: "lit_room_shell",
      originX: 0,
      originY: 64,
      originZ: 0,
      shapes: [
        { shape: "box", from: [0, 0, 0], to: [4, 0, 4], block: "oak_planks" },
        { shape: "box", from: [0, 3, 0], to: [4, 3, 4], block: "oak_planks" },
      ],
    });
    const report = lintBlueprint(bot, plan);
    expect(report.errors).toEqual([]);
    expect(report.warnings.some((w) => /unlit|dark/i.test(w))).toBe(false);
  });
});
