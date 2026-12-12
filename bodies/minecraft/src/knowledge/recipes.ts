/**
 * `knowledge/recipes.ts` — Unbounded recipe search merging vanilla `minecraft-data` recipes
 * (803+ outputs) with caller-supplied server-pushed recipe records.
 *
 * Boundary: static game knowledge only (`knowledge/registry.ts`). Receives observed server
 * recipes as a plain data array so `knowledge/` never imports `observation/`.
 */

import type { Bot } from "mineflayer";

import { getMinecraftRegistry, type MinecraftRegistry } from "./registry.js";

export interface ServerRecipeRecord {
  id: string;
  resultItem: string;
  resultCount: number;
  ingredients: string[];
  category: string;
}

export interface RecipeSearchEntry {
  item: string;
  result_count: number;
  needs_table: boolean;
  craftable_now: boolean;
  have_count: number;
  ingredients: Record<string, number>;
  missing: Record<string, number>;
  source: "vanilla" | "server";
}

function summarizeRecipeIngredients(
  recipeRecord: Record<string, unknown>,
  registry: MinecraftRegistry,
): Record<string, number> {
  const counts: Record<string, number> = {};
  const itemsById = registry.items as Record<number, { name?: string }>;
  const incrementItemId = (raw: unknown) => {
    let itemId: number | null = null;
    if (typeof raw === "number" && raw >= 0) itemId = raw;
    else if (Array.isArray(raw) && typeof raw[0] === "number") itemId = raw[0];
    else if (raw && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "number") {
      itemId = (raw as { id: number }).id;
    }
    if (itemId === null) return;
    const itemName = itemsById[itemId]?.name;
    if (itemName) counts[itemName] = (counts[itemName] ?? 0) + 1;
  };

  if (Array.isArray(recipeRecord["inShape"])) {
    for (const row of recipeRecord["inShape"] as unknown[]) {
      if (Array.isArray(row)) {
        for (const cell of row) incrementItemId(cell);
      }
    }
  } else if (Array.isArray(recipeRecord["ingredients"])) {
    for (const ingredient of recipeRecord["ingredients"] as unknown[]) {
      incrementItemId(ingredient);
    }
  }
  return counts;
}

function recipeRequiresCraftingTable(recipeRecord: Record<string, unknown>): boolean {
  if (Array.isArray(recipeRecord["inShape"])) {
    const rows = recipeRecord["inShape"] as unknown[];
    if (rows.length > 2) return true;
    for (const row of rows) {
      if (Array.isArray(row) && row.length > 2) return true;
    }
    return false;
  }
  if (Array.isArray(recipeRecord["ingredients"])) {
    return (recipeRecord["ingredients"] as unknown[]).length > 4;
  }
  return false;
}

/**
 * Searches across ALL vanilla `minecraft-data` recipes (803+ outputs) plus any server-pushed
 * custom/datapack/plugin recipe records with zero artificial whitelist.
 */
export function searchAllRecipes(
  bot: Bot,
  serverRecipes: readonly ServerRecipeRecord[],
  options: { query?: string; craftableOnly?: boolean; limit?: number } = {},
): { results: RecipeSearchEntry[]; totalMatched: number; truncated: boolean } {
  const registry = getMinecraftRegistry(bot);
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";
  const craftableOnly = Boolean(options.craftableOnly);
  const limit = Math.max(1, Math.min(150, options.limit ?? 40));

  const inventoryCounts: Record<string, number> = {};
  for (const item of bot.inventory.items()) {
    inventoryCounts[item.name] = (inventoryCounts[item.name] ?? 0) + item.count;
  }

  const nearbyCraftingTable = bot.findBlock({
    matching: (block) => block.name === "crafting_table",
    maxDistance: 24,
  });
  const canUseCraftingTable = Boolean(
    nearbyCraftingTable || (inventoryCounts["crafting_table"] ?? 0) > 0,
  );
  const craftingTableMarker =
    nearbyCraftingTable ??
    ({ name: "crafting_table" } as unknown as NonNullable<ReturnType<Bot["blockAt"]>>);

  const matchedRecipes: RecipeSearchEntry[] = [];
  const seenItemNames = new Set<string>();
  const itemsById = registry.items as Record<number, { id: number; name: string } | undefined>;
  const rawRecipes = registry.recipes as unknown as Record<
    string,
    Array<Record<string, unknown>> | undefined
  >;

  for (const [idString, recipeVariants] of Object.entries(rawRecipes)) {
    if (!recipeVariants || recipeVariants.length === 0) continue;
    const itemId = Number(idString);
    const itemDefinition = itemsById[itemId];
    if (!itemDefinition?.name) continue;
    const itemName = itemDefinition.name;
    if (normalizedQuery && !itemName.toLowerCase().includes(normalizedQuery)) continue;

    let inventoryRecipes: unknown[] = [];
    let tableRecipes: unknown[] = [];
    try {
      inventoryRecipes = bot.recipesFor(itemId, null, 1, null);
      if (inventoryRecipes.length === 0 && canUseCraftingTable) {
        tableRecipes = bot.recipesFor(itemId, null, 1, craftingTableMarker);
      }
    } catch {
      // Minimal mock bots without full prismarine-recipe loader.
    }

    const craftableNow = inventoryRecipes.length > 0 || tableRecipes.length > 0;
    if (craftableOnly && !craftableNow) continue;

    const representativeRecipe = recipeVariants[0]!;
    const ingredients = summarizeRecipeIngredients(representativeRecipe, registry);
    const missing: Record<string, number> = {};
    if (!craftableNow) {
      for (const [ingredientName, requiredCount] of Object.entries(ingredients)) {
        const availableCount = inventoryCounts[ingredientName] ?? 0;
        if (availableCount < requiredCount) {
          missing[ingredientName] = requiredCount - availableCount;
        }
      }
    }
    const resultCount =
      representativeRecipe["result"] &&
      typeof (representativeRecipe["result"] as { count?: unknown }).count === "number"
        ? Number((representativeRecipe["result"] as { count: number }).count)
        : 1;

    seenItemNames.add(itemName);
    matchedRecipes.push({
      item: itemName,
      result_count: resultCount,
      needs_table:
        inventoryRecipes.length > 0 ? false : recipeRequiresCraftingTable(representativeRecipe),
      craftable_now: craftableNow,
      have_count: inventoryCounts[itemName] ?? 0,
      ingredients,
      missing,
      source: "vanilla",
    });
  }

  // Merge live server-pushed custom/datapack/plugin recipes not already in vanilla catalog.
  for (const serverRecipe of serverRecipes) {
    if (seenItemNames.has(serverRecipe.resultItem)) continue;
    if (
      normalizedQuery &&
      !serverRecipe.resultItem.toLowerCase().includes(normalizedQuery) &&
      !serverRecipe.id.toLowerCase().includes(normalizedQuery)
    ) {
      continue;
    }
    const ingredients: Record<string, number> = {};
    const missing: Record<string, number> = {};
    for (const ingredientName of serverRecipe.ingredients) {
      ingredients[ingredientName] = (ingredients[ingredientName] ?? 0) + 1;
    }
    let allIngredientsPresent = serverRecipe.ingredients.length > 0;
    for (const [ingredientName, requiredCount] of Object.entries(ingredients)) {
      const availableCount = inventoryCounts[ingredientName] ?? 0;
      if (availableCount < requiredCount) {
        allIngredientsPresent = false;
        missing[ingredientName] = requiredCount - availableCount;
      }
    }
    if (craftableOnly && !allIngredientsPresent) continue;
    seenItemNames.add(serverRecipe.resultItem);
    matchedRecipes.push({
      item: serverRecipe.resultItem,
      result_count: serverRecipe.resultCount,
      needs_table: true,
      craftable_now: allIngredientsPresent,
      have_count: inventoryCounts[serverRecipe.resultItem] ?? 0,
      ingredients,
      missing,
      source: "server",
    });
  }

  // Rank craftable items first, then exact/prefix matches, then alphabetical.
  matchedRecipes.sort((entryA, entryB) => {
    if (entryA.craftable_now !== entryB.craftable_now) return entryA.craftable_now ? -1 : 1;
    if (normalizedQuery) {
      const aExact = entryA.item === normalizedQuery ? 1 : 0;
      const bExact = entryB.item === normalizedQuery ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      const aPrefix = entryA.item.startsWith(normalizedQuery) ? 1 : 0;
      const bPrefix = entryB.item.startsWith(normalizedQuery) ? 1 : 0;
      if (aPrefix !== bPrefix) return bPrefix - aPrefix;
    }
    return entryA.item.localeCompare(entryB.item);
  });

  return {
    results: matchedRecipes.slice(0, limit),
    totalMatched: matchedRecipes.length,
    truncated: matchedRecipes.length > limit,
  };
}
