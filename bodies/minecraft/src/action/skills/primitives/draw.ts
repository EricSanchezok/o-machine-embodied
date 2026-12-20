import type { Bot } from "mineflayer";

// Releasing a charged bow or trident fires it. Change slots to cancel before handing over.
const draws = new WeakMap<Bot, symbol>();

export function beginDraw(bot: Bot) {
  const token = Symbol();
  draws.set(bot, token);
  bot.activateItem();
  return {
    release(onSubmitted?: () => void) {
      if (draws.get(bot) !== token) return false;
      onSubmitted?.();
      draws.delete(bot);
      bot.deactivateItem();
      return true;
    },
    cancel() {
      if (draws.get(bot) === token) cancelDraw(bot);
    },
  };
}

export function cancelDraw(bot: Bot): boolean {
  if (!draws.delete(bot)) return false;
  if (typeof bot.quickBarSlot === "number") bot.setQuickBarSlot((bot.quickBarSlot + 1) % 9);
  return true;
}
