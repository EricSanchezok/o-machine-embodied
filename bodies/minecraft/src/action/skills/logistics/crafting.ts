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
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer, waitForWindowSlotSync } from "../../inventory_resync.js";
import { findNearbyPlacement, placeBlockAtPosition } from "../primitives/blocks.js";
import { approachBlockWithinReach } from "../primitives/navigation.js";

function checkCraftingActive(isCancelled: () => boolean): void {
  if (isCancelled()) throw new Error("Action interrupted. Check the inventory before retrying.");
}

/**
 * Safely returns any item held on `window.selectedItem` and any leftovers in crafting input slots
 * (`1..gridSize`) back to open player inventory slots so future crafting is never wedged.
 */
async function recoverCraftingGridAndCursor(
  bot: Bot,
  window: Bot["inventory"],
  gridSlotCount: number,
): Promise<void> {
  if ((bot.currentWindow ?? bot.inventory) !== window) return;

  const findReturnSlot = (itemType: number, count: number): number => {
    const start = window.inventoryStart ?? 9;
    const end = window.inventoryEnd ?? 45;
    for (let i = start; i < end; i++) {
      const existing = window.slots[i];
      if (existing && existing.type === itemType && existing.stackSize - existing.count >= count) {
        return i;
      }
    }
    for (let i = start; i < end; i++) {
      if (!window.slots[i]) return i;
    }
    return -1;
  };

  try {
    if (window.selectedItem) {
      const dest = findReturnSlot(window.selectedItem.type, window.selectedItem.count);
      if (dest >= 0) {
        await bot.clickWindow(dest, 0, 0).catch(() => {});
        await waitForWindowSlotSync(bot, window.id, 120);
      }
    }
    for (let slot = 1; slot <= gridSlotCount; slot++) {
      const leftover = window.slots[slot];
      if (!leftover) continue;
      // Shift-click returns remainders (such as glass bottles from honey_block) cleanly.
      await bot.clickWindow(slot, 0, 1).catch(() => {});
      await waitForWindowSlotSync(bot, window.id, 100);
      if (window.slots[slot]) {
        await bot.clickWindow(slot, 0, 0).catch(() => {});
        await waitForWindowSlotSync(bot, window.id, 80);
        if (window.selectedItem) {
          const dest = findReturnSlot(window.selectedItem.type, window.selectedItem.count);
          if (dest >= 0) {
            await bot.clickWindow(dest, 0, 0).catch(() => {});
            await waitForWindowSlotSync(bot, window.id, 100);
          }
        }
      }
    }
  } catch {
    // Best-effort cleanup on disconnect/interruption.
  }
}

interface ResolvedCraftPlan {
  resultId: number;
  resultCount: number;
  /** Map from grid slot index (1..4 or 1..9) to acceptable Minecraft numeric item IDs. */
  slotCandidates: Array<{ slot: number; acceptableIds: number[] }>;
  requiresTable: boolean;
}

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

/** Waits for a full `window_items` resync on `windowId` (or falls back to slot settle timeout). */
function waitForWindowItemsSync(bot: Bot, windowId: number, timeoutMs = 260): Promise<boolean> {
  if (!bot._client?.on) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      bot._client.off("window_items", onItems);
      resolve(ok);
    };
    const onItems = (pkt: { windowId?: number }) => {
      if (pkt?.windowId === windowId) finish(true);
    };
    const timer = setTimeout(() => finish(false), Math.max(40, timeoutMs));
    bot._client.on("window_items", onItems);
  });
}

/**
 * Executes `batches` craft iterations inside ONE already-open window (`bot.inventory` or an open
 * `crafting_table`), always cleaning up cursor & 2x2 grid remainders in `finally`.
 */
async function assemblePlanBatchesInWindow(
  bot: Bot,
  window: Bot["inventory"],
  plan: ResolvedCraftPlan,
  batches: number,
  width: number,
  cancelled: () => boolean,
  onSubmitted?: () => void,
  markProgress?: () => void,
): Promise<number> {
  const gridSlotCount = width * width;
  const cursor = () => window.selectedItem;
  const check = () => {
    checkCraftingActive(cancelled);
    if ((bot.currentWindow ?? bot.inventory) !== window) {
      throw new Error("The crafting window changed.");
    }
  };
  const click = async (slot: number, button = 0, mode = 0) => {
    check();
    await bot.clickWindow(slot, button, mode);
    await waitForWindowSlotSync(bot, window.id, 100);
    await delay(25);
    check();
  };

  let craftedBatches = 0;
  try {
    check();
    if (window.selectedItem || window.slots.slice(1, 1 + gridSlotCount).some(Boolean)) {
      await recoverCraftingGridAndCursor(bot, window, gridSlotCount);
      check();
      if (window.selectedItem || window.slots.slice(1, 1 + gridSlotCount).some(Boolean)) {
        throw new Error("The crafting grid is occupied.");
      }
    }

    for (let batch = 0; batch < batches; batch++) {
      check();
      // Group grid slots by the first currently available matching item ID.
      const slotsByChosenId = new Map<number, number[]>();
      const startSlot = window.inventoryStart ?? 9;
      const endSlot = window.inventoryEnd ?? 45;
      const simulatedCounts = new Map<number, number>();
      for (let i = startSlot; i < endSlot; i++) {
        const s = window.slots[i];
        if (s) simulatedCounts.set(s.type, (simulatedCounts.get(s.type) ?? 0) + s.count);
      }

      let canFillBatch = true;
      for (const req of plan.slotCandidates) {
        const chosenId = req.acceptableIds.find((id) => (simulatedCounts.get(id) ?? 0) > 0);
        if (chosenId === undefined) {
          canFillBatch = false;
          break;
        }
        simulatedCounts.set(chosenId, (simulatedCounts.get(chosenId) ?? 1) - 1);
        const list = slotsByChosenId.get(chosenId) ?? [];
        list.push(req.slot);
        slotsByChosenId.set(chosenId, list);
      }

      if (!canFillBatch) {
        if (craftedBatches === 0) {
          throw new Error("The selected ingredients changed. Check the current inventory.");
        }
        break;
      }

      for (const [id, targets] of slotsByChosenId) {
        for (let i = 0; i < targets.length; ) {
          check();
          const source = window.slots
            .slice(startSlot, endSlot)
            .find((item) => item?.type === id);
          if (!source) {
            throw new Error("The selected ingredients changed. Check the current inventory.");
          }
          const srcSlot = source.slot;
          const placeCount = Math.min(source.count, targets.length - i);
          onSubmitted?.();
          await click(srcSlot, 0, 0);
          for (let placed = 0; placed < placeCount; placed++) {
            check();
            if (cursor()?.type !== id) throw new Error("The crafting cursor changed.");
            await click(targets[i++]!, 1, 0);
          }
          if (cursor()) {
            check();
            await click(srcSlot, 0, 0);
          }
        }
      }

      for (let wait = 0; wait < 20 && window.slots[0]?.type !== plan.resultId; wait++) {
        check();
        await delay(40);
      }
      check();
      if (window.slots[0]?.type !== plan.resultId) {
        throw new Error("No matching output in the crafting grid.");
      }
      const outputCount = window.slots[0].count;
      const targetSlot = window.slots.findIndex(
        (item, idx) =>
          idx >= startSlot &&
          idx < endSlot &&
          (!item || (item.type === plan.resultId && item.stackSize - item.count >= outputCount)),
      );
      if (targetSlot < 0) throw new Error("Free inventory space for the result.");

      // Use Shift-Click (mode=1) on crafting result slot 0 so Paper 1.21.4 moves output straight
      // into player inventory atomically without cursor desync, then await Paper's window_items sync!
      const resyncPromise = waitForWindowItemsSync(bot, window.id, 280);
      await bot.clickWindow(0, 0, 1);
      await resyncPromise;
      check();
      if (cursor()?.type === plan.resultId) {
        await click(targetSlot, 0, 0);
      }

      // Clear any genuine `outShape` remainders (e.g. glass bottles from `honey_block`, buckets from `cake`).
      if (window.slots.slice(1, 1 + gridSlotCount).some(Boolean)) {
        await recoverCraftingGridAndCursor(bot, window, gridSlotCount);
        await delay(80);
      }

      craftedBatches += 1;
      markProgress?.();
    }
  } finally {
    // Always return any cursor item and 2x2 grid items on error/cancel so inventory never locks!
    await recoverCraftingGridAndCursor(bot, window, gridSlotCount);
  }

  return craftedBatches;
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

  if (
    bot.currentWindow &&
    bot.currentWindow.type === "minecraft:crafting" &&
    !bot.currentWindow.selectedItem &&
    !bot.inventory.selectedItem
  ) {
    bot.closeWindow(bot.currentWindow);
    await waitForWindowSlotSync(bot, 0, 120);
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
