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
import { buildHandshake } from "../src/handshake.js";
import { WorldMemory } from "../src/memory.js";
import { buildPerceptionFrame, isNaturalTreeLog } from "../src/perception.js";

function createFakeBot(overrides: Partial<Record<string, unknown>> = {}): Bot {
  const blocks = new Map<string, { name: string; position: Vec3; light?: number }>();
  const keyOf = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const setBlock = (x: number, y: number, z: number, name: string, light = 15) => {
    const pos = new Vec3(x, y, z);
    blocks.set(keyOf(pos), { name, position: pos, light });
  };

  // Default flat grass surface at y=63 around (0..20, 0..20)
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
    isRaining: false,
    thunderState: 0,
    time: { timeOfDay: overrides["timeOfDay"] ?? 14_000 },
    game: { dimension: "overworld" },
    heldItem: invItems[0] ?? null,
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
      return blocks.get(k) ?? { name: "air", position: p.floored(), light: (overrides["light"] as number) ?? 15 };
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
    findBlocks: (opts: { matching: (b: { name: string; position: Vec3 }) => boolean; maxDistance?: number; count?: number }) => {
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

describe("@omachine/body-minecraft v0.2", () => {
  it("produces a 100% om-body/0-alpha compliant handshake with 6 lean non-blocking Brain tools", () => {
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
    expect(hs.max_rate_hz).toBe(5);
    expect(hs.skills.some((s) => s.name === "minecraft-ops")).toBe(true);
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

  it("builds rich 8-dimension perception and dynamic co-op Jev options (follow, protect, give, sleep, torch, build, travel)", () => {
    const ericPos = new Vec3(4, 64, 0);
    const zombiePos = new Vec3(6, 64, 0);
    const fakeBot = createFakeBot({
      timeOfDay: 14_000,
      light: 5,
      players: {
        Eric: {
          username: "Eric",
          entity: { id: 2, position: ericPos, heldItem: { name: "iron_sword" } },
        },
      },
      entities: {
        3: { id: 3, name: "zombie", position: zombiePos },
      },
    }) as Bot & { __setBlock: (x: number, y: number, z: number, name: string, light?: number) => void };

    // Put a bed, dark floor, wild birch tree, and a pinned landmark + watchtower blueprint.
    fakeBot.__setBlock(0, 64, 0, "air", 5);
    fakeBot.__setBlock(-3, 64, 0, "white_bed", 5);
    fakeBot.__setBlock(0, 64, -5, "birch_log", 5);

    const memory = new WorldMemory();
    memory.setLandmark("cave_base", new Vec3(30, 64, 30), "waypoint", "Iron cave");
    const blueprints = new BlueprintManager();
    blueprints.registerBlueprint(fakeBot, { name: "tower", kind: "watchtower", originX: 8, originY: 63, originZ: 8 });

    const frame = buildPerceptionFrame({
      sequence: 7,
      bot: fakeBot,
      serverLabel: "127.0.0.1:25565",
      memory,
      blueprints,
      activeExecution: null,
      recentCues: [{ text: "<Eric> 跟着我走，帮我打怪！", timestampMs: Date.now() }],
      redactor: new SecretRedactor(),
    });

    const optionIds = frame.options.map((o) => o.id);
    expect(optionIds).toContain("follow:Eric");
    expect(optionIds).toContain("protect:Eric");
    expect(optionIds).toContain("give:Eric:stone_pickaxe");
    expect(optionIds).toContain("sleep:bed");
    expect(optionIds).toContain("place_torch");
    expect(optionIds).toContain("build_next:tower");
    expect(optionIds).toContain("travel_to:cave_base");
    expect(optionIds).toContain("mine:birch_log");

    const protectOpt = frame.options.find((o) => o.id === "protect:Eric");
    expect(protectOpt?.preempt_hysteresis).toBe(true);

    const state = frame.state as Record<string, unknown>;
    const players = state["players"] as Array<{ username: string; under_attack_by: string[] }>;
    expect(players[0]?.username).toBe("Eric");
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
  });

  it("distinguishes wild tree logs from cabin log pillars touching planks and picks clear build sites", () => {
    const fakeBot = createFakeBot() as Bot & {
      __setBlock: (x: number, y: number, z: number, name: string, light?: number) => void;
    };

    // Place a player house cluster centered near (6, 64, 0) with oak_log corner pillar next to oak_planks.
    for (let dx = 4; dx <= 8; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        fakeBot.__setBlock(dx, 64, dz, "oak_planks");
      }
    }
    fakeBot.__setBlock(4, 64, 2, "oak_log"); // corner pillar touching oak_planks
    fakeBot.__setBlock(-6, 64, -6, "birch_log"); // wild tree log

    expect(isNaturalTreeLog(fakeBot, new Vec3(4, 64, 2))).toBe(false);
    expect(isNaturalTreeLog(fakeBot, new Vec3(-6, 64, -6))).toBe(true);

    const blueprints = new BlueprintManager();
    const bp = blueprints.registerBlueprint(fakeBot, { name: "tower", kind: "watchtower" });
    // Clear-site selector should avoid the existing house centered at (6, 64, 0).
    expect(Math.hypot(bp.origin.x - 6, bp.origin.z - 0)).toBeGreaterThanOrEqual(5);
    expect(generatePresetVoxels("watchtower").length).toBeGreaterThan(20);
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
    const adapter = new MinecraftBodyAdapter({ bodyId: "minecraft" });
    adapter.getRedactor().register("TopSecret123");

    const emittedEvents: Array<Record<string, unknown>> = [];
    // Inject a lightweight mock session handle into private activeSession to verify alert payload.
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
});
