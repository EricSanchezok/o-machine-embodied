import type { Bot } from "mineflayer";

import { sameStackAs, selectedUseItem } from "../observation/read/carried_item.js";
import { selectEquipment, type EquipmentTarget } from "../observation/read/equipment.js";
import type { ObservationStore } from "../observation/record/store.js";
import { ATTACK_START_RANGE, type AtomicActionParams } from "../shared/actions.js";

/** A driver can reuse an ID, or even update the same object for a new spawn.
 * Compare the object and the observed generation at the point of use. */
export function captureEntityTarget(bot: Bot, entity: Bot["entity"], store?: ObservationStore) {
  const { id, uuid, name, username, type } = entity;
  const ref = store?.entityRef(id, uuid) ?? null;
  const current = () =>
    entity.isValid !== false &&
    bot.entities[id] === entity &&
    entity.id === id &&
    entity.uuid === uuid &&
    entity.name === name &&
    entity.username === username &&
    entity.type === type &&
    (!store ||
      (store.mobility.transit.fresh(entity) &&
        !store.combat.observedDeath(entity, ref) &&
        store.entityRef(id, uuid) === ref));
  return { entity, ref, current };
}

export type EntityTarget = ReturnType<typeof captureEntityTarget>;

export interface ShieldTarget {
  shooter: Bot["entity"];
  recipient: Bot["entity"];
  recipientName: string;
  current: () => boolean;
}

function selectShieldTarget(bot: Bot, params: AtomicActionParams, store?: ObservationStore): ShieldTarget | undefined {
  const name = params.player;
  const shooter = params.entity_id !== undefined ? bot.entities[params.entity_id] : undefined;
  const recipient = name && bot.players[name]?.entity;
  if (!name || !shooter || !recipient || recipient.username !== name) return;
  const avatar = bot.entity;
  const source = captureEntityTarget(bot, shooter, store);
  const partner = captureEntityTarget(bot, recipient, store);
  return {
    shooter,
    recipient,
    recipientName: name,
    current: () =>
      bot.entity === avatar && bot.players[name]?.entity === recipient && source.current() && partner.current(),
  };
}

export type ActionTarget =
  | { kind: "equipment"; target?: EquipmentTarget; reason?: string }
  | { kind: "item"; target: { current: () => boolean } }
  | { kind: "entity"; target?: EntityTarget }
  | { kind: "shield"; target?: ShieldTarget }
  | { kind: "attack"; target?: EntityTarget; reviewRef: string | null; reach: number };

function canAttack(bot: Bot, entity: Bot["entity"]) {
  return entity.isValid && entity !== bot.entity && !entity.username && entity.type !== "player";
}

/** Bind explicit IDs before waiting for control. A named attack also selects
 * once. A past hit can explain a missed request but never supplies a live target. */
export function selectActionTarget(
  bot: Bot,
  params: AtomicActionParams,
  store?: ObservationStore,
): ActionTarget | undefined {
  if (params.action === "equip") {
    const target = selectEquipment(bot, params, store);
    return typeof target === "string" ? { kind: "equipment", reason: target } : { kind: "equipment", target };
  }
  if (params.action === "shield") return { kind: "shield", target: selectShieldTarget(bot, params, store) };
  if ((params.action === "aid_heal" || params.action === "give") && params.player) {
    const name = params.player;
    const recipient = bot.players[name]?.entity;
    if (!recipient || recipient.username !== name) return { kind: "entity" };
    const target = captureEntityTarget(bot, recipient, store);
    const current = () => bot.players[name]?.entity === recipient && target.current();
    return { kind: "entity", target: { ...target, current } };
  }
  if (params.action === "consume" || params.action === "use") {
    const owner = bot.entity;
    const read = () => selectedUseItem(bot, params, store);
    const item = read();
    // Snapshot components before a queued use. An empty hand or slot cannot
    // become a selection just because an earlier action equipped something.
    const matches = item ? sameStackAs(item) : (value: unknown) => value == null;
    return { kind: "item", target: { current: () => bot.entity === owner && matches(read()) } };
  }
  const id = params.entity_id;
  const entity = id === undefined ? undefined : bot.entities[id];
  if (params.action !== "melee" && params.action !== "shoot") {
    if (id === undefined) return;
    return { kind: "entity", target: entity && captureEntityTarget(bot, entity, store) };
  }

  const reach = ATTACK_START_RANGE[params.action];
  if (id !== undefined) {
    if (!entity) {
      const reviewRef =
        store?.entityRef(id) ?? store?.combat.uniqueTargetRef(id, Date.now()) ?? null;
      return { kind: "attack", reach, reviewRef };
    }
    if (params.target && entity.name !== params.target)
      return { kind: "attack", reach, reviewRef: null };
    const target = captureEntityTarget(bot, entity, store);
    const eligible =
      canAttack(bot, entity) &&
      target.current() &&
      entity.position.distanceTo(bot.entity.position) <= reach;
    return { kind: "attack", reach, target: eligible ? target : undefined, reviewRef: target.ref };
  }

  let target: EntityTarget | undefined;
  let nearest: number = reach;
  if (params.target) {
    for (const other of Object.values(bot.entities)) {
      if (other?.name !== params.target || !canAttack(bot, other)) continue;
      const distance = other.position.distanceTo(bot.entity.position);
      if (!Number.isFinite(distance) || distance > nearest || (target && distance === nearest))
        continue;
      const candidate = captureEntityTarget(bot, other, store);
      if (!candidate.current()) continue;
      target = candidate;
      nearest = distance;
    }
  }
  return { kind: "attack", reach, target, reviewRef: target?.ref ?? null };
}
