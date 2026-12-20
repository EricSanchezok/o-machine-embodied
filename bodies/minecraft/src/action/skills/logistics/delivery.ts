import { recordOutgoing } from "../../../observation/record/outgoing.js";
import { isDeepStrictEqual } from "node:util";
import type { Bot } from "mineflayer";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { getMetadataByKey } from "../../../observation/decode/entities.js";
import { decodeNotchSlot } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";

type Entity = Bot["entity"];

/** Keep equality local. Components can contain private text and must never enter a receipt. */
export function sameStackAs(item: unknown) {
  function identity(value: unknown) {
    const it = value as Record<string, unknown> | null;
    if (!it?.name) return null;
    const components =
      it.componentMap instanceof Map && it.componentMap.size
        ? [...it.componentMap.values()]
        : it.components;
    return structuredClone([
      it.name,
      it.metadata ?? 0,
      it.nbt ?? null,
      it.customName ?? null,
      Array.isArray(components)
        ? components.slice().sort((a, b) => String(a.type).localeCompare(String(b.type)))
        : [],
      it.removedComponents ?? it.removeComponents ?? [],
    ]);
  }
  const snapshot = identity(item);
  return (other: unknown) => snapshot !== null && isDeepStrictEqual(snapshot, identity(other));
}

/** Verify the exact frame instance and the stack transferred into it. */
export function frameTransfer(bot: Bot, target: Bot["entity"], requested: boolean) {
  if (!requested || !bot.heldItem || !["item_frame", "glow_item_frame"].includes(target.name ?? ""))
    return;
  const read = () => {
    const raw = getMetadataByKey(target, getMinecraftRegistry(bot), "item", 8);
    return raw && typeof raw === "object" && "name" in raw ? raw : decodeNotchSlot(bot, raw);
  };
  if (read()) return; // Occupied frames rotate on use.
  const matches = sameStackAs(bot.heldItem);
  const before = bot.heldItem.count;
  return () => {
    const held = bot.heldItem;
    const remaining = held && matches(held) ? held.count : held ? undefined : 0;
    return (
      bot.entities[target.id] === target &&
      matches(read()) &&
      (bot.game?.gameMode === "creative" || remaining === before - 1)
    );
  };
}

export function selectDeliveryStack(bot: Bot, name: string, slot?: number) {
  const slots = bot.inventory.slots;
  const indices = slots.flatMap((it, i) =>
    i >= 9 && i <= 45 && it?.name === name && (slot === undefined || i === slot) ? [i] : [],
  );
  const matches = sameStackAs(slots[indices[0] ?? -1]);
  if (!indices.length || indices.some((i) => !matches(slots[i]))) {
    return {
      ok: false as const,
      summary: indices.length
        ? `Different ${name} stacks in slots ${indices.join(", ")}. Choose a slot before transferring.`
        : `No matching ${name} in the selected inventory. Inspect inventory before transferring.`,
    };
  }
  return { ok: true as const, matches };
}

/** Subscribe before the first throw. A bare pickup can belong to any drop nearby. */
export function observeDelivery(
  bot: Bot,
  recipient: Entity | undefined,
  matches: (it: unknown) => boolean,
  amount: number,
) {
  const known = new Set(Object.values(bot.entities ?? {}).map((e) => e.id));
  const origin = bot.entity.position.clone();
  const drops = new Map<number, { entity: Entity; count: number }>();
  let received = 0;
  let observed = 0;
  let armed = false;
  const onDrop = (e: Entity) => {
    if (
      !armed ||
      drops.has(e.id) ||
      known.has(e.id) ||
      !e.position ||
      e.position.distanceTo(origin) > 2.5
    )
      return;
    const item = e.getDroppedItem?.();
    if (item && matches(item) && item.count > 0 && observed + item.count <= amount) {
      observed += item.count;
      recordOutgoing(e);
      drops.set(e.id, { entity: e, count: item.count });
    }
  };
  let pickup:
    { collectedEntityId: number; collectorEntityId: number; pickupItemCount: number } | undefined;
  const observePickup = (data: typeof pickup) => {
    pickup = data;
  };
  const onCollect = (collector: Entity, collected: Entity) => {
    const drop = drops.get(collected?.id);
    const event = pickup;
    pickup = undefined;
    if (!drop || drop.entity !== collected) return;
    const quantity =
      event?.collectedEntityId === collected.id && event.collectorEntityId === collector.id
        ? event.pickupItemCount
        : drop.count === 1
          ? 1
          : 0;
    drops.delete(collected.id);
    known.add(collected.id);
    if (
      recipient &&
      collector?.id === recipient.id &&
      (!recipient.username || collector.username === recipient.username) &&
      (!recipient.uuid || collector.uuid === recipient.uuid)
    )
      received += Math.min(drop.count, Math.max(0, quantity));
  };
  bot._client?.prependListener?.("collect", observePickup);
  bot.on?.("itemDrop", onDrop);
  bot.on?.("playerCollect", onCollect);
  return {
    arm() {
      armed = true;
    },
    async wait(cancelled: () => boolean, timeoutMs = 3200) {
      const deadline = Date.now() + timeoutMs;
      while (received < amount && !cancelled() && bot.entity && Date.now() < deadline)
        await delay(40);
      return received;
    },
    dispose() {
      bot._client?.off?.("collect", observePickup);
      // A click may return before the server has spawned the outgoing item.
      if (armed && observed < amount) setTimeout(() => bot.off?.("itemDrop", onDrop), 800).unref();
      else bot.off?.("itemDrop", onDrop);
      bot.off?.("playerCollect", onCollect);
    },
  };
}
