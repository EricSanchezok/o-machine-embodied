import { simulatedNavigation } from "./fixtures/navigation.js";
import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { executeAtomicAction } from "../src/action/space.js";
import { digStaircaseEscape, escapeSuffocation } from "../src/action/skills/mobility/entrapment.js";
import { elytraTravelToTarget } from "../src/action/skills/mobility/flight.js";
import { dismountVehicle, driveBoatToTarget } from "../src/action/skills/mobility/vehicles.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { createFakeBot } from "./fixtures/world.js";
import { readPassage, isSafeTemporaryPlacementCell } from "../src/observation/read/passage.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { attachPacketIngest } from "../src/observation/ingest/packets.js";
import {
  detectForwardWaterCrossing,
  detectSealedCavity,
} from "../src/observation/read/terrain_graph.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { buildHandshake } from "../src/interface/handshake.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";

describe("observed passage costs", () => {
  const from = new Vec3(0.5, 64, 0.5);

  it.each([1, 2, 5, 8])("counts %i needed supports only through to a loaded landing", (length) => {
    const bot = createFakeBot();
    const target = from.offset(length + 3, 0, 0);
    for (let x = 2; x < length + 2; x++) bot.__setBlock(x, 63, 0, "air");
    expect(readPassage(bot, from, target)).toBeUndefined();
    const span = readPassage(bot, from, target, 1);
    expect(span).toMatchObject({ kind: "bridge", start: new Vec3(1, 64, 0) });
    expect(span?.cells).toHaveLength(length);
    expect(span?.landing).toEqual(from.offset(length + 2, 0, 0));
    bot.__setBlock(2, 65, 0, "obsidian");
    expect(readPassage(bot, from, target, 1)).toBeUndefined();
    bot.__setBlock(2, 65, 0, "air");
    const at = bot.blockAt;
    bot.blockAt = (point) => (point.x >= length + 2 ? null : at(point));
    expect(readPassage(bot, from, target, 1)).toBeUndefined();
  });

  it("requires headroom and reach at the elevated landing, including on the negative axis", () => {
    const bot = createFakeBot();
    const target = from.offset(0, 3, -3);
    for (let y = 64; y < 67; y++) bot.__setBlock(0, y, -1, "stone");
    expect(readPassage(bot, from, target)).toMatchObject({
      kind: "pillar",
      cells: [from.floored(), from.floored().offset(0, 1, 0)],
      landing: from.offset(0, 3, -1),
    });
    bot.__setBlock(0, 67, 0, "stone");
    expect(readPassage(bot, from, target)).toBeUndefined();
    bot.__setBlock(0, 67, 0, "air");
    bot.__setBlock(0, 68, -1, "stone");
    expect(readPassage(bot, from, target)).toBeUndefined();
  });
});

function createGridBot(options: {
  pos: Vec3;
  defaultBlock?: (x: number, y: number, z: number) => string;
  inventory?: Array<{ name: string; count: number; slot?: number; components?: unknown[] }>;
  slots?: Record<number, { name: string; count: number; components?: unknown[] }>;
  vehicle?: { id: number; name: string; position: Vec3; yaw?: number };
  dimension?: string;
}) {
  const overrides = new Map<string, string>();
  const packets: Array<{ name: string; params: Record<string, unknown> }> = [];
  const dugBlocks: Vec3[] = [];
  const emitter = new EventEmitter();

  const blockNameAt = (x: number, y: number, z: number): string => {
    const key = `${x},${y},${z}`;
    if (overrides.has(key)) return overrides.get(key)!;
    if (options.defaultBlock) return options.defaultBlock(x, y, z);
    return y < 64 ? "stone" : "air";
  };

  const makeBlock = (x: number, y: number, z: number) => {
    const name = blockNameAt(x, y, z);
    const empty =
      name === "air" ||
      name === "cave_air" ||
      name === "water" ||
      name === "lava" ||
      name === "cobweb" ||
      name === "snow" ||
      name === "ladder";
    return {
      name,
      position: new Vec3(x, y, z),
      boundingBox: empty ? "empty" : "block",
      diggable: name !== "bedrock" && name !== "air",
      getProperties: () => ({}),
    };
  };

  const slots: Array<{ name: string; count: number; slot?: number; components?: unknown[] } | null> =
    Array.from({ length: 46 }, () => null);
  for (const [idx, item] of Object.entries(options.slots ?? {})) {
    slots[Number(idx)] = { ...item, slot: Number(idx) };
  }
  const invItems = (options.inventory ?? []).map((item, i) => ({
    ...item,
    slot: item.slot ?? 9 + i,
  }));
  for (const item of invItems) {
    if (item.slot !== undefined) slots[item.slot] = item;
  }

  const entities: Record<number, unknown> = {};
  if (options.vehicle) {
    entities[options.vehicle.id] = {
      ...options.vehicle,
      isValid: true,
      yaw: options.vehicle.yaw ?? 0,
      pitch: 0,
    };
  }

  const bot = Object.assign(emitter, {
    username: "TestBot",
    version: "1.21.4",
    entity: {
      id: 1,
      position: options.pos.clone(),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      onGround: true,
      isInWater: false,
      isInLava: false,
      height: 1.8,
      metadata: [],
    },
    vehicle: options.vehicle ? entities[options.vehicle.id] : null,
    entities,
    players: {},
    health: 20,
    food: 20,
    game: { dimension: options.dimension ?? "minecraft:overworld", gameMode: "survival" },
    inventory: {
      slots,
      items: () => slots.filter((s): s is NonNullable<typeof s> => Boolean(s)),
      findInventoryItem: () => null,
    },
    heldItem: null,
    _client: Object.assign(new EventEmitter(), {
      write: (name: string, params: Record<string, unknown>) => {
        packets.push({ name, params });
        if (name === "player_input" && (params.inputs as Record<string, unknown>)?.shift === true) {
          bot.vehicle = null;
        }
        if (name === "vehicle_move" && bot.vehicle) {
          const v = bot.vehicle as { position: Vec3 };
          v.position = new Vec3(Number(params.x), Number(params.y), Number(params.z));
          bot.entity.position = v.position.clone();
        }
      },
    }),
    blockAt: (pos: Vec3) => makeBlock(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)),
    findBlocks: () => [],
    findBlock: () => null,
    look: async (yaw: number, pitch: number) => {
      bot.entity.yaw = yaw;
      bot.entity.pitch = pitch;
    },
    lookAt: async () => {},
    equip: async (item: { name: string; count: number; slot?: number; components?: unknown[] }, dest: string) => {
      if (dest === "torso") {
        const prev = slots[6];
        const fromSlot = item.slot ?? slots.findIndex((s) => s === item);
        slots[6] = { ...item, slot: 6 };
        if (fromSlot >= 9) {
          slots[fromSlot] = prev ? { ...prev, slot: fromSlot } : null;
        } else if (prev) {
          const empty = slots.findIndex((s, i) => i >= 9 && !s);
          if (empty >= 9) slots[empty] = { ...prev, slot: empty };
        }
      } else if (dest === "hand") {
        bot.heldItem = item as never;
      }
    },
    activateItem: vi.fn(),
    deactivateItem: vi.fn(),
    setControlState: vi.fn(),
    clearControlStates: vi.fn(),
    dig: async (blk: { position: Vec3 }) => {
      dugBlocks.push(blk.position.clone());
      overrides.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, "air");
    },
    stopDigging: vi.fn(),
    ...simulatedNavigation(undefined, emitter),
    __setBlock: (x: number, y: number, z: number, name: string) => {
      overrides.set(`${x},${y},${z}`, name);
    },
    __packets: packets,
    __dugBlocks: dugBlocks,
  });

  return bot as unknown as Bot & {
    vehicle: Bot["entity"] | null;
    __setBlock: (x: number, y: number, z: number, name: string) => void;
    __packets: Array<{ name: string; params: Record<string, unknown> }>;
    __dugBlocks: Vec3[];
  };
}

describe("Substrate B macro terrain routing, 4-layer entrapment escape, 1.21.4 vehicles/flight & portals", () => {
  it("detects wide forward open-water spans for auto-boat deployment without any 2.5D macro grid", () => {
    // 40-block wide ocean between x=8..48, dry land on both shores (x<=7 and x>=49), plus a lava strip at z=0..3 near x=20
    const bot = createGridBot({
      pos: new Vec3(0, 64, 0),
      defaultBlock: (x, y, z) => {
        if (x >= 8 && x <= 48) {
          if (y === 63) return "water";
          if (y < 63) return "sand";
          return "air";
        }
        if (y === 63 && x === 4 && Math.abs(z) <= 4) return "lava";
        return y < 64 ? "grass_block" : "air";
      },
    });

    const crossing = detectForwardWaterCrossing(bot, new Vec3(0, 64, 0), new Vec3(56, 64, 0), {
      minSpanBlocks: 20,
    });
    expect(crossing).not.toBeNull();
    expect(crossing!.spanBlocks).toBeGreaterThanOrEqual(24);
    // Entry and exit shore must never sit on lava!
    const startBelow = bot.blockAt(new Vec3(crossing!.start.x, crossing!.start.y - 1, crossing!.start.z));
    const endBelow = bot.blockAt(new Vec3(crossing!.end.x, crossing!.end.y - 1, crossing!.end.z));
    expect(startBelow?.name).not.toBe("lava");
    expect(endBelow?.name).not.toBe("lava");
    expect(crossing!.end.x).toBeGreaterThanOrEqual(48);
  });

  it("L2 clears obstructing cobweb/gravel inside hitbox and L3 escapes sealed raw cave while refusing structural rooms with zero broken blocks", async () => {
    // 1) L2 Suffocation/Entanglement self-rescue
    const stuckBot = createGridBot({ pos: new Vec3(0.5, 64, 0.5) });
    stuckBot.__setBlock(0, 64, 0, "cobweb");
    stuckBot.__setBlock(0, 65, 0, "gravel");
    const l2 = await escapeSuffocation(stuckBot, { isCancelled: () => false });
    expect(l2.ok).toBe(true);
    expect(stuckBot.__dugBlocks.length).toBe(2);
    expect(stuckBot.blockAt(new Vec3(0, 64, 0))?.name).toBe("air");
    expect(stuckBot.blockAt(new Vec3(0, 65, 0))?.name).toBe("air");

    // 2) L3 Sealed oak-plank + iron-door room -> MUST break 0 blocks and escalate!
    const roomBot = createGridBot({
      pos: new Vec3(0.5, 64, 0.5),
      defaultBlock: (x, y, z) => {
        if (Math.abs(x) <= 1 && Math.abs(z) <= 1 && (y === 64 || y === 65)) return "air";
        if (x === 2 && z === 0 && (y === 64 || y === 65)) return "iron_door";
        if (Math.abs(x) <= 2 && Math.abs(z) <= 2 && y >= 63 && y <= 66) return "oak_planks";
        return y < 64 ? "stone" : "air";
      },
    });
    const roomReport = detectSealedCavity(roomBot, new Vec3(0, 64, 0));
    expect(roomReport.isSealed).toBe(true);
    expect(roomReport.boundaryKind).toBe("structural_blocks");

    const roomEscape = await digStaircaseEscape(roomBot, { isCancelled: () => false });
    expect(roomEscape.ok).toBe(false);
    expect(roomEscape.blockedByStructural).toBe(true);
    expect(roomBot.__dugBlocks.length).toBe(0);

    // 3) L3 Sealed underground stone pocket with lava on +X wall -> MUST pick a non-lava direction and dig cleanly!
    const caveBot = createGridBot({
      pos: new Vec3(0.5, 40, 0.5),
      defaultBlock: (x, y, z) => {
        if (x === 0 && z === 0 && (y === 40 || y === 41)) return "air";
        if (x === 2 && y >= 40 && y <= 44 && Math.abs(z) <= 1) return "lava";
        // Open sky above y=45 so staircase breaks out cleanly!
        if (y >= 45) return "air";
        return "stone";
      },
    });
    const caveReport = detectSealedCavity(caveBot, new Vec3(0, 40, 0));
    expect(caveReport.isSealed).toBe(true);
    expect(caveReport.boundaryKind).toBe("natural_terrain");
    expect(caveReport.recommendedStaircaseDir).not.toBeNull();
    // Must never choose +X toward the lava wall!
    expect(caveReport.recommendedStaircaseDir!.dx).not.toBe(1);

    // 4) Temporary traversal cell invariant: never block doorway or chest!
    const doorBot = createGridBot({ pos: new Vec3(0.5, 64, 0.5) });
    doorBot.__setBlock(1, 64, 0, "oak_door");
    doorBot.__setBlock(5, 64, 0, "chest");
    expect(isSafeTemporaryPlacementCell(doorBot, new Vec3(2, 64, 0))).toBe(false); // adjacent to door
    expect(isSafeTemporaryPlacementCell(doorBot, new Vec3(5, 65, 0))).toBe(false); // directly above chest
    expect(isSafeTemporaryPlacementCell(doorBot, new Vec3(10, 64, 10))).toBe(true);
  });

  it("emits exact Java 1.21.4 packets for dismount (shift:true, never jump:true), boat driving (vehicle_move + steer_boat), and Elytra (actionId:8 + chestplate restore)", async () => {
    // 1) Dismount packet check (fixes Mineflayer 4.39.0 bug sending jump:true!)
    const boatBot = createGridBot({
      pos: new Vec3(0, 63, 0),
      vehicle: { id: 99, name: "oak_boat", position: new Vec3(0, 63, 0), yaw: 0 },
    });
    const dismountRes = await dismountVehicle(boatBot, { isCancelled: () => false });
    expect(dismountRes.ok).toBe(true);
    const inputPackets = boatBot.__packets.filter((p) => p.name === "player_input");
    expect(inputPackets.length).toBeGreaterThanOrEqual(2);
    expect((inputPackets[0]!.params.inputs as Record<string, boolean>).shift).toBe(true);
    expect((inputPackets[0]!.params.inputs as Record<string, boolean>).jump).toBe(false);

    // 2) Boat driving emits steer_boat + client-authoritative vehicle_move
    const driveBot = createGridBot({
      pos: new Vec3(0, 63, 0),
      defaultBlock: (_x, y) => (y === 62 ? "water" : y < 62 ? "sand" : "air"),
      vehicle: { id: 100, name: "spruce_boat", position: new Vec3(0, 63, 0), yaw: 0 },
    });
    const driveStore = new ObservationStore();
    driveStore.mobility.transit.board(driveBot.vehicle!, 0, driveBot.entity.position);
    const send = driveBot._client.write.bind(driveBot._client);
    driveBot._client.write = (name, data) => {
      send(name, data);
      if (name === "vehicle_move") driveStore.mobility.transit.position(driveBot.entity.position);
      if (name === "steer_boat" && !data.leftPaddle && !data.rightPaddle)
        driveStore.mobility.transit.position(driveBot.entity.position, undefined, Date.now() + 100);
    };
    const driveRes = await driveBoatToTarget(driveBot, new Vec3(6, 63, 0), {
      timeoutMs: 3_000,
      store: driveStore,
      arrivalRange: 1.8,
      isCancelled: () => false,
    });
    expect(driveRes.ok).toBe(true);
    expect(driveBot.__packets.some((p) => p.name === "steer_boat")).toBe(true);
    expect(driveBot.__packets.some((p) => p.name === "vehicle_move")).toBe(true);

    // 3) Elytra refuses explosive fireworks and emits actionId: 8 (start_fall_flying) with clean rockets + restores chestplate!
    const trapElytraBot = createGridBot({
      pos: new Vec3(0, 80, 0),
      slots: {
        6: { name: "diamond_chestplate", count: 1 },
      },
      inventory: [
        { name: "elytra", count: 1, components: [{ type: "damage", data: 10 }] },
        {
          name: "firework_rocket",
          count: 4,
          components: [{ type: "fireworks", data: { flight_duration: 1, explosions: [{ shape: "small_ball" }] } }],
        },
      ],
    });
    const trapFlight = await elytraTravelToTarget(trapElytraBot, new Vec3(120, 70, 0), {
      isCancelled: () => false,
    });
    expect(trapFlight.ok).toBe(false);
    expect(trapFlight.summary).toMatch(/explosive-free firework/i);

    const safeElytraBot = createGridBot({
      pos: new Vec3(0, 85, 0),
      slots: {
        6: { name: "diamond_chestplate", count: 1 },
      },
      inventory: [
        { name: "elytra", count: 1, components: [{ type: "damage", data: 10 }] },
        {
          name: "firework_rocket",
          count: 8,
          components: [{ type: "fireworks", data: { flight_duration: 1, explosions: [] } }],
        },
      ],
    });
    // Simulate engaging elytra glide on actionId=8, cruising in air, then touching down cleanly at destination
    const origWrite = safeElytraBot._client.write.bind(safeElytraBot._client);
    safeElytraBot._client.write = (name: string, params: Record<string, unknown>) => {
      origWrite(name, params);
      if (name === "entity_action" && params.actionId === 8) {
        (safeElytraBot.entity as unknown as { elytraFlying: boolean }).elytraFlying = true;
        safeElytraBot.entity.onGround = false;
        setTimeout(() => {
          safeElytraBot.entity.position.set(100, 64, 0);
          safeElytraBot.entity.onGround = true;
          (safeElytraBot.entity as unknown as { elytraFlying: boolean }).elytraFlying = false;
        }, 450);
      }
    };
    safeElytraBot.entity.onGround = false;
    const safeFlight = await elytraTravelToTarget(safeElytraBot, new Vec3(100, 64, 0), {
      timeoutMs: 4_000,
      isCancelled: () => false,
    });
    expect(safeFlight.ok).toBe(true);
    expect(
      safeElytraBot.__packets.some(
        (p) => p.name === "entity_action" && p.params.actionId === 8,
      ),
    ).toBe(true);
    // Saved diamond chestplate MUST be restored after landing!
    expect(safeElytraBot.inventory.slots[6]?.name).toBe("diamond_chestplate");
  });

  it("preserves cross-dimension portal links across respawn and exposes Substrate B verbs on Brain handshake & Cerebellum menu", async () => {
    const bot = createGridBot({ pos: new Vec3(-800, 70, 160), dimension: "minecraft:overworld" });
    const store = new ObservationStore();
    attachPacketIngest(bot, store, new SecretRedactor());

    // Simulate Mineflayer 4.39.0 Java 1.21.4 dismount packet: server sends `set_passengers` with empty passengers!
    (bot as unknown as { vehicle: unknown }).vehicle = { id: 46742, name: "horse", passengers: [bot.entity] };
    bot._client.emit(
      "packet",
      { entityId: 46742, passengers: [] },
      { name: "set_passengers", state: "play" },
    );
    expect((bot as unknown as { vehicle: unknown }).vehicle).toBeNull();

    // Simulate entering a Nether portal in Overworld, then receiving wire respawn + exact Nether position packet!
    store.lastDimension = "minecraft:overworld";
    store.mobility.pendingPortalDeparture = {
      dimension: "minecraft:overworld",
      pos: new Vec3(-800, 70, 160),
      atMs: Date.now(),
    };
    Object.assign(bot.game, { dimension: "minecraft:the_nether" });
    bot._client.emit(
      "packet",
      { worldState: { name: "minecraft:the_nether" } },
      { name: "respawn", state: "play" },
    );
    bot._client.emit("packet", { x: -100, y: 68, z: 20 }, { name: "position", state: "play" });

    const links = store.worldRecord.listPortalLinks();
    expect(links.length).toBe(1);
    expect(links[0]!.kind).toBe("nether");
    expect(links[0]!.overworldPos).toMatchObject({ x: -800, y: 70, z: 160 });
    expect(links[0]!.netherPos).toMatchObject({ x: -100, y: 68, z: 20 });

    // Handshake declares all Substrate B actions
    const handshake = buildHandshake("minecraft", false);
    const actTool = handshake.domain_tools?.find((t) => t.name === "act");
    const actEnum = (actTool?.params_schema as { properties: { action: { enum: string[] } } })
      .properties.action.enum;
    expect(actEnum).toEqual(expect.arrayContaining(["mount", "dismount", "pearl", "glide", "portal"]));

    // Action dispatcher accepts dismount/pearl cleanly (failing gracefully when missing pearl rather than throwing unknown action)
    const pearlNoItem = await executeAtomicAction(
      bot,
      { action: "pearl", pos: { x: -80, y: 68, z: 20 } },
      {
        worldRecord: store.worldRecord,
        store,
        unreachable: new UnreachableBlocks(),
        isCancelled: () => false,
      },
    );
    expect(pearlNoItem.ok).toBe(false);
    expect(pearlNoItem.summary).toMatch(/ender_pearl/i);

    // Cerebellum menu emits urgent `escape_entrapment` when suffocating
    const fakeView = {
      connected: true,
      nowMs: Date.now(),
      position: new Vec3(0, 64, 0),
      feetCell: { x: 0, y: 64, z: 0 },
      health: 20,
      food: 20,
      saturation: 5,
      oxygen: 20,
      isSubmerged: false,
      onFire: false,
      freezing: false,
      hasFireResistance: false,
      hasNegativeEffect: false,
      activeEffects: [],
      shieldCooldownMs: 0,
      breathing: { needsAir: false, airLeft: 300 },
      hazards: [],
      hostiles: [],
      incomingProjectiles: [],
      companionUnderAttack: null,
      lastDeath: null,
      players: [],
      drops: [],
      interactables: [],
      harvestableResources: [],
      craftableNow: [],
      smeltableNow: [],
      inventoryCounts: {},
      armorEquipped: [],
      armorDetail: [],
      offhandItem: null,
      offhandDetail: null,
      heldItem: null,
      meleeEquipment: { weapon: undefined, tool: undefined },
      bestSafeFood: null,
      combatConsumables: [],
      hasShieldInInventory: false,
      hasTotemInInventory: false,
      hasWaterBucket: false,
      mountedVehicle: null,
      mobility: {
        mounted: null,
        elytra: { equipped: false, in_inventory: false, remaining_durability: 0 },
        safe_fireworks_count: 0,
        ender_pearls_count: 0,
        ender_pearl_cooldown_ms: 0,
        carried_boats: [],
        suffocating_or_trapped: { blocked: true, blocks: ["gravel"] },
      },
      nearbyPortals: [],
      portalLinks: [],
      airSpaces: [],
      matureCrops: [],
      blueprintProgress: null,
      landmarks: [],
      containers: [],
      events: [],
      recentStimuli: [],
      recentKeywords: new Set<string>(),
      headings: [],
      skyMood: "clear",
      vantage: "surface",
      timePhase: "day",
      timeOfDay: 6000,
      weather: "clear",
      dimension: "minecraft:overworld",
      lightLevel: 15,
      depthBand: "surface",
      facing: "south",
      onlinePlayers: [],
      stacks: [],
      customItems: [],
      freeSlots: 36,
      bestPickaxe: null,
      torchesCount: 0,
      worldLabels: [],
      structures: { buildings_nearby: false },
      biome: "plains",
      matureCropsCount: 0,
      hud: { action_bar: null, title: null, subtitle: null, boss_bars: [], scoreboard: null },
      openWindowTitle: null,
      hasRangedBow: false,
      waterNearby: false,
      flowersNearby: false,
      nearbyBedDistance: null,
      nearbyContainerDistance: null,
      nearbyTableDistance: null,
      nearbyFurnaceDistance: null,
      terrain: {},
      compassBlocks: {},
      controls: { walk: false, sprint: false, sneak: false, jumping: false, grounded: true },
      viewAngles: { yaw: 0, pitch: 0 },
      steadyViewMs: null,
      velocity: new Vec3(0, 0, 0),
      placeable: [],
      window: null,
      username: "TestBot",
      isSleeping: false,
      sequence: 1,
      revision: 1,
      connection: 1,
      world: 1,
      serverLabel: "test",
      isNightOrDusk: false,
      harvestableBlocks: [],
      craftableRecipes: [],
      nearbyCraftingTable: false,
      hasFurnaceAndFuel: false,
    };
    const menu = buildDecisionMenu(fakeView as never, undefined);
    expect(menu.options.some((o) => o.id === "escape_entrapment")).toBe(true);
  });
});
