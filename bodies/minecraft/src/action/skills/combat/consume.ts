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
import {
  assessCurrentFooting,
  evaluateLocalCombatStep,
  hostilesToTacticalThreats,
} from "../../../observation/read/tactical_terrain.js";
import { findNearestHostiles } from "../../../observation/read/threats.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
import { aimAnglesImmediate } from "../../kinematics.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { repositionTactically, tryPlaceTacticalObstacle } from "./tactical_reposition.js";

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
 * Under active combat pressure, creates brief separation/cover first and walks smoothly away from
 * close threats while eating instead of standing frozen as a stationary target.
 */
export async function consumeSurvivalItem(
  bot: Bot,
  itemName: string,
  options: {
    store?: ObservationStore;
    isCancelled: () => boolean;
    markProgress?: () => void;
    onSubmitted?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Consume cancelled.", disposition: "benign" };
  }
  const carried = readCarriedItems(bot);
  const item = carried.find((i) => i.name === itemName);
  if (!item) {
    return { ok: false, summary: `${itemName} is not in inventory.` };
  }
  const canAlwaysConsume = ALWAYS_CONSUMABLE_ITEMS.has(itemName);
  if (!canAlwaysConsume && isEdibleItem(bot, itemName) && (bot.food ?? 20) >= 20) {
    return {
      ok: false,
      summary: `Hunger is full (20/20); cannot eat ${itemName}.`,
      disposition: "benign",
    };
  }

  // Combat safety pre-step: if an active hostile is pressing close (<= 4.5m) OR an archer has
  // clear ranged LOS within 14m, quickly peel to cover/separation (or drop 1 safe temporary
  // obstacle if cornered with <=2 exits) before starting the 1.6s eat animation!
  const nearbyThreats = findNearestHostiles(bot, 14, options.store).filter(
    (h) =>
      (!h.is_neutral || h.is_provoked) &&
      h.access !== "blocked_by_barrier" &&
      (h.has_los || h.distance <= 6.5),
  );
  const closeThreat = nearbyThreats[0];
  const exposedToRangedLos = nearbyThreats.some((h) => h.is_ranged && h.has_los && h.distance <= 14);
  if (
    ((closeThreat && closeThreat.distance <= 4.5) || exposedToRangedLos) &&
    !options.isCancelled() &&
    bot.entity
  ) {
    const footing = assessCurrentFooting(bot, bot.entity.position, nearbyThreats);
    if (closeThreat && closeThreat.distance <= 4.5 && footing.walkableExits8Dir <= 2) {
      await tryPlaceTacticalObstacle(bot, closeThreat.pos, {
        store: options.store,
        isCancelled: options.isCancelled,
        markProgress: options.markProgress,
      });
    }
    if (!options.isCancelled() && bot.entity) {
      await repositionTactically(bot, {
        store: options.store,
        threats: hostilesToTacticalThreats(nearbyThreats),
        goalMode: "cover",
        desiredDistance: 8,
        timeoutMs: 950,
        allowTerrainEscape: footing.isPitOrPocket,
        isCancelled: options.isCancelled,
        markProgress: options.markProgress,
      });
    }
    if (options.isCancelled() || !bot.entity) {
      return { ok: false, summary: `Consumption of ${itemName} interrupted while repositioning.` };
    }
  }

  const countBefore = carried.filter((i) => i.name === itemName).reduce((s, i) => s + i.count, 0);
  const foodBefore = bot.food ?? 20;
  const freshItem = readCarriedItems(bot).find((i) => i.name === itemName) ?? item;
  // Clear sprint before swapping/activating consumables so sprint packets never cancel eating.
  try {
    bot.setControlState("sprint", false);
  } catch {
    // Ignore disconnect errors.
  }
  await bot.equip(freshItem, "hand").catch(() => {});
  // Wait for WAN hotbar swap confirmation when the item lived in main inventory (slots 9-35).
  const equipDeadline = Date.now() + 240;
  while (bot.heldItem?.name !== itemName && Date.now() < equipDeadline && !options.isCancelled()) {
    await delay(40);
  }
  if (options.isCancelled() || !bot.entity) {
    return { ok: false, summary: `Consumption of ${itemName} interrupted before starting.` };
  }
  await aimClearOfInteractablesForConsume(bot);
  if (options.isCancelled() || !bot.entity) {
    return { ok: false, summary: `Consumption of ${itemName} interrupted before starting.` };
  }
  options.onSubmitted?.();
  const countNow = () =>
    readCarriedItems(bot)
      .filter((i) => i.name === itemName)
      .reduce((s, i) => s + i.count, 0);

  const steerRetreatWhileEating = () => {
    if (!bot.entity || nearbyThreats.length === 0) return;
    const live = findNearestHostiles(bot, 10, options.store).filter(
      (h) => (!h.is_neutral || h.is_provoked) && h.access !== "blocked_by_barrier",
    );
    const primary = live[0];
    if (!primary || primary.distance > 7.5) {
      bot.setControlState("forward", false);
      bot.setControlState("back", false);
      bot.setControlState("left", false);
      bot.setControlState("right", false);
      return;
    }
    const step = evaluateLocalCombatStep(bot, bot.entity.position, {
      primaryTargetPos: primary.pos,
      allThreats: hostilesToTacticalThreats(live),
      mode: "retreat",
    });
    if (step.stayInPlace) {
      bot.setControlState("forward", false);
      bot.setControlState("back", false);
      bot.setControlState("left", false);
      bot.setControlState("right", false);
      return;
    }
    const dx = step.cell.x + 0.5 - bot.entity.position.x;
    const dz = step.cell.z + 0.5 - bot.entity.position.z;
    const horiz = Math.hypot(dx, dz);
    if (horiz < 0.2) return;
    const yaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
    const fwdProj = (dx * -Math.sin(yaw) + dz * -Math.cos(yaw)) / horiz;
    const rightProj = (dx * Math.cos(yaw) + dz * -Math.sin(yaw)) / horiz;
    bot.setControlState("forward", fwdProj > 0.3);
    bot.setControlState("back", fwdProj < -0.3);
    bot.setControlState("right", rightProj > 0.3);
    bot.setControlState("left", rightProj < -0.3);
  };

  const manualHoldConsume = async () => {
    // Java 1.21.4 eating/drinking takes 32 ticks (1600ms) + WAN RTT; allow 2600ms hold.
    bot.setControlState("sprint", false);
    bot.activateItem();
    try {
      const deadline = Date.now() + 2_600;
      let lastSteerMs = 0;
      while (!options.isCancelled() && Date.now() < deadline && bot.entity) {
        if (countNow() < countBefore) break;
        const now = Date.now();
        if (nearbyThreats.length > 0 && now - lastSteerMs >= 160) {
          lastSteerMs = now;
          steerRetreatWhileEating();
        }
        await delay(50);
      }
    } finally {
      try {
        bot.deactivateItem();
        bot.setControlState("forward", false);
        bot.setControlState("back", false);
        bot.setControlState("left", false);
        bot.setControlState("right", false);
      } catch {
        // Ignore release errors.
      }
    }
  };

  // In combat (or always-edible at 20/20 food), use `manualHoldConsume` so we can walk away while
  // eating; outside combat, race `bot.consume()` against cancellation & timeout so a hanging
  // Mineflayer consume promise never wedges the action executor or leaks inFlight state.
  if (nearbyThreats.length > 0 || (canAlwaysConsume && (bot.food ?? 20) >= 20)) {
    await manualHoldConsume();
    options.markProgress?.();
  } else {
    let consumeSettled = false;
    let consumeErrored = false;
    const consumePromise = bot
      .consume()
      .then(() => {
        consumeSettled = true;
      })
      .catch(() => {
        consumeSettled = true;
        consumeErrored = true;
      });
    const deadline = Date.now() + 3_200;
    while (!consumeSettled && !options.isCancelled() && Date.now() < deadline && bot.entity) {
      await delay(25);
    }
    if (!consumeSettled) {
      try {
        bot.deactivateItem();
      } catch {
        // Ignore release errors during cancel/timeout.
      }
      if (options.isCancelled()) {
        return { ok: false, summary: `Consumption of ${itemName} interrupted before finishing.` };
      }
      await manualHoldConsume();
      options.markProgress?.();
    } else if (consumeErrored && !options.isCancelled()) {
      await manualHoldConsume();
      options.markProgress?.();
    } else {
      await consumePromise;
      options.markProgress?.();
    }
  }
  // Allow up to 400ms for the server's `set_slot` / `health` packet to settle over WAN before verifying.
  let countAfter = countNow();
  const foodRose = () => !canAlwaysConsume && (bot.food ?? 20) > foodBefore;
  if (countAfter >= countBefore && !foodRose() && !options.isCancelled()) {
    const settleDeadline = Date.now() + 400;
    while (Date.now() < settleDeadline && countAfter >= countBefore && !foodRose()) {
      await delay(50);
      countAfter = countNow();
    }
  }
  if (countAfter < countBefore || foodRose()) {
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
