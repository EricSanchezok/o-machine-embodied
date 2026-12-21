import type { Bot } from "mineflayer";
import type { CombatTelemetryRecord } from "../../../observation/record/combat_telemetry.js";
import { readShieldLine, shieldReady } from "../../../observation/read/shield.js";
import { FOLLOW_DISTANCE } from "../../../shared/activity.js";
import { delay } from "../../../shared/timing.js";
import { aimImmediate } from "../../kinematics.js";
import type { AtomicActionContext, AtomicActionOutcome } from "../../space_types.js";
import type { ShieldTarget } from "../../target.js";
import { ItemUse } from "../primitives/item_use.js";
import { CombatMotion } from "./motion.js";

/** One execution may raise and lower its shield several times. Bind incoming
 * signals to the held intervals, even when two packets share a timestamp. */
export class ShieldHold {
  private readonly input: ItemUse;
  private before?: CombatTelemetryRecord["lastShieldSignal"];
  private observed?: CombatTelemetryRecord["lastShieldSignal"];
  private raised = false;

  constructor(bot: Bot, private readonly combat?: CombatTelemetryRecord) {
    this.input = new ItemUse(bot, "shield");
  }

  get held() {
    return this.input.held;
  }

  get lost() {
    return this.raised && !this.held;
  }

  get contact(): CombatTelemetryRecord["lastShieldSignal"] {
    const latest = this.combat?.lastShieldSignal;
    return this.held && latest && latest !== this.before ? latest : this.observed;
  }

  press() {
    const before = this.combat?.lastShieldSignal;
    if (!this.input.press()) return false;
    this.before = before;
    this.raised = true;
    return true;
  }

  release() {
    this.observed = this.contact;
    this.input.release();
  }

  evidence() {
    const contact = this.contact;
    return {
      shield_raised: this.raised,
      shield_blocked: Boolean(contact),
      ...(contact && { last_shield_block_at_ms: contact.atMs }),
    };
  }
}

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
  const shield = new ShieldHold(bot, store?.combat);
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
    disposition: context.autonomous ? "benign" : "transient",
  };

  const combat = store?.combat;
  const started = Date.now();
  context.onSteeringStarted?.();
  const selectedAt = context.lastSelectedAtMs ?? (() => started);
  const priorInjury = combat?.recentInjury(recipientName, started);
  let aligned = false;
  let lastContact = shield.contact;
  const result = (): AtomicActionOutcome => {
    const moved = Number(start.distanceTo(avatar.position).toFixed(2));
    const hurt = combat?.recentInjury(recipientName);
    const injury = !!hurt && hurt !== priorInjury && hurt.atMs >= started && target.current();
    const evidence = shield.evidence();
    const { shield_raised: raised, shield_blocked: blocked } = evidence;
    const ok = aligned && blocked;
    return {
      ok,
      summary: [
        `Moved ${moved}m`,
        aligned ? "reached the line with shield raised" : raised ? "raised the shield off line" : "did not raise the shield",
        blocked ? "shield block observed" : "no shield block confirmed",
        injury && `${recipientName} took damage`,
        "protection unconfirmed",
      ].filter(Boolean).join(", "),
      // A quiet hold can end without a shot. A failed approach still matters.
      disposition: ok ? "ok" : aligned ? "benign" : "transient",
      effect: ok ? "confirmed" : moved > 0 || raised ? "partial" : "no_effect",
      data: { moved_m: moved, aligned, ...evidence, partner_damage_observed: injury },
    };
  };

  context.onSubmitted?.(undefined, () => {
    const progress = result();
    return progress.effect === "no_effect" ? undefined : progress;
  });
  try {
    while (plan && Date.now() - selectedAt() < 2_400) {
      await aimImmediate(bot, plan.face);
      plan = line();
      if (!plan || plan.position.distanceTo(start) > FOLLOW_DISTANCE) break;
      // Walk first when far away. Raising the shield slows movement.
      if (shield.lost) break;
      if (!shield.held && plan.distance <= 0.95 && !shield.press()) break;
      motion.stepTo(plan.position, plan.aligned, false);
      if (plan.aligned && shield.held && !aligned) {
        aligned = true;
        context.markProgress?.();
      }
      await delay(50);
      const contact = shield.contact;
      if (contact && contact !== lastContact) {
        lastContact = contact;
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
  return result();
}
