import type { Bot } from "mineflayer";
import { decodeDroppedItem } from "../../../observation/decode/entities.js";
import { countPickupsDuring } from "../../../observation/ingest/pickups.js";
import { trackInventory } from "../../../observation/read/inventory.js";
import { delay } from "../../../shared/timing.js";
import type { ContinuousMoveOutcome } from "./locomotion.js";

/** A missing item can have despawned or gone to another player. Its id can be reused. */
export async function collectSelectedDrop(
  bot: Bot,
  drop: Bot["entity"] | undefined,
  move: () => Promise<ContinuousMoveOutcome>,
  cancelled: () => boolean,
): Promise<ContinuousMoveOutcome> {
  const missing: ContinuousMoveOutcome = {
    ok: false,
    reason: "target_gone",
    detail: "The drop is gone. Pickup unconfirmed.",
  };
  if (!drop?.isValid) return missing;
  const selected = decodeDroppedItem(drop);
  const changes = selected?.name ? trackInventory(bot, undefined, new Set([selected.name])) : undefined;
  const present = () => bot.entities[drop.id] === drop && drop.isValid;
  const { result, byDrop } = await countPickupsDuring(
    bot,
    async () => {
      const result = await move();
      // Arrival and collection can be separate server ticks.
      if (result.ok) {
        for (let i = 0; i < 3 && !cancelled() && present(); i++) await delay(60);
      }
      return result;
    },
    { targets: new Set([drop]) },
  );
  if (cancelled()) return { ok: false, reason: "interrupted", detail: "Interrupted." };
  if (result.reason === "interrupted") return result;
  const taken = byDrop.get(drop);
  if (taken) {
    const complete = selected?.count !== undefined && taken >= selected.count;
    return {
      ok: complete,
      reason: complete ? "arrived" : "pickup_unconfirmed",
      detail:
        "Collected " +
        taken +
        " " +
        (selected?.name ?? "item(s)") +
        (complete ? "." : ". Full pickup unconfirmed."),
    };
  }
  if (selected && changes) {
    const gained = changes()[selected.name] ?? 0;
    if (gained > 0)
      return {
        ok: false,
        reason: "pickup_unconfirmed",
        detail: "Inventory change " + selected.name + " +" + gained + ". Source unconfirmed.",
      };
  }
  if (!present() || result.reason === "target_gone") return missing;
  return result.ok
    ? {
        ok: false,
        reason: "route_blocked",
        detail: "Reached the drop but it remains. Check free space and access.",
      }
    : result;
}
