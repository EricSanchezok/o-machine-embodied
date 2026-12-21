import type { ConnectedWorldSnapshot } from "../observation/read/snapshot.js";
import type { CombatTelemetryRecord } from "../observation/record/combat_telemetry.js";
import { ACTIVITY_SETTLE_MS } from "../shared/activity.js";
import { formatHealthValue } from "../shared/mineflayer_ext.js";

export type ContactReview = Pick<CombatTelemetryRecord, "contactsDuring" | "lastContactAt">;
type Receipts = ReturnType<ContactReview["contactsDuring"]>;
type Sample = Pick<ConnectedWorldSnapshot, "connection" | "world" | "nowMs">;
type Exposure = {
  startMs: number;
  clearSince?: number;
  initialFood: number | null;
  lowestHealth: number;
  partnerRef?: string;
  missingPartner: boolean;
};

function describeTargets({ targets, deaths, reports }: Receipts) {
  const recent = reports.slice(-4).map(hit =>
    `${hit.target} #${hit.entity_id} ×${hit.hits_by_you}` +
    (hit.death_observed_at_ms === undefined ? "" : " (death seen)"),
  );
  if (targets > recent.length) recent.unshift("…");
  return `${targets} target${targets === 1 ? "" : "s"} hit by you, ${deaths} observed dead (${recent.join(", ")})`;
}

function describeOutcome(
  view: ConnectedWorldSnapshot,
  encounter: Exposure,
  receipts: Receipts,
  partner?: string,
  gap?: number,
) {
  const { targets, injuries, lastInjury, lastShield, partnerDamage, limited } = receipts;
  if (!targets && !injuries && !lastShield && !partnerDamage.length) return;
  const facts = [
    `No immediate combat threat seen for at least ${ACTIVITY_SETTLE_MS / 1000}s`,
    `Contact review (${encounter.startMs}–${view.nowMs} ms)`,
  ];
  if (targets) facts.push(describeTargets(receipts));
  if (lastShield) facts.push(`last shield signal at ${lastShield.atMs}, target unknown`);
  const source = lastInjury?.causeName;
  facts.push(`${injuries} ${injuries === 1 ? "injury" : "injuries"} recorded for you` +
    (source ? `, latest from ${source}` : ""));
  if (Number.isFinite(encounter.lowestHealth)) facts.push("lowest " + formatHealthValue(encounter.lowestHealth) + " HP");
  if (view.health !== null) facts.push("now " + formatHealthValue(view.health) + " HP");
  if (view.food !== null) facts.push(`food ${encounter.initialFood ?? "?"} → ${view.food}`);
  if (partner) {
    const last = partnerDamage.at(-1);
    const injury = last
      ? `${partnerDamage.length} ${partnerDamage.length === 1 ? "injury" : "injuries"} observed, last from ${last.attackerName ?? "unknown source"} at ${last.atMs}`
      : limited || encounter.missingPartner ? "injury history uncertain" : "no injury observed";
    const position = gap === undefined ? "out of sight" : gap.toFixed(1) + "m away";
    facts.push(`${partner} ${position}, ${injury}`);
  }
  if (limited || encounter.missingPartner) facts.push("coverage incomplete");
  return facts.join(". ");
}

/** A lull after observed contact is a progress boundary. It confers no control. */
export class EncounterProgress {
  private previous?: Sample;
  private exposure?: Exposure;
  latest?: { ended_at_ms: number; evidence: string };

  observe(
    view: ConnectedWorldSnapshot,
    combat: ContactReview,
    partner: string | undefined,
    exposed: boolean,
    canAdvance: boolean,
  ) {
    const { nowMs, connection, world, health } = view;
    const previous = this.previous;
    const continuous = previous && previous.connection === connection && previous.world === world &&
      previous.nowMs <= nowMs && nowMs - previous.nowMs <= ACTIVITY_SETTLE_MS;
    this.previous = { nowMs, connection, world };
    if (!continuous) {
      this.exposure = undefined;
      this.latest = undefined;
    }
    if (!this.exposure && !exposed) return;
    const peer = partner && view.players.find(player => player.username === partner);
    const ref = peer ? peer.ref ?? undefined : undefined;
    const active = this.exposure ??= {
      startMs: continuous ? previous.nowMs : nowMs - 1,
      initialFood: view.food,
      lowestHealth: Infinity,
      partnerRef: ref,
      missingPartner: false,
    };
    if (health !== null && Number.isFinite(health)) active.lowestHealth = Math.min(active.lowestHealth, health);
    if (partner && (!ref || ref !== active.partnerRef)) active.missingPartner = true;
    if (exposed) {
      active.clearSince = undefined;
      return;
    }
    active.clearSince ??= nowMs;
    const last = combat.lastContactAt(partner);
    if (last > active.clearSince && last <= nowMs) active.clearSince = last;
    if (!canAdvance || nowMs - active.clearSince < ACTIVITY_SETTLE_MS) return;
    this.exposure = undefined;
    const observed = partner && active.partnerRef ? { name: partner, ref: active.partnerRef } : undefined;
    const gap = peer && ref && ref === active.partnerRef ? view.position.distanceTo(peer.pos) : undefined;
    const receipts = combat.contactsDuring(active.startMs, nowMs, observed);
    const evidence = describeOutcome(view, active, receipts, partner, gap);
    if (!evidence) return;
    this.latest = { ended_at_ms: nowMs, evidence };
    return evidence;
  }
}
