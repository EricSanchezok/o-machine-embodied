import type { ConnectedWorldSnapshot } from "../observation/read/snapshot.js";
import type { ContactReview } from "../observation/record/combat_telemetry.js";
import { ACTIVITY_SETTLE_MS } from "../shared/activity.js";
import { formatHealthValue } from "../shared/mineflayer_ext.js";
import { ActivitySamples } from "./activity_samples.js";

type Receipts = ReturnType<ContactReview["contactsDuring"]>;
type Sample = Pick<ConnectedWorldSnapshot, "connection" | "world" | "nowMs">;
type Exposure = {
  startMs: number;
  clearSince?: number;
  initialFood: number | null;
  samples: ActivitySamples;
  partnerRef?: string;
  missingPartner: boolean;
};

function describeTargets({ targets, deaths, reports }: Receipts) {
  const recent = reports.slice(-4).map(hit => {
    const facts = [
      hit.direct_hits && hit.direct_hits + " direct",
      hit.indirect_hits && hit.indirect_hits + " indirect",
      hit.unknown_hits && hit.unknown_hits + " method unknown",
      hit.death_observed_at_ms !== undefined && "death seen",
    ];
    return `${hit.target} #${hit.entity_id} (${facts.filter(Boolean).join(", ")})`;
  });
  if (targets > recent.length) recent.unshift("…");
  return `${targets} target${targets === 1 ? "" : "s"} hit by you, ${deaths} observed dead. ${recent.join(", ")}`;
}

function describeInjurySource(name: string | null, entityId: number | null, atMs: number) {
  const source = name ?? "unknown source";
  const identity = name && entityId != null ? " #" + entityId : "";
  return `${source}${identity} at ${atMs}`;
}

function describeOutcome(
  view: ConnectedWorldSnapshot,
  encounter: Exposure,
  receipts: Receipts,
  partner?: string,
) {
  const { targets, injuries, lastInjury, lastShield, partnerDamage, limited } = receipts;
  if (!targets && !injuries && !lastShield && !partnerDamage.length) return;
  const facts = [
    `No immediate combat threat seen for at least ${ACTIVITY_SETTLE_MS / 1000}s`,
    `Contact review (${encounter.startMs}–${view.nowMs} ms)`,
  ];
  if (targets) facts.push(describeTargets(receipts));
  if (lastShield) facts.push(`last shield signal at ${lastShield.atMs}, target unknown`);
  const latest = lastInjury && describeInjurySource(lastInjury.causeName, lastInjury.causeEntityId, lastInjury.atMs);
  facts.push(`${injuries} ${injuries === 1 ? "injury" : "injuries"} recorded for you` +
    (latest ? `, latest from ${latest}` : ""));
  const { samples, initialFood } = encounter;
  if (Number.isFinite(samples.lowestHealth)) facts.push("lowest " + formatHealthValue(samples.lowestHealth) + " HP");
  if (view.health !== null) facts.push("now " + formatHealthValue(view.health) + " HP");
  if (view.food !== null) {
    if (initialFood === null) facts.push("food now " + view.food);
    else if (initialFood === view.food) facts.push(`food ${view.food} at start and end`);
    else facts.push(`food ${initialFood} → ${view.food}`);
  }
  if (partner) {
    const last = partnerDamage.at(-1);
    const injury = last
      ? `${partnerDamage.length} ${partnerDamage.length === 1 ? "injury" : "injuries"} observed, last from ${describeInjurySource(last.attackerName, last.attackerEntityId, last.atMs)}`
      : limited || encounter.missingPartner ? "injury history uncertain" : "no injury observed";
    const position = samples.describeGap("away") ?? "out of sight";
    facts.push([`${partner} ${position}`, injury, ...samples.describeSpacing()].join(", "));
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
    const { nowMs, connection, world } = view;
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
      samples: new ActivitySamples(),
      partnerRef: ref,
      missingPartner: false,
    };
    const observedPartner = peer && ref && ref === active.partnerRef ? peer.pos : undefined;
    active.samples.observe(view, observedPartner);
    if (partner && !observedPartner) active.missingPartner = true;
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
    const receipts = combat.contactsDuring(active.startMs, nowMs, observed);
    const evidence = describeOutcome(view, active, receipts, partner);
    if (!evidence) return;
    this.latest = { ended_at_ms: nowMs, evidence };
    return evidence;
  }
}
