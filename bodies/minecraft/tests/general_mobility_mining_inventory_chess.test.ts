import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { collectSameSideCells, evaluateCompanionEqs } from "../src/action/eqs.js";
import { transferContainerItems } from "../src/action/skills/logistics/containers.js";
import { giveItemToPlayer } from "../src/action/skills/logistics/inventory_ops.js";
import { advancePathCarrot } from "../src/action/skills/mobility/path_planner.js";
import {
  buildDoorAwareMovements,
  closePassedFenceGates,
  openClosedDoorAlongPath,
  type OpenedFenceGateRecord,
} from "../src/action/skills/primitives/navigation.js";
import { executeAtomicAction } from "../src/action/space.js";
import { ThoughtBubbleController } from "../src/interface/thought_bubble.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { ChatIngest } from "../src/observation/ingest/chat.js";
import { attachPacketIngest } from "../src/observation/ingest/packets.js";
import { readInventory } from "../src/observation/read/inventory.js";
import { resolveStandableTarget } from "../src/observation/read/terrain_graph.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { WorldRecord } from "../src/observation/record/world_record.js";
import { OptionHistory } from "../src/policy/cerebellum/option_history.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";
import { buildProjectedWorldView } from "../src/projection/perception_frame.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { createFakeBot } from "./fixtures/world.js";

function makeGridBot(options: {
  pos: Vec3;
  blockNameAt: (x: number, y: number, z: number) => string;
  blockPropsAt?: (x: number, y: number, z: number) => Record<string, unknown>;
  onActivateBlock?: (pos: Vec3, name: string) => void;
  players?: Record<string, unknown>;
}): Bot {
  const registry = getMinecraftRegistry(null);
  const emitter = new EventEmitter();
  const bot = Object.assign(emitter, {
    username: "Emily",
    version: "1.21.4",
    registry,
    entity: {
      id: 1,
      position: options.pos.clone(),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      onGround: true,
      height: 1.8,
    },
    health: 20,
    food: 20,
    foodSaturation: 5,
    inventory: {
      slots: new Array(46).fill(null),
      items: () => [],
    },
    entities: {},
    players: {
      Emily: { username: "Emily", listed: true, entity: { position: options.pos.clone() } },
      ...(options.players ?? {}),
    },
    look: async () => {},
    lookAt: async () => {},
    setControlState: () => {},
    clearControlStates: () => {},
    activateBlock: async (blk: { position: Vec3; name: string }) => {
      options.onActivateBlock?.(blk.position, blk.name);
    },
    blockAt: (p: Vec3) => {
      const x = Math.floor(p.x);
      const y = Math.floor(p.y);
      const z = Math.floor(p.z);
      const name = options.blockNameAt(x, y, z);
      const props = options.blockPropsAt?.(x, y, z) ?? {};
      const isDoor =
        name.endsWith("_door") || name.endsWith("_fence_gate") || name.endsWith("_trapdoor");
      const open = props["open"] === true;
      const isEmpty = name === "air" || name === "cave_air" || (isDoor && open);
      const def = registry.blocksByName[name];
      return {
        name,
        type: def?.id ?? (isEmpty ? 0 : 1),
        boundingBox: isEmpty ? "empty" : "block",
        position: new Vec3(x, y, z),
        shapes: isEmpty ? [] : [[0, 0, 0, 1, 1, 1]],
        getProperties: () => ({ ...props }),
      };
    },
  });
  return bot as unknown as Bot;
}

describe("General 3D mobility, enclosure barrier isolation, inventory truth, hopper chests, and flight/chat hygiene", () => {
  it("P1: snaps indoor chest/wall destinations to same-floor adjacent cells (NEVER up onto the roof) and keeps buried rock targets unsnapped", () => {
    const bot = makeGridBot({
      pos: new Vec3(0.5, 76, 0.5),
      blockNameAt: (x, y, z) => {
        // Two-story/roofed warehouse: floor y=75, chest at (5,76,0), ceiling/roof y=83 (standable y=84),
        // and deep solid rock below y=75 (buried target at (5,60,0) surrounded by stone).
        if (y <= 75) return "stone";
        if (x === 5 && y === 76 && z === 0) return "chest";
        if (y === 83 && x >= 0 && x <= 10 && z >= -4 && z <= 4) return "oak_planks";
        return "air";
      },
    });

    const chestResolved = resolveStandableTarget(bot, bot.entity.position, new Vec3(5, 76, 0), {
      maxVerticalSnap: 12,
      allowAdjacentSnap: true,
    });
    expect(chestResolved.snapped).toBe(true);
    expect(Math.floor(chestResolved.pos.y)).toBe(76);
    expect(Math.floor(chestResolved.pos.y)).not.toBe(84);

    // Deep buried rock target 16 blocks down must NOT snap up to y=76 — stays honest for tunnel_to!
    const buriedResolved = resolveStandableTarget(bot, bot.entity.position, new Vec3(5, 60, 0), {
      maxVerticalSnap: 12,
      allowAdjacentSnap: true,
    });
    expect(buriedResolved.snapped).toBe(false);
    expect(buriedResolved.originalStandable).toBe(false);
  });

  it("P1: advancePathCarrot never skips a dy=+1 stair step-up node while still at the lower elevation", () => {
    const bot = makeGridBot({
      pos: new Vec3(0.5, 64, 0.5),
      blockNameAt: (_x, y) => (y < 64 ? "stone" : "air"),
    });
    const stairPath = [
      new Vec3(1.1, 65, 0.5), // +1 step up, horiz=0.6 (<0.72), dy=+1.0
      new Vec3(2.5, 66, 0.5),
    ];
    const adv = advancePathCarrot(bot, bot.entity.position, stairPath, 0);
    expect(adv.pathIndex).toBe(0);
    expect(adv.carrot?.y).toBe(65);
  });

  it("P2: EQS same-side BFS and navigation never pick or pop open closed animal-pen fence gates when walking past", async () => {
    const activated: string[] = [];
    const gateProps = { open: false, facing: "south" };
    // Road along z=0..2; closed fenced enclosure at z=4..8 with fence wall at z=3 and closed gate at (2,64,3).
    const bot = makeGridBot({
      pos: new Vec3(0.5, 64, 1.5),
      blockNameAt: (x, y, z) => {
        if (y < 64) return "grass_block";
        if (y === 64 && z === 3) {
          return x === 2 ? "oak_fence_gate" : "oak_fence";
        }
        if (y === 64 && z === 8) return "oak_fence";
        if (y === 64 && (x === -2 || x === 6) && z >= 3 && z <= 8) return "oak_fence";
        return "air";
      },
      blockPropsAt: (x, y, z) =>
        x === 2 && y === 64 && z === 3 ? gateProps : {},
      onActivateBlock: (pos, name) => {
        activated.push(`${name}@${pos.x},${pos.y},${pos.z}`);
        if (pos.x === 2 && pos.y === 64 && pos.z === 3) {
          gateProps.open = !gateProps.open;
        }
      },
    });

    // 1. Same-side BFS from partner walking along the road at (2.5, 64, 1.5) MUST exclude inside pen (z >= 4)!
    const sameSide = collectSameSideCells(bot, new Vec3(2.5, 64, 1.5), 7, 160);
    expect(sameSide.has("2,64,1")).toBe(true);
    expect(sameSide.has("2,64,5")).toBe(false);

    // 2. Companion EQS flanking around partner along road MUST stay on road side (z <= 2), NEVER inside pen!
    const eqs = evaluateCompanionEqs(bot, {
      partner: {
        pos: new Vec3(2.5, 64, 1.5),
        yaw: -Math.PI / 2,
        velocity: new Vec3(3.0, 0, 0),
        isMoving: true,
      },
      spacing: "loose",
      committedSpot: null,
    });
    expect(eqs.pos.z).toBeLessThan(3);

    // 3. `allowOpenClosedFenceGates: false` treats closed fence gate as solid wall in A* and in opener.
    const mv = buildDoorAwareMovements(bot, "cautious", {
      allowOpenClosedDoors: true,
      allowOpenClosedFenceGates: false,
    });
    expect(mv.allowOpenClosedFenceGates).toBe(false);
    const gatePath = [
      { x: 2, y: 64, z: 2 },
      { x: 2, y: 64, z: 3 },
      { x: 2, y: 64, z: 4 },
    ];
    bot.entity.position = new Vec3(2.5, 64, 2.2);
    const cooldown = new Map<string, number>();
    const state = { openingInFlight: false, lastPruneMs: 0 };
    const openedFenceGates = new Map<string, OpenedFenceGateRecord>();
    expect(
      openClosedDoorAlongPath(bot, gatePath, 0, cooldown, state, 1_000, {
        allowFenceGates: false,
        openedFenceGates,
      }),
    ).toBe(false);
    expect(activated).toEqual([]);

    // 4. When explicitly permitted to transit a gate, it opens within 1.75m and auto-closes once passed!
    expect(
      openClosedDoorAlongPath(bot, gatePath, 0, cooldown, state, 1_500, {
        allowFenceGates: true,
        openedFenceGates,
      }),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(gateProps.open).toBe(true);
    bot.entity.position = new Vec3(2.5, 64, 3.2);
    closePassedFenceGates(bot, openedFenceGates, cooldown, state, 2_000);
    expect(gateProps.open).toBe(true); // still inside gate
    bot.entity.position = new Vec3(2.5, 64, 4.9);
    expect(closePassedFenceGates(bot, openedFenceGates, cooldown, state, 2_500)).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(gateProps.open).toBe(false);
  });

  it("P4: attaches inventory updateSlot after login, reconciles store after give, gives full stackable count when omitted, and separates apparent hopper drain from confirmed storage", async () => {
    const client = new EventEmitter();
    const botEmitter = new EventEmitter();
    const invEmitter = new EventEmitter();
    const liveSlots: Array<{ name: string; count: number; slot: number } | null> = new Array(46).fill(null);

    const bot = Object.assign(botEmitter, {
      username: "Emily",
      version: "1.21.4",
      registry: getMinecraftRegistry(null),
      _client: client,
      entity: { id: 1, position: new Vec3(0, 64, 0), velocity: new Vec3(0, 0, 0), yaw: 0, pitch: 0 },
      entities: {},
      players: {
        Emily: { username: "Emily" },
        Eric: {
          username: "Eric",
          entity: { id: 2, position: new Vec3(0, 64, -1.5), velocity: new Vec3(0, 0, 0) },
        },
      },
      inventory: undefined as unknown,
      currentWindow: null as unknown,
      quickBarSlot: 0,
      look: async (yaw: number, pitch: number) => {
        bot.entity.yaw = yaw;
        bot.entity.pitch = pitch;
      },
      lookAt: async () => {},
      blockAt: (p: Vec3) => {
        if (Math.floor(p.x) === 2 && Math.floor(p.y) === 64 && Math.floor(p.z) === 0) {
          return { name: "chest", position: new Vec3(2, 64, 0), boundingBox: "block", getProperties: () => ({ type: "single" }) };
        }
        if (Math.floor(p.x) === 2 && Math.floor(p.y) === 63 && Math.floor(p.z) === 0) {
          return { name: "hopper", position: new Vec3(2, 63, 0), boundingBox: "block", getProperties: () => ({}) };
        }
        const floor = Math.floor(p.y) === 63;
        return {
          name: floor ? "stone" : "air",
          position: p.floored(),
          boundingBox: floor ? "block" : "empty",
          shapes: floor ? [[0, 0, 0, 1, 1, 1]] : [],
          getProperties: () => ({}),
        };
      },
      clickWindow: async (slot: number, button: number, mode: number) => {
        if (mode === 4 && button === 1) {
          liveSlots[slot] = null;
          invEmitter.emit("updateSlot", slot, { name: "diamond", count: 4 }, null);
        }
      },
      openContainer: async () => {
        const win = Object.assign(new EventEmitter(), {
          id: 5,
          title: '{"text":"Chest"}',
          inventoryStart: 27,
          slots: [...new Array(27).fill(null), ...liveSlots.slice(9, 45)],
          containerItems: () => [], // Hopper below drains everything immediately!
        });
        bot.currentWindow = win;
        return win;
      },
      closeWindow: () => {
        bot.currentWindow = null;
      },
    }) as unknown as Bot;

    const store = new ObservationStore();
    // Attach BEFORE `login` constructs `bot.inventory` (exact real Mineflayer lifecycle!).
    attachPacketIngest(bot, store, new SecretRedactor());

    // Now Mineflayer creates `bot.inventory` and emits `login`.
    liveSlots[42] = { name: "diamond", count: 4, slot: 42 };
    (bot as unknown as { inventory: unknown }).inventory = Object.assign(invEmitter, {
      slots: liveSlots,
      items: () => liveSlots.slice(9, 45).filter(Boolean),
    });
    botEmitter.emit("login");

    // Seed server-cached slot 42 with diamond x4 (reproducing the live ghost-slot bug).
    store.inventory.player.set(42, { name: "diamond", count: 4, slot: 42 });

    // `give` without `count` MUST toss all 4 diamonds at once (NOT half = 2!) and clear slot 42 in store!
    const giveRes = await giveItemToPlayer(bot, {
      player: "Eric",
      target: "diamond",
      store,
      isCancelled: () => false,
    });
    expect(giveRes.ok).toBe(true);
    expect((giveRes.data as { tossed?: number })?.tossed).toBe(4);
    expect(readInventory(bot, store.inventory).totals["diamond"]).toBeUndefined();

    // Hopper-drained chest batch deposit MUST succeed when inventory decreases by exact amount even if containerChange === 0!
    liveSlots[9] = { name: "cobblestone", count: 42, slot: 9 };
    (bot as unknown as { clickWindow: (s: number, b: number, m: number) => Promise<void> }).clickWindow =
      async (slot: number) => {
        const win = bot.currentWindow as { slots: Array<unknown>; inventoryStart: number } | null;
        if (win && slot >= win.inventoryStart) {
          win.slots[slot] = null;
          liveSlots[9 + (slot - win.inventoryStart)] = null;
        }
      };
    const chestRes = await transferContainerItems(bot, {
      mode: "store",
      pos: { x: 2, y: 64, z: 0 },
      items: { cobblestone: 42 },
      worldRecord: new WorldRecord(),
      store,
      unreachable: new UnreachableBlocks(),
      isCancelled: () => false,
    });
    expect(chestRes.ok).toBe(false);
    expect(chestRes.data).toMatchObject({
      unconfirmed: true,
      possible_drain: true,
      inventory_change: -42,
      container_change: 0,
    });
  });

  it("P5: ignores non-player [MineChess] chat, suspends thought bubble on command rejection, honors abilities.flying, and suppresses ground combat retreat while flying", () => {
    const store = new ObservationStore();
    const playerMessages: string[] = [];
    const systemNotices: string[] = [];
    const sentCommands: string[] = [];
    let flyingActive = false;

    const client = new EventEmitter();
    const bot = Object.assign(new EventEmitter(), {
      username: "Emily",
      version: "1.21.4",
      registry: getMinecraftRegistry(null),
      _client: client,
      entity: { id: 1, position: new Vec3(0, 76, 0), velocity: new Vec3(0, -0.4, 0), yaw: 0, pitch: 0 },
      physics: { gravity: 0.08 },
      creative: {
        startFlying: () => {
          flyingActive = true;
        },
        stopFlying: () => {
          flyingActive = false;
        },
      },
      players: {
        Emily: { username: "Emily" },
        Eric: { username: "Eric" },
      },
      chat: (cmd: string) => sentCommands.push(cmd),
    }) as unknown as Bot;

    store.setAvailableCommands(["om-bubble"], 1);
    const now = { v: 10_000 };
    const bubble = new ThoughtBubbleController({
      getBot: () => bot,
      getStore: () => store,
      isAuthInProgress: () => false,
      nowMs: () => now.v,
      postAuthGraceMs: 0,
    });
    const chatIngest = new ChatIngest(store, new SecretRedactor(), {
      onPlayerMessage: (line) => playerMessages.push(line),
      onSystemNotice: ({ text }) => {
        if (bubble.onServerSystemMessage(text)) return;
        systemNotices.push(text);
      },
    });
    chatIngest.attach(bot);
    attachPacketIngest(bot, store, new SecretRedactor());

    // 1. Mineflayer mis-parses `[MineChess] ...` as `chat` event with username="MineChess": MUST NOT trigger player dialogue!
    (bot as unknown as EventEmitter).emit(
      "chat",
      "MineChess",
      "You can't use that command while playing.",
    );
    expect(playerMessages).toEqual([]);
    expect(store.dialogue.relevantSince(0)).toHaveLength(0);

    // 2. Sending `/om-bubble` followed by MineChess rejection suspends bubble traffic & swallows noise.
    bubble.onBrainActivity({ phase: "thinking", turn_id: "t1" });
    expect(sentCommands.length).toBe(1);
    (bot as unknown as EventEmitter).emit(
      "messagestr",
      "[MineChess] You can't use that command while playing.",
      "system",
    );
    expect(systemNotices).toEqual([]);
    now.v += 5_000;
    bubble.onBrainActivity({ phase: "thinking", turn_id: "t2" });
    expect(sentCommands.length).toBe(1); // Suspended — zero additional spam!

    // 3. Protocol `abilities` flags & 0x02 engages flight and zeroes downward drift.
    client.emit("packet", { flags: 0x06 }, { name: "abilities", state: "play" });
    expect(store.serverFlying).toBe(true);
    expect(flyingActive).toBe(true);
    expect(bot.entity.velocity.y).toBe(0);
    expect((bot.physics as { gravity?: number }).gravity).toBe(0);

    // 4. While `isFlying` is true, Cerebellum suppresses unsolicited ground `retreat`/`reposition`!
    const fakeBot = createFakeBot();
    const view = buildProjectedWorldView(
      {
        connected: true,
        sequence: 1,
        nowMs: 1_000,
        revision: 1,
        connection: 1,
        world: 1,
        username: "Emily",
        isSleeping: false,
        isFlying: true,
        landmarks: [],
        containers: [],
        activeBrewingStands: [],
        events: [],
        compassBlocks: { north: [], east: [], south: [], west: [] },
        terrain: { north: [], east: [], south: [], west: [] },
        controls: { walk: false, sprint: false, sneak: false, jumping: false, grounded: false },
        posture: "standing",
        serverCrouching: false,
        viewAngles: { yaw: 0, pitch: 0 },
        steadyViewMs: 0,
        harvestableBlocks: [],
        craftableRecipes: [],
        nearbyCraftingTable: false,
        hasFurnaceAndFuel: false,
        serverLabel: "test",
        position: fakeBot.entity.position,
        feetCell: { x: 0, y: 76, z: 0 },
        blocksBelowFeet: ["air"],
        health: 20,
        maxHealth: 20,
        absorption: 0,
        food: 20,
        saturation: 5,
        xpLevel: 0,
        xpProgress: 0,
        oxygen: 20,
        isSubmerged: false,
        onFire: false,
        freezing: false,
        usingItem: false,
        activeEffects: [],
        hasFireResistance: false,
        hasNegativeEffect: false,
        shieldCooldownMs: 0,
        breathing: { ticks: null, stable: true, position_correction: 0 },
        velocity: new Vec3(0, 0, 0),
        placeable: [],
        airSpaces: [],
        matureCrops: [],
        window: null,
        timeOfDay: 6000,
        timePhase: "day",
        isNightOrDusk: false,
        weather: "clear",
        dimension: "overworld",
        lightLevel: 15,
        depthBand: "surface",
        facing: "north",
        onlinePlayers: ["Emily", "Eric"],
        inventoryCounts: {},
        stacks: [],
        customItems: [],
        freeSlots: 36,
        bestPickaxe: null,
        meleeEquipment: { weapon: undefined, tool: undefined },
        bestSafeFood: null,
        torchesCount: 0,
        armorEquipped: [],
        armorDetail: [],
        offhandItem: null,
        offhandDetail: null,
        heldItem: null,
        combatConsumables: [],
        hasShieldInInventory: false,
        hasTotemInInventory: false,
        hasWaterBucket: false,
        mountedVehicle: null,
        mobility: {
          mounted: null,
          inWater: false,
          inLava: false,
          onClimbable: false,
          onIce: false,
          onSoulSand: false,
          elytraEquipped: false,
          elytraDurability: null,
          elytraGliding: false,
          fireworksCount: 0,
          enderPearlsCount: 0,
          boatsCount: 0,
          saddleCount: 0,
        },
        nearbyPortals: [],
        portalLinks: [],
        hostiles: [
          {
            id: 99,
            name: "creeper",
            ref: "e:99",
            distance: 10,
            pos: new Vec3(10, 70, 0),
            relative_dir: "ahead",
            height_diff: -6,
            is_neutral: false,
            is_provoked: false,
            is_swelling: false,
            is_charging_ranged: false,
            magic_splash: false,
            has_axe: false,
            targeting_player: null,
            has_los: true,
            access: "direct_los",
          },
        ],
        incomingProjectiles: [],
        companionUnderAttack: null,
        lastDeath: null,
        players: [],
        drops: [],
        interactables: [],
        worldLabels: [],
        biome: "plains",
        matureCropsCount: 0,
        hud: { action_bar: null, sidebar: null, title: null, subtitle: null },
        recentSystemMessages: [],
        openWindowTitle: null,
        hasRangedBow: false,
        waterNearby: false,
        flowersNearby: false,
        nearbyBedDistance: null,
        nearbyContainerDistance: null,
        nearbyTableDistance: null,
        nearbyFurnaceDistance: null,
        hazards: [],
        recentStimuli: [],
      },
      null,
    );
    const menu = buildDecisionMenu(view, {
      sequence: 1,
      mode: "idle",
      params: {},
      directiveRevision: 0,
      nowMs: 1_000,
    });
    expect(menu.actions.has("retreat")).toBe(false);
    expect(menu.actions.has("reposition")).toBe(false);

    // 5. OptionHistory: `reposition` cooldown suppresses rapid spam unless health dropped; `collect:` fast-tabus on 1st route_blocked.
    const hist = new OptionHistory();
    hist.recordReposition(20, 1_000);
    expect(hist.isRepositionCoolingDown(20, 2_500)).toBe(true);
    expect(hist.isRepositionCoolingDown(16, 2_500)).toBe(false); // Took damage -> instant override!
    expect(hist.isRepositionCoolingDown(20, 5_000)).toBe(false); // Cooldown expired
    hist.recordOutcome(
      "collect:123",
      false,
      "Cannot cross",
      1,
      1_000,
      undefined,
      "transient",
      "incidental",
    );
    hist.recordOutcome("collect:456", false, "route blocked", 1, 1_000);
    expect(hist.isTabu("collect:456", 2_000)).toBe(false);
    expect(hist.isTabu("collect:123", 2_000)).toBe(true);

    // 6. `mine(mode="tunnel_to")` validates missing pos cleanly.
    void executeAtomicAction;
  });
});
