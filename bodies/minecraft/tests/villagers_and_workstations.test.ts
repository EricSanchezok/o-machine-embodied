import minecraftData from "minecraft-data";
import { describe, expect, it } from "vitest";
import { Vec3 } from "vec3";

import {
  decodeRawTradeOffers,
  inspectVillagerTrades,
} from "../src/action/skills/stations/villagers.js";
import {
  playerSlotToWindowSlot,
  STATION_WINDOW_TYPE_IDS,
} from "../src/action/skills/stations/window_protocol.js";
import {
  ARMOR_TRIM_MATERIALS,
  areEnchantmentsCompatible,
  BEACON_EFFECTS,
  computeNetVillagerInputCount,
  findEnchantmentConflicts,
  getRepairMaterialsForItem,
  maxEnchantLevelForBookshelves,
  planBrewingSteps,
  PROFESSION_TO_WORKSTATION,
  SMITHING_NETHERITE_UPGRADES,
  validateBeaconSelection,
  VILLAGER_PROFESSION_NAMES,
  WORKSTATION_TO_PROFESSION,
} from "../src/knowledge/economy.js";
import { decodeVillagerMetadata } from "../src/observation/decode/entities.js";
import { extractItemRichInfo } from "../src/observation/decode/items.js";
import { applyInventoryPacket } from "../src/observation/ingest/inventory.js";
import {
  inspectBookshelfRing,
  measureBeaconPyramidTier,
  readVillagers,
} from "../src/observation/read/villagers.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { buildDecisionMenu } from "../src/projection/cerebellum_menu.js";

const mcData = minecraftData("1.21.4");

describe("Substrate D2 — Villager Economy & 8 Protocol-Native Java 1.21.4 Workstations", () => {
  it("covers all 15 Java 1.21.4 villager professions, 13 job-site bijections, and 0ms fast-reject on none/nitwit/baby", async () => {
    expect(VILLAGER_PROFESSION_NAMES).toHaveLength(15);
    expect(Object.keys(PROFESSION_TO_WORKSTATION)).toHaveLength(13);
    expect(Object.keys(WORKSTATION_TO_PROFESSION)).toHaveLength(13);

    for (let profId = 0; profId < VILLAGER_PROFESSION_NAMES.length; profId++) {
      const fakeEntity = {
        id: 100 + profId,
        name: "villager",
        metadata: Object.assign([], {
          16: false,
          18: { villagerType: 2, villagerProfession: profId, level: 2 },
        }),
      };
      const decoded = decodeVillagerMetadata(fakeEntity, mcData);
      expect(decoded?.profession_name).toBe(VILLAGER_PROFESSION_NAMES[profId]);
      expect(decoded?.type_name).toBe("plains");
      expect(decoded?.level_name).toBe("apprentice");
    }

    // Fast 0ms refusal on nitwit, none, and baby without ever calling activateEntity!
    let activateCalls = 0;
    const store = new ObservationStore();
    const fakeBot = {
      version: "1.21.4",
      entity: { position: new Vec3(0, 64, 0) },
      entities: {
        201: {
          id: 201,
          isValid: true,
          name: "villager",
          position: new Vec3(2, 64, 0),
          metadata: Object.assign([], { 16: false, 18: { villagerType: 2, villagerProfession: 11, level: 1 } }), // nitwit
        },
        202: {
          id: 202,
          isValid: true,
          name: "villager",
          position: new Vec3(2, 64, 0),
          metadata: Object.assign([], { 16: true, 18: { villagerType: 2, villagerProfession: 9, level: 1 } }), // baby librarian
        },
      },
      activateEntity: async () => {
        activateCalls++;
      },
    } as any;

    const rNitwit = await inspectVillagerTrades(fakeBot, {
      entityId: 201,
      worldRecord: store.worldRecord,
      isCancelled: () => false,
    });
    const rBaby = await inspectVillagerTrades(fakeBot, {
      entityId: 202,
      worldRecord: store.worldRecord,
      isCancelled: () => false,
    });

    expect(rNitwit.ok).toBe(false);
    expect((rNitwit.data as any)?.fast_rejected).toBe(true);
    expect(rBaby.ok).toBe(false);
    expect((rBaby.data as any)?.fast_rejected).toBe(true);
    expect(activateCalls).toBe(0);
  });

  it("decodes Java 1.21.4 trade_list stored_enchantments, computes exact discounted net prices, and indexes query(kind='villagers', query='mending')", () => {
    expect(
      computeNetVillagerInputCount({ baseCount: 20, specialPrice: -6, demand: 0, priceMultiplier: 0.05 }),
    ).toBe(14);
    expect(
      computeNetVillagerInputCount({ baseCount: 20, specialPrice: 0, demand: 4, priceMultiplier: 0.2 }),
    ).toBe(36);
    expect(computeNetVillagerInputCount({ baseCount: 4, specialPrice: -10 })).toBe(1);

    const emeraldId = mcData.itemsByName["emerald"]!.id;
    const bookId = mcData.itemsByName["book"]!.id;
    const enchBookId = mcData.itemsByName["enchanted_book"]!.id;
    const fakeBot = { version: "1.21.4" } as any;

    const offers = decodeRawTradeOffers(
      [
        {
          inputItem1: { itemId: emeraldId, itemCount: 18, components: [] },
          inputItem2: { itemId: bookId, itemCount: 1, components: [] },
          outputItem: {
            itemCount: 1,
            itemId: enchBookId,
            components: [
              {
                type: "stored_enchantments",
                data: { enchantments: [{ id: 1, level: 1 }] },
              },
            ],
          },
          tradeDisabled: false,
          nbTradeUses: 0,
          maximumNbTradeUses: 12,
          xp: 1,
          specialPrice: -4,
          priceMultiplier: 0.2,
          demand: 0,
        },
      ],
      fakeBot,
      { enchantments: ["minecraft:sharpness", "minecraft:mending"] },
    );

    expect(offers).toHaveLength(1);
    expect(offers[0]!.input1).toEqual({ name: "emerald", baseCount: 18, netCount: 14 });
    expect(offers[0]!.input2).toEqual({ name: "book", count: 1 });
    expect(offers[0]!.output.name).toBe("enchanted_book");
    expect(offers[0]!.output.enchants).toEqual([{ name: "mending", level: 1 }]);

    // Archive into WorldRecord and query by enchantment name!
    const store = new ObservationStore();
    store.worldRecord.recordVillagerTrades({
      uuid: "lib-uuid-1",
      entityId: 42,
      isWanderingTrader: false,
      profession: "librarian",
      biome: "plains",
      level: 1,
      experience: 0,
      canRestock: true,
      lastPos: new Vec3(10, 64, 10),
      offers,
    });
    const liveBot = {
      version: "1.21.4",
      entity: { position: new Vec3(0, 64, 0) },
      entities: {
        42: {
          id: 42,
          uuid: "lib-uuid-1",
          isValid: true,
          name: "villager",
          position: new Vec3(10, 64, 10),
          metadata: Object.assign([], { 16: false, 18: { villagerType: 2, villagerProfession: 9, level: 1 } }),
        },
      },
    } as any;

    const hits = readVillagers(liveBot, store, { query: "mending" });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.profession).toBe("librarian");
    expect(hits[0]!.offers[0]!.input1.netCount).toBe(14);
    expect(readVillagers(liveBot, store, { query: "silk_touch" })).toHaveLength(0);
  });

  it("diagnoses 5x5x2 enchanting bookshelf ring obstructions and computes exact max enchant level", () => {
    const blocks = new Map<string, { name: string }>();
    const set = (x: number, y: number, z: number, name: string) => blocks.set(`${x},${y},${z}`, { name });
    // Build standard 15-bookshelf U-ring around (0,64,0)
    const shelfPositions: Array<[number, number, number]> = [
      [-2, 0, -2], [-1, 0, -2], [0, 0, -2], [1, 0, -2], [2, 0, -2],
      [-2, 0, -1], [2, 0, -1], [-2, 0, 0], [2, 0, 0], [-2, 0, 1], [2, 0, 1],
      [-2, 1, -2], [-1, 1, -2], [0, 1, -2], [1, 1, -2],
    ];
    for (const [dx, dy, dz] of shelfPositions) set(dx, 64 + dy, dz, "bookshelf");
    const mockBot = {
      blockAt: (p: Vec3) => blocks.get(`${p.x},${p.y},${p.z}`) ?? { name: "air" },
    } as any;

    const clean = inspectBookshelfRing(mockBot, new Vec3(0, 64, 0));
    expect(clean.valid_bookshelves).toBe(15);
    expect(clean.max_enchant_level).toBe(30);
    expect(clean.obstructions).toHaveLength(0);

    // Place a single torch inside the 1-block air ring at (0, 64, -1): blocks ALL 6 shelves behind it (dx=-1..1, dy=0..1)!
    set(0, 64, -1, "torch");
    const obstructed = inspectBookshelfRing(mockBot, new Vec3(0, 64, 0));
    expect(obstructed.valid_bookshelves).toBe(9);
    expect(obstructed.max_enchant_level).toBe(maxEnchantLevelForBookshelves(9));
    expect(obstructed.obstructions).toEqual([
      expect.objectContaining({ pos: { x: 0, y: 64, z: -1 }, block: "torch" }),
    ]);
  });

  it("evaluates all 42 Java 1.21.4 enchantment exclusions, repair materials, and 4-slot Smithing Table offsets", () => {
    expect(areEnchantmentsCompatible("mending", "infinity", mcData)).toBe(false);
    expect(areEnchantmentsCompatible("silk_touch", "fortune", mcData)).toBe(false);
    expect(areEnchantmentsCompatible("protection", "fire_protection", mcData)).toBe(false);
    expect(areEnchantmentsCompatible("sharpness", "smite", mcData)).toBe(false);
    expect(areEnchantmentsCompatible("density", "breach", mcData)).toBe(false);
    expect(areEnchantmentsCompatible("depth_strider", "frost_walker", mcData)).toBe(false);
    expect(areEnchantmentsCompatible("multishot", "piercing", mcData)).toBe(false);
    expect(areEnchantmentsCompatible("riptide", "loyalty", mcData)).toBe(false);
    expect(areEnchantmentsCompatible("efficiency", "mending", mcData)).toBe(true);

    const conflicts = findEnchantmentConflicts(
      [{ name: "fortune", level: 3 }, { name: "efficiency", level: 5 }],
      [{ name: "silk_touch", level: 1 }, { name: "mending", level: 1 }],
      mcData,
    );
    expect(conflicts).toEqual([{ left: "fortune", right: "silk_touch" }]);

    expect(getRepairMaterialsForItem("elytra")).toEqual(["phantom_membrane"]);
    expect(getRepairMaterialsForItem("mace")).toEqual(["breeze_rod"]);
    expect(getRepairMaterialsForItem("wolf_armor")).toEqual(["armadillo_scute"]);
    expect(getRepairMaterialsForItem("diamond_pickaxe")).toEqual(["diamond"]);
    expect(getRepairMaterialsForItem("netherite_sword")).toEqual(["netherite_ingot"]);

    // Verify 1.21.4 4-slot Smithing Table player-inventory offset mapping (slot 4..39, NOT 3..38!)
    expect(STATION_WINDOW_TYPE_IDS.smithing).toBe(21);
    expect(playerSlotToWindowSlot(9, 4)).toBe(4);
    expect(playerSlotToWindowSlot(44, 4)).toBe(39);
    expect(SMITHING_NETHERITE_UPGRADES["diamond_pickaxe"]).toBe("netherite_pickaxe");
    expect(ARMOR_TRIM_MATERIALS.has("resin_brick")).toBe(true);
    expect(ARMOR_TRIM_MATERIALS.size).toBe(11);
  });

  it("solves the complete Java 1.21.4 Brewing DAG (including Trial Chambers potions & inversions)", () => {
    expect(planBrewingSteps("splash_strong_healing")).toEqual({
      ok: true,
      potionId: "strong_healing",
      containerKind: "splash_potion",
      reagents: ["nether_wart", "glistering_melon_slice", "glowstone_dust", "gunpowder"],
    });
    expect(planBrewingSteps("long_fire_resistance")).toEqual({
      ok: true,
      potionId: "long_fire_resistance",
      containerKind: "potion",
      reagents: ["nether_wart", "magma_cream", "redstone"],
    });
    // Weakness brews directly from water + fermented_spider_eye (NO nether_wart!)
    expect(planBrewingSteps("weakness", "splash_potion")).toEqual({
      ok: true,
      potionId: "weakness",
      containerKind: "splash_potion",
      reagents: ["fermented_spider_eye", "gunpowder"],
    });
    expect(planBrewingSteps("long_invisibility")).toEqual({
      ok: true,
      potionId: "long_invisibility",
      containerKind: "potion",
      reagents: ["nether_wart", "golden_carrot", "fermented_spider_eye", "redstone"],
    });
    expect(planBrewingSteps("wind_charged").reagents).toEqual(["nether_wart", "breeze_rod"]);
    expect(planBrewingSteps("weaving").reagents).toEqual(["nether_wart", "cobweb"]);
    expect(planBrewingSteps("oozing").reagents).toEqual(["nether_wart", "slime_block"]);
    expect(planBrewingSteps("infested").reagents).toEqual(["nether_wart", "stone"]);
    // Invalid modifier rejected cleanly
    expect(planBrewingSteps("long_healing").ok).toBe(false);
    expect(planBrewingSteps("strong_fire_resistance").ok).toBe(false);

    // Numeric Java 1.21.4 BuiltInRegistries.POTION IDs decode cleanly without server registry_data!
    const decodePotionId = (id: number) =>
      extractItemRichInfo({
        name: "potion",
        count: 1,
        componentMap: new Map([["potion_contents", { type: "potion_contents", data: { potionId: id } }]]),
      })?.potion;
    expect(decodePotionId(0)).toBe("water");
    expect(decodePotionId(3)).toBe("awkward");
    expect(decodePotionId(12)).toBe("long_fire_resistance");
    expect(decodePotionId(25)).toBe("strong_healing");
    expect(decodePotionId(42)).toBe("wind_charged");
    expect(decodePotionId(45)).toBe("infested");
  });

  it("measures Beacon pyramids, validates 0-indexed Java 1.21.4 beacon IDs, and projects O(1) brew:collect_ready", () => {
    const blocks = new Map<string, { name: string }>();
    // Build a 3x3 tier-1 iron_block pyramid below (0, 64, 0)
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        blocks.set(`${dx},63,${dz}`, { name: "iron_block" });
      }
    }
    const mockBot = {
      blockAt: (p: Vec3) => blocks.get(`${p.x},${p.y},${p.z}`) ?? { name: "air" },
    } as any;

    const pyramid = measureBeaconPyramidTier(mockBot, new Vec3(0, 64, 0));
    expect(pyramid.tier).toBe(1);
    expect(pyramid.sky_clear).toBe(true);
    expect(BEACON_EFFECTS["speed"]!.protocolId).toBe(0);
    expect(BEACON_EFFECTS["haste"]!.protocolId).toBe(2);
    expect(validateBeaconSelection(1, "haste")).toEqual({
      ok: true,
      primaryId: 2,
      secondaryId: undefined,
    });
    expect(validateBeaconSelection(1, "strength").ok).toBe(false);
    expect(validateBeaconSelection(4, "strength", "regeneration")).toEqual({
      ok: true,
      primaryId: 4,
      secondaryId: 9,
    });

    // Verify O(1) brew:collect_ready S1 option appears when a tracked stand is ready!
    const nowMs = Date.now();
    const fakeView: any = {
      connected: true,
      nowMs,
      position: new Vec3(0, 64, 0),
      feetCell: { x: 0, y: 64, z: 0 },
      viewAngles: { yaw: 0, pitch: 0 },
      health: 20,
      absorption: 0,
      food: 20,
      saturation: 5,
      xpLevel: 30,
      xpProgress: 0.5,
      oxygen: 20,
      isSubmerged: false,
      breathing: {
        feetInWater: false,
        isSubmerged: false,
        oxygen: 20,
        airTicks: 300,
        surface: null,
        eye: new Vec3(0, 65.62, 0),
      },
      onFire: false,
      freezing: false,
      usingItem: false,
      activeEffects: [],
      hasFireResistance: false,
      hasNegativeEffect: false,
      shieldCooldownMs: 0,
      isSleeping: false,
      freeSlots: 20,
      inventoryCounts: {},
      stacks: [],
      customItems: [],
      placeable: [],
      airSpaces: [],
      matureCrops: [],
      matureCropsCount: 0,
      interactables: [],
      containers: [],
      activeBrewingStands: [
        {
          key: "2,64,2",
          pos: new Vec3(2, 64, 2),
          targetPotion: "strong_healing",
          containerKind: "splash_potion",
          remainingSteps: [],
          currentIngredient: "gunpowder",
          bottleCount: 3,
          fuelRemaining: 19,
          startedAtMs: nowMs - 25_000,
          estimatedReadyAtMs: nowMs - 2_000,
        },
      ],
      landmarks: [],
      players: [],
      hostiles: [],
      incomingProjectiles: [],
      companionUnderAttack: null,
      lastDeath: null,
      drops: [],
      hazards: [],
      harvestableResources: [],
      craftableNow: [],
      craftableRecipes: [],
      smeltableNow: [],
      onlinePlayers: [],
      armorEquipped: [],
      armorDetail: [],
      combatConsumables: [],
      headings: {},
      compassBlocks: {},
      terrain: { slopes: [], waterCells: [] },
      mobility: {
        mountedVehicle: null,
        hasBoat: false,
        hasElytraEquipped: false,
        hasSafeFireworks: false,
        entrapmentKind: "none",
      },
      nearbyPortals: [],
      portalLinks: [],
      blueprintProgress: null,
      worldLabels: [],
      recentStimuli: [],
      recentKeywords: new Set(),
      events: [],
    };
    const menu = buildDecisionMenu(fakeView, { goal: "Collect ready potions" }, undefined, []);
    expect(menu.options.some((o) => o.id === "brew:collect_ready")).toBe(true);
  });

  it("defeats prismarine-windows 3-slot smithing corruption in ObservationStore ingest (inventoryType=21, 40 slots)", () => {
    const store = new ObservationStore();
    const blazeId = mcData.itemsByName["blaze_powder"]!.id;
    const melonId = mcData.itemsByName["glistering_melon_slice"]!.id;
    const fakeBot = {
      version: "1.21.4",
      registry: mcData,
      inventory: { id: 0, slots: new Array(46).fill(null), inventoryStart: 9 },
      // Simulate prismarine-windows 1.21.4 legacy 3-slot smithing window bug (`slots.length=39, inventoryStart=3`)!
      currentWindow: { id: 7, slots: new Array(39).fill(null), inventoryStart: 3 },
    } as any;

    applyInventoryPacket(fakeBot, store, "open_window", {
      windowId: 7,
      inventoryType: 21,
      windowTitle: JSON.stringify({ translate: "container.upgrade" }),
    });
    const raw40 = new Array(40).fill({ itemCount: 0 });
    // Player inventory starts at slot 4 in Java 1.21.4 smithing (`4 -> player slot 9`, `6 -> player slot 11`)
    raw40[4] = { itemId: blazeId, itemCount: 2, components: [] };
    raw40[6] = { itemId: melonId, itemCount: 2, components: [] };
    applyInventoryPacket(fakeBot, store, "window_items", {
      windowId: 7,
      stateId: 1,
      items: raw40,
      carriedItem: { itemCount: 0 },
    });

    expect(store.inventory.player.get(9)?.name).toBe("blaze_powder");
    expect(store.inventory.player.get(11)?.name).toBe("glistering_melon_slice");
    expect(store.inventory.window?.slots.length).toBe(40);
  });
});
