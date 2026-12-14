/**
 * Action Skill (`action/skills/crafting.ts`) — 2x2 inventory and 3x3 crafting-table recipe
 * execution with guaranteed cursor/grid recovery, remainder handling (e.g. glass bottles from
 * `honey_block`), server/tag recipe support, and single-window multi-batch crafting.
 *
 * Responsibility: Craft any valid recipe cleanly while ensuring failed or cancelled attempts
 * never leave items stranded on the cursor or inside the 2x2 inventory crafting grid.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

import { estimateMaterials } from "../../../knowledge/materials.js";
import { searchAllRecipes, type ServerRecipeRecord } from "../../../knowledge/recipes.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { COMPRESSIBLE_STORAGE_RECIPES } from "../../../knowledge/resources.js";
import { countInventoryItem, readCarriedItems } from "../../../observation/read/inventory.js";
import { syncInventoryWithServer, waitForWindowSlotSync } from "../../inventory_resync.js";
import { findNearbyPlacement, placeBlockAtPosition } from "../primitives/blocks.js";
import { approachBlockWithinReach } from "../primitives/navigation.js";
import {
  assemblePlanBatchesInWindow,
  checkCraftingActive,
  recoverCraftingGridAndCursor,
  type ResolvedCraftPlan,
} from "./crafting_window.js";


function buildPlanFromMineflayerRecipe(
  recipe: ReturnType<Bot["recipesFor"]>[number],
  width: number,
): ResolvedCraftPlan {
  const slotCandidates: Array<{ slot: number; acceptableIds: number[] }> = [];
  if (recipe.inShape) {
    recipe.inShape.forEach((row, y) =>
      row.forEach((cell, x) => {
        if (cell.id >= 0) {
          slotCandidates.push({ slot: 1 + x + y * width, acceptableIds: [cell.id] });
        }
      }),
    );
  } else {
    recipe.ingredients.forEach((item, idx) => {
      if (item.id >= 0) {
        slotCandidates.push({ slot: idx + 1, acceptableIds: [item.id] });
      }
    });
  }
  return {
    resultId: recipe.result.id,
    resultCount: recipe.result.count,
    slotCandidates,
    requiresTable: width === 3,
  };
}

function buildPlanFromServerRecipe(
  bot: Bot,
  recipe: ServerRecipeRecord,
  itemTags?: ReadonlyMap<string, readonly string[]>,
): ResolvedCraftPlan | null {
  const registry = getMinecraftRegistry(bot);
  const resultDef = registry.itemsByName[recipe.resultItem];
  if (!resultDef) return null;

  const expandToken = (token: string): number[] => {
    const clean = token.replace(/^minecraft:/, "");
    if (clean.startsWith("#") && itemTags) {
      const members = itemTags.get(clean.slice(1)) ?? [];
      return members
        .map((m) => registry.itemsByName[m.replace(/^minecraft:/, "")]?.id)
        .filter((id): id is number => typeof id === "number");
    }
    const id = registry.itemsByName[clean]?.id;
    return typeof id === "number" ? [id] : [];
  };

  const rawSlots = recipe.alternatives?.length
    ? recipe.alternatives
    : recipe.ingredients.map((ing) => [ing]);
  if (rawSlots.length === 0) return null;

  const requiresTable =
    rawSlots.length > 4 ||
    (recipe.width !== undefined && recipe.width > 2) ||
    (recipe.height !== undefined && recipe.height > 2);
  const gridWidth = requiresTable ? 3 : 2;
  const recipeWidth = recipe.width ?? (requiresTable ? 3 : 2);

  const slotCandidates: Array<{ slot: number; acceptableIds: number[] }> = [];
  rawSlots.forEach((alts, idx) => {
    const ids = [...new Set(alts.flatMap(expandToken))];
    if (ids.length === 0) return;
    const x = idx % recipeWidth;
    const y = Math.floor(idx / recipeWidth);
    const slot = 1 + x + y * gridWidth;
    if (slot <= gridWidth * gridWidth) {
      slotCandidates.push({ slot, acceptableIds: ids });
    }
  });
  if (slotCandidates.length === 0) return null;

  return {
    resultId: resultDef.id,
    resultCount: Math.max(1, recipe.resultCount),
    slotCandidates,
    requiresTable,
  };
}


/**
 * Crafts ANY valid Minecraft recipe (`batches` iterations) using 2x2 inventory or a single open
 * `crafting_table` window, supporting vanilla, mixed-wood/tag, server-declared recipes, optional
 * topological recursive crafting of missing intermediate ingredients, and optional automatic
 * placement of a carried/craftable `crafting_table` when needed for 3x3 recipes.
 */
export async function craftRecipeBatches(
  bot: Bot,
  itemName: string,
  batches: number,
  isCancelled: () => boolean,
  onSubmitted?: () => void,
  ingredients?: Record<string, number>,
  options: {
    serverRecipes?: readonly ServerRecipeRecord[];
    itemTags?: ReadonlyMap<string, readonly string[]>;
    markProgress?: () => void;
    recursive?: boolean;
    allowPlaceTable?: boolean;
    onTemporaryBlockPlaced?: (pos: Vec3) => void;
  } = {},
): Promise<{ crafted: number; delta: number; total: number; steps_executed?: string[] }> {
  const registry = getMinecraftRegistry(bot);
  const itemDefinition = registry.itemsByName[itemName];
  if (!itemDefinition) {
    throw new Error(`Unknown item '${itemName}'`);
  }

  if (bot.currentWindow && bot.currentWindow.type === "minecraft:crafting") {
    await recoverCraftingGridAndCursor(bot, bot.currentWindow, 9);
    bot.closeWindow(bot.currentWindow);
    await waitForWindowSlotSync(bot, 0, 120);
  }
  if (!bot.currentWindow && bot.inventory.selectedItem) {
    await recoverCraftingGridAndCursor(bot, bot.inventory, 4);
    await syncInventoryWithServer(bot, 150);
  }
  if (bot.currentWindow || bot.inventory.selectedItem) {
    throw new Error("Close the current window and empty the cursor before crafting.");
  }

  checkCraftingActive(isCancelled);

  // Recursive topological prerequisite expansion (e.g. `oak_log -> oak_planks -> oak_stairs`).
  if (options.recursive && !ingredients) {
    const invCounts: Record<string, number> = {};
    for (const item of readCarriedItems(bot)) {
      invCounts[item.name] = (invCounts[item.name] ?? 0) + item.count;
    }
    const { results } = searchAllRecipes(bot, options.serverRecipes ?? [], {
      inventoryCounts: invCounts,
      detail: true,
      limit: Number.MAX_SAFE_INTEGER,
      hasNearbyCraftingTable: true,
      itemTags: options.itemTags,
    });
    const sampleRecipe = results.find((r) => r.item === itemName && !r.unresolved);
    const goalCount = Math.max(1, batches) * Math.max(1, sampleRecipe?.result_count ?? 1);
    const plan = estimateMaterials(
      { [itemName]: goalCount },
      invCounts,
      {},
      results,
      new Map(),
      [],
    );
    const allStepsCraftable =
      Object.keys(plan.missing).length === 0 &&
      plan.steps.length > 1 &&
      plan.steps.length <= 10 &&
      plan.steps.every((s) => s.station !== "furnace");
    if (allStepsCraftable) {
      const executed: string[] = [];
      for (let i = 0; i < plan.steps.length - 1; i++) {
        const step = plan.steps[i]!;
        checkCraftingActive(isCancelled);
        await craftRecipeBatches(bot, step.item, step.batches, isCancelled, onSubmitted, undefined, {
          ...options,
          recursive: false,
        });
        executed.push(`${step.item}x${step.output}`);
      }
      const finalStep = plan.steps[plan.steps.length - 1]!;
      const finalRes = await craftRecipeBatches(
        bot,
        finalStep.item,
        finalStep.batches,
        isCancelled,
        onSubmitted,
        undefined,
        { ...options, recursive: false },
      );
      executed.push(`${finalStep.item}x${finalRes.delta}`);
      return { ...finalRes, steps_executed: executed };
    }
  }

  const matchMineflayerRecipe = (candidates: ReturnType<Bot["recipesFor"]>) =>
    candidates.find((candidate) => {
      if (!ingredients) return true;
      const consumed: Record<string, number> = {};
      for (const input of candidate.delta) {
        if (input.count >= 0) continue;
        const name = registry.items[input.id]?.name;
        if (!name) return false;
        consumed[name] = (consumed[name] ?? 0) - input.count;
      }
      return (
        Object.keys(consumed).length === Object.keys(ingredients).length &&
        Object.entries(ingredients).every(([name, n]) => consumed[name] === n)
      );
    });

  let craftingTableBlock: ReturnType<Bot["blockAt"]> = null;
  let plan: ResolvedCraftPlan | null = null;

  // 1. Try 2x2 Mineflayer recipes first.
  const invRecipes = bot.recipesFor(itemDefinition.id, null, 1, null);
  const chosenInv = matchMineflayerRecipe(invRecipes);
  if (chosenInv) {
    plan = buildPlanFromMineflayerRecipe(chosenInv, 2);
  }

  // 2. Try 3x3 crafting table Mineflayer recipes if not craftable in 2x2.
  if (!plan) {
    craftingTableBlock = await ensureCraftingTableAvailable(bot, isCancelled, {
      allowPlaceTable: options.allowPlaceTable && itemName !== "crafting_table",
      onSubmitted,
      markProgress: options.markProgress,
      onTemporaryBlockPlaced: options.onTemporaryBlockPlaced,
    });
    if (craftingTableBlock) {
      const tableRecipes = bot.recipesFor(itemDefinition.id, null, 1, craftingTableBlock);
      const chosenTable = matchMineflayerRecipe(tableRecipes);
      if (chosenTable) {
        plan = buildPlanFromMineflayerRecipe(chosenTable, 3);
      }
    }
  }

  // 3. Fallback to server-declared recipes (supports custom/plugin/tag/mixed-wood recipes).
  if (!plan && options.serverRecipes?.length) {
    for (const serverRecipe of options.serverRecipes) {
      if (serverRecipe.resultItem !== itemName) continue;
      if (serverRecipe.category !== "crafting") continue;
      const built = buildPlanFromServerRecipe(bot, serverRecipe, options.itemTags);
      if (!built) continue;
      if (built.requiresTable && !craftingTableBlock) {
        craftingTableBlock = await ensureCraftingTableAvailable(bot, isCancelled, {
          allowPlaceTable: options.allowPlaceTable && itemName !== "crafting_table",
          onSubmitted,
          markProgress: options.markProgress,
          onTemporaryBlockPlaced: options.onTemporaryBlockPlaced,
        });
        if (!craftingTableBlock) continue;
      }
      plan = built;
      break;
    }
  }

  if (!plan) {
    throw new Error(
      `No craftable recipe for '${itemName}' with current inventory${craftingTableBlock ? " (even with crafting_table)" : " (check ingredients or place a crafting_table)"}.`,
    );
  }

  const countBefore = countInventoryItem(bot, itemName);
  const targetBatches = Math.max(1, batches);
  const useTable = plan.requiresTable ? craftingTableBlock : null;
  const width = useTable ? 3 : 2;

  checkCraftingActive(isCancelled);
  if (useTable) bot.clearControlStates();
  const window = useTable ? await bot.openBlock(useTable) : bot.inventory;
  if (useTable) {
    if (window.type !== "minecraft:crafting") {
      if (bot.currentWindow === window) bot.closeWindow(window);
      throw new Error("Opened block is not a crafting table.");
    }
    await waitForWindowSlotSync(bot, window.id, 240);
  }

  let craftedBatches = 0;
  try {
    craftedBatches = await assemblePlanBatchesInWindow(
      bot,
      window,
      plan,
      targetBatches,
      width,
      isCancelled,
      onSubmitted,
      options.markProgress,
    );
  } finally {
    if (useTable && bot.currentWindow === window) {
      try {
        bot.closeWindow(window);
      } catch {
        // Ignore close errors.
      }
      await syncInventoryWithServer(bot, 180);
    }
  }

  const countAfter = countInventoryItem(bot, itemName);
  const delta = Math.max(0, countAfter - countBefore);
  if (craftedBatches > 0 && delta === 0) {
    throw new Error(
      `Craft '${itemName}' did not increase inventory (${countBefore} -> ${countAfter})`,
    );
  }
  return {
    crafted: craftedBatches,
    delta,
    total: countAfter,
  };
}

/**
 * Recursively crafts a multi-item bill of materials (`items`: desired ADDITIONAL output item
 * counts, e.g. `{ acacia_planks: 43, acacia_stairs: 110 }`) in topological order using stack-batch
 * Shift-Click crafting — preparing an entire building stage in one tool call.
 */
export async function craftBatchPlan(
  bot: Bot,
  items: Readonly<Record<string, number>>,
  options: {
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
    serverRecipes?: readonly ServerRecipeRecord[];
    itemTags?: ReadonlyMap<string, readonly string[]>;
    allowPlaceTable?: boolean;
    onTemporaryBlockPlaced?: (pos: Vec3) => void;
  },
): Promise<{
  ok: boolean;
  summary: string;
  data: { crafted: Record<string, number>; steps_executed: string[]; missing: Record<string, number> };
}> {
  const requested = Object.entries(items)
    .map(([k, v]) => [k.trim(), Math.floor(v)] as const)
    .filter(([k, v]) => k.length > 0 && Number.isInteger(v) && v > 0);
  if (requested.length === 0) {
    return {
      ok: false,
      summary: "craft items requires at least one positive { item: quantity } entry.",
      data: { crafted: {}, steps_executed: [], missing: {} },
    };
  }
  const invCounts: Record<string, number> = {};
  for (const item of readCarriedItems(bot)) invCounts[item.name] = (invCounts[item.name] ?? 0) + item.count;
  const { results } = searchAllRecipes(bot, options.serverRecipes ?? [], {
    inventoryCounts: invCounts,
    detail: true,
    limit: Number.MAX_SAFE_INTEGER,
    hasNearbyCraftingTable: true,
    itemTags: options.itemTags,
  });
  const combinedGoals: Record<string, number> = {};
  for (const [name, qty] of requested) combinedGoals[name] = (invCounts[name] ?? 0) + qty;
  const plan = estimateMaterials(combinedGoals, invCounts, {}, results, new Map(), []);
  const craftSteps = plan.steps.filter((s) => s.station !== "furnace");
  if (craftSteps.length === 0) {
    const missingStr = Object.entries(plan.missing).map(([k, v]) => `${k}×${v}`).join(", ");
    return {
      ok: false,
      summary: missingStr
        ? `Cannot craft requested batch; missing raw materials: ${missingStr}.`
        : "No craftable recipe steps found for the requested items.",
      data: { crafted: {}, steps_executed: [], missing: plan.missing },
    };
  }
  const beforeTotals: Record<string, number> = {};
  for (const [name] of requested) beforeTotals[name] = countInventoryItem(bot, name);
  const stepsExecuted: string[] = [];
  let stepError: string | null = null;
  for (const step of craftSteps) {
    checkCraftingActive(options.isCancelled);
    try {
      const res = await craftRecipeBatches(bot, step.item, step.batches, options.isCancelled, options.onSubmitted, undefined, {
        serverRecipes: options.serverRecipes,
        itemTags: options.itemTags,
        markProgress: options.markProgress,
        recursive: false,
        allowPlaceTable: options.allowPlaceTable ?? true,
        onTemporaryBlockPlaced: options.onTemporaryBlockPlaced,
      });
      if (res.delta > 0) stepsExecuted.push(`${step.item}×${res.delta}`);
    } catch (err) {
      stepError = `${step.item}: ${err instanceof Error ? err.message : String(err)}`;
      break;
    }
  }
  const crafted: Record<string, number> = {};
  for (const [name] of requested) {
    const net = Math.max(0, countInventoryItem(bot, name) - (beforeTotals[name] ?? 0));
    if (net > 0) crafted[name] = net;
  }
  const craftedList = Object.entries(crafted).map(([k, v]) => `${k}×${v}`).join(", ");
  const missingList = Object.entries(plan.missing).map(([k, v]) => `${k}×${v}`).join(", ");
  const ok = !stepError && stepsExecuted.length > 0;
  return {
    ok,
    summary: ok
      ? `Batch-crafted ${craftedList || stepsExecuted.join(", ")} (steps: ${stepsExecuted.join(" -> ")})${missingList ? `; still short: ${missingList}` : ""}.`
      : stepError
        ? `${stepsExecuted.length > 0 ? `Partially crafted ${craftedList || stepsExecuted.join(", ")}, then failed on ` : "Batch craft failed on "}${stepError}`
        : `Batch craft produced no items${missingList ? ` (missing: ${missingList})` : ""}.`,
    data: { crafted, steps_executed: stepsExecuted, missing: plan.missing },
  };
}

async function ensureCraftingTableAvailable(
  bot: Bot,
  isCancelled: () => boolean,
  options: {
    allowPlaceTable?: boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
    onTemporaryBlockPlaced?: (pos: Vec3) => void;
  },
) {
  const existing = await approachCraftingTable(bot, isCancelled);
  if (existing || !options.allowPlaceTable || isCancelled() || !bot.entity) {
    return existing;
  }
  const hasTableItem = readCarriedItems(bot).some((item) => item.name === "crafting_table");
  if (!hasTableItem) {
    // Attempt to craft a crafting_table in 2x2 if we carry >= 4 planks.
    try {
      await craftRecipeBatches(bot, "crafting_table", 1, isCancelled, options.onSubmitted, undefined, {
        recursive: false,
        allowPlaceTable: false,
        markProgress: options.markProgress,
      });
    } catch {
      return null;
    }
  }
  const site = findNearbyPlacement(bot, "crafting_table");
  if (!site) return null;
  const placed = await placeBlockAtPosition(
    bot,
    site,
    "crafting_table",
    isCancelled,
    options.onSubmitted,
    {},
    options.markProgress,
  );
  if (!placed) return null;
  options.onTemporaryBlockPlaced?.(site);
  const current = bot.blockAt(site);
  return current?.name === "crafting_table" ? current : null;
}

async function approachCraftingTable(bot: Bot, isCancelled: () => boolean) {
  const tableId = getMinecraftRegistry(bot)?.blocksByName?.["crafting_table"]?.id;
  const table = bot.findBlock({
    matching:
      tableId !== undefined
        ? tableId
        : (block) => block.name === "crafting_table",
    maxDistance: 20,
  });
  if (!table) return null;
  const reached = await approachBlockWithinReach(bot, table.position, {
    walkThreshold: 3.5,
    standDistance: 2,
    maxReach: 4.5,
    timeoutMs: 8_000,
    isCancelled,
  });
  if (!reached) return null;
  const current = bot.blockAt(table.position);
  return current?.name === "crafting_table" ? current : null;
}

/**
 * Automatically crafts one expendable replacement tool (`stone_pickaxe`, `stone_axe`, or
 * `stone_shovel`) when the bot runs out of expendable tools or hits a valuable-tool shatter floor,
 * provided the required cobblestone/planks/sticks are carried in inventory.
 */
export async function ensureExpendableTool(
  bot: Bot,
  kind: "pickaxe" | "axe" | "shovel",
  options: {
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
    onTemporaryBlockPlaced?: (pos: Vec3) => void;
  },
): Promise<string | null> {
  if (options.isCancelled() || !bot.entity) return null;
  const candidateNames = [`stone_${kind}`, `wooden_${kind}`];
  for (const toolName of candidateNames) {
    try {
      const res = await craftRecipeBatches(
        bot,
        toolName,
        1,
        options.isCancelled,
        options.onSubmitted,
        undefined,
        {
          recursive: true,
          allowPlaceTable: true,
          markProgress: options.markProgress,
          onTemporaryBlockPlaced: options.onTemporaryBlockPlaced,
        },
      );
      if (res.delta > 0) return toolName;
    } catch {
      // Try next fallback tier.
    }
  }
  return null;
}

/**
 * Compresses carried raw ores, ingots, coal, redstone, lapis, diamonds, and wheat into 9->1 (or
 * 4->1) storage blocks during long mining/gathering trips to immediately free inventory slots.
 */
export async function compressCarryInventory(
  bot: Bot,
  options: {
    reserve?: Readonly<Record<string, number>>;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
    onTemporaryBlockPlaced?: (pos: Vec3) => void;
  },
): Promise<{ ok: boolean; summary: string; data: { compressed: Record<string, number>; slots_freed: number } }> {
  const beforeUsed = readCarriedItems(bot).length;
  const compressed: Record<string, number> = {};

  for (const pair of COMPRESSIBLE_STORAGE_RECIPES) {
    if (options.isCancelled()) break;
    const held = countInventoryItem(bot, pair.input);
    const keep = options.reserve?.[pair.input] ?? 0;
    const usable = Math.max(0, held - keep);
    const batches = Math.floor(usable / pair.ratio);
    if (batches < 1) continue;
    try {
      const res = await craftRecipeBatches(
        bot,
        pair.block,
        Math.min(batches, 16),
        options.isCancelled,
        options.onSubmitted,
        undefined,
        {
          recursive: false,
          allowPlaceTable: pair.ratio === 9,
          markProgress: options.markProgress,
          onTemporaryBlockPlaced: options.onTemporaryBlockPlaced,
        },
      );
      if (res.delta > 0) {
        compressed[pair.block] = (compressed[pair.block] ?? 0) + res.delta;
      }
    } catch {
      // Skip items that cannot be compressed (e.g., no crafting table available for 3x3).
    }
  }

  const afterUsed = readCarriedItems(bot).length;
  const slotsFreed = Math.max(0, beforeUsed - afterUsed);
  const entries = Object.entries(compressed);
  return {
    ok: entries.length > 0,
    summary:
      entries.length > 0
        ? `Compressed carried stock into ${entries.map(([k, v]) => `${k}×${v}`).join(", ")} (freed ${slotsFreed} slot(s)).`
        : "No compressible 9->1 or 4->1 material stacks available (or no crafting table reachable).",
    data: { compressed, slots_freed: slotsFreed },
  };
}
