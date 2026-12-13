/**
 * Action Skill (`action/skills/furnace.ts`) — Furnace / Blast Furnace / Smoker inspection,
 * fuel/input loading, and output collection.
 *
 * Responsibility: Validate furnace-type compatibility (`isSmeltableInFurnaceType`), use exact
 * single-source fuel burn values (`getFuelBurnItems`), read player slots directly from the open
 * furnace window (never calling `syncInventoryWithServer` while a window is open), and tolerate
 * in-flight extra smelted outputs cleanly.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { isFurnaceBlock } from "../../knowledge/blocks.js";
import {
  getFuelBurnItems,
  getSmeltOutput,
  isSmeltableInFurnaceType,
  pickBestFuelInInventory,
} from "../../knowledge/items.js";
import type { ServerRecipeRecord } from "../../knowledge/recipes.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { readCarriedItems } from "../../observation/read/inventory.js";
import type { AtomicActionParams } from "../../shared/actions.js";
import { delay } from "../../shared/timing.js";
import { waitForWindowSlotSync } from "../inventory_resync.js";
import type { BlockActionOutcome } from "./blocks.js";
import { approachBlockWithinReach } from "./navigation.js";

function checkFurnaceActive(isCancelled: () => boolean): void {
  if (isCancelled()) throw new Error("Action interrupted. Check the furnace before retrying.");
}

function countOpenPlayerItem(bot: Bot, itemName: string): number {
  return readCarriedItems(bot)
    .filter((item) => item.name === itemName)
    .reduce((sum, item) => sum + item.count, 0);
}

/**
 * Operates a furnace, blast_furnace, or smoker (`check`, `start`, `collect`) without blocking
 * the companion while smelting runs in the background.
 */
export async function operateFurnace(
  bot: Bot,
  params: AtomicActionParams,
  context: {
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
    serverRecipes?: readonly ServerRecipeRecord[];
  },
): Promise<BlockActionOutcome> {
  const { isCancelled, onSubmitted, markProgress, serverRecipes } = context;
  const { target, pos, mode = "start", count = 1 } = params;
  if (!pos || !["start", "check", "collect"].includes(mode)) {
    return { ok: false, summary: "Select a furnace position and start, check or collect." };
  }

  const blockPos = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
  const station = bot.blockAt(blockPos);
  if (!station || !isFurnaceBlock(station.name)) {
    return { ok: false, summary: "The selected furnace is absent." };
  }

  const reached = await approachBlockWithinReach(bot, blockPos, {
    walkThreshold: 3.5,
    standDistance: 2,
    maxReach: 4.5,
    timeoutMs: 8_000,
    isCancelled,
  });
  checkFurnaceActive(isCancelled);
  const freshStation = bot.blockAt(blockPos);
  if (!reached || !freshStation || freshStation.name !== station.name) {
    return { ok: false, summary: "The selected furnace is unreachable or changed." };
  }

  const furnace = await bot.openFurnace(freshStation);
  try {
    await waitForWindowSlotSync(bot, furnace.id, 220);
    checkFurnaceActive(isCancelled);
    const output = furnace.outputItem();
    const input = furnace.inputItem();
    const snapshot = {
      station: freshStation.name,
      input: input?.name,
      remaining: input?.count ?? 0,
      output: output?.name,
      available: output?.count ?? 0,
      fuel: furnace.fuelItem()?.count ?? 0,
      burning: furnace.fuel > 0,
    };

    if (mode === "check") {
      return { ok: true, summary: "Inspected the furnace.", data: snapshot };
    }

    if (mode === "collect") {
      if (!output) {
        return {
          ok: false,
          summary: "No smelted output ready in the furnace yet.",
          data: snapshot,
        };
      }
      if (target && output.name !== target) {
        return {
          ok: false,
          summary: `Furnace output holds ${output.name} (x${output.count}), not ${target}.`,
          data: snapshot,
        };
      }
      if (
        params.count !== undefined &&
        (output.count < count || output.count > count + (snapshot.burning ? 1 : 0))
      ) {
        return {
          ok: false,
          summary: `Furnace output holds ${output.count} ${output.name}, which does not match requested ${count} (taking output collects the full stack).`,
          data: snapshot,
        };
      }
      const outputName = output.name;
      const before = countOpenPlayerItem(bot, outputName);
      const expectedMin = output.count;
      onSubmitted?.();
      await furnace.takeOutput();
      await waitForWindowSlotSync(bot, furnace.id, 220);
      checkFurnaceActive(isCancelled);
      markProgress?.();
      const received = countOpenPlayerItem(bot, outputName) - before;
      // An active furnace can finish +1 item mid-take; accept received >= expectedMin cleanly.
      const ok = received >= expectedMin;
      return {
        ok,
        summary: `Inventory gained ${received} ${outputName} (expected at least ${expectedMin}).`,
        data: { item: outputName, received, expected_min: expectedMin },
      };
    }

    // mode === "start"
    const smeltOutput = target ? getSmeltOutput(target, serverRecipes) : null;
    if (!target || !smeltOutput || !isSmeltableInFurnaceType(freshStation.name, target)) {
      return {
        ok: false,
        summary: `${target ?? "input"} cannot be smelted in ${freshStation.name}.`,
        data: snapshot,
      };
    }
    if ((input && input.name !== target) || (output && output.name !== smeltOutput)) {
      return {
        ok: false,
        summary: "Furnace holds a different item/output. Collect or choose an empty furnace.",
        data: snapshot,
      };
    }

    const registry = getMinecraftRegistry(bot);
    const carried = readCarriedItems(bot);
    const fuel = pickBestFuelInInventory(bot, params.fuel, carried);
    const source = registry.itemsByName[target];
    if (!source || countOpenPlayerItem(bot, target) < count) {
      throw new Error("Insufficient input.");
    }
    if (!snapshot.fuel && !snapshot.burning) {
      if (!fuel || (params.fuel && fuel !== params.fuel)) {
        throw new Error("Fuel unavailable.");
      }
      const burnItemsPerFuel = getFuelBurnItems(fuel);
      if (burnItemsPerFuel <= 0) throw new Error(`'${fuel}' is not valid furnace fuel.`);
      const fuelNeeded = Math.ceil(count / burnItemsPerFuel);
      if (countOpenPlayerItem(bot, fuel) < fuelNeeded + (fuel === target ? count : 0)) {
        throw new Error("Insufficient fuel.");
      }
      onSubmitted?.();
      await furnace.putFuel(registry.itemsByName[fuel]!.id, null, fuelNeeded);
      await waitForWindowSlotSync(bot, furnace.id, 160);
    }
    checkFurnaceActive(isCancelled);
    const inputBefore = furnace.inputItem()?.count ?? 0;
    onSubmitted?.();
    await furnace.putInput(source.id, null, count);
    await waitForWindowSlotSync(bot, furnace.id, 200);
    await delay(60);
    markProgress?.();
    const placed = furnace.inputItem();
    const confirmed =
      placed?.name === target &&
      (placed.count >= inputBefore + count - 1 || furnace.fuel > 0);
    return {
      ok: confirmed,
      summary: confirmed
        ? `Loaded ${count} ${target} into ${freshStation.name}. Check the output later.`
        : "Input submitted. Inspect this furnace before retrying.",
      data: { pos: blockPos, expected: smeltOutput, count, finished: false },
    };
  } finally {
    if (bot.currentWindow) {
      try {
        furnace.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}
