/**
 * Action Skill (`action/skills/crafting.ts`) — 2x2 inventory and 3x3 crafting-table recipe
 * execution with guaranteed cursor/grid recovery, remainder handling (e.g. glass bottles from
 * `honey_block`), server/tag recipe support, and single-window multi-batch crafting.
 *
 * Responsibility: Craft any valid recipe cleanly while ensuring failed or cancelled attempts
 * never leave items stranded on the cursor or inside the 2x2 inventory crafting grid.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import { prepareStationHand } from "../primitives/loadout.js";
import type { Bot } from "mineflayer";

import { estimateMaterials } from "../../../knowledge/materials.js";
import { matchIngredients, searchAllRecipes, type ServerRecipeRecord } from "../../../knowledge/recipes.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { COMPRESSIBLE_STORAGE_RECIPES } from "../../../knowledge/resources.js";
import { countInventoryItem, readCarriedItems } from "../../../observation/read/inventory.js";
import { syncInventoryWithServer, waitForWindowSlotSync } from "../../inventory_resync.js";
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
  itemTags: ReadonlyMap<string, readonly string[]> | undefined,
  stock: Record<string, number>,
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
  if (slotCandidates.length === 0 || slotCandidates.length !== rawSlots.filter(s => s.length > 0).length) {
    return null;
  }
  const choices = slotCandidates.map(slot => slot.acceptableIds.map(id => registry.items[id]!.name));
  if (Object.keys(matchIngredients(choices, stock).missing).length) return null;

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
 * topological recursive crafting of intermediate ingredients and existing workstations.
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
      // A missing station should not consume inputs for an unusable intermediate.
      if (plan.steps.some((step) => step.station === "crafting_table")) {
        await requireCraftingTable(bot, itemName, isCancelled);
      }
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

  // Mineflayer accepts a boolean table capability for recipe lookup. Resolve
  // the recipe first, so a missing ingredient cannot cause travel or placement.
  const inventory = matchMineflayerRecipe(bot.recipesFor(itemDefinition.id, null, 1, null));
  let plan = inventory ? buildPlanFromMineflayerRecipe(inventory, 2) : null;
  if (!plan) {
    const table = matchMineflayerRecipe(bot.recipesFor(itemDefinition.id, null, 1, true));
    if (table) plan = buildPlanFromMineflayerRecipe(table, 3);
  }
  // Prefer a valid inventory alternative over a trip to a workstation.
  if ((!plan || plan.requiresTable) && options.serverRecipes?.length) {
    const stock: Record<string, number> = {};
    for (const item of readCarriedItems(bot)) stock[item.name] = (stock[item.name] ?? 0) + item.count;
    for (const recipe of options.serverRecipes) {
      if (recipe.resultItem !== itemName || recipe.category !== "crafting") continue;
      const built = buildPlanFromServerRecipe(bot, recipe, options.itemTags, stock);
      if (!built) continue;
      if (!plan || !built.requiresTable) plan = built;
      if (!plan.requiresTable) break;
    }
  }
  if (!plan) {
    throw new Error(`No craftable recipe for '${itemName}' with current inventory. Check ingredients and available recipes.`);
  }
  const useTable = plan.requiresTable ? await requireCraftingTable(bot, itemName, isCancelled) : null;
  const countBefore = countInventoryItem(bot, itemName);
  const targetBatches = Math.max(1, batches);
  const width = useTable ? 3 : 2;

  checkCraftingActive(isCancelled);
  if (useTable) {
    bot.clearControlStates();
    prepareStationHand(bot);
  }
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

async function requireCraftingTable(bot: Bot, itemName: string, isCancelled: () => boolean) {
  checkCraftingActive(isCancelled);
  const table = await approachCraftingTable(bot, isCancelled);
  checkCraftingActive(isCancelled);
  if (!table) {
    throw new Error(
      `'${itemName}' requires a reachable crafting_table. Move to an existing one or use place at a chosen site before crafting.`,
    );
  }
  return table;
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
          markProgress: options.markProgress,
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
  },
): Promise<{ ok: boolean; summary: string; data: { compressed: Record<string, number>; slots_freed: number } }> {
  const beforeUsed = readCarriedItems(bot).length;
  const compressed: Record<string, number> = {};
  let blocked: string | undefined;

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
          markProgress: options.markProgress,
        },
      );
      if (res.delta > 0) {
        compressed[pair.block] = (compressed[pair.block] ?? 0) + res.delta;
      }
    } catch (error) {
      checkCraftingActive(options.isCancelled);
      if (error instanceof Error) blocked ??= error.message;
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
        : blocked ?? "No compressible 9->1 or 4->1 material stacks available.",
    data: { compressed, slots_freed: slotsFreed },
  };
}
