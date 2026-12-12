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
import { type BlockActionOutcome, findReachableBlocks, placeItemOnNearbyGround } from "./blocks.js";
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

/**
 * Crafts ANY valid Minecraft recipe (`batches` iterations) using 2x2 inventory or a nearby /
 * carried `crafting_table`, with PaperMC 1.21.4 cursor put-away and authoritative resync.
 */
export async function craftRecipeBatches(
  bot: Bot,
  itemName: string,
  batches: number,
  isCancelled: () => boolean,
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
    craftingTableBlock = await ensureStationNearby(bot, "crafting_table", isCancelled);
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
    const recipe = currentRecipes[0];
    if (!recipe) break;
    await bot.craft(recipe, 1, craftingTableBlock ?? undefined);
    await delay(160);
    if (bot.inventory.selectedItem) {
      checkInventoryAction(isCancelled);
      await bot
        .putSelectedItemRange(
          bot.inventory.inventoryStart,
          bot.inventory.inventoryEnd,
          bot.inventory,
          null,
        )
        .catch(() => {});
      await delay(100);
    }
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

/**
 * Smelts/cooks ANY smeltable item in a nearby `furnace`, `blast_furnace`, or `smoker`
 * (or places a carried furnace), reusing active fuel cleanly and resyncing inventory.
 */
export async function smeltInFurnace(
  bot: Bot,
  inputName: string,
  count: number,
  isCancelled: () => boolean,
  preferredFuel?: string,
): Promise<{ smelted: number; output: string }> {
  const registry = getMinecraftRegistry(bot);
  const inputDefinition = registry.itemsByName[inputName];
  if (!inputDefinition) throw new Error(`Unknown smelt input '${inputName}'`);

  const expectedOutput = getSmeltOutput(inputName);
  if (!expectedOutput) {
    throw new Error(`'${inputName}' is not a known smeltable/cookable input.`);
  }

  checkInventoryAction(isCancelled);
  await syncInventoryWithServer(bot);
  const fuelName = pickBestFuelInInventory(bot, preferredFuel);
  if (!fuelName) throw new Error("No valid furnace fuel in inventory");
  const fuelDefinition = registry.itemsByName[fuelName];
  if (!fuelDefinition) throw new Error(`Unknown fuel item '${fuelName}'`);

  const furnaceBlock = await ensureFurnaceNearby(bot, isCancelled);
  if (!furnaceBlock) {
    throw new Error("No furnace/blast_furnace/smoker available nearby or in inventory");
  }

  checkInventoryAction(isCancelled);
  const furnace = await bot.openFurnace(furnaceBlock);
  try {
    await delay(220);
    const batchCount = Math.min(Math.max(1, count), countInventoryItem(bot, inputName), 8);
    if (batchCount <= 0) {
      throw new Error(`No '${inputName}' available in inventory for smelting`);
    }

    // Reuse existing fuel already burning or sitting in the fuel slot instead of throwing `destination full`.
    const existingFuel = furnace.fuelItem();
    const hasActiveBurn = typeof furnace.fuel === "number" && furnace.fuel > 0;
    const desiredFuelCount = Math.min(
      Math.max(1, Math.ceil(batchCount / 4)),
      countInventoryItem(bot, fuelName),
    );
    if (!existingFuel && !hasActiveBurn) {
      checkInventoryAction(isCancelled);
      await furnace.putFuel(fuelDefinition.id, null, desiredFuelCount);
      await delay(180);
    } else if (
      existingFuel &&
      existingFuel.type === fuelDefinition.id &&
      existingFuel.count < desiredFuelCount
    ) {
      checkInventoryAction(isCancelled);
      await furnace
        .putFuel(fuelDefinition.id, null, desiredFuelCount - existingFuel.count)
        .catch(() => {});
      await delay(160);
    }

    // Clear foreign input or output slots before inserting our smelting batch.
    const existingInput = furnace.inputItem();
    if (existingInput && existingInput.type !== inputDefinition.id) {
      checkInventoryAction(isCancelled);
      await furnace.takeInput();
      await delay(160);
    }
    const existingOutput = furnace.outputItem();
    if (existingOutput && existingOutput.name !== expectedOutput) {
      checkInventoryAction(isCancelled);
      await furnace.takeOutput();
      await delay(160);
    }

    const outputCountBefore =
      furnace.outputItem()?.name === expectedOutput ? (furnace.outputItem()?.count ?? 0) : 0;
    checkInventoryAction(isCancelled);
    await furnace.putInput(inputDefinition.id, null, batchCount);

    let smeltedCount = 0;
    const deadlineMs = Date.now() + batchCount * 11_500 + 3_500;
    while (smeltedCount < batchCount && Date.now() < deadlineMs && !isCancelled()) {
      await delay(1_100);
      const outputItem = furnace.outputItem();
      if (outputItem && outputItem.count >= outputCountBefore + batchCount) {
        checkInventoryAction(isCancelled);
        await furnace.takeOutput();
        smeltedCount = outputItem.count - outputCountBefore;
        break;
      }
    }
    if (smeltedCount === 0 && furnace.outputItem()) {
      const outputItem = furnace.outputItem()!;
      if (outputItem.count > outputCountBefore) {
        checkInventoryAction(isCancelled);
        await furnace.takeOutput();
        smeltedCount = outputItem.count - outputCountBefore;
      }
    }
    return { smelted: smeltedCount, output: expectedOutput };
  } finally {
    if (!isCancelled()) {
      furnace.close();
      await delay(120);
      if (!isCancelled()) await syncInventoryWithServer(bot);
    }
  }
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
  if (!containerBlock || !isContainerBlock(containerBlock.name)) {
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
  const openContainer = await bot.openContainer(containerBlock);
  try {
    await delay(180);
    let movedCount = 0;

    if (mode === "store") {
      if (itemName) {
        const matchingItem = bot.inventory.items().find((item) => item.name === itemName);
        if (!matchingItem) {
          throw new Error(`No '${itemName}' in inventory to deposit.`);
        }
        const totalAvailable = countInventoryItem(bot, itemName);
        const amountToDeposit = Math.max(
          1,
          Math.min(totalAvailable, Math.round(options.count ?? totalAvailable)),
        );
        checkInventoryAction(isCancelled);
        await openContainer.deposit(matchingItem.type, null, amountToDeposit);
        movedCount = amountToDeposit;
      } else {
        // Deposit excess stacks (> 32 of common stackable blocks) when no specific item was passed.
        for (const item of bot.inventory.items()) {
          if (item.count > 32 && !isEdibleItem(bot, item.name) && item.name !== "torch") {
            const excessAmount = item.count - 16;
            checkInventoryAction(isCancelled);
            await openContainer.deposit(item.type, null, excessAmount).catch(() => {});
            movedCount += excessAmount;
          }
        }
      }
      await delay(160);
    } else if (mode === "take") {
      if (!itemName) {
        throw new Error("chest mode='take' requires 'target' (item name to withdraw).");
      }
      const containerMatches = openContainer
        .containerItems()
        .filter((item) => item.name === itemName);
      const availableInContainer = containerMatches.reduce((sum, item) => sum + item.count, 0);
      if (availableInContainer === 0 || !containerMatches[0]) {
        throw new Error(`Container has no '${itemName}'.`);
      }
      const amountToWithdraw = Math.max(
        1,
        Math.min(
          availableInContainer,
          Math.round(options.count ?? Math.min(availableInContainer, 16)),
        ),
      );
      checkInventoryAction(isCancelled);
      await openContainer.withdraw(containerMatches[0].type, null, amountToWithdraw);
      movedCount = amountToWithdraw;
      await delay(160);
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
    if (!isCancelled()) {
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
  const amountToGive = Math.max(1, Math.min(totalAvailable, requestedCount));

  checkInventoryAction(options.isCancelled);
  await bot.toss(item.type, null, amountToGive);
  checkInventoryAction(options.isCancelled);
  options.onGiftTossed?.();
  bot.setControlState("back", true);
  await delay(360);
  checkInventoryAction(options.isCancelled);
  bot.setControlState("back", false);
  await syncInventoryWithServer(bot);

  const remaining = countInventoryItem(bot, itemName);
  options.onCue?.(`Tossed ${amountToGive}x ${itemName} to ${username}`);
  return {
    ok: true,
    summary: `Gave ${amountToGive}x ${itemName} to ${username} (remaining=${remaining}).`,
    data: {
      player: username,
      item: itemName,
      given: amountToGive,
      remaining,
    },
  };
}

export async function dropInventoryItem(
  bot: Bot,
  options: { target?: string; count?: number; isCancelled: () => boolean },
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
  const amountToDrop = Math.max(
    1,
    Math.min(totalAvailable, Math.round(options.count ?? totalAvailable)),
  );
  checkInventoryAction(options.isCancelled);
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
  options: { mode?: string; slot?: string | number; isCancelled: () => boolean },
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
  if (mode === "click") {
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
    await bot.clickWindow(slotIndex, 0, 0);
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

async function ensureStationNearby(
  bot: Bot,
  stationName: "crafting_table" | "furnace",
  isCancelled: () => boolean,
): Promise<ReturnType<Bot["blockAt"]>> {
  const existingBlock = bot.findBlock({
    matching: (block) => block.name === stationName,
    maxDistance: 20,
  });
  if (existingBlock) {
    if (bot.entity.position.distanceTo(existingBlock.position) > 3.5) {
      await navigateToGoal(
        bot,
        new goals.GoalNear(
          existingBlock.position.x,
          existingBlock.position.y,
          existingBlock.position.z,
          2.2,
        ),
        { timeoutMs: 8_000, isCancelled },
      );
    }
    return existingBlock;
  }
  if (countInventoryItem(bot, stationName) === 0 || isCancelled()) {
    return null;
  }
  const placedPosition = await placeItemOnNearbyGround(bot, stationName, isCancelled);
  return placedPosition ? bot.blockAt(placedPosition) : null;
}

async function ensureFurnaceNearby(
  bot: Bot,
  isCancelled: () => boolean,
): Promise<ReturnType<Bot["blockAt"]>> {
  const existingFurnace = bot.findBlock({
    matching: (block) => isFurnaceBlock(block.name),
    maxDistance: 20,
  });
  if (existingFurnace) {
    if (bot.entity.position.distanceTo(existingFurnace.position) > 3.5) {
      await navigateToGoal(
        bot,
        new goals.GoalNear(
          existingFurnace.position.x,
          existingFurnace.position.y,
          existingFurnace.position.z,
          2.2,
        ),
        { timeoutMs: 8_000, isCancelled },
      );
    }
    return existingFurnace;
  }
  for (const furnaceName of ["furnace", "smoker", "blast_furnace"] as const) {
    if (countInventoryItem(bot, furnaceName) > 0 && !isCancelled()) {
      const placedPosition = await placeItemOnNearbyGround(bot, furnaceName, isCancelled);
      if (placedPosition) return bot.blockAt(placedPosition);
    }
  }
  return null;
}
