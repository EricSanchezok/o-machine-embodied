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
import {
  classifySystemMessage,
  extractAvailableCommands,
  extractDisconnectReason,
} from "../src/commands.js";
import { isDigSafe } from "../src/crafting.js";
import { buildHandshake } from "../src/handshake.js";
import { WorldMemory } from "../src/memory.js";
import {
  buildPerceptionFrame,
  computeEffectiveLightLevel,
  computeEffectiveOxygen,
  isNaturalTreeLog,
  selectExploreDirections,
} from "../src/perception.js";
import { computeTravelRelayTarget, MinecraftTactics } from "../src/tactics.js";
import { dispatchMinecraftTool } from "../src/tools.js";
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

  it("extracts deduplicated server commands from Brigadier declare_commands packets", () => {
    const packet = {
      rootIndex: 0,
      nodes: [
        { flags: { command_node_type: 0 }, children: [1, 2, 3, 4, 5, 6] },
        { flags: { command_node_type: 1, has_command: 0 }, children: [7], extraNodeData: { name: "tpa" } },
        { flags: { command_node_type: 1, has_command: 0 }, children: [7], extraNodeData: { name: "essentials:tpa" } },
        { flags: { command_node_type: 1, has_command: 0 }, children: [8, 9], extraNodeData: { name: "skin" } },
        { flags: { command_node_type: 1, has_command: 1 }, children: [10], extraNodeData: { name: "help" } },
        { flags: { command_node_type: 1, has_command: 1 }, children: [], extraNodeData: { name: "sit" } },
        { flags: { command_node_type: 1, has_command: 1 }, children: [], extraNodeData: { name: "custom:wave" } },
        { flags: { command_node_type: 2 }, children: [], extraNodeData: { name: "player" } },
        { flags: { command_node_type: 1 }, children: [], extraNodeData: { name: "set" } },
        { flags: { command_node_type: 1 }, children: [], extraNodeData: { name: "clear" } },
        { flags: { command_node_type: 2 }, children: [], extraNodeData: { name: "command" } },
      ],
    };

    const res = extractAvailableCommands(packet);
    expect(res.totalCount).toBe(5);
    expect(res.commands).toEqual([
      "custom:wave",
      "help [command]",
      "sit",
      "skin <set|clear>",
      "tpa <player>",
    ]);
    expect(extractAvailableCommands(null)).toEqual({ commands: [], totalCount: 0 });
  });

  it("classifies server system notices cleanly and extracts 1.21.4 NBT/JSON kick reasons", () => {
    expect(classifySystemMessage("<Eric> hello there", "Emily")).toBeNull();
    expect(classifySystemMessage("[Not Secure] <Eric> hi", "Emily")).toBeNull();
    expect(classifySystemMessage("§cIn order to chat you must be authenticated!", "Emily")?.kind).toBe(
      "auth_or_blocked",
    );
    expect(classifySystemMessage("Eric has requested to teleport to you. Type /tpaccept to accept.", "Emily")?.kind).toBe(
      "action_request",
    );
    expect(classifySystemMessage("Respawn point set", "Emily")?.kind).toBe("respawn_set");

    expect(
      extractDisconnectReason({
        type: "compound",
        value: {
          text: { type: "string", value: "Login timeout exceeded, please try again!" },
        },
      }),
    ).toBe("Login timeout exceeded, please try again!");
    expect(extractDisconnectReason('{"text":"§4Kicked for inactivity"}')).toBe(
      "Kicked for inactivity",
    );
  });

  it("prevents chat self-echo into cues and captures redacted slash-command server responses", async () => {
    const adapter = new MinecraftBodyAdapter({ bodyId: "minecraft", enableVision: false });
    adapter.getRedactor().register("SecretPwd99");
    const sentLines: string[] = [];
    const fakeBot = createFakeBot({
      players: {
        Emily: { username: "Emily" },
        Eric: { username: "Eric" },
      },
    }) as Bot & { chat: (m: string) => void };
    fakeBot.chat = (m: string) => {
      sentLines.push(m);
      if (m === "/list") {
        setTimeout(() => {
          adapter.handleIncomingSystemMessage("There are 2 players online: Emily, Eric", "system");
          adapter.handleIncomingSystemMessage("SecretPwd99 leak check", "system");
        }, 20);
      }
    };
    (adapter as unknown as { bot: Bot; serverLabel: string }).bot = fakeBot;
    (adapter as unknown as { serverLabel: string }).serverLabel = "127.0.0.1:25565";

    const fakeSession = { emitToolProgress: async () => {} } as unknown as Parameters<
      typeof dispatchMinecraftTool
    >[2];
    const noCancel = { isCancelled: false } as Parameters<typeof dispatchMinecraftTool>[3];

    // Plain chat must NOT inject a self-echo cue into perception cues.
    const plainRes = await dispatchMinecraftTool(
      { call_id: "c1", tool_name: "chat", args: { message: "你好 Eric" } },
      adapter,
      fakeSession,
      noCancel,
    );
    expect(plainRes.is_error).toBe(false);
    const senseAfterPlain = await adapter.onSense({ include_media: false, stream_ids: [] });
    expect(senseAfterPlain.perception.cues).toEqual([]);

    // Slash command captures immediate server output with secrets scrubbed.
    const cmdRes = await dispatchMinecraftTool(
      { call_id: "c2", tool_name: "chat", args: { message: "/list" } },
      adapter,
      fakeSession,
      noCancel,
    );
    expect(cmdRes.is_error).toBe(false);
    const joinedText = cmdRes.parts
      .map((p) => (p.kind === "text" ? p.text : JSON.stringify(p.value)))
      .join("\n");
    expect(joinedText).toContain("There are 2 players online: Emily, Eric");
    expect(joinedText).not.toContain("SecretPwd99");
    expect(joinedText).toContain("[REDACTED]");
    expect(sentLines).toEqual(["你好 Eric", "/list"]);
  });

  it("fixes 1.21.4 false dry-land low_oxygen, sunlit light=0, compass explore diversity, and daytime set_spawn:bed", () => {
    const dryGlitchBot = createFakeBot({
      timeOfDay: 6_000, // bright noon
      players: {
        OMachineBot: { username: "OMachineBot" },
        FarFriend: { username: "FarFriend" }, // online, no loaded entity
      },
    }) as Bot & {
      oxygenLevel: number;
      __setBlock: (x: number, y: number, z: number, name: string, light?: number) => void;
    };
    dryGlitchBot.oxygenLevel = 4; // Paper 1.21.4 glitch while standing on dry land
    // Simulate sunlit surface where block light=0 but skyLight=15
    const origBlockAt = dryGlitchBot.blockAt;
    dryGlitchBot.blockAt = (p: Vec3) => {
      const b = origBlockAt(p);
      if (Math.floor(p.x) === 0 && Math.floor(p.y) === 64 && Math.floor(p.z) === 0) {
        return { ...b, light: 0, skyLight: 15 } as ReturnType<Bot["blockAt"]>;
      }
      return b;
    };
    dryGlitchBot.__setBlock(2, 64, 0, "white_bed", 0);

    expect(computeEffectiveOxygen(dryGlitchBot, new Vec3(0, 64, 0))).toEqual({
      oxygen: 20,
      isSubmerged: false,
    });
    expect(computeEffectiveLightLevel({ light: 0, skyLight: 15 }, 6_000, "clear", "overworld")).toBe(15);
    expect(computeEffectiveLightLevel({ light: 0, skyLight: 15 }, 18_000, "clear", "overworld")).toBe(0);
    expect(computeEffectiveLightLevel({ light: 0, skyLight: 15 }, 6_000, "clear", "the_nether")).toBe(0);

    const memory = new WorldMemory();
    const frame = buildPerceptionFrame({
      sequence: 10,
      bot: dryGlitchBot,
      serverLabel: "127.0.0.1:25565",
      memory,
      blueprints: new BlueprintManager(),
      activeExecution: null,
      recentCues: [],
      redactor: new SecretRedactor(),
    });
    const state = frame.state as {
      self: { oxygen: number; light_level: number };
      online_players: string[];
      surroundings: { hazards: string[] };
    };
    expect(state.self.oxygen).toBe(20);
    expect(state.self.light_level).toBe(15);
    expect(state.surroundings.hazards).not.toContain("low_oxygen");
    expect(state.surroundings.hazards).not.toContain("dark_area_needs_torch");
    expect(state.online_players).toContain("FarFriend");

    const optIds = frame.options.map((o) => o.id);
    expect(optIds).toContain("set_spawn:bed");
    expect(optIds).not.toContain("sleep:bed");

    // Once respawn landmark is confirmed near the bed, suppress duplicate set_spawn:bed.
    memory.setLandmark("respawn", new Vec3(2, 64, 0), "shelter", "Confirmed respawn point");
    const afterRespawn = buildPerceptionFrame({
      sequence: 11,
      bot: dryGlitchBot,
      serverLabel: "127.0.0.1:25565",
      memory,
      blueprints: new BlueprintManager(),
      activeExecution: null,
      recentCues: [],
      redactor: new SecretRedactor(),
    });
    expect(afterRespawn.options.map((o) => o.id)).not.toContain("set_spawn:bed");

    // Spatially spread compass selection should cover varied headings instead of locking N/NE.
    const spread = selectExploreDirections(
      {
        N: "open_terrain",
        NE: "open_terrain",
        E: "trees",
        SE: "open_terrain",
        S: "stone_or_cave",
        SW: "water",
        W: "built_structure",
        NW: "open_terrain",
      },
      4,
    ).map(([d]) => d);
    expect(spread).toHaveLength(4);
    expect(spread).toContain("W");
    expect(spread).toContain("E");
    expect(spread).toContain("S");
    expect(spread).not.toContain("SW");
  });

  it("projects chunk-safe long-range travel relays and relaxes follow gaze after initial greeting window", () => {
    const start = new Vec3(64, 90, -446);
    const farTarget = new Vec3(-616, 153, -1644);
    const relay = computeTravelRelayTarget(start, farTarget, 38, 0);
    expect(relay.isFinal).toBe(false);
    const stepDist = Math.hypot(relay.x - start.x, relay.z - start.z);
    expect(stepDist).toBeGreaterThanOrEqual(36);
    expect(stepDist).toBeLessThanOrEqual(40);
    expect(relay.x).toBeLessThan(start.x);
    expect(relay.z).toBeLessThan(start.z);

    const detour = computeTravelRelayTarget(start, farTarget, 38, 0.61);
    expect(detour.isFinal).toBe(false);
    expect(Math.hypot(detour.x - relay.x, detour.z - relay.z)).toBeGreaterThan(15);

    const near = computeTravelRelayTarget(new Vec3(0, 64, 0), new Vec3(20, 64, -15), 38, 0);
    expect(near.isFinal).toBe(true);
    expect(near.x).toBe(20);
    expect(near.z).toBe(-15);

    // Follow gaze should glance once on approach (1.8s), then stop locking lookAt every tick.
    const tactics = new MinecraftTactics();
    let lookCalls = 0;
    const lookBot = createFakeBot({
      players: {
        Eric: { username: "Eric", entity: { id: 2, position: new Vec3(2, 64, 0), yaw: 0, pitch: 0 } },
      },
    }) as Bot & { lookAt: () => Promise<void> };
    lookBot.lookAt = async () => {
      lookCalls += 1;
    };

    tactics.refreshFollowLook(lookBot, "Eric", 10_000);
    expect(lookCalls).toBe(1);
    tactics.refreshFollowLook(lookBot, "Eric", 12_500); // > 1.8s after arrival -> relaxed!
    expect(lookCalls).toBe(1);
    tactics.refreshFollowLook(lookBot, "Eric", 15_000); // still relaxed
    expect(lookCalls).toBe(1);
    tactics.refreshFollowLook(lookBot, "Eric", 19_000); // > 8.5s -> brief casual glance
    expect(lookCalls).toBe(2);
  });

  it("ignores actionbar spam, tracks respawn point, and alerts Brain on auth-blocked system messages", async () => {
    const adapter = new MinecraftBodyAdapter({ bodyId: "minecraft", enableVision: false });
    const fakeBot = createFakeBot({ pos: new Vec3(-616, 153, -1645) });
    (adapter as unknown as { bot: Bot }).bot = fakeBot;

    const emittedEvents: Array<Record<string, unknown>> = [];
    (adapter as unknown as { activeSession: unknown }).activeSession = {
      emitEvent: async (ev: Record<string, unknown>) => {
        emittedEvents.push(ev);
      },
      emitPerception: async () => {},
    };

    // High-frequency actionbar spam (`game_info`) must be ignored completely.
    adapter.handleIncomingSystemMessage("HP 20/20 | Mana 22/22", "game_info");
    // Confirmed respawn message records respawn landmark cleanly without spamming alerts.
    adapter.handleIncomingSystemMessage("Respawn point set", "system");
    expect(adapter.getMemory().getLandmark("respawn")?.pos).toEqual(new Vec3(-616, 153, -1645));
    // AuthMe block triggers a debounced non-halting server_notice alert.
    adapter.handleIncomingSystemMessage("In order to chat you must be authenticated!", "system");

    await new Promise((r) => setTimeout(r, 950));

    expect(emittedEvents).toHaveLength(1);
    expect(String(emittedEvents[0]?.["code"])).toMatch(/^server_notice_\d+$/);
    expect(emittedEvents[0]?.["halt_cerebellum"]).toBe(false);
    expect(String(emittedEvents[0]?.["summary"])).toContain("must be authenticated");
  });
});
