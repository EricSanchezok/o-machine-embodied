/**
 * Tier-1 Combat/Survival Skill (`action/skills/combat/consume.ts`) — Interactable-safe consumable
 * activation (`food`, `golden_apple`, `enchanted_golden_apple`, `potion`, `milk_bucket`,
 * `honey_bottle`). Automatically aims clear of nearby doors, containers, workstations, and
 * villagers on the crosshair so right-click eats/drinks instead of toggling world blocks.
 */

import type { Bot } from "mineflayer";

import { classifyInteractableBlock } from "../../../knowledge/blocks.js";
import { ALWAYS_CONSUMABLE_ITEMS } from "../../../knowledge/combat.js";
import { isEdibleItem } from "../../../knowledge/items.js";
import { readCarriedItems } from "../../../observation/read/inventory.js";
import { delay } from "../../../shared/timing.js";
import { aimAnglesImmediate } from "../../kinematics.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";

const RIGHT_CLICK_INTERACTABLE_ENTITIES = new Set([
  "villager",
  "wandering_trader",
  "armor_stand",
  "horse",
  "donkey",
  "mule",
  "camel",
  "llama",
  "trader_llama",
  "boat",
  "chest_boat",
  "minecart",
  "chest_minecart",
  "hopper_minecart",
  "furnace_minecart",
  "item_frame",
  "glow_item_frame",
]);

function hasInteractableEntityInCrosshair(bot: Bot): boolean {
  if (!bot.entity) return false;
  const yaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
  const pitch = Number.isFinite(bot.entity.pitch) ? bot.entity.pitch : 0;
  const lookX = -Math.sin(yaw) * Math.cos(pitch);
  const lookY = Math.sin(pitch);
  const lookZ = -Math.cos(yaw) * Math.cos(pitch);
  const eye = bot.entity.position.offset(0, 1.62, 0);
  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity || !entity.isValid || entity === bot.entity || !entity.position) continue;
    if (!entity.name || !RIGHT_CLICK_INTERACTABLE_ENTITIES.has(entity.name)) continue;
    const center = entity.position.offset(0, (entity.height ?? 1.4) / 2, 0);
    const delta = center.minus(eye);
    const dist = delta.norm();
    if (dist < 0.1 || dist > 4.5) continue;
    const dot = (delta.x * lookX + delta.y * lookY + delta.z * lookZ) / dist;
    if (dot > 0.85) return true;
  }
  return false;
}

async function aimClearOfInteractablesForConsume(bot: Bot): Promise<boolean> {
  if (!bot.entity) return false;
  const isCursorInteractable = (): boolean => {
    const cursorBlock =
      typeof bot.blockAtCursor === "function" ? bot.blockAtCursor(5) : null;
    if (cursorBlock && classifyInteractableBlock(cursorBlock.name) !== null) return true;
    return hasInteractableEntityInCrosshair(bot);
  };
  if (!isCursorInteractable()) return false;

  const baseYaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
  const candidates: ReadonlyArray<[number, number]> = [
    [baseYaw, 0.78],
    [baseYaw, -0.78],
    [baseYaw + Math.PI / 2, 0.55],
    [baseYaw - Math.PI / 2, 0.55],
    [baseYaw + Math.PI, 0.55],
  ];
  for (const [yaw, pitch] of candidates) {
    await aimAnglesImmediate(bot, yaw, pitch);
    if (!isCursorInteractable()) {
      await delay(50);
      return true;
    }
  }
  await delay(50);
  return true;
}

/**
 * Consumes combat/survival items including always-edible items (`golden_apple`,
 * `enchanted_golden_apple`, `potion`, `milk_bucket`, `honey_bottle`) even when hunger is 20/20.
 */
export async function consumeSurvivalItem(
  bot: Bot,
  itemName: string,
  options: { isCancelled: () => boolean; markProgress?: () => void; onSubmitted?: () => void },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Consume cancelled." };
  }
  const carried = readCarriedItems(bot);
  const item = carried.find((i) => i.name === itemName);
  if (!item) {
    return { ok: false, summary: `${itemName} is not in inventory.` };
  }
  const canAlwaysConsume = ALWAYS_CONSUMABLE_ITEMS.has(itemName);
  if (!canAlwaysConsume && isEdibleItem(bot, itemName) && (bot.food ?? 20) >= 20) {
    return { ok: false, summary: `Hunger is full (20/20); cannot eat ${itemName}.` };
  }

  const countBefore = carried.filter((i) => i.name === itemName).reduce((s, i) => s + i.count, 0);
  await bot.equip(item, "hand").catch(() => {});
  await delay(50);
  if (options.isCancelled()) {
    return { ok: false, summary: `Consumption of ${itemName} interrupted before starting.` };
  }
  await aimClearOfInteractablesForConsume(bot);
  if (options.isCancelled()) {
    return { ok: false, summary: `Consumption of ${itemName} interrupted before starting.` };
  }
  options.onSubmitted?.();
  const countNow = () =>
    readCarriedItems(bot)
      .filter((i) => i.name === itemName)
      .reduce((s, i) => s + i.count, 0);
  const manualHoldConsume = async () => {
    // Java 1.21.4 eating/drinking takes 32 ticks (1600ms) + WAN RTT; allow 2450ms hold.
    bot.activateItem();
    try {
      const deadline = Date.now() + 2_450;
      while (!options.isCancelled() && Date.now() < deadline) {
        if (countNow() < countBefore) break;
        await delay(50);
      }
    } finally {
      try {
        bot.deactivateItem();
      } catch {
        // Ignore release errors.
      }
    }
  };

  // Mineflayer's `bot.consume()` rejects always-edible items like `golden_apple` when food == 20.
  if (canAlwaysConsume && (bot.food ?? 20) >= 20) {
    await manualHoldConsume();
    options.markProgress?.();
  } else {
    try {
      await bot.consume();
      options.markProgress?.();
    } catch {
      await manualHoldConsume();
    }
  }
  // Allow up to 250ms for the server's `set_slot` packet to settle over WAN before verifying count.
  let countAfter = countNow();
  if (countAfter >= countBefore && !options.isCancelled()) {
    const settleDeadline = Date.now() + 250;
    while (Date.now() < settleDeadline && countAfter >= countBefore) {
      await delay(50);
      countAfter = countNow();
    }
  }
  if (countAfter < countBefore) {
    return {
      ok: true,
      summary: `Consumed ${itemName}.`,
      data: { item: itemName, remaining: countAfter, food: bot.food ?? null },
    };
  }
  if (options.isCancelled()) {
    return { ok: false, summary: `Consumption of ${itemName} interrupted before finishing.` };
  }
  if (!canAlwaysConsume && (bot.food ?? 20) >= 20) {
    return { ok: false, summary: `Hunger reached full (20/20); ${itemName} was not consumed.` };
  }
  return {
    ok: false,
    summary: `Could not confirm consumption of ${itemName} (count stayed ${countBefore}, food=${bot.food ?? "?"}/20); check if interrupted or blocked.`,
  };
}
