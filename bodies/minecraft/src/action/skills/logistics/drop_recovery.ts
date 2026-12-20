import type { Bot } from "mineflayer";
import { decodeDroppedItem } from "../../../observation/decode/entities.js";
import type { Vec3 } from "vec3";
import { countPickupsDuring } from "../../../observation/ingest/pickups.js";
import { readCarriedItems, trackInventory } from "../../../observation/read/inventory.js";
import { findNearbyDrops } from "../../../observation/read/sensors.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { collectNearbyDrops } from "../primitives/navigation.js";
import { excavateToTarget, hasImmediateTunnelCombatThreat } from "./subterranean_miner.js";

interface RecoveryOptions {
  store?: ObservationStore;
  protectedCells?: ReadonlySet<string>;
  isCancelled: () => boolean;
  markProgress?: () => void;
  onSubmitted?: () => void;
}

/** Pin the drops actually at the requested cell. Both the destination and its
 * contents can change during the approach. A new stack cannot prove recovery. */
export async function excavateAndCollectDrops(
  bot: Bot,
  targetPos: Vec3,
  options: RecoveryOptions,
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const cell = targetPos.floored();
  const expected = new Map<Bot["entity"], number | undefined>();
  for (const drop of findNearbyDrops(bot, options.store, bot.entity.position.distanceTo(cell) + 2)) {
    const live = bot.entities[drop.id];
    if (live && drop.pos.floored().equals(cell))
      expected.set(live, decodeDroppedItem(live)?.count ?? drop.count ?? undefined);
  }
  if (!expected.size)
    return {
      ok: false,
      summary: "No visible drops at this cell. Check the current drop positions.",
      disposition: "benign",
      data: { items_gained: 0, aborted_reason: "target_gone" },
    };

  const targets = new Set(expected.keys());
  const names = new Set([...targets].flatMap((drop) => decodeDroppedItem(drop)?.name ?? []));
  const changes = trackInventory(bot, options.store?.inventory, names);
  const live = (drop: Bot["entity"]) => drop.isValid && bot.entities[drop.id] === drop;
  const health = bot.health;
  const stop = () =>
    options.isCancelled() || !bot.entity || hasImmediateTunnelCombatThreat(bot, health, options.store);
  const stillHere = () =>
    [...targets].some((drop) => live(drop) && drop.position.floored().equals(cell));
  const sweep = (timeoutMs: number) =>
    collectNearbyDrops(bot, cell, {
      targets,
      store: options.store,
      timeoutMs,
      isCancelled: stop,
      maxRadius: bot.entity.position.distanceTo(cell) + 2,
    });
  const { result, received, byDrop, unmeasured } = await countPickupsDuring(
    bot,
    async () => {
      // Try the same non-destructive approach as every other collection first.
      await sweep(3500);
      if (stop() || !stillHere()) return;
      const stacks = readCarriedItems(bot);
      if (
        stacks.length >= 36 &&
        ![...targets].some(
          (drop) =>
            live(drop) &&
            stacks.some(
              (stack) => stack.name === decodeDroppedItem(drop)?.name && stack.count < stack.stackSize,
            ),
        )
      )
        return;
      const route = await excavateToTarget(
        bot,
        { kind: "reach_cell", targetPos: cell, maxDist: 0.45 },
        {
          ...options,
          maxSteps: 48,
          targetPresent: stillHere,
        },
      );
      if (!stop() && stillHere()) await sweep(8000);
      return route;
    },
    { targets, markProgress: options.markProgress },
  );

  const gained = Object.values(received).reduce((sum, n) => sum + n, 0);
  if (gained && !options.isCancelled()) await syncInventoryWithServer(bot, 220);
  const incomplete = [...expected].filter(
    ([drop, count]) => count === undefined || (byDrop.get(drop) ?? 0) < count,
  );
  const complete = incomplete.length === 0;
  const reason = result?.abortedReason;
  const delta = changes();
  const increases = Object.entries(delta).filter(([name, change]) => change > (received[name] ?? 0));
  const notice = increases.map(([name, change]) => name + " +" + change).join(", ");
  return {
    ok: complete,
    summary:
      (gained ? "Confirmed " + gained + " item(s) from selected drops." : "No pickup receipt.") +
      (notice ? " Inventory change " + notice + ". Source unverified." : "") +
      (complete
        ? ""
        : " " + incomplete.length + " stack(s) unconfirmed." + (reason ? " " + reason : "")),
    data: {
      recovered: complete,
      inventory_delta: delta,
      ...(!complete && !gained && increases.length && { unconfirmed: true }),
      reached: complete || (result?.reached ?? false),
      steps_executed: result?.stepsExecuted ?? 0,
      blocks_dug: result?.blocksDug ?? 0,
      torches_placed: result?.torchesPlaced ?? 0,
      bridges_placed: result?.bridgesPlaced ?? 0,
      items_gained: gained,
      received,
      remaining_drops: incomplete.filter(([drop]) => live(drop)).length,
      unconfirmed_drops: incomplete.length,
      ...(unmeasured.length && { unknown_quantity: unmeasured }),
      ...(!complete && reason && { aborted_reason: reason }),
    },
  };
}
