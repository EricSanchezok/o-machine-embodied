import { observePickups } from "../../../observation/ingest/pickups.js";
import { recordOutgoing } from "../../../observation/record/outgoing.js";
import { isDeepStrictEqual } from "node:util";
import type { Bot } from "mineflayer";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { decodeDroppedItem, getMetadataByKey } from "../../../observation/decode/entities.js";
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
  const sender = bot.entity;
  const origin = sender.position.clone();
  const known = new Set(Object.values(bot.entities ?? {}).map((entity) => entity.id));
  const drops = new Map<number, { entity: Entity; count: number }>();
  const carried = () =>
    bot.inventory.slots
      .slice(9, 46)
      .reduce((sum, stack) => sum + (stack && matches(stack) ? stack.count : 0), 0);
  let before = 0;
  let armed = false;
  let observed = 0;
  let settled = 0;
  let received = 0;
  let returned = 0;
  let collectedByOthers = 0;
  let ambiguous = Object.values(bot.entities ?? {}).some(
    (e) =>
      e.name === "item" && e.position?.distanceTo(origin) <= 5 && matches(decodeDroppedItem(e)),
  );

  const onDrop = (entity: Entity) => {
    if (!armed || !entity.position || drops.has(entity.id) || known.has(entity.id)) return;
    const item = decodeDroppedItem(entity);
    if (!item || !matches(item) || item.count <= 0) return;
    const offset = entity.position.minus(origin);
    if (
      offset.norm() > 2.5 ||
      (recipient && Math.hypot(offset.x, offset.z) > 0.75) ||
      observed + item.count > amount
    ) {
      if (offset.norm() <= 5) ambiguous = true;
      return;
    }
    observed += item.count;
    recordOutgoing(entity);
    drops.set(entity.id, { entity, count: item.count });
  };

  // Several single clicks may coalesce into one server entity. Allow growth
  // only when the surviving stacks account for every item in this transfer.
  function attributedCount(drop: { entity: Entity; count: number }) {
    const item = decodeDroppedItem(drop.entity);
    if (!item || !matches(item)) return 0;
    if (item.count <= drop.count) return item.count;
    if (ambiguous || observed !== amount) return 0;
    let total = settled;
    for (const { entity } of drops.values()) {
      if (entity.isValid === false) continue;
      const stack = decodeDroppedItem(entity);
      if (!stack || !matches(stack)) return 0;
      total += stack.count;
    }
    return total === amount ? item.count : 0;
  }

  const stopPickups = observePickups(bot, (collector, collected, quantity) => {
    const drop = drops.get(collected.id);
    if (!drop || drop.entity !== collected) return;
    const count = attributedCount(drop);
    drops.delete(collected.id);
    known.add(collected.id);
    settled += count;
    const taken = Math.min(count, quantity ?? 0);
    if (
      recipient &&
      collector.id === recipient.id &&
      (!recipient.username || collector.username === recipient.username) &&
      (!recipient.uuid || collector.uuid === recipient.uuid)
    )
      received += taken;
    else if (collector === sender) returned += taken;
    else if (collector.id !== recipient?.id && collector.id !== sender.id) collectedByOthers += taken;
  });
  bot.on?.("itemDrop", onDrop);
  return {
    arm() {
      if (!armed && recipient) before = carried();
      armed = true;
    },
    async wait(stale: () => boolean, timeoutMs = 3200) {
      const deadline = Date.now() + timeoutMs;
      // The inventory update may follow the pickup. A self-pickup must
      // restore the exact stack balance before the attempt can be cleared.
      while (received + collectedByOthers < amount && !stale() && bot.entity && Date.now() < deadline) {
        if (returned === amount && before >= amount && carried() === before) break;
        await delay(40);
      }
      if (stale() || !bot.entity) return { received: 0, returned: 0, collectedByOthers: 0 };
      const restored = before >= amount && returned > 0 && carried() === before - amount + returned;
      return { received, returned: restored ? returned : 0, collectedByOthers };
    },
    dispose() {
      stopPickups();
      // A click may return before the server has spawned the outgoing item.
      if (armed && observed < amount) setTimeout(() => bot.off?.("itemDrop", onDrop), 800).unref();
      else bot.off?.("itemDrop", onDrop);
    },
  };
}
