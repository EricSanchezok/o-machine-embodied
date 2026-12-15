import type { Bot } from "mineflayer";
import { estimateMaterials } from "../../knowledge/materials.js";
import { searchAllRecipes } from "../../knowledge/recipes.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import type { ObservationStore } from "../record/store.js";

type Counts = Record<string, number>;

/** Allocate direct stock before expanding recipe dependencies. A log reserved
 * for a beam cannot also become planks for a roof. No inventory is changed. */
export function readBuildingSupplies(
  bot: Bot,
  store: ObservationStore,
  inventory: Counts,
  remaining: Counts,
  reserve: Counts = {},
  includeChests = true,
) {
  const chest = includeChests
    ? store.worldRecord.getAggregateContainerStock(bot.entity.position, 64)
    : {};
  const stock = Object.fromEntries(
    Object.entries(inventory).map(([item, count]) => [
      item,
      Math.max(0, count - (reserve[item] ?? 0)),
    ]),
  );
  const in_inventory: Counts = {};
  const in_known_chests: Counts = {};
  const needed: Counts = {};
  for (const [item, amount] of Object.entries(remaining)) {
    const carried = Math.min(amount, stock[item] ?? 0);
    const stored = Math.min(amount - carried, chest[item] ?? 0);
    if (carried) {
      in_inventory[item] = carried;
      stock[item] = stock[item]! - carried;
    }
    if (stored) {
      in_known_chests[item] = stored;
      chest[item] = chest[item]! - stored;
    }
    const gap = amount - carried - stored;
    if (gap > 0) needed[item] = gap;
  }

  const recipe_outputs: Counts = {};
  const direct = { in_inventory, in_known_chests, recipe_outputs };
  if (!Object.keys(needed).length) {
    return { ...direct, raw_shortage: {}, ingredients_in_known_chests: {} };
  }
  const combined = { ...stock };
  for (const [item, n] of Object.entries(chest)) combined[item] = (combined[item] ?? 0) + n;
  const { results } = searchAllRecipes(bot, store.serverRecipes.list(), {
    inventoryCounts: combined,
    detail: true,
    limit: Number.MAX_SAFE_INTEGER,
    hasNearbyCraftingTable: true,
    serverRecipesVersion: store.serverRecipes.version,
    itemTags: store.getItemTags(getMinecraftRegistry(bot)),
  });
  const estimate = estimateMaterials(needed, stock, {}, results, new Map(), [], {
    warehouseStock: chest,
  });
  for (const { item, output } of estimate.steps) {
    recipe_outputs[item] = (recipe_outputs[item] ?? 0) + output;
  }
  return {
    ...direct,
    raw_shortage: estimate.missing,
    ingredients_in_known_chests: estimate.warehouse_withdrawals,
  };
}
