import { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";

// Match Mineflayer's synchronous packet and playerCollect pair.
export function pickupEvents(bot: Bot) {
  bot.entity.id ??= 1;
  const events = new EventEmitter();
  const client = new EventEmitter();
  Object.assign(bot, { on: events.on.bind(events), off: events.off.bind(events), emit: events.emit.bind(events), _client: client });
  return (drop: { id: number }, count = 1, collector = bot.entity.id) => {
    client.emit("collect", {
      collectorEntityId: collector,
      collectedEntityId: drop.id,
      pickupItemCount: count,
    });
    events.emit("playerCollect", { id: collector }, drop);
  };
}
