import type { Bot } from "mineflayer";

import { classifyInteractableBlock } from "../../../knowledge/blocks.js";
import { ALWAYS_CONSUMABLE_ITEMS } from "../../../knowledge/items.js";
import { extractItemRichInfo, restorativeEffect } from "../../../observation/decode/items.js";
import { sameStackAs } from "../../../observation/read/carried_item.js";
import { evaluateLocalCombatStep } from "../../../observation/read/combat_footwork.js";
import { readCarriedItems } from "../../../observation/read/inventory.js";
import { hostilesToTacticalThreats } from "../../../observation/read/tactical_terrain.js";
import { findNearestHostiles, withinEvasionRange } from "../../../observation/read/threats.js";
import type { AtomicActionParams } from "../../../shared/actions.js";
import { getMountedVehicle } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { aimAnglesImmediate } from "../../kinematics.js";
import type { AtomicActionContext, AtomicActionOutcome } from "../../space_types.js";
import { beginItemUse } from "../primitives/item_use.js";
import { CombatMotion } from "../combat/motion.js";

async function aimClearOfInteractables(bot: Bot, active: () => boolean) {
  const isCursorInteractable = (): boolean => {
    const block = bot.blockAtCursor?.(5);
    return !!(block && classifyInteractableBlock(block.name)) || !!bot.entityAtCursor?.(4.5);
  };
  if (!isCursorInteractable()) return;

  const baseYaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
  const candidates: ReadonlyArray<[number, number]> = [
    [baseYaw, 0.78],
    [baseYaw, -0.78],
    [baseYaw + Math.PI / 2, 0.55],
    [baseYaw - Math.PI / 2, 0.55],
    [baseYaw + Math.PI, 0.55],
  ];
  for (const [yaw, pitch] of candidates) {
    if (!active()) return;
    await aimAnglesImmediate(bot, yaw, pitch);
    if (!isCursorInteractable()) {
      await delay(50);
      return;
    }
  }
}

function evasionStep(bot: Bot, context: AtomicActionContext) {
  if (getMountedVehicle(bot)) return;
  const threats = findNearestHostiles(bot, 20, context.store).filter(withinEvasionRange);
  const primary = threats[0];
  if (!primary) return;
  const step = evaluateLocalCombatStep(bot, bot.entity.position, {
    primaryTargetPos: primary.pos,
    allThreats: hostilesToTacticalThreats(threats),
    mode: "retreat",
  });
  if (!step.stayInPlace) return step;
}

/** Hold one selected stack until its effect arrives. Only an explicit
 * evasion choice may use the feet during this hold. Never start a route. */
export async function consumeCarriedItem(
  bot: Bot,
  item: NonNullable<Bot["heldItem"]>,
  params: AtomicActionParams,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  const avatar = bot.entity;
  const alive = () => bot.entity === avatar && bot.health > 0;
  const active = () => alive() && !context.isCancelled();
  if (!active()) return { ok: false, summary: "Stopped before using the item." };
  const name = item.name;
  const matches = sameStackAs(item);
  const needsHunger = !ALWAYS_CONSUMABLE_ITEMS.has(name);
  const full = () => needsHunger && bot.food >= 20;
  if (full()) return { ok: false, summary: "Hunger is full.", disposition: "benign" };
  if (name === "potion" && (context.autonomous || params.properties?.potion)) {
    const info = extractItemRichInfo(item, bot.registry, 0, context.store?.getServerItemRegistries());
    const effect = restorativeEffect(info);
    if (!effect || effect !== params.properties?.potion)
      return { ok: false, summary: "Potion contents changed or are unknown. Refresh inventory." };
  }

  bot.setControlState("sprint", false);
  await bot.equip(item, "hand");
  const equipDeadline = Date.now() + 240;
  while (active() && !matches(bot.heldItem) && Date.now() < equipDeadline) await delay(40);
  if (active()) await aimClearOfInteractables(bot, active);
  const hand = bot.heldItem;
  if (!active() || !hand || !matches(hand) || full()) {
    return { ok: false, summary: `Could not start using ${name}. Check the hand and hunger.` };
  }

  const slot = hand.slot;
  const measure = () => {
    let carried = 0;
    let held = 0;
    for (const stack of readCarriedItems(bot)) {
      if (stack.name !== name || !matches(stack)) continue;
      carried += stack.count;
      if (stack.slot === slot) held += stack.count;
    }
    return { carried, held };
  };
  const before = measure();
  if (!before.held) return { ok: false, summary: "The selected stack is no longer carried." };
  // Hunger can change independently. Check the selected slot and total
  // together so a transfer or a decrease in another stack cannot settle use.
  const observed = () => {
    const after = measure();
    return after.held < before.held && after.carried < before.carried;
  };
  const start = avatar.position.clone();
  const origin = start.floored();
  const evade = params.mode?.trim().toLowerCase() === "evade";
  const step = evade ? evasionStep(bot, context) : undefined;
  const motion = step && new CombatMotion(bot, context.store);
  // One activation even at full hunger. An unrelated slot event can settle
  // the driver's consume promise before the server finishes using the item.
  context.onSubmitted?.();
  const hold = beginItemUse(bot, "consume");
  try {
    const deadline = Date.now() + 3_200;
    let stepping = !!step;
    while (active() && !observed() && Date.now() < deadline) {
      if (stepping && motion) {
        // Recheck clearance on every input, but never select a second
        // destination if use takes longer or the server delays its receipt.
        const here = avatar.position.floored();
        stepping = here.x === origin.x && here.z === origin.z && !getMountedVehicle(bot);
        if (stepping) motion.step(step, false);
        else motion.stop();
      }
      await delay(40);
    }
  } finally {
    // Cancellation transfers input cleanup to the arbiter.
    if (active()) {
      motion?.stop();
      hold.release();
    }
  }
  if (!alive() || !observed()) {
    return { ok: false, summary: `Could not confirm consumption of ${name}. Check inventory and hunger.` };
  }
  context.markProgress?.();
  return {
    ok: true,
    summary: `Consumed ${name}.`,
    data: {
      item: name,
      remaining: measure().carried,
      food: bot.food,
      health: bot.health,
      ...(evade && { moved_m: Number(start.distanceTo(avatar.position).toFixed(2)) }),
    },
  };
}
