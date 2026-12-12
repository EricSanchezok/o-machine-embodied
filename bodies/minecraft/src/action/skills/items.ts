/**
 * Action Skill (`action/skills/items.ts`) — Item crafting, smelting, container transfer, gear
 * equipping, giving/dropping, item usage, and server GUI window interaction primitives.
 *
 * Responsibility: Execute inventory, crafting, furnace, container, and GUI window interactions,
 * recording observed container contents into `WorldRecord` and unreachable containers into
 * `UnreachableBlocks`.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { isContainerBlock, isFurnaceBlock } from "../../knowledge/blocks.js";
import { getSmeltOutput, isEdibleItem, pickBestFuelInInventory } from "../../knowledge/items.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { extractItemRichInfo } from "../../observation/decode/items.js";
import { syncInventoryWithServer } from "../inventory_resync.js";
import { summarizeOpenWindow } from "../../observation/read/scans.js";
import { countInventoryItem, getArmorTierRank } from "../../observation/read/sensors.js";
import type { WorldRecord } from "../../observation/record/world_record.js";
import { delay } from "../../shared/timing.js";
import type { UnreachableBlocks } from "../reachability.js";
import { type BlockActionOutcome, findReachableBlocks } from "./blocks.js";
import { navigateToGoal } from "./navigation.js";

const { goals } = pathfinderPkg;

function checkInventoryAction(isCancelled: () => boolean): void {
  if (isCancelled()) throw new Error("Action interrupted. Check the inventory before retrying.");
}

const ARMOR_EQUIPMENT_SLOTS: Array<{
  slotIndex: number;
  suffix: string;
  destination: "head" | "torso" | "legs" | "feet";
}> = [
  { slotIndex: 5, suffix: "_helmet", destination: "head" },
  { slotIndex: 6, suffix: "_chestplate", destination: "torso" },
  { slotIndex: 7, suffix: "_leggings", destination: "legs" },
  { slotIndex: 8, suffix: "_boots", destination: "feet" },
];

/**
 * Equips the best available armor pieces and off-hand shield from inventory.
 */
export async function equipBestArmorAndShield(
  bot: Bot,
  isCancelled: () => boolean,
): Promise<string[]> {
  const newlyEquipped: string[] = [];
  const inventoryItems = bot.inventory.items();

  for (const { slotIndex, suffix, destination } of ARMOR_EQUIPMENT_SLOTS) {
    const equippedItem = bot.inventory.slots[slotIndex];
    const equippedRank = equippedItem ? getArmorTierRank(equippedItem.name) : 0;
    const bestUpgrade = inventoryItems
      .filter((item) => item.name.endsWith(suffix) && getArmorTierRank(item.name) > equippedRank)
      .sort((a, b) => getArmorTierRank(b.name) - getArmorTierRank(a.name))[0];
    if (bestUpgrade) {
      checkInventoryAction(isCancelled);
      await bot.equip(bestUpgrade, destination).catch(() => {});
      newlyEquipped.push(bestUpgrade.name);
    }
  }

  const offhandItem = bot.inventory.slots[45];
  if (!offhandItem || offhandItem.name !== "shield") {
    const shieldItem = inventoryItems.find((item) => item.name === "shield");
    if (shieldItem) {
      checkInventoryAction(isCancelled);
      await bot.equip(shieldItem, "off-hand").catch(() => {});
      newlyEquipped.push("shield");
    }
  }

  return newlyEquipped;
}

/** Fill all matching slots from one stack before picking up a different material.
 * Only take a result actually returned by the server. */
async function assembleRecipe(
  bot: Bot,
  recipe: ReturnType<Bot["recipesFor"]>[number],
  table: ReturnType<Bot["blockAt"]>,
  cancelled: () => boolean,
  onSubmitted?: () => void,
) {
  if (bot.currentWindow || bot.inventory.selectedItem)
    throw new Error("Close the current window and empty the cursor before crafting.");
  const window = table ? await bot.openBlock(table) : bot.inventory;
  const width = table ? 3 : 2;
  const cursor = () => window.selectedItem;
  const slots = new Map<number, number[]>();
  function add(id: number, slot: number) {
    if (id < 0) return;
    const targets = slots.get(id) ?? [];
    targets.push(slot);
    slots.set(id, targets);
  }
  if (recipe.inShape)
    recipe.inShape.forEach((row, y) => row.forEach((item, x) => add(item.id, 1 + x + y * width)));
  else recipe.ingredients.forEach((item, i) => add(item.id, i + 1));
  const click = async (slot: number, button = 0) => {
    check();
    await bot.clickWindow(slot, button, 0);
    // Paper can send the computed result before the inventory and cursor
    // corrections for that click. Let the correction arrive before changing stacks.
    await delay(85);
    check();
  };
  const check = () => {
    checkInventoryAction(cancelled);
    if ((bot.currentWindow ?? bot.inventory) !== window)
      throw new Error("The crafting window changed.");
  };
  try {
    check();
    if (
      (table && window.type !== "minecraft:crafting") ||
      window.selectedItem ||
      window.slots.slice(1, 1 + width * width).some(Boolean)
    )
      throw new Error("The crafting grid is occupied.");
    for (const [id, targets] of slots) {
      for (let i = 0; i < targets.length; ) {
        check();
        const source = window.slots
          .slice(window.inventoryStart, window.inventoryEnd)
          .find((item) => item?.type === id);
        if (!source)
          throw new Error("The selected ingredients changed. Check the current inventory.");
        const start = source.slot,
          n = Math.min(source.count, targets.length - i);
        onSubmitted?.();
        await click(start);
        for (let placed = 0; placed < n; placed++) {
          check();
          if (cursor()?.type !== id) throw new Error("The crafting cursor changed.");
          await click(targets[i++]!, 1);
        }
        if (cursor()) {
          check();
          await click(start);
        }
      }
    }
    for (let i = 0; i < 20 && window.slots[0]?.type !== recipe.result.id; i++) {
      check();
      await delay(40);
    }
    check();
    if (window.slots[0]?.type !== recipe.result.id || window.slots[0].count !== recipe.result.count)
      throw new Error("No matching output in the crafting grid.");
    const target = window.slots.findIndex(
      (item, i) =>
        i >= window.inventoryStart &&
        i < window.inventoryEnd &&
        (!item ||
          (item.type === recipe.result.id && item.stackSize - item.count >= recipe.result.count)),
    );
    if (target < 0) throw new Error("Free inventory space for the result.");
    await click(0);
    check();
    if (cursor()?.type !== recipe.result.id) throw new Error("Output pickup unconfirmed.");
    await click(target);
    await delay(100);
    check();
  } finally {
    if (table && bot.currentWindow === window) bot.closeWindow(window);
  }
}

/**
 * Crafts ANY valid Minecraft recipe (`batches` iterations) using 2x2 inventory or a nearby /
 * observed `crafting_table`, with PaperMC 1.21.4 cursor put-away and authoritative resync.
 */
export async function craftRecipeBatches(
  bot: Bot,
  itemName: string,
  batches: number,
  isCancelled: () => boolean,
  onSubmitted?: () => void,
  ingredients?: Record<string, number>,
): Promise<{ crafted: number; delta: number; total: number }> {
  const registry = getMinecraftRegistry(bot);
  const itemDefinition = registry.itemsByName[itemName];
  if (!itemDefinition) {
    throw new Error(`Unknown item '${itemName}'`);
  }

  checkInventoryAction(isCancelled);
  await syncInventoryWithServer(bot);
  let craftingTableBlock: ReturnType<Bot["blockAt"]> = null;
  let recipes = bot.recipesFor(itemDefinition.id, null, 1, null);

  if (recipes.length === 0) {
    craftingTableBlock = await approachCraftingTable(bot, isCancelled);
    if (craftingTableBlock) {
      recipes = bot.recipesFor(itemDefinition.id, null, 1, craftingTableBlock);
    }
  }
  if (recipes.length === 0) {
    throw new Error(
      `No craftable recipe for '${itemName}' with current inventory${craftingTableBlock ? " (even with crafting_table)" : " (check ingredients or place a crafting_table)"}.`,
    );
  }

  const countBefore = countInventoryItem(bot, itemName);
  let craftedBatches = 0;
  for (let batchIndex = 0; batchIndex < Math.max(1, batches); batchIndex++) {
    if (isCancelled()) break;
    const currentRecipes = bot.recipesFor(itemDefinition.id, null, 1, craftingTableBlock);
    const recipe = currentRecipes.find((candidate) => {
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
    if (!recipe) {
      if (!craftedBatches)
        throw new Error(
          "The selected ingredients are unavailable. Inspect the recipe and inventory.",
        );
      break;
    }
    checkInventoryAction(isCancelled);
    await assembleRecipe(bot, recipe, craftingTableBlock, isCancelled, onSubmitted);
    craftedBatches += 1;
  }

  // Always force Paper 1.21.4 authoritative sync after 3x3 crafting or when local slot cache lags.
  let countAfter = countInventoryItem(bot, itemName);
  if (craftingTableBlock || countAfter <= countBefore) {
    checkInventoryAction(isCancelled);
    await syncInventoryWithServer(bot);
    countAfter = countInventoryItem(bot, itemName);
  }
  if (craftedBatches > 0 && countAfter <= countBefore) {
    throw new Error(
      `Craft '${itemName}' did not increase inventory (${countBefore} -> ${countAfter})`,
    );
  }
  return {
    crafted: craftedBatches,
    delta: Math.max(0, countAfter - countBefore),
    total: countAfter,
  };
}

/** Leave the machine free to work while the player does something else. */
export async function operateFurnace(
  bot: Bot,
  params: import("../../shared/actions.js").AtomicActionParams,
  context: { isCancelled: () => boolean; onSubmitted?: () => void },
): Promise<BlockActionOutcome> {
  const { isCancelled, onSubmitted } = context;
  const { target, pos, mode = "start", count = 1 } = params;
  if (!pos || !["start", "check", "collect"].includes(mode))
    return { ok: false, summary: "Select a furnace position and start, check or collect." };
  const station = await approachFurnace(bot, isCancelled, pos);
  checkInventoryAction(isCancelled);
  if (!station) return { ok: false, summary: "The selected furnace is absent." };
  const furnace = await bot.openFurnace(station);
  try {
    await delay(220);
    checkInventoryAction(isCancelled);
    const output = furnace.outputItem(),
      input = furnace.inputItem();
    const snapshot = {
      input: input?.name,
      remaining: input?.count ?? 0,
      output: output?.name,
      available: output?.count ?? 0,
      fuel: furnace.fuelItem()?.count ?? 0,
      burning: furnace.fuel > 0,
    };
    if (mode === "check") return { ok: true, summary: "Inspected the furnace.", data: snapshot };
    if (mode === "collect") {
      if (
        !output ||
        output.name !== target ||
        (params.count !== undefined && output.count !== count)
      )
        return {
          ok: false,
          summary: "Check the output and full stack size before collecting.",
          data: snapshot,
        };
      const before = countInventoryItem(bot, output.name);
      const expected = output.count;
      onSubmitted?.();
      await furnace.takeOutput();
      checkInventoryAction(isCancelled);
      await syncInventoryWithServer(bot);
      const received = countInventoryItem(bot, output.name) - before;
      return {
        ok: received === expected,
        summary: `Inventory gained ${received} ${output.name} of ${expected} expected.`,
        data: { received },
      };
    }
    if (!target || !getSmeltOutput(target) || input || output)
      return {
        ok: false,
        summary: "Use an empty compatible furnace and a known input.",
        data: snapshot,
      };
    const registry = getMinecraftRegistry(bot);
    const fuel = pickBestFuelInInventory(bot, params.fuel);
    const source = registry.itemsByName[target];
    if (!source || countInventoryItem(bot, target) < count) throw new Error("Insufficient input.");
    if (!snapshot.fuel && !snapshot.burning) {
      if (!fuel || (params.fuel && fuel !== params.fuel)) throw new Error("Fuel unavailable.");
      const n = Math.ceil(count / fuelCapacity(fuel));
      if (countInventoryItem(bot, fuel) < n + (fuel === target ? count : 0))
        throw new Error("Insufficient fuel.");
      onSubmitted?.();
      await furnace.putFuel(registry.itemsByName[fuel]!.id, null, n);
    }
    checkInventoryAction(isCancelled);
    onSubmitted?.();
    await furnace.putInput(source.id, null, count);
    await delay(180);
    const placed = furnace.inputItem();
    const confirmed = placed?.name === target && placed.count === count;
    return {
      ok: confirmed,
      summary: confirmed
        ? `Loaded ${count} ${target}. Check the output later.`
        : "Input submitted. Inspect this furnace before retrying.",
      data: { pos, expected: getSmeltOutput(target), count, finished: false },
    };
  } finally {
    if (!isCancelled() && bot.currentWindow) furnace.close();
  }
}
function fuelCapacity(name: string) {
  if (name === "coal" || name === "charcoal") return 8;
  if (name === "coal_block") return 80;
  if (name === "lava_bucket") return 100;
  if (name === "stick") return 0.5;
  if (name === "bamboo") return 0.25;
  return 1;
}

/**
 * Inspects, deposits into, or withdraws from any reachable container (chest, barrel, shulker box)
 * and updates `WorldRecord` with the container's live contents.
 */
export async function transferContainerItems(
  bot: Bot,
  options: {
    mode?: string;
    target?: string;
    count?: number;
    pos?: { x: number; y: number; z: number };
    worldRecord: WorldRecord;
    targetChanged?: () => boolean;
    onSubmitted?: () => void;
    unreachable: UnreachableBlocks;
    isCancelled: () => boolean;
  },
): Promise<BlockActionOutcome> {
  const { isCancelled, worldRecord, unreachable } = options;
  const registry = getMinecraftRegistry(bot);
  const mode = (options.mode ?? "inspect").toLowerCase();
  const itemName = options.target?.trim();

  let containerBlock: ReturnType<Bot["blockAt"]> = null;
  if (options.pos) {
    containerBlock = bot.blockAt(
      new Vec3(Math.round(options.pos.x), Math.round(options.pos.y), Math.round(options.pos.z)),
    );
  } else if (mode === "take" && itemName) {
    const remembered = worldRecord.findContainerWithItem(itemName, bot.entity.position, 28);
    if (remembered) containerBlock = bot.blockAt(remembered.pos);
  }
  if (!options.pos && (!containerBlock || !isContainerBlock(containerBlock.name))) {
    const candidates = findReachableBlocks(
      bot,
      unreachable,
      (block) => isContainerBlock(block.name) && block.name !== "ender_chest",
      24,
      4,
    );
    if (candidates.length > 0) containerBlock = bot.blockAt(candidates[0]!);
  }
  if (!containerBlock || !isContainerBlock(containerBlock.name)) {
    return { ok: false, summary: "No reachable chest/barrel/shulker_box found within 24m." };
  }

  if (bot.entity.position.distanceTo(containerBlock.position.offset(0.5, 0.5, 0.5)) > 3.2) {
    const reached = await navigateToGoal(
      bot,
      new goals.GoalNear(
        containerBlock.position.x,
        containerBlock.position.y,
        containerBlock.position.z,
        2.3,
      ),
      { timeoutMs: 8_000, isCancelled },
    );
    if (!reached && bot.entity.position.distanceTo(containerBlock.position) > 4.5) {
      unreachable.mark(containerBlock.position);
      return {
        ok: false,
        summary: `Could not reach ${containerBlock.name} at (${containerBlock.position.x},${containerBlock.position.y},${containerBlock.position.z}).`,
      };
    }
  }
  if (isCancelled() || !bot.entity) return { ok: false, summary: "chest action cancelled." };

  checkInventoryAction(isCancelled);
  await syncInventoryWithServer(bot);
  checkInventoryAction(isCancelled);
  if (bot.blockAt(containerBlock.position)?.name !== containerBlock.name)
    return { ok: false, summary: "The selected container changed. Inspect that location again." };
  if (mode !== "inspect" && mode !== "store" && mode !== "take")
    return { ok: false, summary: "Choose inspect, store or take for a container." };
  // Opening a chest can itself produce a same-state block update. Validate the
  // original reference up to open, then bind the transfer to the server window.
  if (options.targetChanged?.()) return { ok: false, summary: "The selected container changed." };
  const openContainer = await bot.openContainer(containerBlock);
  try {
    await delay(180);
    checkInventoryAction(isCancelled);
    if (
      bot.currentWindow !== openContainer ||
      bot.blockAt(containerBlock.position)?.name !== containerBlock.name
    )
      return { ok: false, summary: "The container closed or changed before the transfer." };
    let movedCount = 0;
    if (mode !== "inspect") {
      if (!itemName) throw new Error("Choose an item to store or take.");
      const inventoryBefore = countInventoryItem(bot, itemName);
      const containerBefore = openContainer
        .containerItems()
        .filter((it) => it.name === itemName)
        .reduce((sum, it) => sum + it.count, 0);
      const depositing = mode === "store";
      const source = depositing ? bot.inventory.items() : openContainer.containerItems();
      const stack = source.find((it) => it.name === itemName);
      const available = depositing ? inventoryBefore : containerBefore;
      const amount = options.count ?? (depositing ? available : Math.min(16, available));
      if (!stack || !Number.isInteger(amount) || amount < 1 || available < amount)
        throw new Error(
          `Need ${amount} ${itemName}, only ${available} available. Nothing transferred.`,
        );
      options.onSubmitted?.();
      if (depositing) await openContainer.deposit(stack.type, null, amount);
      else await openContainer.withdraw(stack.type, null, amount);
      await delay(160);
      const inventoryChange = countInventoryItem(bot, itemName) - inventoryBefore;
      const containerChange =
        openContainer
          .containerItems()
          .filter((it) => it.name === itemName)
          .reduce((sum, it) => sum + it.count, 0) - containerBefore;
      const expected = depositing ? amount : -amount;
      if (
        isCancelled() ||
        bot.currentWindow !== openContainer ||
        inventoryChange !== -expected ||
        containerChange !== expected
      )
        return {
          ok: false,
          summary: `Transfer unconfirmed. ${itemName} changed by ${inventoryChange} in inventory and ${containerChange} in the container. Inspect both before retrying.`,
          data: {
            unconfirmed: true,
            inventory_change: inventoryChange,
            container_change: containerChange,
          },
        };
      movedCount = amount;
    }

    const snapshotTotals: Record<string, number> = {};
    const richItems: Array<ReturnType<typeof extractItemRichInfo>> = [];
    for (const containerItem of openContainer.containerItems()) {
      snapshotTotals[containerItem.name] =
        (snapshotTotals[containerItem.name] ?? 0) + containerItem.count;
      const richInfo = extractItemRichInfo(containerItem, registry, 4);
      if (richInfo) richItems.push(richInfo);
    }
    worldRecord.recordContainerContents(containerBlock.position, snapshotTotals);
    const totalSlots = openContainer.inventoryStart ?? 27;
    const emptySlots = Math.max(0, totalSlots - openContainer.containerItems().length);

    const positionPayload = {
      x: containerBlock.position.x,
      y: containerBlock.position.y,
      z: containerBlock.position.z,
    };
    const contentsSummary =
      Object.entries(snapshotTotals)
        .map(([name, qty]) => `${name}=${qty}`)
        .join(", ") || "empty";

    const summary =
      mode === "store"
        ? `Deposited ${movedCount}x ${itemName ?? "items"} into ${containerBlock.name} at (${positionPayload.x},${positionPayload.y},${positionPayload.z}). Container now holds: ${contentsSummary}.`
        : mode === "take"
          ? `Withdrew ${movedCount}x ${itemName} from ${containerBlock.name} at (${positionPayload.x},${positionPayload.y},${positionPayload.z}). Container now holds: ${contentsSummary}.`
          : `Inspected ${containerBlock.name} at (${positionPayload.x},${positionPayload.y},${positionPayload.z}) (${emptySlots} empty slot(s)): ${contentsSummary}.`;

    return {
      ok: true,
      summary,
      data: {
        mode,
        block: containerBlock.name,
        pos: positionPayload,
        moved: movedCount,
        empty_slots: emptySlots,
        totals: snapshotTotals,
        items: richItems,
      },
    };
  } finally {
    if (!isCancelled() && bot.currentWindow === openContainer) {
      openContainer.close();
      await delay(120);
      if (!isCancelled()) await syncInventoryWithServer(bot);
    }
  }
}

export async function giveItemToPlayer(
  bot: Bot,
  options: {
    player?: string;
    target?: string;
    count?: number;
    isCancelled: () => boolean;
    onCue?: (text: string) => void;
    onGiftTossed?: () => void;
    onSubmitted?: () => void;
  },
): Promise<BlockActionOutcome> {
  const username = options.player?.trim();
  const itemName = options.target?.trim();
  if (!username || !itemName) {
    return { ok: false, summary: "give requires both 'player' and 'target' (item name)." };
  }
  checkInventoryAction(options.isCancelled);
  await syncInventoryWithServer(bot);
  const playerEntity = bot.players[username]?.entity;
  if (!playerEntity) {
    return { ok: false, summary: `Player '${username}' is not visible nearby.` };
  }
  const item = bot.inventory.items().find((entry) => entry.name === itemName);
  if (!item) {
    return { ok: false, summary: `No '${itemName}' in inventory.` };
  }
  if (bot.entity.position.distanceTo(playerEntity.position) > 3.0) {
    await navigateToGoal(
      bot,
      new goals.GoalNear(
        playerEntity.position.x,
        playerEntity.position.y,
        playerEntity.position.z,
        2.3,
      ),
      { timeoutMs: 8_000, isCancelled: options.isCancelled },
    );
  }
  if (options.isCancelled() || !bot.entity) return { ok: false, summary: "give cancelled." };

  const freshPlayerEntity = bot.players[username]?.entity;
  if (!freshPlayerEntity || bot.entity.position.distanceTo(freshPlayerEntity.position) > 5.0) {
    return {
      ok: false,
      summary: `Could not get close enough to ${username} to hand over ${itemName}.`,
    };
  }

  checkInventoryAction(options.isCancelled);
  await bot.lookAt(freshPlayerEntity.position.offset(0, 1.3, 0), true);
  const totalAvailable = countInventoryItem(bot, itemName);
  const isSingleGear =
    itemName.endsWith("_pickaxe") ||
    itemName.endsWith("_sword") ||
    itemName.endsWith("_axe") ||
    itemName.endsWith("_shovel") ||
    itemName.endsWith("_hoe") ||
    itemName.endsWith("_helmet") ||
    itemName.endsWith("_chestplate") ||
    itemName.endsWith("_leggings") ||
    itemName.endsWith("_boots") ||
    itemName === "shield";
  const requestedCount =
    options.count !== undefined
      ? Math.round(options.count)
      : isSingleGear
        ? 1
        : Math.max(1, Math.min(8, Math.ceil(totalAvailable / 2)));
  if (totalAvailable < requestedCount || requestedCount < 1)
    return { ok: false, summary: `Only ${totalAvailable} ${itemName} available. Nothing tossed.` };
  const amountToGive = requestedCount;

  checkInventoryAction(options.isCancelled);
  options.onSubmitted?.();
  await bot.toss(item.type, null, amountToGive);
  options.onGiftTossed?.();
  checkInventoryAction(options.isCancelled);
  await syncInventoryWithServer(bot);

  const remaining = countInventoryItem(bot, itemName);
  options.onCue?.(`Tossed ${amountToGive}x ${itemName} to ${username}`);
  return {
    ok: totalAvailable - remaining === amountToGive,
    summary: `Tossed ${amountToGive}x ${itemName} towards ${username} (remaining=${remaining}). Receipt unconfirmed.`,
    data: {
      player: username,
      item: itemName,
      tossed: amountToGive,
      receipt_confirmed: false,
      remaining,
    },
  };
}

export async function dropInventoryItem(
  bot: Bot,
  options: {
    target?: string;
    count?: number;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
  },
): Promise<BlockActionOutcome> {
  const itemName = options.target?.trim();
  if (!itemName) {
    return { ok: false, summary: "drop requires 'target' (item name)." };
  }
  checkInventoryAction(options.isCancelled);
  await syncInventoryWithServer(bot);
  const item = bot.inventory.items().find((entry) => entry.name === itemName);
  if (!item) {
    return { ok: false, summary: `No '${itemName}' in inventory to drop.` };
  }
  const totalAvailable = countInventoryItem(bot, itemName);
  if (options.count !== undefined && totalAvailable < options.count)
    return { ok: false, summary: "Insufficient items. Nothing dropped." };
  const amountToDrop = Math.max(
    1,
    Math.min(totalAvailable, Math.round(options.count ?? totalAvailable)),
  );
  checkInventoryAction(options.isCancelled);
  options.onSubmitted?.();
  await bot.toss(item.type, null, amountToDrop);
  checkInventoryAction(options.isCancelled);
  await syncInventoryWithServer(bot);
  const remaining = countInventoryItem(bot, itemName);
  return {
    ok: true,
    summary: `Dropped ${amountToDrop}x ${itemName} (remaining=${remaining}).`,
    data: { item: itemName, dropped: amountToDrop, remaining },
  };
}

export async function equipSpecificItem(
  bot: Bot,
  options: { target?: string; slot?: string | number; isCancelled: () => boolean },
): Promise<BlockActionOutcome> {
  const itemName = options.target?.trim();
  if (!itemName) {
    return { ok: false, summary: "equip requires 'target' (item name from inventory)." };
  }
  checkInventoryAction(options.isCancelled);
  await syncInventoryWithServer(bot);
  const item = bot.inventory.items().find((entry) => entry.name === itemName);
  if (!item) {
    return { ok: false, summary: `No '${itemName}' in inventory to equip.` };
  }
  const validDestinations = new Set(["hand", "off-hand", "head", "torso", "legs", "feet"]);
  const destination = (
    typeof options.slot === "string" && validDestinations.has(options.slot) ? options.slot : "hand"
  ) as "hand" | "off-hand" | "head" | "torso" | "legs" | "feet";
  checkInventoryAction(options.isCancelled);
  await bot.equip(item, destination);
  return {
    ok: true,
    summary: `Equipped ${itemName} into ${destination}.`,
    data: { item: itemName, slot: destination },
  };
}

export async function useEquippedItem(
  bot: Bot,
  options: {
    onSubmitted?: () => void;
    target?: string;
    pos?: { x: number; y: number; z: number };
    isCancelled: () => boolean;
  },
): Promise<BlockActionOutcome> {
  const itemName = options.target?.trim() ?? bot.heldItem?.name;
  if (!itemName) {
    return { ok: false, summary: "use requires 'target' (item name) or a held item." };
  }
  checkInventoryAction(options.isCancelled);
  await syncInventoryWithServer(bot);
  const item = bot.inventory.items().find((entry) => entry.name === itemName);
  if (!item) {
    return { ok: false, summary: `No '${itemName}' in inventory to use.` };
  }
  checkInventoryAction(options.isCancelled);
  await bot.equip(item, "hand");
  if (options.isCancelled()) return { ok: false, summary: "use cancelled." };

  if (
    isEdibleItem(bot, itemName) ||
    itemName === "milk_bucket" ||
    itemName === "potion" ||
    itemName === "honey_bottle"
  ) {
    options.onSubmitted?.();
    await bot.consume();
    checkInventoryAction(options.isCancelled);
    await syncInventoryWithServer(bot);
    return {
      ok: true,
      summary: `Consumed ${itemName} (hp=${Math.round(bot.health)}/20, food=${Math.round(bot.food)}/20).`,
      data: { item: itemName, health: Math.round(bot.health), food: Math.round(bot.food) },
    };
  }

  if (options.pos) {
    const targetPosition = new Vec3(
      Math.round(options.pos.x),
      Math.round(options.pos.y),
      Math.round(options.pos.z),
    );
    if (bot.entity.position.distanceTo(targetPosition) > 4.0) {
      await navigateToGoal(
        bot,
        new goals.GoalNear(targetPosition.x, targetPosition.y, targetPosition.z, 2.8),
        { timeoutMs: 6_000, isCancelled: options.isCancelled },
      );
    }
    const targetBlock = bot.blockAt(targetPosition);
    if (targetBlock && targetBlock.name !== "air") {
      checkInventoryAction(options.isCancelled);
      await bot.lookAt(targetPosition.offset(0.5, 0.5, 0.5), true);
      checkInventoryAction(options.isCancelled);
      options.onSubmitted?.();
      await bot.activateBlock(targetBlock);
      await delay(160);
      checkInventoryAction(options.isCancelled);
      await syncInventoryWithServer(bot);
      const openWindow = summarizeOpenWindow(bot);
      return {
        ok: true,
        summary: `Used ${itemName} on ${targetBlock.name} at (${targetPosition.x}, ${targetPosition.y}, ${targetPosition.z}).`,
        data: {
          item: itemName,
          pos: options.pos,
          ...(openWindow ? { open_window: openWindow } : {}),
        },
      };
    }
  }

  checkInventoryAction(options.isCancelled);
  options.onSubmitted?.();
  bot.activateItem();
  await delay(320);
  checkInventoryAction(options.isCancelled);
  try {
    bot.deactivateItem();
  } catch {
    // Ignore deactivate errors on instant-use items.
  }
  await syncInventoryWithServer(bot);
  const openWindow = summarizeOpenWindow(bot);
  return {
    ok: true,
    summary: openWindow
      ? `Used ${itemName} and opened window '${openWindow.title}'.`
      : `Used ${itemName}.`,
    data: { item: itemName, ...(openWindow ? { open_window: openWindow } : {}) },
  };
}

export async function interactWithOpenWindow(
  bot: Bot,
  options: {
    mode?: string;
    slot?: string | number;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
  },
): Promise<BlockActionOutcome> {
  const registry = getMinecraftRegistry(bot);
  const mode = (options.mode ?? "inspect").toLowerCase();
  const activeWindow = bot.currentWindow;

  if (mode === "close") {
    if (!activeWindow) return { ok: true, summary: "No open window to close." };
    checkInventoryAction(options.isCancelled);
    bot.closeWindow(activeWindow);
    await delay(120);
    checkInventoryAction(options.isCancelled);
    await syncInventoryWithServer(bot);
    return { ok: true, summary: "Closed active GUI window." };
  }
  if (!activeWindow) {
    return { ok: false, summary: "No server GUI / container window is currently open." };
  }
  if (mode === "inspect") {
    const windowSummary = summarizeOpenWindow(bot)!;
    return {
      ok: true,
      summary: `Open window '${windowSummary.title}' (${windowSummary.slots.length} non-empty slot(s)).`,
      data: windowSummary as unknown as Record<string, unknown>,
    };
  }
  if (["click", "right_click", "quick_move"].includes(mode)) {
    const slotIndex =
      typeof options.slot === "number" ? Math.round(options.slot) : Number(options.slot);
    if (!Number.isFinite(slotIndex) || slotIndex < 0 || slotIndex >= activeWindow.slots.length) {
      return {
        ok: false,
        summary: `Invalid window slot '${String(options.slot)}' (valid range 0..${activeWindow.slots.length - 1}).`,
      };
    }
    const clickedItem = extractItemRichInfo(activeWindow.slots[slotIndex], registry, 4);
    checkInventoryAction(options.isCancelled);
    if (bot.currentWindow !== activeWindow) throw new Error("Window changed.");
    options.onSubmitted?.();
    await bot.clickWindow(slotIndex, mode === "right_click" ? 1 : 0, mode === "quick_move" ? 1 : 0);
    await delay(220);
    checkInventoryAction(options.isCancelled);
    await syncInventoryWithServer(bot);
    const updatedWindow = summarizeOpenWindow(bot);
    return {
      ok: true,
      summary: `Clicked slot ${slotIndex} (${clickedItem?.custom_name ?? clickedItem?.name ?? "empty"}).`,
      data: {
        clicked_slot: slotIndex,
        clicked_item: clickedItem,
        window_still_open: Boolean(updatedWindow),
        ...(updatedWindow ? { open_window: updatedWindow } : {}),
      },
    };
  }
  return { ok: false, summary: `Unknown window mode '${mode}' (use inspect | click | close).` };
}

async function approachCraftingTable(bot: Bot, isCancelled: () => boolean) {
  const table = bot.findBlock({
    matching: (block) => block.name === "crafting_table",
    maxDistance: 20,
  });
  if (!table) return null;
  const { x, y, z } = table.position;
  if (bot.entity.position.distanceTo(table.position) > 3.5)
    await navigateToGoal(bot, new goals.GoalNear(x, y, z, 2), { timeoutMs: 8000, isCancelled });
  const current = bot.blockAt(table.position);
  return current?.name === "crafting_table" && bot.entity.position.distanceTo(table.position) <= 4.5
    ? current
    : null;
}

async function approachFurnace(
  bot: Bot,
  isCancelled: () => boolean,
  position: { x: number; y: number; z: number },
) {
  const pos = new Vec3(position.x, position.y, position.z);
  const furnace = bot.blockAt(pos);
  if (!furnace || !isFurnaceBlock(furnace.name)) return null;
  if (bot.entity.position.distanceTo(pos) > 3.5)
    await navigateToGoal(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 2), {
      timeoutMs: 8000,
      isCancelled,
    });
  const current = bot.blockAt(pos);
  return current?.name === furnace.name && bot.entity.position.distanceTo(pos) <= 4.5
    ? current
    : null;
}
