/**
 * Transitional Stage-1 remainder of `perception/catalog.ts`.
 *
 * Holds ONLY `DynamicRecipeRegistry` (moving to `observation/record/server_recipes.ts` in Stage 2)
 * and S1 salience heuristics `scanSalientCraftables` / `scanDynamicSmeltables` (moving to
 * `projection/salience.ts` in Stage 3). All static game knowledge now lives in `knowledge/*`,
 * and all 1.21.4 item/entity decoders now live in `observation/decode/*`.
 */

import type { Bot } from "mineflayer";

import { isFurnaceBlock } from "../knowledge/blocks.js";
import {
  getSmeltOutput,
  pickBestFuelInInventory,
  RAW_MEAT_TO_COOKED,
} from "../knowledge/items.js";
import {
  type RecipeSearchEntry,
  searchAllRecipes,
  type ServerRecipeRecord,
} from "../knowledge/recipes.js";
import type { MinecraftRegistry } from "../knowledge/registry.js";

/**
 * Captures server-pushed dynamic recipes (`declare_recipes` / `recipe_book_add`) so custom
 * datapack, plugin, or modded recipes are discoverable alongside vanilla `minecraft-data`.
 */
export class DynamicRecipeRegistry {
  private readonly recipesById = new Map<string, ServerRecipeRecord>();

  clear(): void {
    this.recipesById.clear();
  }

  size(): number {
    return this.recipesById.size;
  }

  list(): ServerRecipeRecord[] {
    return [...this.recipesById.values()];
  }

  ingestPacket(packetName: string, packet: unknown, registry: MinecraftRegistry): void {
    if (!packet || typeof packet !== "object") return;
    const packetRecord = packet as Record<string, unknown>;
    const itemsById = registry.items as Record<number, { name?: string }> | undefined;

    const resolveItemName = (raw: unknown): string | null => {
      if (typeof raw === "number") {
        return itemsById?.[raw]?.name ?? null;
      }
      if (typeof raw === "string") {
        return raw.replace(/^minecraft:/, "");
      }
      if (raw && typeof raw === "object") {
        const record = raw as Record<string, unknown>;
        if (typeof record["itemId"] === "number") return itemsById?.[record["itemId"]]?.name ?? null;
        if (typeof record["id"] === "number") return itemsById?.[record["id"]]?.name ?? null;
        if (typeof record["id"] === "string") return record["id"].replace(/^minecraft:/, "");
        if (record["item"]) return resolveItemName(record["item"]);
        if (record["result"]) return resolveItemName(record["result"]);
      }
      return null;
    };

    const rawEntries = Array.isArray(packetRecord["recipes"])
      ? (packetRecord["recipes"] as unknown[])
      : [];
    for (let index = 0; index < rawEntries.length; index++) {
      const entry = rawEntries[index];
      if (!entry || typeof entry !== "object") continue;
      const entryRecord = entry as Record<string, unknown>;
      const recipeId = String(
        entryRecord["name"] ??
          entryRecord["id"] ??
          entryRecord["recipeId"] ??
          `${packetName}_${index}`,
      );
      const recipePayload = (
        entryRecord["data"] && typeof entryRecord["data"] === "object"
          ? entryRecord["data"]
          : entryRecord["display"] && typeof entryRecord["display"] === "object"
            ? entryRecord["display"]
            : entryRecord
      ) as Record<string, unknown>;

      const resultObject =
        recipePayload["result"] ?? recipePayload["output"] ?? entryRecord["result"];
      const resultItem = resolveItemName(resultObject);
      if (!resultItem) continue;

      const resultRecord =
        resultObject && typeof resultObject === "object"
          ? (resultObject as Record<string, unknown>)
          : null;
      const resultCount =
        resultRecord && typeof resultRecord["itemCount"] === "number"
          ? Number(resultRecord["itemCount"])
          : resultRecord && typeof resultRecord["count"] === "number"
            ? Number(resultRecord["count"])
            : 1;

      const ingredientSet = new Set<string>();
      const rawIngredients =
        recipePayload["ingredients"] ?? recipePayload["inShape"] ?? recipePayload["ingredient"];
      const collectIngredients = (node: unknown, depth: number) => {
        if (depth > 4 || !node) return;
        if (Array.isArray(node)) {
          for (const child of node) collectIngredients(child, depth + 1);
          return;
        }
        const resolvedName = resolveItemName(node);
        if (resolvedName) {
          ingredientSet.add(resolvedName);
          return;
        }
        if (typeof node === "object") {
          const objectNode = node as Record<string, unknown>;
          if (objectNode["items"]) collectIngredients(objectNode["items"], depth + 1);
          if (objectNode["value"]) collectIngredients(objectNode["value"], depth + 1);
        }
      };
      collectIngredients(rawIngredients, 0);

      const category = String(entryRecord["type"] ?? recipePayload["type"] ?? "crafting");
      this.recipesById.set(recipeId, {
        id: recipeId,
        resultItem,
        resultCount: Math.max(1, resultCount),
        ingredients: [...ingredientSet].slice(0, 12),
        category,
      });
    }
  }
}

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
