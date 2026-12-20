import type { Bot } from "mineflayer";
import { decodeDroppedItem } from "../decode/entities.js";
import { isOutgoing } from "../record/outgoing.js";

type Entity = Bot["entity"];
type PickupPacket = {
  collectorEntityId: number;
  collectedEntityId: number;
  pickupItemCount?: number;
};

/**
 * Mineflayer fires playerCollect synchronously from the collect packet but omits
 * its count. A dropped stack can be larger than the part actually collected.
 */
export function observePickups(
  bot: Bot,
  receive: (collector: Entity, drop: Entity, quantity: number | undefined) => void,
) {
  let packet: PickupPacket | undefined;
  const before = (event: PickupPacket) => {
    packet = event;
    queueMicrotask(() => {
      if (packet === event) packet = undefined;
    });
  };
  const collect = (collector: Entity, drop: Entity) => {
    const receipt = packet;
    packet = undefined;
    if (!collector || !drop) return;
    const count =
      receipt?.collectedEntityId === drop.id && receipt.collectorEntityId === collector.id
        ? receipt.pickupItemCount
        : undefined;
    const quantity =
      typeof count === "number" && Number.isSafeInteger(count) && count >= 0
        ? count
        : decodeDroppedItem(drop)?.count === 1
          ? 1
          : undefined;
    receive(collector, drop, quantity);
  };
  bot._client?.prependListener?.("collect", before);
  bot.on?.("playerCollect", collect);
  return () => {
    bot._client?.off?.("collect", before);
    bot.off?.("playerCollect", collect);
  };
}

/** The action owns this window. Nearby players, earlier pickups, and recycled
 * outgoing items cannot contribute to it. Time of pickup does not prove origin. */
export async function countPickupsDuring<T>(
  bot: Bot,
  run: () => Promise<T>,
  options: { targets?: ReadonlySet<Entity>; markProgress?: () => void } = {},
) {
  const self = bot.entity;
  const received: Record<string, number> = Object.create(null);
  const byDrop = new Map<Entity, number>();
  const unmeasured = new Set<string>();
  const stop = observePickups(bot, (collector, drop, count) => {
    if (!self || bot.entity !== self || collector.id !== self.id || isOutgoing(drop)) return;
    if (options.targets && !options.targets.has(drop)) return;
    const name = decodeDroppedItem(drop)?.name ?? "unknown";
    if (count === undefined) unmeasured.add(name);
    else if (count > 0) {
      received[name] = (received[name] ?? 0) + count;
      byDrop.set(drop, (byDrop.get(drop) ?? 0) + count);
      options.markProgress?.();
    }
  });
  try {
    const result = await run();
    return { result, received, byDrop, unmeasured: [...unmeasured] };
  } finally {
    stop();
  }
}
