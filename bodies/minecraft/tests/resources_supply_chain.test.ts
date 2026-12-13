import { describe, expect, it } from "vitest";
import minecraftData from "minecraft-data";

import { getReverseSmeltingMap } from "../src/knowledge/items.js";
import { estimateMaterials } from "../src/knowledge/materials.js";
import { searchAllRecipes } from "../src/knowledge/recipes.js";
import {
  COMPRESSIBLE_STORAGE_RECIPES,
  resolveMobTargetsForItemOrEntity,
  resolveResourceRoutes,
} from "../src/knowledge/resources.js";
import { inspectAnimalProtectionMeta } from "../src/observation/decode/entities.js";

const mcData = minecraftData("1.21.4");
const fakeBot = { version: "1.21.4", registry: mcData, inventory: { items: () => [] } } as never;

describe("Substrate C1 generalized resource graph & warehouse-aware supply chain", () => {
  it("resolves multi-modal routes across ore veins, trees, fluids, special blocks, and mob drops", () => {
    const obsidian = resolveResourceRoutes("obsidian");
    expect(obsidian[0]?.kind).toBe("mine_special");
    expect(obsidian[0]?.special?.requiredPickaxeTier).toBe("diamond");
    expect(obsidian[0]?.special?.hazard).toBe("lava_underneath");

    const lava = resolveResourceRoutes("lava_bucket");
    expect(lava[0]).toMatchObject({ kind: "scoop_fluid", sourceName: "lava", requiredItem: "bucket" });

    const milk = resolveResourceRoutes("milk_bucket");
    expect(milk[0]).toMatchObject({ kind: "entity_extract", sourceName: "cow", requiredItem: "bucket" });

    const bone = resolveResourceRoutes("bone");
    expect(bone.some((r) => r.kind === "hunt_mob" && r.sourceName === "skeleton")).toBe(true);

    const wool = resolveResourceRoutes("white_wool");
    expect(wool[0]).toMatchObject({ kind: "entity_extract", sourceName: "sheep", requiredItem: "shears" });

    const moddedOre = resolveResourceRoutes("mithril_ore");
    expect(moddedOre[0]?.kind).toBe("mine_vein");
    expect(moddedOre[0]?.sourceName).toBe("mithril_ore");
  });

  it("deducts known warehouse stock before expanding shortages and injects tool prerequisites", () => {
    const smelting = getReverseSmeltingMap(fakeBot, []);
    const { results: allRecipes } = searchAllRecipes(fakeBot, [], {
      detail: true,
      limit: Number.MAX_SAFE_INTEGER,
      hasNearbyCraftingTable: true,
    });

    // Enchanting table needs 4 obsidian + 2 diamond + 1 book (3 paper + 1 leather).
    const plan = estimateMaterials(
      { enchanting_table: 1 },
      { sugar_cane: 3 },
      {},
      allRecipes,
      smelting,
      [],
      {
        warehouseStock: { diamond: 2 },
        carriedTools: {
          bestPickaxeTier: "iron",
          hasSilkTouch: false,
          hasFortune: false,
          hasShears: false,
          hasBucket: true,
          hasGlassBottle: false,
        },
        currentDimension: "overworld",
      },
    );

    // Diamonds come from warehouse; zero raw diamond shortage!
    expect(plan.warehouse_withdrawals.diamond).toBe(2);
    expect(plan.missing.diamond).toBeUndefined();
    expect(plan.missing.obsidian).toBe(4);
    expect(plan.missing.leather).toBe(1);

    // Must flag diamond_pickaxe prerequisite for obsidian!
    expect(plan.tool_prerequisites.some((p) => p.tool === "diamond_pickaxe")).toBe(true);

    // Acquisition plan includes cow hunt for leather & special mine for obsidian!
    const leatherPlan = plan.acquisition_plan.find((e) => e.item === "leather");
    expect(leatherPlan?.routes.some((r) => r.kind === "hunt_mob" && r.sourceName === "cow")).toBe(true);
  });

  it("routes ore smelting to blast_furnace, food to smoker, and flags dimension mismatches", () => {
    const smelting = getReverseSmeltingMap(fakeBot, []);
    const { results: allRecipes } = searchAllRecipes(fakeBot, [], {
      detail: true,
      limit: Number.MAX_SAFE_INTEGER,
      hasNearbyCraftingTable: true,
    });

    const plan = estimateMaterials(
      { iron_ingot: 4, cooked_beef: 2, blaze_rod: 2 },
      { raw_iron: 4, beef: 2 },
      {},
      allRecipes,
      smelting,
      [],
      { currentDimension: "overworld" },
    );

    expect(plan.stations).toContain("blast_furnace");
    expect(plan.stations).toContain("smoker");
    const blazeEntry = plan.acquisition_plan.find((e) => e.item === "blaze_rod");
    expect(blazeEntry?.dimension_mismatch).toContain("the_nether");
  });

  it("maps drop item names to mobs with renewable extraction hints and protects named/baby/tamed animals", () => {
    expect(resolveMobTargetsForItemOrEntity("bone")).toMatchObject({
      entityNames: ["skeleton", "stray", "bogged"],
      isDropQuery: true,
    });
    expect(resolveMobTargetsForItemOrEntity("white_wool")).toMatchObject({
      entityNames: ["sheep"],
      extractItem: "shears",
      isDropQuery: true,
    });

    const namedBabyCow = {
      name: "cow",
      metadata: [0, 300, JSON.stringify({ text: "Eric's Pet" }), true, false, false, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, true],
    };
    const protection = inspectAnimalProtectionMeta(namedBabyCow);
    expect(protection.hasCustomName).toBe(true);
    expect(protection.customName).toBe("Eric's Pet");
    expect(protection.isBaby).toBe(true);

    const tamedWolf = { name: "wolf", metadata: Array(18).fill(0).map((_, i) => (i === 17 ? 0x04 : 0)) };
    expect(inspectAnimalProtectionMeta(tamedWolf).isTamed).toBe(true);

    // Regression: Paper LevelledMobs compound NBT customName with `translate: "entity.minecraft.cow"`
    // and fancy Unicode HP glyphs (`༻ 10ꓧꓑ`) must NOT be mistaken for a player anvil pet nametag!
    const levelledWildCow = {
      name: "cow",
      metadata: [
        0,
        300,
        {
          type: "compound",
          value: {
            extra: {
              type: "list",
              value: {
                type: "compound",
                value: [
                  { translate: { type: "string", value: "entity.minecraft.cow" } },
                  { text: { type: "string", value: " ༻ 10ꓧꓑ " } },
                ],
              },
            },
          },
        },
      ],
    };
    expect(inspectAnimalProtectionMeta(levelledWildCow).hasCustomName).toBe(false);

    // Regression: 2-hop wood variant selection (`oak_log -> oak_planks -> piston`) must choose
    // `oak_planks` rather than alphabetically-first `acacia_planks` when carrying `oak_log`!
    const smelting = getReverseSmeltingMap(fakeBot, []);
    const { results: allRecipes } = searchAllRecipes(fakeBot, [], {
      detail: true,
      limit: Number.MAX_SAFE_INTEGER,
      hasNearbyCraftingTable: true,
    });
    const pistonPlan = estimateMaterials(
      { piston: 2 },
      { oak_log: 2, cobblestone: 8, iron_ingot: 2, redstone: 2 },
      {},
      allRecipes,
      smelting,
    );
    expect(Object.keys(pistonPlan.missing)).toEqual([]);
    expect(pistonPlan.steps.some((s) => s.item === "oak_planks")).toBe(true);

    expect(COMPRESSIBLE_STORAGE_RECIPES.some((p) => p.input === "raw_iron" && p.block === "raw_iron_block")).toBe(
      true,
    );
  });
});
