/**
 * Policy — System-1 Cerebellum (`policy/cerebellum/preflight.ts`) — Pre-execution and
 * multi-step continuation checks for Cerebellum actions.
 *
 * Responsibility: Verify supplies, open window slot identity, active blueprint revision, and
 * physical continuation safety WITHOUT aborting ongoing work on unrelated public chat.
 * Non-responsibility: Does NOT mutate `ObservationStore`, touch `WorldProject`, or send commands.
 */

import type { BodyProjectionContext } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import type { BlueprintBuilder } from "../../action/skills/building/building.js";
import { reachedLanding } from "../../observation/read/destination.js";
import { readInventory } from "../../observation/read/inventory.js";
import type { ObservationStore } from "../../observation/record/store.js";
import type { ActionChoice, Target } from "../../projection/cerebellum_menu.js";
import { inApproachRange } from "../../shared/coords.js";

export function targetEntity(bot: Bot, target: Target) {
  if (target.player) return bot.players[target.player]?.entity;
  return target.entity === undefined ? undefined : bot.entities[target.entity];
}

/** Equipment is chosen for one burst. Other targets and tactics remain independent. */
export function changesMeleeHand(active: ActionChoice | null, next: ActionChoice): boolean {
  if (!active?.target?.ref || active.target.ref !== next.target?.ref) return false;
  const current = active.operation;
  const proposed = next.operation;
  return (
    current.kind === "act" &&
    current.params.action === "melee" &&
    proposed.kind === "act" &&
    proposed.params.action === "melee" &&
    current.params.held_item !== proposed.params.held_item
  );
}

/** Recheck the selected operation against the live world before acquiring control.
 * A one-shot walk may have completed while the decision was in flight. */
export function verifyActionPreflight(
  bot: Bot,
  choice: ActionChoice,
  store: ObservationStore,
  blueprints: BlueprintBuilder,
): { ok: true } | { ok: false; reason: string } {
  const { operation } = choice;
  if (operation.kind === "move") {
    const { mode, target } = operation;
    if (mode === "approach") {
      const position = targetEntity(bot, target)?.position ?? target.pos;
      if (inApproachRange(bot.entity.position, position))
        return { ok: false, reason: "Already within approach range." };
    }
    if (
      mode === "travel" &&
      target.arrivalRange !== undefined &&
      reachedLanding(bot, target.pos, target.arrivalRange)
    ) {
      return { ok: false, reason: "Already at the destination." };
    }
  }
  if (operation.kind !== "act") return { ok: true };

  const { params } = operation;
  const inventory = readInventory(bot, store.inventory, store.getServerItemRegistries()).totals;
  const insufficient = Object.entries(choice.required ?? {}).some(
    ([item, count]) => (inventory[item] ?? 0) < count,
  );
  const changedSlot =
    choice.slotItem !== undefined &&
    bot.currentWindow?.slots[Number(params.slot)]?.name !== choice.slotItem;
  const changedPlan =
    choice.blueprintRevision !== undefined &&
    choice.blueprintRevision !== blueprints.getActive()?.revision;

  if (insufficient || changedSlot || changedPlan) {
    return { ok: false, reason: "Supplies, slot or building plan changed." };
  }
  return { ok: true };
}

/**
 * Checks whether a multi-step continuation run (`row:*`) may safely proceed to the next step.
 * Deliberately ignores unrelated public chat revisions so walking/building runs finish smoothly.
 */
export function canContinueActionStep(options: {
  bot: Bot;
  choice: ActionChoice;
  step: ActionChoice;
  commandDirectiveRevision: number;
  assignment: BodyProjectionContext | undefined;
  blueprints: BlueprintBuilder;
  menuHealth: number;
  nowMs: number;
}): boolean {
  const {
    bot,
    choice,
    step,
    commandDirectiveRevision,
    assignment,
    blueprints,
    menuHealth,
    nowMs,
  } = options;

  if (
    !assignment ||
    commandDirectiveRevision !== assignment.directive_revision ||
    (assignment.expires_at_ms ?? Infinity) <= nowMs
  ) {
    return false;
  }
  if (
    step.blueprintRevision !== undefined &&
    step.blueprintRevision !== blueprints.getActive()?.revision
  ) {
    return false;
  }
  if (!choice.continuation) return true;

  const pos = step.target?.pos;
  if (!pos) return false;
  const blockCenter = pos.offset(0.5, 0.5, 0.5);
  if (
    bot.health < menuHealth ||
    (bot.entity as { isInWater?: boolean }).isInWater ||
    Object.values(bot.players).some(
      (p) =>
        p.entity &&
        p.entity !== bot.entity &&
        p.entity.position.distanceTo(blockCenter) < 1.25,
    )
  ) {
    return false;
  }
  if (
    step.operation.kind === "act" &&
    step.operation.params.action === "mine" &&
    bot.entity.position.floored().offset(0, -1, 0).equals(pos)
  ) {
    return false;
  }
  return Object.entries(step.required ?? {}).every(
    ([name, count]) =>
      bot.inventory
        .items()
        .reduce((total, item) => total + (item.name === name ? item.count : 0), 0) >= count,
  );
}
