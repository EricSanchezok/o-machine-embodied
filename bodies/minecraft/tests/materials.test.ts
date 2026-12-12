import { it, expect } from "vitest";
import { estimateMaterials } from "../src/knowledge/materials.js";
import { searchAllRecipes, type RecipeSearchEntry } from "../src/knowledge/recipes.js";
import { createFakeBot } from "./fixtures/world.js";

it("credits existing material once, protects reserves and tracks surplus from shared batches", () => {
  const bot = createFakeBot();
  const inventory = { oak_log: 4, oak_planks: 1 };
  const { results } = searchAllRecipes(bot, [], {
    detail: true,
    inventoryCounts: inventory,
    limit: 100000,
  });
  const bill = estimateMaterials(
    { barrel: 1, oak_slab: 4 },
    inventory,
    { oak_log: 3 },
    results,
    new Map(),
    ["oak_log"],
  );
  expect(bill.steps.at(-1)?.item).toBe("barrel");
  expect(bill.steps.filter((step) => step.item === "oak_slab")).toHaveLength(1);
  expect(bill.missing).toEqual({ oak_log: 1 });
  expect(bill.stations).toEqual(["crafting_table"]);
});
it("accounts for furnace loads and stops expanding circular ingredients", () => {
  const recipes = [
    { item: "a", ingredients: { b: 1 }, result_count: 1 },
    { item: "b", ingredients: { a: 1 }, result_count: 1 },
  ] as RecipeSearchEntry[];
  const bill = estimateMaterials(
    { glass: 10, a: 1 },
    { sand: 1 },
    {},
    recipes,
    new Map([["glass", ["sand"]]]),
  );
  expect(bill.missing).toEqual({ sand: 9, b: 1 });
  expect(bill.coal_equivalent).toBe(2);
});
