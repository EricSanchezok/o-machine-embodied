/**
 * Transitional Stage-2 remainder of `perception/catalog.ts`.
 *
 * Holds ONLY S1 salience heuristics (`scanSalientCraftables`, `scanDynamicSmeltables`), which
 * move to `projection/salience.ts` in Stage 3 (after which this file is deleted).
 */

import type { Bot } from "mineflayer";

import { isFurnaceBlock } from "../knowledge/blocks.js";
import {
  getSmeltOutput,
  pickBestFuelInInventory,
  RAW_MEAT_TO_COOKED,
} from "../knowledge/items.js";
import { type RecipeSearchEntry, searchAllRecipes } from "../knowledge/recipes.js";
import type { DynamicRecipeRegistry } from "../observation/record/server_recipes.js";

/**
 * Dynamically scans ALL currently craftable recipes (zero whitelist!) and selects the top
 * salient candidates for System-1 Jev's compact per-tick menu.
 */
export function scanSalientCraftables(
  bot: Bot,
  serverRecipes: DynamicRecipeRegistry | null,
  recentKeywords: readonly string[],
  limit = 4,
): Array<{ item: string; needsTable: boolean; haveCount: number }> {
  const { results } = searchAllRecipes(bot, serverRecipes ? serverRecipes.list() : [], {
    craftableOnly: true,
    limit: 150,
  });
  if (results.length === 0) return [];

  const hasNearbyCraftingTable = Boolean(
    bot.findBlock({ matching: (block) => block.name === "crafting_table", maxDistance: 20 }),
  );

  const scoreCraftable = (entry: RecipeSearchEntry): number => {
    const itemName = entry.item;
    let score = 10;
    for (const keyword of recentKeywords) {
      if (keyword.length >= 3 && itemName.includes(keyword)) score += 80;
    }
    if (itemName === "crafting_table") {
      return entry.have_count === 0 && !hasNearbyCraftingTable ? 100 : -100;
    }
    if (itemName === "furnace") return entry.have_count === 0 ? 88 : -50;
    if (itemName === "shield") return entry.have_count === 0 ? 85 : -50;
    if (
      itemName.endsWith("_pickaxe") ||
      itemName.endsWith("_sword") ||
      itemName.endsWith("_axe")
    ) {
      score += entry.have_count === 0 ? 75 : 5;
    } else if (itemName === "torch" || itemName === "lantern") {
      score += entry.have_count < 8 ? 72 : 10;
    } else if (itemName === "stick") {
      score += entry.have_count < 8 ? 68 : -30;
    } else if (itemName.endsWith("_planks")) {
      score += entry.have_count < 16 ? 65 : -40;
    } else if (
      itemName.endsWith("_bed") ||
      itemName === "chest" ||
      itemName === "bread" ||
      itemName === "bow" ||
      itemName === "arrow"
    ) {
      score += entry.have_count === 0 ? 60 : 12;
    } else if (
      itemName.endsWith("_helmet") ||
      itemName.endsWith("_chestplate") ||
      itemName.endsWith("_leggings") ||
      itemName.endsWith("_boots")
    ) {
      score += entry.have_count === 0 ? 62 : 0;
    } else if (
      itemName.endsWith("_door") ||
      itemName.endsWith("_boat") ||
      itemName === "bucket" ||
      itemName === "ladder"
    ) {
      score += entry.have_count === 0 ? 35 : 8;
    }
    return score;
  };

  return results
    .map((entry) => ({ entry, score: scoreCraftable(entry) }))
    .filter((scored) => scored.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.item.localeCompare(b.entry.item))
    .slice(0, limit)
    .map((scored) => ({
      item: scored.entry.item,
      needsTable: scored.entry.needs_table,
      haveCount: scored.entry.have_count,
    }));
}

/**
 * Dynamically scans ALL currently smeltable items in inventory (zero hardcoded subset).
 */
export function scanDynamicSmeltables(
  bot: Bot,
  limit = 3,
): Array<{ input: string; output: string; haveInput: number }> {
  const hasFurnaceAvailable =
    bot.inventory.items().some((item) => isFurnaceBlock(item.name)) ||
    Boolean(bot.findBlock({ matching: (block) => isFurnaceBlock(block.name), maxDistance: 20 }));
  if (!hasFurnaceAvailable) return [];
  if (!pickBestFuelInInventory(bot)) return [];

  const countsByName = new Map<string, number>();
  for (const item of bot.inventory.items()) {
    countsByName.set(item.name, (countsByName.get(item.name) ?? 0) + item.count);
  }

  const candidates: Array<{ input: string; output: string; haveInput: number; priority: number }> =
    [];
  for (const [inputName, haveInput] of countsByName.entries()) {
    const outputName = getSmeltOutput(inputName);
    if (!outputName) continue;
    let priority = 20;
    if (inputName.startsWith("raw_") || inputName.endsWith("_ore")) priority = 80;
    else if (RAW_MEAT_TO_COOKED[inputName]) priority = 75;
    else if (inputName.endsWith("_log")) priority = 40;
    candidates.push({ input: inputName, output: outputName, haveInput, priority });
  }
  candidates.sort((a, b) => b.priority - a.priority || b.haveInput - a.haveInput);
  return candidates
    .slice(0, limit)
    .map(({ input, output, haveInput }) => ({ input, output, haveInput }));
}
