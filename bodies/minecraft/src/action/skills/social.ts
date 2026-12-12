import type { Bot } from "mineflayer";
import { delay } from "../../shared/timing.js";

export async function friendlyCrouchNod(bot: Bot, isCancelled: () => boolean): Promise<void> {
  if (isCancelled()) return;
  try {
    bot.setControlState("sneak", true);
    await delay(170);
    if (isCancelled()) return;
    bot.setControlState("sneak", false);
  } catch {
    // Ignore control-state errors on disconnect.
  }
}
