import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BodyHandshakeSchema } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";

import { MinecraftBodyAdapter } from "../src/adapter.js";
import { ProfileStore, SecretRedactor } from "../src/auth.js";
import { BlueprintManager, generatePresetVoxels } from "../src/blueprint.js";
import { isDigSafe } from "../src/crafting.js";
import { buildHandshake } from "../src/handshake.js";
import { WorldMemory } from "../src/memory.js";
import { buildPerceptionFrame, isNaturalTreeLog } from "../src/perception.js";
import {
  computeAtmosphereState,
  computeLookAngles,
  computeOrbitPose,
  computeThirdPersonPose,
  dampCameraPose,
  expDampAlpha,
  updateFollowCameraState,
} from "../src/viewer.js";
import { resolveRequestedStreams } from "../src/vision.js";

function createFakeBot(overrides: Partial<Record<string, unknown>> = {}): Bot {
  const blocks = new Map<
    string,
    { name: string; position: Vec3; light?: number; metadata?: number; boundingBox?: string }
  >();
  const keyOf = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const setBlock = (
    x: number,
    y: number,
    z: number,
    name: string,
    light = 15,
    metadata = 0,
  ) => {
    const pos = new Vec3(x, y, z);
    const boundingBox =
      name === "air" || name === "cave_air" || name === "water" || name === "lava"
        ? "empty"
        : "block";
    blocks.set(keyOf(pos), { name, position: pos, light, metadata, boundingBox });
  };

  // Default flat grass surface at y=63 around (-16..16, -16..16)
  for (let x = -16; x <= 16; x++) {
    for (let z = -16; z <= 16; z++) {
      setBlock(x, 63, z, "grass_block", 15);
      setBlock(x, 64, z, "air", 15);
      setBlock(x, 65, z, "air", 15);
      setBlock(x, 66, z, "air", 15);
      setBlock(x, 67, z, "air", 15);
    }
  }

  const invItems = (overrides["invItems"] as Array<{ name: string; count: number; type?: number }>) ?? [
    { name: "stone_pickaxe", count: 1, type: 1 },
    { name: "cooked_beef", count: 6, type: 2 },
    { name: "torch", count: 8, type: 3 },
    { name: "birch_planks", count: 32, type: 4 },
  ];

  const botPos = (overrides["pos"] as Vec3) ?? new Vec3(0, 64, 0);
  const bot = {
    username: "OMachineBot",
    version: "1.21.4",
    health: overrides["health"] ?? 20,
    food: overrides["food"] ?? 14,
    foodSaturation: 4,
    oxygenLevel: 20,
    isSleeping: false,
    isRaining: overrides["isRaining"] ?? false,
    thunderState: overrides["thunderState"] ?? 0,
    time: { timeOfDay: overrides["timeOfDay"] ?? 14_000 },
    game: { dimension: "overworld" },
    heldItem: invItems[0] ?? null,
    world: {
      getBiome: () => (overrides["biomeId"] as number) ?? 27, // birch_forest
    },
    entity: {
      id: 1,
      position: botPos,
      yaw: 0,
      pitch: 0,
      height: 1.8,
      isInLava: false,
      isInWater: false,
    },
    inventory: {
      items: () => invItems,
      slots: new Array(46).fill(null),
    },
    players: overrides["players"] ?? {},
    entities: overrides["entities"] ?? {},
    blockAt: (p: Vec3) => {
      const k = keyOf(p);
      return (
        blocks.get(k) ?? {
          name: "air",
          position: p.floored(),
          light: (overrides["light"] as number) ?? 15,
          metadata: 0,
          boundingBox: "empty",
        }
      );
    },
    findBlock: (opts: {
      matching: (b: { name: string; position: Vec3 | null }) => boolean;
      useExtraInfo?: (b: { name: string; position: Vec3 }) => boolean;
      maxDistance?: number;
    }) => {
      const maxD = opts.maxDistance ?? 24;
      let best: { name: string; position: Vec3 } | null = null;
      let bestD = Number.POSITIVE_INFINITY;
      for (const blk of blocks.values()) {
        const d = blk.position.distanceTo(botPos);
        // Mirror real Mineflayer's `isBlockInSection` pre-filter where `position` is null inside `matching`.
        if (
          d <= maxD &&
          d < bestD &&
          opts.matching({ name: blk.name, position: null }) &&
          (!opts.useExtraInfo || opts.useExtraInfo(blk))
        ) {
          best = blk;
          bestD = d;
        }
      }
      return best;
    },
    findBlocks: (opts: {
      matching: (b: { name: string; position: Vec3 }) => boolean;
      maxDistance?: number;
      count?: number;
    }) => {
      const maxD = opts.maxDistance ?? 24;
      const limit = opts.count ?? 64;
      const out: Vec3[] = [];
      for (const blk of blocks.values()) {
        if (out.length >= limit) break;
        if (blk.position.distanceTo(botPos) <= maxD && opts.matching(blk)) {
          out.push(blk.position.clone());
        }
      }
      return out;
    },
    recipesFor: () => [],
    __setBlock: setBlock,
  };

  return bot as unknown as Bot & { __setBlock: typeof setBlock };
}

describe("@omachine/body-minecraft v0.3", () => {
  it("produces a 100% om-body/0-alpha compliant handshake with 6 lean tools and 3 multi-angle media streams", () => {
    const hs = buildHandshake("minecraft");
    expect(() => BodyHandshakeSchema.parse(hs)).not.toThrow();
    expect(hs.domain_tools).toHaveLength(6);
    expect(hs.domain_tools.map((t) => t.name)).toEqual([
      "join_server",
      "leave_server",
      "server_status",
      "chat",
      "pin_waypoint",
      "design_blueprint",
    ]);
    expect(hs.media_streams.map((m) => m.stream_id)).toEqual([
      "pov_first_person",
      "pov_overview",
      "pov_surround",
    ]);
    expect(hs.max_rate_hz).toBe(5);
    expect(hs.skills.some((s) => s.name === "minecraft-ops")).toBe(true);
  });

  it("protects vision token budgets in resolveRequestedStreams and maps Minecraft sky atmosphere accurately", () => {
    expect(resolveRequestedStreams([])).toEqual(["pov_first_person"]);
    expect(resolveRequestedStreams(["pov_rgb"])).toEqual(["pov_first_person"]);
    expect(resolveRequestedStreams(["pov_overview", "pov_surround", "invalid_cam"])).toEqual([
      "pov_overview",
      "pov_surround",
    ]);

    const day = computeAtmosphereState(6_000, "clear");
    const sunset = computeAtmosphereState(12_400, "clear");
    const night = computeAtmosphereState(18_000, "clear");
    const storm = computeAtmosphereState(6_000, "thunder");
    expect(day.timePhase).toBe("day");
    expect(sunset.timePhase).toBe("sunset");
    expect(sunset.skyRgb[0]).toBeGreaterThan(sunset.skyRgb[2]); // warm golden-red sunset
    expect(night.timePhase).toBe("night");
    expect(night.skyRgb[0]).toBeLessThan(0.15); // dark midnight sky
    expect(storm.label).toContain("Thunderstorm");

    // Verify look angle math: looking from (0,10,10) to (0,0,0) looks North (yaw~0) and downward (pitch<0)
    const look = computeLookAngles({ x: 0, y: 10, z: 10 }, { x: 0, y: 0, z: 0 });
    expect(Math.abs(look.yaw)).toBeLessThan(0.01);
    expect(look.pitch).toBeLessThan(-0.7);

    // Verify smooth aerial orbit progression & damped camera interpolation
    const orbit0 = computeOrbitPose({ x: 10, y: 70, z: 10 }, 0);
    const orbit5 = computeOrbitPose({ x: 10, y: 70, z: 10 }, 5);
    expect(orbit0.showSelf).toBe(true);
    expect(orbit5.eyePos.x).not.toBeCloseTo(orbit0.eyePos.x, 1);
    const damped = dampCameraPose(orbit0, orbit5, 0.25);
    expect(damped.eyePos.x).toBeGreaterThan(Math.min(orbit0.eyePos.x, orbit5.eyePos.x));
    expect(damped.eyePos.x).toBeLessThan(Math.max(orbit0.eyePos.x, orbit5.eyePos.x));
  });

  it("emits empty options[] in Lobby state so oms-ext-embodied skips Cerebellum safely", () => {
    const frame = buildPerceptionFrame({
      sequence: 1,
      bot: null,
      serverLabel: null,
      memory: new WorldMemory(),
      blueprints: new BlueprintManager(),
      activeExecution: null,
      recentCues: [],
      redactor: new SecretRedactor(),
    });
    expect(frame.options).toEqual([]);
    expect((frame.state as Record<string, unknown>)["lobby"]).toBe(true);
  });

  it("redacts registered AuthMe passwords and persists local profiles with 0600 permissions", () => {
    const redactor = new SecretRedactor();
    redactor.register("SuperSecretPass99");
    expect(redactor.scrub("Executed /login SuperSecretPass99 ok")).toBe(
      "Executed /login [REDACTED] ok",
    );

    const dir = mkdtempSync(path.join(tmpdir(), "om-mc-test-"));
    try {
      const filePath = path.join(dir, "profiles.json");
      const store = new ProfileStore(filePath);
      store.save("home", {
        host: "127.0.0.1",
        port: 25565,
        username: "OMachineBot",
        auth: "offline",
        server_password: "SuperSecretPass99",
      });
      const mode = statSync(filePath).mode & 0o777;
      expect(mode).toBe(0o600);
      expect(store.get("home")?.host).toBe("127.0.0.1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("builds rich scenery, teammate gaze, and co-op options (look_with, farm_crops, place_station, fetch_from_chest, dig_to_stone)", () => {
    const ericPos = new Vec3(4, 64, 0);
    const zombiePos = new Vec3(6, 64, 0);
    const fakeBot = createFakeBot({
      timeOfDay: 12_400, // golden sunset
      light: 5,
      invItems: [
        { name: "stone_pickaxe", count: 1, type: 1 },
        { name: "cooked_beef", count: 1, type: 2 },
        { name: "torch", count: 8, type: 3 },
        { name: "birch_planks", count: 32, type: 4 },
        { name: "white_bed", count: 1, type: 5 },
        { name: "bow", count: 1, type: 6 },
        { name: "arrow", count: 12, type: 7 },
      ],
      players: {
        Eric: {
          username: "Eric",
          entity: { id: 2, position: ericPos, yaw: Math.PI / 2, pitch: 0.05, heldItem: { name: "iron_sword" } },
        },
      },
      entities: {
        3: { id: 3, name: "zombie", position: zombiePos },
      },
    }) as Bot & {
      __setBlock: (x: number, y: number, z: number, name: string, light?: number, metadata?: number) => void;
    };

    // Dark tile, mature wheat crop, wild birch log, pond water, and flowers.
    fakeBot.__setBlock(0, 64, 0, "air", 5);
    fakeBot.__setBlock(0, 64, -5, "birch_log", 5);
    fakeBot.__setBlock(-2, 64, 2, "wheat", 15, 7);
    fakeBot.__setBlock(-4, 63, 0, "water", 15);
    fakeBot.__setBlock(2, 64, 2, "poppy", 15);

    const memory = new WorldMemory();
    memory.setLandmark("cave_base", new Vec3(30, 64, 30), "waypoint", "Iron cave");
    memory.recordChestContents(new Vec3(3, 64, 3), { cooked_beef: 12, iron_pickaxe: 1 });

    const blueprints = new BlueprintManager();
    blueprints.registerBlueprint(fakeBot, {
      name: "tower",
      kind: "watchtower",
      originX: 8,
      originY: 63,
      originZ: 8,
    });

    const frame = buildPerceptionFrame({
      sequence: 7,
      bot: fakeBot,
      serverLabel: "127.0.0.1:25565",
      memory,
      blueprints,
      activeExecution: null,
      recentCues: [{ text: "<Eric> 这晚霞真好看！", timestampMs: Date.now() }],
      redactor: new SecretRedactor(),
    });

    const optionIds = frame.options.map((o) => o.id);
    expect(optionIds).toContain("follow:Eric");
    expect(optionIds).toContain("look_with:Eric");
    expect(optionIds).toContain("protect:Eric");
    expect(optionIds).toContain("farm_crops");
    expect(optionIds).toContain("place_station:bed");
    expect(optionIds).toContain("fetch_from_chest:cooked_beef");
    expect(optionIds).toContain("dig_to_stone");
    expect(optionIds).toContain("place_torch");
    expect(optionIds).toContain("build_next:tower");

    const state = frame.state as Record<string, unknown>;
    const self = state["self"] as Record<string, unknown>;
    expect(self["has_ranged_bow"]).toBe(true);
    const surroundings = state["surroundings"] as {
      scenery: { golden_hour: boolean; sky_mood: string; water_nearby: boolean; flowers_nearby: boolean };
      mature_crops_nearby: number;
    };
    expect(surroundings.scenery.golden_hour).toBe(true);
    expect(surroundings.scenery.sky_mood).toBe("golden_sunset");
    expect(surroundings.scenery.water_nearby).toBe(true);
    expect(surroundings.scenery.flowers_nearby).toBe(true);
    expect(surroundings.mature_crops_nearby).toBe(1);

    const players = state["players"] as Array<{ username: string; looking_at: string; under_attack_by: string[] }>;
    expect(players[0]?.username).toBe("Eric");
    expect(players[0]?.looking_at).toContain("looking at you");
    expect(players[0]?.under_attack_by.length).toBeGreaterThan(0);

    // Suppress gather_drops for 6s immediately after gifting an item to a teammate.
    const dropBot = createFakeBot({
      entities: { 9: { id: 9, name: "item", position: new Vec3(1, 64, 0) } },
    });
    const afterGift = buildPerceptionFrame({
      sequence: 8,
      bot: dropBot,
      serverLabel: "127.0.0.1:25565",
      memory: new WorldMemory(),
      blueprints: new BlueprintManager(),
      activeExecution: null,
      recentCues: [],
      lastGiftTossAtMs: Date.now() - 1_000,
      redactor: new SecretRedactor(),
    });
    expect(afterGift.options.map((o) => o.id)).not.toContain("gather_drops");

    // Suppress sleep:bed while already sleeping peacefully in a bed.
    const sleepingBot = createFakeBot({ timeOfDay: 15_000 }) as Bot & {
      isSleeping: boolean;
      __setBlock: (x: number, y: number, z: number, name: string) => void;
    };
    sleepingBot.isSleeping = true;
    sleepingBot.__setBlock(1, 64, 0, "white_bed");
    const whileSleeping = buildPerceptionFrame({
      sequence: 9,
      bot: sleepingBot,
      serverLabel: "127.0.0.1:25565",
      memory: new WorldMemory(),
      blueprints: new BlueprintManager(),
      activeExecution: null,
      recentCues: [],
      redactor: new SecretRedactor(),
    });
    expect(whileSleeping.options.map((o) => o.id)).not.toContain("sleep:bed");
  });

  it("refuses unsafe underground digging near lava or underneath falling sand/gravel", () => {
    const fakeBot = createFakeBot() as Bot & {
      __setBlock: (x: number, y: number, z: number, name: string) => void;
    };
    fakeBot.__setBlock(5, 62, 5, "stone");
    expect(isDigSafe(fakeBot, new Vec3(5, 62, 5))).toBe(true);

    fakeBot.__setBlock(5, 63, 5, "gravel");
    expect(isDigSafe(fakeBot, new Vec3(5, 62, 5))).toBe(false);

    fakeBot.__setBlock(5, 63, 5, "stone");
    fakeBot.__setBlock(6, 62, 5, "lava");
    expect(isDigSafe(fakeBot, new Vec3(5, 62, 5))).toBe(false);
  });

  it("distinguishes wild tree logs from cabin log pillars touching planks and picks clear build sites", () => {
    const fakeBot = createFakeBot() as Bot & {
      __setBlock: (x: number, y: number, z: number, name: string, light?: number) => void;
    };

    for (let dx = 4; dx <= 8; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        fakeBot.__setBlock(dx, 64, dz, "oak_planks");
      }
    }
    fakeBot.__setBlock(4, 64, 2, "oak_log");
    fakeBot.__setBlock(-6, 64, -6, "birch_log");

    expect(isNaturalTreeLog(fakeBot, new Vec3(4, 64, 2))).toBe(false);
    expect(isNaturalTreeLog(fakeBot, new Vec3(-6, 64, -6))).toBe(true);

    const blueprints = new BlueprintManager();
    const bp = blueprints.registerBlueprint(fakeBot, { name: "tower", kind: "watchtower" });
    expect(Math.hypot(bp.origin.x - 6, bp.origin.z - 0)).toBeGreaterThanOrEqual(6);
    const wt = generatePresetVoxels("watchtower");
    expect(wt.length).toBeGreaterThanOrEqual(60);
    const wtBlocks = new Set(wt.map((v) => v.block));
    expect(wtBlocks.has("oak_log")).toBe(true);
    expect(wtBlocks.has("cobblestone")).toBe(true);
    expect(wtBlocks.has("glass")).toBe(true);
    expect(wtBlocks.has("spruce_planks")).toBe(true);
    expect(wtBlocks.has("oak_fence")).toBe(true);
    expect(wtBlocks.has("lantern")).toBe(true);
    expect(wtBlocks.has("spruce_slab")).toBe(true);
  });

  it("suppresses repeatedly failing options in WorldMemory tabu and resets cleanly on new directives", () => {
    const mem = new WorldMemory();
    mem.recordOutcome("mine:diamond_ore", false, "unreachable");
    expect(mem.isTabu("mine:diamond_ore")).toBe(false);
    mem.recordOutcome("mine:diamond_ore", false, "unreachable again");
    expect(mem.isTabu("mine:diamond_ore")).toBe(true);
    mem.clearTabu();
    expect(mem.isTabu("mine:diamond_ore")).toBe(false);
  });

  it("coalesces incoming player chat bursts and wakes Brain without halting Cerebellum", async () => {
    const adapter = new MinecraftBodyAdapter({ bodyId: "minecraft", enableVision: false });
    adapter.getRedactor().register("TopSecret123");

    const emittedEvents: Array<Record<string, unknown>> = [];
    (adapter as unknown as { activeSession: unknown }).activeSession = {
      emitEvent: async (ev: Record<string, unknown>) => {
        emittedEvents.push(ev);
      },
      emitPerception: async () => {},
    };

    adapter.handleIncomingPlayerChat("Eric", "Please login /login TopSecret123", "chat");
    adapter.handleIncomingPlayerChat("Eric", "跟着我走", "chat");
    adapter.handleIncomingPlayerChat("Eric", "有怪帮我打！", "chat");

    await new Promise((r) => setTimeout(r, 1_400));

    expect(emittedEvents).toHaveLength(1);
    const ev = emittedEvents[0]!;
    expect(ev["event_kind"]).toBe("alert");
    expect(ev["halt_cerebellum"]).toBe(false);
    expect(String(ev["code"])).toMatch(/^player_request_\d+$/);
    expect(String(ev["summary"])).toContain("跟着我走");
    expect(String(ev["summary"])).toContain("有怪帮我打");
    expect(String(ev["summary"])).not.toContain("TopSecret123");
  });

  it("decouples cinema follow-cam azimuth from rapid bot head-whip and damps boom smoothly", () => {
    const fakeBot = createFakeBot({ pos: new Vec3(0, 64, 0) }) as Bot & {
      __setBlock: (x: number, y: number, z: number, name: string) => void;
    };
    // Place birch leaves along the camera sightline — foliage must NOT trigger boom pull-in bounce.
    fakeBot.__setBlock(0, 66, 2, "birch_leaves");
    const poseLeaves = computeThirdPersonPose(fakeBot, "third_person", 0);
    expect(poseLeaves.rawBoomFraction).toBe(1.0);

    // Rapid 180° head snaps while harvesting/fighting within 4.5m must NOT swing follow azimuth.
    let follow = {
      azimuthYaw: -Math.PI / 2,
      anchorPos: { x: 0, y: 64, z: 0 },
      boomFraction: 1.0,
      pinnedYaw: false,
      distance: 4.8,
      height: 2.6,
    };
    follow = updateFollowCameraState(follow, { x: 1.5, y: 64, z: 1.0 }, 1.0, 0.05);
    expect(follow.azimuthYaw).toBeCloseTo(-Math.PI / 2, 6);

    // Sustained travel > 4.5m gently steers azimuth toward travel direction (and pinnedYaw locks it).
    const drifted = updateFollowCameraState(follow, { x: 0, y: 64, z: -8.0 }, 0.5, 0.5);
    expect(Math.abs(drifted.azimuthYaw - -Math.PI / 2)).toBeGreaterThan(0.05);
    expect(drifted.boomFraction).toBeLessThan(0.6); // fast shrink when wall enters

    const pinned = updateFollowCameraState(
      { ...follow, pinnedYaw: true },
      { x: 0, y: 64, z: -12.0 },
      1.0,
      0.5,
    );
    expect(pinned.azimuthYaw).toBeCloseTo(-Math.PI / 2, 6);

    // Frame-rate invariance: two 0.05s steps equal one 0.10s exponential step.
    const a1 = expDampAlpha(0.05, 0.2);
    const a2 = expDampAlpha(0.10, 0.2);
    expect(1 - (1 - a1) * (1 - a1)).toBeCloseTo(a2, 6);
  });
});
