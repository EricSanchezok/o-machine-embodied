/** Resolve one resource target. Combat owns all attacks, including the last
 * check for a clear line. Loss of tracking is never a death or a pickup. */
import type { Bot } from "mineflayer";
import { captureEntityTarget, type EntityTarget } from "../../target.js";
import pathfinderPkg from "mineflayer-pathfinder";

import { getMobCombatProfile } from "../../../knowledge/combat.js";
import { trackInventory } from "../../../observation/read/inventory.js";
import {
  isHuntablePrey,
  readHuntMethod,
  scanHuntablePrey,
} from "../../../observation/read/resources.js";
import { findNearbyDrops } from "../../../observation/read/sensors.js";
import { readSight } from "../../../observation/read/sight.js";
import type { AtomicActionParams } from "../../../shared/actions.js";
import { getEntityInteractionRange } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { ATTACK_EXCLUDED, rejectAction } from "../../evidence.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import { aimImmediate } from "../../kinematics.js";
import type { AtomicActionContext, AtomicActionOutcome } from "../../space_types.js";
import { meleeHostileBurst } from "../combat/combat.js";
import { shootHostileBurst } from "../combat/ranged.js";
import { collectNearbyDrops, navigateToGoal } from "../primitives/navigation.js";

type HuntContext = Pick<
  AtomicActionContext,
  | "store"
  | "isCancelled"
  | "onSubmitted"
  | "markProgress"
  | "protectedPartner"
  | "allowAttacks"
  | "onCombatSwing"
  | "onArrowShot"
>;

/** Count changes from the first actual use, never from the approach. Restrict
 * collection to new drops near that target. An inventory delta is not proof
 * that a particular attacker caused the death. */
function startHarvest(bot: Bot, resource?: string) {
  const existing = new Set(Object.values(bot.entities).filter((entity) => entity?.name === "item"));
  const changes = trackInventory(bot);
  const matches = (name: string) =>
    !resource || name === resource || (resource === "wool" && name.endsWith("_wool"));
  const gained = () =>
    Math.max(
      0,
      Object.entries(changes()).reduce((n, [name, delta]) => (matches(name) ? n + delta : n), 0),
    );

  async function collect(entity: Bot["entity"], context: HuntContext) {
    if (context.isCancelled() || !bot.entity) return;
    const center = entity.position.clone();
    const targets = new Set<Bot["entity"]>();
    for (const drop of findNearbyDrops(bot, context.store, 11)) {
      const live = bot.entities[drop.id];
      if (
        live &&
        !existing.has(live) &&
        matches(drop.item_name ?? "") &&
        drop.pos.distanceTo(center) <= 4
      ) {
        targets.add(live);
      }
    }
    if (!targets.size) return;
    await collectNearbyDrops(bot, center, {
      targets,
      store: context.store,
      maxRadius: 9,
      timeoutMs: 8_000,
      isCancelled: context.isCancelled,
      markProgress: context.markProgress,
    });
    if (!context.isCancelled()) await syncInventoryWithServer(bot, 220);
  }
  return { gained, collect };
}

async function approach(bot: Bot, entity: Bot["entity"], range: number, context: HuntContext) {
  const { x, y, z } = entity.position;
  await navigateToGoal(bot, new pathfinderPkg.goals.GoalNear(x, y, z, range), {
    timeoutMs: 8_000,
    isCancelled: context.isCancelled,
  });
}

async function extract(
  bot: Bot,
  entity: Bot["entity"],
  tool: NonNullable<Bot["heldItem"]>,
  resource: string,
  context: Omit<HuntContext, "onSubmitted"> & {
    onSubmitted: () => ReturnType<typeof startHarvest>;
  },
): Promise<AtomicActionOutcome> {
  const { isCancelled } = context;
  if (bot.entity.position.distanceTo(entity.position) > 2.8)
    await approach(bot, entity, 2, context);
  if (isCancelled()) return { ok: false, summary: "Extraction interrupted before use." };
  await bot.equip(tool, "hand");
  if (isCancelled()) return { ok: false, summary: "Extraction interrupted before use." };
  const aim = () => entity.position.offset(0, (entity.height || 1.2) * 0.6, 0);
  await aimImmediate(bot, aim());
  if (isCancelled()) return { ok: false, summary: "Extraction interrupted before use." };
  const sight = readSight(bot, aim(), false);
  if (
    bot.heldItem?.name !== tool.name ||
    sight.collision_blocked !== false ||
    sight.distance_m > getEntityInteractionRange(bot)
  ) {
    return { ok: false, summary: "The selected animal is out of reach or the tool changed." };
  }
  const harvest = context.onSubmitted();
  await bot.activateEntity(entity);
  context.markProgress?.();
  await delay(260);
  if (!harvest.gained()) await harvest.collect(entity, context);
  const gained = harvest.gained();
  return {
    ok: gained > 0,
    summary: gained
      ? `Gained ${gained} ${resource}.`
      : `Used ${tool.name}. No increase in ${resource} observed.`,
    data: {
      entity_id: entity.id,
      mob: entity.name,
      mode: "renewable_extract",
      tool: tool.name,
      items_gained: gained,
    },
  };
}

/** Losing the prey ends pursuit. Only loss of control prevents the combat
 * primitive from releasing its own inputs in its finally block. */
async function engage(
  bot: Bot,
  target: EntityTarget,
  mobName: string,
  context: HuntContext,
  revoked: () => boolean,
) {
  const { entity } = target;
  const profile = getMobCombatProfile(mobName);
  const combat = {
    target,
    mobName,
    store: context.store,
    callbacks: context,
    isCancelled: revoked,
  };
  let bursts = 0;
  let swings = 0;
  let shots = 0;
  let damageObserved = false;
  let lowHealth: number | undefined;
  let screened = false;
  let interruptedForAid = false;
  for (let attempt = 0; attempt < 6 && !context.isCancelled(); attempt++) {
    if (bot.health <= 8) {
      lowHealth = Math.round(bot.health);
      break;
    }
    const distance = bot.entity.position.distanceTo(entity.position);
    if (
      profile.isAerial &&
      profile.allowArrows &&
      distance > profile.rangedMinDist &&
      !rejectAction(bot, { action: "shoot", entity_id: entity.id })
    ) {
      const shot = await shootHostileBurst(bot, combat);
      if (shot.ok) {
        shots++;
        bursts++;
        continue;
      }
    } else if (distance > 8) {
      await approach(bot, entity, 4, context);
    }
    if (context.isCancelled()) break;
    const contact = await meleeHostileBurst(bot, {
      ...combat,
      protectedPartner: context.protectedPartner,
    });
    swings += contact.swings;
    damageObserved ||= contact.damage_observed;
    if (contact.swings) bursts++;
    screened = contact.screened_by_player;
    interruptedForAid = contact.interrupted_for_aid;
    if (
      !contact.swings ||
      contact.weapon_changed ||
      contact.flank_exposed ||
      contact.unsafe_drop ||
      interruptedForAid
    )
      break;
  }
  return { bursts, swings, shots, damageObserved, lowHealth, screened, interruptedForAid };
}

export async function huntForResource(
  bot: Bot,
  params: AtomicActionParams,
  context: HuntContext,
): Promise<AtomicActionOutcome> {
  const { store } = context;
  const named = params.target
    ?.trim()
    .toLowerCase()
    .replace(/^minecraft:/, "");
  const exact = params.entity_id;
  const target = named || (exact !== undefined && bot.entities[exact]?.name);
  if (!target) return { ok: false, summary: "Choose a visible animal, mob or resource." };

  const { entityNames, isDropQuery, tool, missingTool } = readHuntMethod(bot, target);
  if (missingTool) return { ok: false, summary: `Obtaining ${target} requires ${missingTool}.` };
  if (!tool && context.allowAttacks === false)
    return { ok: false, summary: ATTACK_EXCLUDED, effect: "not_submitted" };
  const id =
    exact ??
    scanHuntablePrey(bot, entityNames, {
      maxResults: 1,
      allowNonLethalProtected: !!tool,
    })[0]?.entity_id;
  const entity = id === undefined ? undefined : bot.entities[id];
  if (
    !entity?.name ||
    !entityNames.includes(entity.name) ||
    entity.position.distanceTo(bot.entity.position) > 48 ||
    !isHuntablePrey(bot, entity, !!tool)
  ) {
    return {
      ok: false,
      summary: `No eligible ${target} within 48m. Protected animals are excluded from hunting.`,
    };
  }

  const prey = captureEntityTarget(bot, entity, store);
  const isCancelled = () => context.isCancelled() || !bot.entity || !prey.current();
  let harvest: ReturnType<typeof startHarvest> | undefined;
  const onSubmitted = () => {
    if (isCancelled() || !isHuntablePrey(bot, entity, !!tool)) {
      throw new Error("The selected animal is no longer available or is protected.");
    }
    if (harvest) return harvest;
    context.onSubmitted?.({ ...params, entity_id: entity.id });
    harvest = startHarvest(bot, isDropQuery ? target : undefined);
    return harvest;
  };
  const guarded = { ...context, isCancelled, onSubmitted };
  if (isCancelled()) return { ok: false, summary: "The selected target is no longer visible." };
  if (tool) return extract(bot, entity, tool, target, guarded);

  const mobName = entity.name;
  const { bursts, swings, shots, damageObserved, lowHealth, screened, interruptedForAid } =
    await engage(bot, prey, mobName, guarded, context.isCancelled);
  const submitted = !!harvest;
  if (submitted && !interruptedForAid && !context.isCancelled()) await delay(280);
  const killed = !!store?.combat.observedDeath(entity, prey.ref);
  if (killed && !interruptedForAid) await harvest?.collect(entity, context);
  const gained = isDropQuery ? (harvest?.gained() ?? 0) : 0;
  const ok = submitted && killed && (!isDropQuery || gained > 0);
  const state = killed
    ? "Death observed"
    : prey.current()
      ? "Target still visible"
      : "Lost sight of target";
  const summary = [
    lowHealth !== undefined && `Low health (${lowHealth}/20)`,
    screened && "A player blocks the swing",
    interruptedForAid && "Paused hunting to reassess a threat to the companion",
    submitted ? `${swings} swings and ${shots} shots at ${mobName}` : "No attack sent",
    damageObserved && "Damage confirmed",
    state,
    isDropQuery && `Gained ${gained} ${target}`,
  ]
    .filter(Boolean)
    .join(". ");
  return {
    ok,
    summary,
    effect: !submitted
      ? "not_submitted"
      : ok
        ? "confirmed"
        : damageObserved || killed
          ? "partial"
          : "unknown",
    data: {
      entity_id: entity.id,
      mob: mobName,
      pos: entity.position.clone(),
      bursts,
      swings,
      shots,
      killed,
      damage_observed: damageObserved,
      ...(interruptedForAid && { interrupted_for_aid: true }),
      ...(lowHealth !== undefined && { aborted_low_hp: true, hp: lowHealth }),
      ...(isDropQuery && { items_gained: gained }),
      ...(killed && !context.isCancelled() && { receipt_confirmed: true }),
    },
  };
}
