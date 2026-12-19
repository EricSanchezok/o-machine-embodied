import type { Bot } from "mineflayer";
import { describe, expect, it, vi } from "vitest";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";

import {
  ANIMAL_HUSBANDRY_TABLE,
  CROP_SPECS,
  getAnimalHusbandrySpec,
  getCropSpec,
  isCropStateMature,
  PROTECTED_CROP_STEM_BLOCKS,
  VILLAGER_BIOME_TYPE_NAMES,
  VILLAGER_PROFESSION_NAMES,
} from "../src/knowledge/agriculture.js";
import {
  decodeAnimalMetadata,
  decodeFishingBobberMetadata,
  decodeVillagerMetadata,
} from "../src/observation/decode/entities.js";
import { extractItemRichInfo } from "../src/observation/decode/items.js";
import { harvestBeehiveSafely, hasSafeCampfireUnderBeehive } from "../src/action/skills/life/farm_utilities.js";
import { isSoilHydrated } from "../src/action/skills/life/farming.js";
import { isOpenWaterTreasureSpot } from "../src/action/skills/life/fishing.js";
import { buildDecisionMenu, type ProjectedWorldView } from "../src/projection/cerebellum_menu.js";

const registry = minecraftData("1.21.4");

function makeBlockGridBot(blocks: Map<string, { name: string; props?: Record<string, unknown> }>) {
  return {
    blockAt(pos: Vec3) {
      const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      const hit = blocks.get(key);
      if (!hit) return { name: "air", boundingBox: "empty", getProperties: () => ({}) };
      return {
        name: hit.name,
        boundingBox: hit.name === "air" || hit.name === "water" ? "empty" : "block",
        getProperties: () => hit.props ?? {},
      };
    },
  } as never;
}

describe("Substrate D1 — Java 1.21.4 Agriculture, Husbandry, Beekeeping & Fishing", () => {
  it("covers all 4 crop harvest families with exact 1.21.4 maturity and stem/anchor rules", () => {
    expect(Object.keys(CROP_SPECS).length).toBeGreaterThanOrEqual(20);
    expect(isCropStateMature("wheat", { age: 7 }, registry)).toBe(true);
    expect(isCropStateMature("wheat", { age: 6 }, registry)).toBe(false);
    expect(isCropStateMature("nether_wart", { age: 3 }, registry)).toBe(true);
    expect(isCropStateMature("pitcher_crop", { age: 4, half: "lower" }, registry)).toBe(true);
    expect(isCropStateMature("pitcher_crop", { age: 4, half: "upper" }, registry)).toBe(false);
    expect(isCropStateMature("sweet_berry_bush", { age: 2 }, registry)).toBe(true);
    expect(isCropStateMature("sweet_berry_bush", { age: 1 }, registry)).toBe(false);
    expect(isCropStateMature("cave_vines", { berries: true }, registry)).toBe(true);
    expect(isCropStateMature("cave_vines", { berries: false }, registry)).toBe(false);
    expect(isCropStateMature("cocoa", { age: 2, facing: "north" }, registry)).toBe(true);
    expect(getCropSpec("sugar_cane")?.preserveAnchor).toBe("bottom");
    expect(getCropSpec("weeping_vines")?.preserveAnchor).toBe("top");
    expect(getCropSpec("melon")?.family).toBe("stem_gourd");
    expect(PROTECTED_CROP_STEM_BLOCKS.has("attached_melon_stem")).toBe(true);
    expect(PROTECTED_CROP_STEM_BLOCKS.has("attached_pumpkin_stem")).toBe(true);
  });

  it("covers all 28 Java 1.21.4 husbandry/taming species including cat sneak-slow and armadillo brush", () => {
    expect(Object.keys(ANIMAL_HUSBANDRY_TABLE).length).toBeGreaterThanOrEqual(28);
    expect(getAnimalHusbandrySpec("cat")?.approachMode).toBe("sneak_slow");
    expect(getAnimalHusbandrySpec("ocelot")?.approachMode).toBe("sneak_slow");
    expect(getAnimalHusbandrySpec("wolf")?.tameMethod).toBe("feed_until_owner");
    expect(getAnimalHusbandrySpec("horse")?.tameMethod).toBe("ride_until_tamed");
    expect(getAnimalHusbandrySpec("armadillo")?.renewable).toContain("brush");
    expect(getAnimalHusbandrySpec("mooshroom")?.renewable).toContain("stew");
    expect(getAnimalHusbandrySpec("sheep")?.renewable).toContain("shear");
  });

  it("decodes Java 1.21.4 animal, all 15 villager professions + wandering trader, fishing bobber, and item repair_cost", () => {
    const wolfKeys = registry.entitiesByName.wolf.metadataKeys;
    const wolfMeta: unknown[] = [];
    wolfMeta[wolfKeys.indexOf("baby")] = false;
    wolfMeta[wolfKeys.indexOf("flags")] = 0x05; // tamed (0x04) + sitting (0x01)
    wolfMeta[wolfKeys.indexOf("owneruuid")] = "11111111-2222-3333-4444-555555555555";
    const decodedWolf = decodeAnimalMetadata({ name: "wolf", metadata: wolfMeta }, registry);
    expect(decodedWolf).toMatchObject({
      is_baby: false,
      tamed: true,
      sitting: true,
      owner_uuid: "11111111-2222-3333-4444-555555555555",
    });

    const villagerKeys = registry.entitiesByName.villager.metadataKeys;
    expect(VILLAGER_PROFESSION_NAMES).toHaveLength(15);
    expect(VILLAGER_BIOME_TYPE_NAMES).toHaveLength(7);
    for (let profId = 0; profId < VILLAGER_PROFESSION_NAMES.length; profId++) {
      const vMeta: unknown[] = [];
      vMeta[villagerKeys.indexOf("baby")] = false;
      vMeta[villagerKeys.indexOf("villager_data")] = {
        villagerType: profId % 7,
        villagerProfession: profId,
        level: (profId % 5) + 1,
      };
      const dv = decodeVillagerMetadata({ name: "villager", metadata: vMeta }, registry);
      expect(dv?.profession_name).toBe(VILLAGER_PROFESSION_NAMES[profId]);
      expect(dv?.is_wandering_trader).toBe(false);
    }
    const wt = decodeVillagerMetadata({ name: "wandering_trader", metadata: [] }, registry);
    expect(wt?.is_wandering_trader).toBe(true);
    expect(wt?.profession_name).toBe("wandering_trader");

    const bobberKeys = registry.entitiesByName.fishing_bobber.metadataKeys;
    const bMeta: unknown[] = [];
    bMeta[bobberKeys.indexOf("biting")] = true;
    bMeta[bobberKeys.indexOf("hooked_entity")] = 43;
    expect(decodeFishingBobberMetadata({ name: "fishing_bobber", metadata: bMeta }, registry)).toEqual({
      biting: true,
      hooked_entity_id: 42,
    });

    const rich = extractItemRichInfo(
      {
        name: "diamond_pickaxe",
        count: 1,
        componentMap: new Map([["repair_cost", { type: "repair_cost", data: 7 }]]),
      },
      registry,
    );
    expect(rich?.repair_cost).toBe(7);
  });

  it("skips an unsmoked hive without installing a carried campfire", async () => {
    const grid = makeBlockGridBot(new Map([
      ["1,67,1", { name: "bee_nest", props: { honey_level: 5 } }],
      ["1,64,1", { name: "stone" }],
    ]));
    const items = ["campfire", "shears"].map((name, i) => ({
      name, type: registry.itemsByName[name]!.id, slot: i + 9, count: 1,
    }));
    const bot = Object.assign(grid, {
      registry, entity: { position: new Vec3(1, 65, 2) },
      inventory: { items: () => items, slots: Array(9).fill(null).concat(items) },
      placeBlock: vi.fn(), equip: vi.fn(), activateBlock: vi.fn(),
    }) as Bot;
    const result = await harvestBeehiveSafely(bot, {
      target: "shears", pos: new Vec3(1, 67, 1), isCancelled: () => false,
    });
    expect(result.ok).toBe(false);
    expect(result.data).toMatchObject({ placed_campfires: 0, harvested: 0 });
    expect(bot.placeBlock).not.toHaveBeenCalled();
    expect(bot.equip).not.toHaveBeenCalled();
    expect(bot.activateBlock).not.toHaveBeenCalled();
  });

  it("enforces lit unobstructed campfire smoke check under beehives", () => {
    const hivePos = new Vec3(10, 70, 10);
    // 1. Lit campfire 2 blocks below with carpet in between -> SAFE
    const safeGrid = new Map([
      ["10,69,10", { name: "white_carpet" }],
      ["10,68,10", { name: "campfire", props: { lit: true } }],
    ]);
    expect(hasSafeCampfireUnderBeehive(makeBlockGridBot(safeGrid), hivePos).safe).toBe(true);

    // 2. Unlit campfire -> UNSAFE
    const unlitGrid = new Map([["10,68,10", { name: "campfire", props: { lit: false } }]]);
    expect(hasSafeCampfireUnderBeehive(makeBlockGridBot(unlitGrid), hivePos).safe).toBe(false);

    // 3. Solid stone blocking smoke -> UNSAFE
    const blockedGrid = new Map([
      ["10,69,10", { name: "stone" }],
      ["10,68,10", { name: "campfire", props: { lit: true } }],
    ]);
    const blocked = hasSafeCampfireUnderBeehive(makeBlockGridBot(blockedGrid), hivePos);
    expect(blocked.safe).toBe(false);
    expect(blocked.obstructedBy).toBe("stone");
  });

  it("verifies 4-block Chebyshev soil hydration and 5x4x5 open-water treasure fishing rules", () => {
    const hydratedGrid = new Map([["14,64,14", { name: "water" }]]);
    expect(isSoilHydrated(makeBlockGridBot(hydratedGrid), new Vec3(10, 64, 10))).toBe(true);
    expect(isSoilHydrated(makeBlockGridBot(hydratedGrid), new Vec3(9, 64, 10))).toBe(false);

    const openWater = new Map<string, { name: string }>();
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        openWater.set(`${dx},63,${dz}`, { name: "water" });
        openWater.set(`${dx},62,${dz}`, { name: "water" });
      }
    }
    expect(isOpenWaterTreasureSpot(makeBlockGridBot(openWater), new Vec3(0, 63, 0))).toBe(true);
    openWater.set("2,64,2", { name: "oak_planks" });
    expect(isOpenWaterTreasureSpot(makeBlockGridBot(openWater), new Vec3(0, 63, 0))).toBe(false);
  });

  it("emits ONE O(1) farm:harvest_mature S1 option instead of N per-crop Cartesian spam", () => {
    const matureCrops = [];
    for (let x = 0; x < 8; x++) {
      for (let z = 0; z < 8; z++) {
        matureCrops.push({ pos: new Vec3(x, 64, z), ref: `b:${x},64,${z}`, name: "wheat" });
      }
    }
    const view = {
      connected: true,
      nowMs: 100_000,
      position: new Vec3(4, 64, 4),
      feetCell: { x: 4, y: 64, z: 4 },
      viewAngles: { yaw: 0, pitch: 0 },
      controls: { walk: false, sprint: false, sneak: false, jumping: false, grounded: true },
      events: [],
      recentStimuli: [],
      recentKeywords: new Set<string>(),
      headings: { N: "clear", NE: "clear", E: "clear", SE: "clear", S: "clear", SW: "clear", W: "clear", NW: "clear" },
      terrain: { N: [], NE: [], E: [], SE: [], S: [], SW: [], W: [], NW: [] },
      worldLabels: [],
      portalLinks: [],
      health: 20,
      food: 20,
      oxygen: 20,
      isSubmerged: false,
      breathing: {
        surface: false,
        airTicks: 300,
        oxygen: 20,
        isSubmerged: false,
        feetInWater: false,
        eye: new Vec3(4, 65.62, 4),
      },
      onFire: false,
      freezing: false,
      hasNegativeEffect: false,
      hasFireResistance: false,
      absorption: 0,
      activeEffects: [],
      freeSlots: 20,
      heldItem: null,
      offhandItem: null,
      inventoryCounts: { wheat_seeds: 12 },
      placeable: [],
      airSpaces: [],
      matureCrops,
      harvestableResources: [],
      craftableRecipes: [],
      smeltableNow: [],
      nearbyCraftingTable: false,
      hasFurnaceAndFuel: false,
      interactables: [],
      containers: [],
      landmarks: [],
      players: [],
      hostiles: [],
      incomingProjectiles: [],
      drops: [],
      hazards: [],
      portals: [],
      mobility: {
        mounted: null,
        elytra: { equipped: false, carried: false, durability_remaining: 0, safe_fireworks: 0 },
        has_boat: false,
        has_pearl: false,
        in_water: false,
        in_lava: false,
        is_trapped: false,
      },
      isNightOrDusk: false,
      lastDeath: null,
      companionUnderAttack: null,
      blueprintProgress: null,
      bestSafeFood: null,
      window: null,
    } as unknown as ProjectedWorldView;

    const menu = buildDecisionMenu(view, undefined, undefined, []);
    const ids = menu.options.map((o) => o.id);
    expect(ids).toContain("farm:harvest_mature");
    expect(ids.filter((id) => id.startsWith("mine:wheat:"))).toHaveLength(0);
  });
});
