import type { Bot } from "mineflayer";
import { readShieldLine, shieldReady } from "../../../observation/read/shield.js";
import { FOLLOW_DISTANCE } from "../../../shared/activity.js";
import { delay } from "../../../shared/timing.js";
import { aimImmediate } from "../../kinematics.js";
import type { AtomicActionContext, AtomicActionOutcome } from "../../space_types.js";
import type { ShieldTarget } from "../../target.js";
import { ItemUse } from "../primitives/item_use.js";
import { CombatMotion } from "./motion.js";

/** Face the selected source and take a local line in front of one player.
 * A block confirms contact with the shield, never the intended victim. */
export async function shieldCompanion(
  bot: Bot,
  target: ShieldTarget,
  context: AtomicActionContext,
): Promise<AtomicActionOutcome> {
  const { store, isCancelled } = context;
  const { shooter, recipient, recipientName } = target;
  const avatar = bot.entity;
  const start = avatar.position.clone();
  const motion = new CombatMotion(bot, store);
  const shield = new ItemUse(bot, "shield");
  const active = () => bot.entity === avatar && bot.health > 0 && !isCancelled();
  const line = () =>
    active() && target.current() && shieldReady(bot, store) &&
    avatar.position.distanceTo(start) <= FOLLOW_DISTANCE
      ? readShieldLine(bot, shooter, recipient)
      : undefined;

  let plan = line();
  if (!plan) return {
    ok: false,
    summary: "Check the offhand shield, shooter and a clear step into the line of fire.",
    effect: "not_submitted",
    disposition: "transient",
  };

  const combat = store?.combat;
  const started = Date.now();
  const selectedAt = context.lastSelectedAtMs ?? (() => started);
  let lastBlock = 0;
  let aligned = false;
  let blocked = false;
  let raised = false;
  context.onSubmitted?.();
  try {
    while (plan && Date.now() - selectedAt() < 2_400) {
      await aimImmediate(bot, plan.face);
      plan = line();
      if (!plan || plan.position.distanceTo(start) > FOLLOW_DISTANCE) break;
      // Walk first when far away. Raising the shield slows movement.
      if (raised && !shield.held) break;
      if (!raised && plan.distance <= 0.95) {
        lastBlock = combat?.lastShieldBlockAt ?? 0;
        if (!shield.press()) break;
        raised = true;
      }
      motion.stepTo(plan.position, plan.aligned, false);
      if (plan.aligned && raised && !aligned) {
        aligned = true;
        context.markProgress?.();
      }
      await delay(50);
      const contact = combat?.lastShieldBlockAt ?? 0;
      if (shield.held && contact > lastBlock) {
        lastBlock = contact;
        blocked = true;
        context.markProgress?.();
      }
      plan = line();
    }
  } finally {
    if (active()) {
      motion.stop();
      shield.release();
    }
  }
  const moved = Number(start.distanceTo(avatar.position).toFixed(2));
  const hurt = combat?.recentInjury(recipientName, Date.now());
  const injury = !!hurt && hurt.atMs >= started && target.current();
  const ok = aligned && blocked;
  return {
    ok,
    summary: [
      `Moved ${moved}m`,
      aligned ? "held the line" : raised ? "raised the shield off line" : "did not raise the shield",
      blocked ? "shield block observed" : "no shield block confirmed",
      injury && `${recipientName} took damage`,
      "protection unconfirmed",
    ].filter(Boolean).join(", "),
    // A held line can end without a shot. Keep the partial evidence without
    // interpreting a quiet interval as another failed approach.
    disposition: ok ? "ok" : aligned ? "benign" : "transient",
    effect: ok ? "confirmed" : moved > 0 || raised ? "partial" : "no_effect",
    data: {
      moved_m: moved, shield_raised: raised, aligned, shield_blocked: blocked,
      partner_damage_observed: injury,
    },
  };
}
