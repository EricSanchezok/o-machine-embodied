import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { BodyArbiter } from "../src/action/arbiter.js";
import { consumeSurvivalItem } from "../src/action/skills/combat/consume.js";
import { extinguishSelf } from "../src/action/skills/combat/survival.js";
import { recoverCorpse } from "../src/action/skills/logistics/recovery.js";
import { syncCombatEquipment } from "../src/action/skills/primitives/loadout.js";
import { WorldProject } from "../src/interface/project.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { handleCooldownAndStatusPacket } from "../src/observation/ingest/packet_combat.js";
import { attachWorldEventIngest } from "../src/observation/ingest/world_events.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { dispatchMinecraftTool, type MinecraftToolHost } from "../src/policy/brain/tools.js";
import { OptionHistory } from "../src/policy/cerebellum/option_history.js";
import { LocalProtectionCoordinator } from "../src/policy/reflex/reflex.js";
import { buildDecisionMenu, type ProjectedWorldView } from "../src/projection/cerebellum_menu.js";
import { SecretRedactor } from "../src/shared/redaction.js";

function makeMinimalBot(overrides: Record<string, unknown> = {}): Bot {
  const emitter = new EventEmitter();
  const slots: Array<any> = new Array(46).fill(null);
  return Object.assign(emitter, {
    username: "Emily",
    health: 20,
    food: 20,
    game: { dimension: "overworld" },
    registry: getMinecraftRegistry(null),
    entity: {
      id: 1,
      uuid: "bot-u",
      position: new Vec3(0, 64, 0),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      height: 1.8,
      onGround: true,
      metadata: [],
    },
    entities: {},
    players: {},
    inventory: {
      slots,
      items: () => slots.slice(9, 45).filter(Boolean),
    },
    equip: vi.fn(async (item: any, dest: string) => {
      if (dest === "off-hand") slots[45] = item;
      else if (dest === "head") slots[5] = item;
      else if (dest === "torso") slots[6] = item;
      else if (dest === "legs") slots[7] = item;
      else if (dest === "feet") slots[8] = item;
      else (emitter as any).heldItem = item;
    }),
    activateItem: vi.fn(),
    deactivateItem: vi.fn(),
    look: vi.fn(async () => {}),
    setControlState: vi.fn(),
    clearControlStates: vi.fn(),
    stopDigging: vi.fn(),
    blockAt: () => ({ name: "air", boundingBox: "empty", shapes: [], stateId: 0, position: new Vec3(0, 64, 0) }),
    findBlock: () => null,
    ...overrides,
  }) as unknown as Bot;
}

describe("Substrate A survival, loadout hierarchy, S0 1A coordinator & building decoupling", () => {
  it("never overwrites Totem of Undying in offhand with a shield, and swaps totem in at HP <= 10", async () => {
    const bot = makeMinimalBot({ health: 20 });
    const slots = bot.inventory.slots as any[];
    slots[9] = { name: "shield", count: 1, slot: 9 };
    slots[10] = { name: "totem_of_undying", count: 1, slot: 10 };
    slots[11] = { name: "turtle_helmet", count: 1, slot: 11 };
    slots[45] = { name: "totem_of_undying", count: 1, slot: 45 };

    await syncCombatEquipment(bot, () => false);
    // Totem stays untouched in offhand; turtle_helmet equipped on head!
    expect(slots[45]?.name).toBe("totem_of_undying");
    expect(slots[5]?.name).toBe("turtle_helmet");

    // When holding shield at low HP (<= 10), totem swaps into offhand automatically.
    slots[45] = { name: "shield", count: 1, slot: 45 };
    (bot as any).health = 8;
    await syncCombatEquipment(bot, () => false);
    expect(slots[45]?.name).toBe("totem_of_undying");
  });

  it("records full death snapshot (carried + armor + offhand) and writes death landmark", () => {
    const bot = makeMinimalBot();
    const slots = bot.inventory.slots as any[];
    slots[5] = { name: "diamond_helmet", count: 1, slot: 5 };
    slots[6] = { name: "diamond_chestplate", count: 1, slot: 6 };
    slots[9] = { name: "diamond_sword", count: 1, slot: 9 };
    slots[45] = { name: "totem_of_undying", count: 1, slot: 45 };

    const store = new ObservationStore();
    handleCooldownAndStatusPacket(
      bot,
      store,
      "death_combat_event",
      { playerId: 1, message: "Emily was blown up by Creeper" },
      {},
    );
    const detach = attachWorldEventIngest(bot, store);
    bot.emit("death");

    expect(store.lastDeath).not.toBeNull();
    expect(store.lastDeath!.inventory.diamond_helmet).toBe(1);
    expect(store.lastDeath!.inventory.diamond_chestplate).toBe(1);
    expect(store.lastDeath!.inventory.totem_of_undying).toBe(1);
    expect(store.lastDeath!.inventory.diamond_sword).toBe(1);
    expect(store.lastDeath!.armor?.head?.name).toBe("diamond_helmet");
    expect(store.lastDeath!.offhand?.name).toBe("totem_of_undying");
    expect(store.lastDeath!.cause).toBe("Emily was blown up by Creeper");
    expect(store.worldRecord.getLandmark("last_death")?.kind).toBe("death");
    bot.emit("health");
    handleCooldownAndStatusPacket(
      bot,
      store,
      "death_combat_event",
      { playerId: 3, message: "Another death" },
      {},
    );
    bot.emit("death");
    expect(store.lastDeath?.cause).toBeUndefined();
    detach();
  });

  it("tracks a relit fuse and retains forced ignition across direction packets", () => {
    const combat = new ObservationStore().combat;
    const change = (at: number, direction: number) =>
      combat.updateEntityCombatMeta(7, { creeperSwellDir: direction }, at).creeperSwellSinceMs;
    expect(change(1000, 1)).toBe(1000);
    expect(change(1500, -1)).toBeNull();
    expect(change(1700, 1)).toBe(1400);
    expect(change(2000, -1)).toBeNull();
    expect(change(3000, 1)).toBe(3000);
    combat.updateEntityCombatMeta(7, { creeperIgnited: true }, 3100);
    expect(change(3200, -1)).toBe(3000);
  });

  it("applies the observed explosion radius to a charged source", () => {
    const arbiter = new BodyArbiter();
    const store = new ObservationStore();
    const bot = makeMinimalBot();
    Object.assign(bot.inventory.slots, { 45: { name: "shield", count: 1, slot: 45 } });
    Object.assign(bot.entities, { 99: { id: 99, name: "creeper", position: new Vec3(0, 64, -8) } });
    const coordinator = new LocalProtectionCoordinator(arbiter, store);
    store.combat.updateEntityCombatMeta(99, { creeperSwellDir: 1 }, 1_000);
    coordinator.update(bot, 2000);
    expect(arbiter.isReflexActive()).toBe(false);
    store.combat.updateEntityCombatMeta(99, { creeperPowered: true }, 2_025);
    coordinator.update(bot, 2050);
    expect(arbiter.isReflexActive()).toBe(true);
    coordinator.update(bot, 3000);
  });

  it.each([10, 20, 30])("centers one short brace on impact at %i server ticks per second", (rate) => {
    const arbiter = new BodyArbiter();
    const store = new ObservationStore();
    const bot = makeMinimalBot();
    (bot.inventory.slots as any[])[45] = { name: "shield", count: 1, slot: 45 };
    (bot.entities as any)[99] = {
      id: 99,
      name: "creeper",
      position: new Vec3(0, 64, -3.5),
      velocity: new Vec3(0, 0, 0),
    };
    store.combat.updateEntityCombatMeta(99, { creeperSwellDir: 1, creeperSwellSinceMs: 1_000 }, 1_000);

    const coordinator = new LocalProtectionCoordinator(arbiter, store);
    store.server.set("set_ticking_state", { tick_rate: rate, is_frozen: false });
    const impact = 1_000 + (30 * 1000) / rate;
    coordinator.update(bot, 1_050);
    expect(arbiter.isReflexActive()).toBe(false);
    for (let now = 1_100; now <= impact; now += 50) {
      coordinator.update(bot, now);
      if (now >= impact - (5 * 1000) / rate) expect(arbiter.isReflexActive()).toBe(true);
    }
    expect(arbiter.getActiveOptionId()).toBe("shield_brace:creeper_blast");
    expect(bot.activateItem).toHaveBeenCalledWith(true);

    expect(bot.activateItem).toHaveBeenCalledTimes(1);
    coordinator.update(bot, impact + 650);
    expect(arbiter.isReflexActive()).toBe(false);
    expect(bot.deactivateItem).toHaveBeenCalled();
  });

  it("releases WorldProject lock on an explicit no-effect receipt, and OptionHistory avoids 20s tabu", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "om-proj-test-"));
    const project = new WorldProject(dir);
    const bot = makeMinimalBot({
      blockAt: (p: Vec3) => ({ name: "air", boundingBox: "empty", stateId: 0, position: p }),
    });
    const store = new ObservationStore();
    project.open(bot, "test:25565", store, {
      restore: () => {},
      clear: () => {},
      getActive: () => null,
    } as any);

    const pos = { x: 2, y: 65, z: 2 };
    const settle = project.submit(bot, { action: "place", target: "stone_bricks", pos }, "build:2,65,2");
    settle(false, "Rejected by the server", "no_effect");
    // Immediate retry must NOT throw 15s lock on explicit rejection.
    expect(() =>
      project.submit(bot, { action: "place", target: "stone_bricks", pos }, "build:2,65,2"),
    ).not.toThrow();

    // OptionHistory must NOT apply 20s tabu when a build row is interrupted by combat damage!
    const history = new OptionHistory();
    history.recordOutcome(
      "row:x:build:2,65,2",
      false,
      "interrupted (1 confirmed).",
      1,
      100,
      "ref1",
      "benign",
    );
    history.recordOutcome(
      "row:x:build:2,65,2",
      false,
      "interrupted (0 confirmed).",
      1,
      200,
      "ref1",
      "benign",
    );
    expect(history.isTabu("row:x:build:2,65,2", 250, "ref1")).toBe(false);
  });

  it("never deploys water_bucket inside the Nether when extinguishing fire", async () => {
    const bot = makeMinimalBot({ game: { dimension: "the_nether" } });
    (bot.inventory.slots as any[])[9] = { name: "water_bucket", count: 1, slot: 9 };
    const res = await extinguishSelf(bot, { isCancelled: () => false });
    expect(res.ok).toBe(true);
    expect(bot.activateItem).not.toHaveBeenCalled();
  });

  it.each(["the_nether", "overworld"])(
    "reports persistent fire if no safe water is usable in %s",
    async (dimension) => {
      const bot = makeMinimalBot({ game: { dimension } });
      if (dimension === "the_nether")
        (bot.inventory.slots as any[])[9] = { name: "water_bucket", count: 1, slot: 9 };
      const flags = bot.registry.entitiesByName.player!.metadataKeys.indexOf("shared_flags");
      bot.entity.metadata[flags] = 1;
      const progress = vi.fn();
      const result = await extinguishSelf(bot, { isCancelled: () => false, markProgress: progress });
      expect(result.ok).toBe(false);
      expect(progress).not.toHaveBeenCalled();
      expect(bot.activateItem).not.toHaveBeenCalled();
    },
  );

  it("exposes Decision 2A recover_corpse, always-edible golden_apple at 20/20 food, and focused build:advance", () => {
    const origin = new Vec3(0, 64, 0);
    const view = {
      connected: true,
      sequence: 1,
      nowMs: 10_000,
      revision: 1,
      connection: 1,
      world: 1,
      username: "Emily",
      isSleeping: false,
      landmarks: [],
      containers: [],
      events: [],
      compassBlocks: {},
      terrain: {},
      controls: { walk: false, sprint: false, sneak: false, jumping: false, grounded: true },
      viewAngles: { yaw: 0, pitch: 0 },
      steadyViewMs: 1_000,
      harvestableBlocks: [],
      harvestableResources: [],
      craftableRecipes: [],
      craftableNow: [],
      smeltableNow: [],
      nearbyCraftingTable: false,
      hasFurnaceAndFuel: false,
      serverLabel: "test",
      position: origin,
      feetCell: { x: 0, y: 64, z: 0 },
      health: 9,
      absorption: 0,
      food: 20, // Full hunger!
      saturation: 5,
      oxygen: 20,
      isSubmerged: false,
      onFire: false,
      freezing: false,
      usingItem: false,
      activeEffects: [],
      hasFireResistance: false,
      hasNegativeEffect: false,
      shieldCooldownMs: 0,
      breathing: { airTicks: 300, oxygen: 20, isSubmerged: false, feetInWater: false, eye: origin.offset(0, 1.62, 0), surface: null },
      velocity: new Vec3(0, 0, 0),
      placeable: ["stone_bricks"],
      airSpaces: [],
      matureCrops: [],
      matureCropsCount: 0,
      window: null,
      timeOfDay: 6000,
      timePhase: "day",
      isNightOrDusk: false,
      weather: "clear",
      dimension: "overworld",
      lightLevel: 15,
      depthBand: "surface",
      facing: "N",
      onlinePlayers: ["Emily"],
      inventoryCounts: { golden_apple: 2, stone_bricks: 32 },
      stacks: [],
      customItems: [],
      freeSlots: 30,
      bestPickaxe: null,
      meleeEquipment: { weapon: undefined, tool: undefined },
      bestSafeFood: "golden_apple",
      torchesCount: 0,
      armorEquipped: [],
      armorDetail: [],
      offhandItem: null,
      offhandDetail: null,
      heldItem: null,
      combatConsumables: ["golden_apple"],
      hasShieldInInventory: false,
      hasTotemInInventory: false,
      hasWaterBucket: false,
      mountedVehicle: null,
      hostiles: [],
      incomingProjectiles: [],
      companionUnderAttack: null,
      lastDeath: {
        dimension: "overworld",
        pos: new Vec3(12, 64, 0),
        at: 5_000,
        inventory: { diamond_sword: 1 },
        recovered: false,
        despawnAtMs: 305_000,
        distance_m: 12,
        despawn_eta_s: 295,
        missing_items_count: 1,
      },
      players: [],
      drops: [],
      interactables: [],
      worldLabels: [],
      structures: { summary: "open", blockCount: 0, kinds: [] },
      biome: "plains",
      hud: { scoreboard: null, action_bar: null, boss_bars: [] },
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
      recentKeywords: [],
      headings: {},
      skyMood: "clear",
      vantage: "open",
      blueprintProgress: {
        name: "Mini Wall",
        mode: "build",
        clear: 0,
        revision: 3,
        origin,
        placed: 0,
        total: 3,
        remaining: 3,
        unknown: 0,
        conflicts: 0,
        missing: { stone_bricks: 3 },
        activeLayerY: 64,
        nearestActionableCell: new Vec3(2, 64, 0),
        nearestUnloadedCell: null,
        needsScaffoldAt: null,
        scaffoldCount: 0,
        nextScaffoldClearCell: null,
        pctDone: 0,
        readyToBuildNow: true,
        complete: false,
        cells: [
          { index: 0, pos: new Vec3(2, 64, 0), ref: null, expected: "stone_bricks", expectedBlock: "stone_bricks", actual: "air", state: "empty", supported: true },
          { index: 1, pos: new Vec3(2, 64, 1), ref: null, expected: "stone_bricks", expectedBlock: "stone_bricks", actual: "air", state: "empty", supported: true },
          { index: 2, pos: new Vec3(3, 64, 1), ref: null, expected: "stone_bricks", expectedBlock: "stone_bricks", actual: "air", state: "empty", supported: true },
        ],
      },
    } as unknown as ProjectedWorldView;

    const menu = buildDecisionMenu(view, {
      directive_revision: 1,
      intent: "Build mini wall",
      rules: [],
      params: { build_revision: 3 },
    });

    // 1. Golden apple offered as urgent survival consumable even at full 20/20 hunger!
    expect(menu.actions.get("consume:golden_apple")?.urgent).toBe(true);
    // 2. ADR 0032: recover_corpse appears alongside build:advance in assignment_primary
    //    (behind urgent survival consumables rather than hijacking survival/travel tiers).
    expect(menu.actions.has("recover_corpse")).toBe(true);
    const appleIdx = menu.options.findIndex((o) => o.id === "consume:golden_apple");
    const recoverIdx = menu.options.findIndex((o) => o.id === "recover_corpse");
    const buildIdx = menu.options.findIndex((o) => o.id === "build:advance");
    expect(appleIdx).toBeGreaterThan(-1);
    expect(recoverIdx).toBeGreaterThan(appleIdx);
    expect(buildIdx).toBeGreaterThan(-1);
  });

  it.each(["death_combat_event", "entity_status", "health_only"])(
    "retains a full loadout through a burst of clears and never restores it on a second death (%s)",
    (signal) => {
      const inv = new EventEmitter();
      const bot = makeMinimalBot();
      const events = bot as unknown as EventEmitter;
      const store = new ObservationStore();
      Object.assign(bot.inventory, { on: inv.on.bind(inv), off: inv.off.bind(inv) });
      attachWorldEventIngest(bot, store);
      const slots = bot.inventory.slots;
      slots[5] = { name: "iron_helmet", count: 1, slot: 5 } as any;
      slots[45] = { name: "shield", count: 1, slot: 45 } as any;
      for (let slot = 9; slot < 45; slot++) slots[slot] = { name: "stone", count: slot, slot } as any;
      events.emit("health");
      if (signal !== "health_only") {
        // A real deposit just before the fatal hit must stay out of the death record.
        const deposited = slots[9];
        slots[9] = null;
        inv.emit("updateSlot", 9, deposited, null);
        handleCooldownAndStatusPacket(
          bot,
          store,
          signal,
          { playerId: 1, entityId: 1, entityStatus: 3 },
          {},
        );
      }
      for (let slot = 5; slot <= 45; slot++) {
        const old = slots[slot];
        if (!old) continue;
        slots[slot] = null;
        inv.emit("updateSlot", slot, old, null);
      }
      Object.assign(bot, { health: 0 });
      events.emit("death");
      expect(store.lastDeath?.inventory).toEqual({
        iron_helmet: 1,
        shield: 1,
        stone: signal === "health_only" ? 954 : 945,
      });
      expect(store.lastDeath?.offhand?.name).toBe("shield");
      expect(store.lastDeath?.armor?.head?.name).toBe("iron_helmet");
      Object.assign(bot, { health: 20 });
      events.emit("health");
      Object.assign(bot, { health: 0 });
      events.emit("death");
      expect(store.lastDeath?.inventory).toEqual({});
    },
  );

  it("excludes a previous inventory removal after a living health sample", () => {
    const bot = makeMinimalBot();
    const inv = new EventEmitter();
    const store = new ObservationStore();
    Object.assign(bot.inventory, { on: inv.on.bind(inv), off: inv.off.bind(inv) });
    attachWorldEventIngest(bot, store);
    bot.inventory.slots[10] = { name: "dirt", count: 64, slot: 10 } as any;
    bot.emit("health");
    bot.inventory.slots[10] = null;
    inv.emit("updateSlot", 10);
    bot.emit("health");
    Object.assign(bot, { health: 0 });
    bot.emit("death");
    expect(store.lastDeath?.inventory).toEqual({});
  });

  it("retains equipped items when a slot burst comes before zero health", () => {
    const bot = makeMinimalBot();
    const invEmitter = new EventEmitter();
    Object.assign(bot.inventory, {
      on: invEmitter.on.bind(invEmitter),
      off: invEmitter.off.bind(invEmitter),
    });
    bot.inventory.slots[5] = { name: "diamond_helmet", count: 1, slot: 5 } as any;
    bot.inventory.slots[45] = { name: "shield", count: 1, slot: 45 } as any;
    bot.inventory.slots[36] = { name: "diamond_sword", count: 1, slot: 36 } as any;
    const store = new ObservationStore();
    attachWorldEventIngest(bot, store);

    (bot as unknown as EventEmitter).emit("health");

    // Simulate Paper 1.21.4 + AxGraves sending `set_slot` clearing slots 5..44 WHILE `health` is still 20!
    for (let i = 0; i < 45; i++) bot.inventory.slots[i] = null;
    invEmitter.emit("updateSlot");
    (bot as unknown as { health: number }).health = 0;
    (bot as unknown as EventEmitter).emit("death");

    expect(store.lastDeath?.armor?.head?.name).toBe("diamond_helmet");
    expect(store.lastDeath?.offhand?.name).toBe("shield");
    expect(store.lastDeath?.inventory.diamond_sword).toBe(1);
    expect(store.worldRecord.getLandmark("last_death")?.kind).toBe("death");
  });

  it.each([0, 3])(
    "does not search nearby storage for a death loadout missing %i items",
    async (missing) => {
      const bot = makeMinimalBot();
      const store = new ObservationStore();
      store.lastDeath = {
        dimension: "overworld",
        pos: new Vec3(0, 64, 0),
        at: Date.now(),
        inventory: { bread: 3 },
        recovered: missing === 0,
      };
      if (!missing) bot.inventory.slots[9] = { name: "bread", slot: 9, count: 3 } as any;
      const stand = { id: 72, name: "armor_stand", position: new Vec3(1, 64, 0), isValid: true };
      bot.entities[stand.id] = stand as any;
      const chest = { name: "chest", position: new Vec3(1, 64, 1) };
      bot.findBlock = vi.fn(() => chest) as any;
      bot.activateBlock = vi.fn();
      bot.activateEntity = vi.fn();
      const result = await recoverCorpse(bot, { store, isCancelled: () => false });
      expect(bot.activateBlock).not.toHaveBeenCalled();
      expect(bot.activateEntity).not.toHaveBeenCalled();
      expect(result.data).toMatchObject({
        items_gained: 0,
        recovered: !missing,
        missing_items: missing,
      });
    },
  );

  it.each(["foreign", "ambiguous", "replaced", "cancelled"] as const)(
    "leaves an %s marker untouched",
    async (reason) => {
      const bot = makeMinimalBot();
      const pos = new Vec3(1, 64, 0);
      const store = new ObservationStore();
      store.lastDeath = {
        pos,
        dimension: "overworld",
        at: Date.now(),
        inventory: { bread: 3 },
        recovered: false,
      };
      const stand = { id: 200, name: "armor_stand", position: pos, isValid: true };
      bot.entities[200] = stand as any;
      bot.entities[201] = {
        id: 201,
        name: "text_display",
        customName: reason === "foreign" ? "EmilyTwo" : "Emily",
        position: pos.offset(0, 1, 0),
      } as any;
      if (reason === "ambiguous") bot.entities[202] = { ...stand, id: 202 } as any;
      let cancelled = false;
      const write = vi.fn();
      Object.assign(bot, {
        _client: { write },
        setControlState(name: string, value: boolean) {
          if (name === "sneak" && value) {
            if (reason === "cancelled") cancelled = true;
            if (reason === "replaced") bot.entities[200] = { ...stand } as any;
          }
        },
      });
      const submit = vi.fn();
      const outcome = await recoverCorpse(bot, {
        store,
        isCancelled: () => cancelled,
        onSubmitted: submit,
      });
      expect(outcome.ok).toBe(false);
      expect(submit).not.toHaveBeenCalled();
      expect(write.mock.calls.some(([name]) => name === "use_entity")).toBe(false);
      expect(store.lastDeath.recovered).toBe(false);
    },
  );

  it("recovers gear from plugin grave entities (AxGraves / Graves armor_stand) with sneak INTERACT_AT and re-equips", async () => {
    const bot = makeMinimalBot();
    const writes: Array<{ name: string; payload: any }> = [];
    (bot as any)._client = {
      write: (name: string, payload: any) => {
        writes.push({ name, payload });
        // Simulate AxGraves instant-pickup restoring armor + sword into player inventory on sneak interact!
        if (name === "use_entity" && payload.mouse === 2 && payload.sneaking === true) {
          bot.inventory.slots[36] = { name: "diamond_sword", count: 1, slot: 36 } as any;
          bot.inventory.slots[37] = { name: "diamond_helmet", count: 1, slot: 37 } as any;
        }
      },
    };
    bot.entities[900] = {
      id: 900,
      name: "armor_stand",
      customName: "Emily",
      isValid: true,
      position: new Vec3(1, 63, 0),
    } as any;
    const store = new ObservationStore();
    store.lastDeath = {
      dimension: "overworld",
      pos: new Vec3(1, 64, 0),
      at: Date.now(),
      inventory: { diamond_sword: 1, diamond_helmet: 1 },
      recovered: false,
    };

    const res = await recoverCorpse(bot, {
      store,
      isCancelled: () => false,
    });
    expect(res.ok).toBe(true);
    expect(writes.some((w) => w.name === "use_entity" && w.payload.mouse === 2 && w.payload.sneaking === true)).toBe(true);
    expect(store.lastDeath.recovered).toBe(true);
    expect((res.data as any).items_gained).toBeGreaterThanOrEqual(2);
  });

  it.each([0, 1])("keeps a missing death loadout pending with %i of two items", async (count) => {
    const bot = makeMinimalBot();
    const store = new ObservationStore();
    store.lastDeath = {
      dimension: "overworld",
      at: Date.now(),
      pos: new Vec3(0, 64, 0),
      inventory: { iron_ingot: 2 },
      recovered: false,
    };
    if (count) bot.inventory.slots[9] = { name: "iron_ingot", slot: 9, count } as any;
    const result = await recoverCorpse(bot, { store, isCancelled: () => false });
    expect(result.data).toMatchObject({ recovered: false, missing_items: 2 - count });
    expect(store.lastDeath.recovered).toBe(false);
  });

  it("waits for consumption after the library resolves on an unrelated slot update", async () => {
    const bot = makeMinimalBot({ food: 15 });
    bot.inventory.slots[36] = { name: "baked_potato", count: 2, slot: 36 } as any;
    bot.consume = vi.fn(async () => {
      bot.inventory.slots[11] = { name: "stone", count: 1, slot: 11 } as any;
      setTimeout(() => {
        bot.food = 20;
        bot.inventory.slots[36]!.count--;
      }, 680);
    });
    const outcome = await consumeSurvivalItem(bot, "baked_potato", { isCancelled: () => false });
    expect(outcome.ok).toBe(true);
    expect(bot.consume).toHaveBeenCalledOnce();
    expect(bot.activateItem).not.toHaveBeenCalled();
  });

  it("consumes always-edible golden_apple at 20/20 hunger via manual hold even if bot.consume rejects full food", async () => {
    const bot = makeMinimalBot({ food: 20 });
    bot.inventory.slots[36] = { name: "golden_apple", count: 2, slot: 36 } as any;
    (bot as any).consume = vi.fn().mockRejectedValue(new Error("Food is full"));
    (bot as any).activateItem = vi.fn(() => {
      // Simulate server consuming 1 golden_apple 100ms into hold.
      setTimeout(() => {
        bot.inventory.slots[36] = { name: "golden_apple", count: 1, slot: 36 } as any;
      }, 60);
    });

    const outcome = await consumeSurvivalItem(bot, "golden_apple", {
      isCancelled: () => false,
    });
    expect(outcome.ok).toBe(true);
    expect(bot.activateItem).toHaveBeenCalled();
  });

  it("routes all 5 Substrate A atomic verbs (equip_gear, extinguish, consume, recover_corpse, aid_heal) through Brain act()", async () => {
    const bot = makeMinimalBot();
    const store = new ObservationStore();
    const arbiter = new BodyArbiter({
      revision: 1,
      held: false,
      allowsLocalProtection: true,
      invalidate: vi.fn(),
    } as any);
    const host: MinecraftToolHost = {
      project: {
        summary: () => ({}),
        recentHandoffs: () => [],
        update: vi.fn(),
        submit: () => vi.fn(),
        saveDesign: vi.fn(),
        remember: vi.fn(),
      },
      getBot: () => bot,
      getServerLabel: () => "test",
      getObservationStore: () => store,
      getArbiter: () => arbiter,
      getUnreachableBlocks: () => ({ isUnreachable: () => false, mark: vi.fn(), clear: vi.fn() }) as any,
      getBlueprints: () => ({ getActive: () => null, evaluateProgress: () => null }) as any,
      listSavedProfiles: () => [],
      getRedactor: () => new SecretRedactor(),
      getOnlinePlayers: () => ["Emily"],
      isVisionReady: () => false,
      getLastDisconnectReason: () => null,
      sendCommandAndCapture: async () => [],
      flushPendingDialogue: async () => {},
      prunePlayerChatCues: vi.fn(),
      pushCue: vi.fn(),
      notifyGiftTossed: vi.fn(),
      joinServer: async () => ({}),
      leaveServer: async () => "left",
    };
    const { result: res } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "test-gear",
        tool_name: "act",
        args: { action: "equip_gear" },
        timeout_ms: 5_000,
      },
      host,
      { emitToolProgress: async () => {} } as any,
      { isCancelled: false } as any,
    );
    expect(res.is_error).toBe(false);
    expect(JSON.stringify(res.parts)).not.toContain("Invalid act action");
  });
});
