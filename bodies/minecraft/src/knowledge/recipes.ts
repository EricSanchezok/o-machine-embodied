/**
 * `knowledge/recipes.ts` — Unbounded, cached recipe search merging vanilla `minecraft-data`
 * recipes (803+ outputs) with caller-supplied server-pushed recipe records and `#tag` expansion.
 *
 * Boundary: pure static game knowledge (`knowledge/registry.ts`). NEVER queries live world
 * blocks (`bot.findBlock`); callers pass `hasNearbyCraftingTable` and optional `itemTags`.
 */

import type { Bot } from "mineflayer";

import { getMinecraftRegistry, type MinecraftRegistry } from "./registry.js";

export interface ServerRecipeRecord {
  id: string;
  resultItem: string;
  resultCount: number;
  ingredients: string[];
  alternatives?: string[][];
  width?: number;
  height?: number;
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
  recipe_id?: string;
  category?: string;
  variant?: number;
  shape?: (string | null)[][];
  unresolved?: boolean;
  alternatives?: string[][];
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

/** Expand `#tag` ingredient entries against server-provided `itemTags` when available. */
function expandTagSlots(
  slots: string[][],
  itemTags?: ReadonlyMap<string, readonly string[]>,
): string[][] {
  if (!itemTags || itemTags.size === 0) return slots;
  return slots.map((choices) => {
    const expanded: string[] = [];
    for (const name of choices) {
      if (name.startsWith("#")) {
        const tagKey = name.slice(1).replace(/^minecraft:/, "");
        const members = itemTags.get(tagKey) ?? itemTags.get(`minecraft:${tagKey}`);
        if (members && members.length > 0) {
          for (const member of members) {
            if (!expanded.includes(member)) expanded.push(member);
          }
          continue;
        }
      }
      if (!expanded.includes(name)) expanded.push(name);
    }
    return expanded;
  });
}

/** Match one unit to each ingredient slot, moving an earlier choice if a later slot needs it. */
function matchIngredients(slots: string[][], inventory: Record<string, number>) {
  const assigned = new Map<string, number[]>();
  function assign(slot: number, seen: Set<string>): boolean {
    for (const name of slots[slot]!) {
      if (seen.has(name) || !inventory[name]) continue;
      seen.add(name);
      const taken = assigned.get(name) ?? [];
      if (taken.length < inventory[name]!) {
        taken.push(slot);
        assigned.set(name, taken);
        return true;
      }
      for (const [i, previous] of taken.entries()) {
        if (!assign(previous, seen)) continue;
        taken[i] = slot;
        return true;
      }
    }
    return false;
  }
  const ingredients: Record<string, number> = {};
  const missing: Record<string, number> = {};
  for (const [index, choices] of slots.entries()) {
    if (!choices.length || assign(index, new Set())) continue;
    const name = choices.join(" | ");
    missing[name] = (missing[name] ?? 0) + 1;
    ingredients[name] = missing[name]!;
  }
  for (const [name, assignedSlots] of assigned) {
    ingredients[name] = (ingredients[name] ?? 0) + assignedSlots.length;
  }
  return { ingredients, missing };
}

interface RecipeSearchCacheEntry {
  key: string;
  value: { results: RecipeSearchEntry[]; totalMatched: number; truncated: boolean };
}

const RECIPE_CACHE_MAX = 16;
const recipeSearchCache: RecipeSearchCacheEntry[] = [];

function fingerprintCounts(counts: Record<string, number>): string {
  const keys = Object.keys(counts).sort();
  return keys.map((k) => `${k}=${counts[k]}`).join(",");
}

/**
 * Searches across ALL vanilla `minecraft-data` recipes (803+ outputs) plus any server-pushed
 * custom/datapack/plugin recipe records with zero artificial whitelist and bounded memoization.
 */
export function searchAllRecipes(
  bot: Bot,
  serverRecipes: readonly ServerRecipeRecord[],
  options: {
    query?: string;
    craftableOnly?: boolean;
    limit?: number;
    detail?: boolean;
    inventoryCounts?: Record<string, number>;
    hasNearbyCraftingTable?: boolean;
    serverRecipesVersion?: number;
    itemTags?: ReadonlyMap<string, readonly string[]>;
  } = {},
): { results: RecipeSearchEntry[]; totalMatched: number; truncated: boolean } {
  const registry = getMinecraftRegistry(bot);
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";
  const craftableOnly = Boolean(options.craftableOnly);
  const limit = Math.max(1, options.limit ?? 40);

  const inventoryCounts: Record<string, number> = options.inventoryCounts
    ? { ...options.inventoryCounts }
    : {};
  if (!options.inventoryCounts) {
    for (const item of bot.inventory.items()) {
      inventoryCounts[item.name] = (inventoryCounts[item.name] ?? 0) + item.count;
    }
  }

  const canUseCraftingTable = Boolean(
    options.hasNearbyCraftingTable || (inventoryCounts["crafting_table"] ?? 0) > 0,
  );

  const cacheKey = [
    bot?.version || "1.21.4",
    normalizedQuery,
    craftableOnly ? "1" : "0",
    options.detail ? "1" : "0",
    limit,
    canUseCraftingTable ? "1" : "0",
    options.serverRecipesVersion ?? serverRecipes.length,
    options.itemTags?.size ?? 0,
    fingerprintCounts(inventoryCounts),
  ].join("|");

  const cachedIdx = recipeSearchCache.findIndex((entry) => entry.key === cacheKey);
  if (cachedIdx >= 0) {
    const [hit] = recipeSearchCache.splice(cachedIdx, 1);
    recipeSearchCache.push(hit!);
    return hit!.value;
  }

  const matchedRecipes: RecipeSearchEntry[] = [];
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

    let representative: RecipeSearchEntry | undefined;
    for (const [index, recipe] of recipeVariants.entries()) {
      const ingredients = summarizeRecipeIngredients(recipe, registry);
      const missing: Record<string, number> = {};
      for (const [name, required] of Object.entries(ingredients)) {
        const shortage = required - (inventoryCounts[name] ?? 0);
        if (shortage > 0) missing[name] = shortage;
      }
      const needsTable = recipeRequiresCraftingTable(recipe);
      const craftable =
        Object.keys(ingredients).length > 0 &&
        !Object.keys(missing).length &&
        (!needsTable || canUseCraftingTable);
      if (craftableOnly && !craftable) continue;
      const entry: RecipeSearchEntry = {
        item: itemName,
        result_count: Number((recipe.result as { count?: number })?.count ?? 1),
        needs_table: needsTable,
        craftable_now: craftable,
        have_count: inventoryCounts[itemName] ?? 0,
        ingredients,
        missing,
        source: "vanilla",
      };
      if (options.detail) {
        entry.variant = index;
        if (Array.isArray(recipe.inShape)) {
          entry.shape = recipe.inShape.map((row: (number | null)[]) =>
            row.map((id) => (id == null ? null : (itemsById[id]?.name ?? "unknown_item_" + id))),
          );
        }
        matchedRecipes.push(entry);
      } else {
        if (!representative || craftable) representative = entry;
        if (craftable) break;
      }
    }
    if (representative) matchedRecipes.push(representative);
  }

  for (const serverRecipe of serverRecipes) {
    if (
      normalizedQuery &&
      !serverRecipe.resultItem.toLowerCase().includes(normalizedQuery) &&
      !serverRecipe.id.toLowerCase().includes(normalizedQuery)
    ) {
      continue;
    }
    const rawSlots = serverRecipe.alternatives ?? serverRecipe.ingredients.map((name) => [name]);
    const slots = expandTagSlots(rawSlots, options.itemTags);
    const { ingredients, missing } = matchIngredients(slots, inventoryCounts);
    const crafting = serverRecipe.category.startsWith("crafting");
    const needsTable =
      crafting &&
      ((serverRecipe.width ?? 0) > 2 ||
        (serverRecipe.height ?? 0) > 2 ||
        slots.filter((slot) => slot.length).length > 4);
    const unresolved =
      !crafting ||
      !slots.some((slot) => slot.length) ||
      slots.some((slot) =>
        slot.some((name) => name.startsWith("#") || name.startsWith("unknown_item_")),
      );
    const allIngredientsPresent =
      !unresolved && !Object.keys(missing).length && (!needsTable || canUseCraftingTable);
    if (craftableOnly && !allIngredientsPresent) continue;
    matchedRecipes.push({
      item: serverRecipe.resultItem,
      result_count: serverRecipe.resultCount,
      category: serverRecipe.category,
      needs_table: needsTable,
      ...(unresolved ? { unresolved: true } : {}),
      craftable_now: allIngredientsPresent,
      have_count: inventoryCounts[serverRecipe.resultItem] ?? 0,
      ingredients,
      missing,
      source: "server",
      recipe_id: serverRecipe.id,
      alternatives: slots,
    });
  }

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

  const result = {
    results: matchedRecipes.slice(0, limit),
    totalMatched: matchedRecipes.length,
    truncated: matchedRecipes.length > limit,
  };
  recipeSearchCache.push({ key: cacheKey, value: result });
  if (recipeSearchCache.length > RECIPE_CACHE_MAX) {
    recipeSearchCache.shift();
  }
  return result;
}
