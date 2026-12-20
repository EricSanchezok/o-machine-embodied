import type { Bot } from "mineflayer";

import { PROJECTILE_WEAPONS } from "../../../knowledge/items.js";

type ItemUseKind = "draw" | "shield" | "consume" | "use";

// The driver's usingHeldItem flag can clear on unrelated entity status packets.
// Keep one owner through activation, cancellation and release.
const active = new WeakMap<Bot, ItemUse>();

export function hasItemUse(bot: Bot) {
  return active.has(bot);
}

export function cancelItemUse(bot: Bot) {
  const hold = active.get(bot);
  if (hold) hold.cancel();
  else if (bot.usingHeldItem) bot.deactivateItem();
}

export class ItemUse {
  private readonly kind: ItemUseKind;

  constructor(private readonly bot: Bot, kind: ItemUseKind) {
    const draws = kind === "use" && bot.heldItem && PROJECTILE_WEAPONS.has(bot.heldItem.name);
    this.kind = draws ? "draw" : kind;
  }

  get held() {
    return active.get(this.bot) === this;
  }

  press() {
    if (this.held) return false;
    this.bot.activateItem(this.kind === "shield");
    active.set(this.bot, this);
    return true;
  }

  release(onSubmitted?: () => void) {
    if (!this.held) return false;
    onSubmitted?.();
    active.delete(this.bot);
    this.bot.deactivateItem();
    return true;
  }

  cancel() {
    if (!this.held) return;
    if (this.kind !== "draw") {
      this.release();
      return;
    }
    // Releasing a draw would fire it. Change slots to cancel.
    active.delete(this.bot);
    if (typeof this.bot.quickBarSlot === "number")
      this.bot.setQuickBarSlot((this.bot.quickBarSlot + 1) % 9);
  }
}

export function beginItemUse(bot: Bot, kind: ItemUseKind) {
  const hold = new ItemUse(bot, kind);
  hold.press();
  return hold;
}
