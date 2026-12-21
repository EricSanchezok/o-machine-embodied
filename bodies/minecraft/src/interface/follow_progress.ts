import type { Vec3 } from "vec3";
import type { ConnectedWorldSnapshot } from "../observation/read/snapshot.js";
import type { ContactReview } from "./encounter_progress.js";
import { FOLLOW_DISTANCE, ACTIVITY_SETTLE_MS, inFollowRange, STATIONARY_TOLERANCE } from "../shared/activity.js";
import { formatBlockKey } from "../shared/coords.js";
import { formatHealthValue } from "../shared/mineflayer_ext.js";

type Sample = { body: Vec3; partner: Vec3; at: number };
type Leg = {
  origin: Sample;
  ref: string;
  connection: number;
  world: number;
  lastSeen: number;
  peakGap: number;
  lowestHealth: number;
  outsideSince?: number;
  longestOutsideMs: number;
  stop?: Sample;
};

function sample(body: Vec3, partner: Vec3, at: number): Sample {
  return { body: body.clone(), partner: partner.clone(), at };
}

function beginLeg(view: ConnectedWorldSnapshot, ref: string, partner: Vec3): Leg {
  const { position: body, nowMs: now, connection, world } = view;
  return {
    origin: sample(body, partner, now), ref, connection, world, lastSeen: now,
    peakGap: body.distanceTo(partner), lowestHealth: Infinity, longestOutsideMs: 0,
  };
}

/** One observation interval per shared pause. A gap is not evidence of stillness. */
export class FollowProgress {
  private leg?: Leg;

  constructor(readonly partner: string) {}

  observe(view: ConnectedWorldSnapshot, combat: ContactReview, canPause: boolean) {
    const player = view.players.find((p) => p.username === this.partner);
    if (!player?.ref) {
      this.leg = undefined;
      return;
    }
    const { position: body, nowMs: now, connection, world, health } = view;
    const { pos: partner, ref } = player;
    const gap = body.distanceTo(partner);
    const together = inFollowRange(body, partner);
    let leg = this.leg;
    if (
      !leg || leg.ref !== ref || leg.connection !== connection || leg.world !== world ||
      now < leg.lastSeen || now - leg.lastSeen > ACTIVITY_SETTLE_MS
    ) {
      leg = beginLeg(view, ref, partner);
      this.leg = leg;
    }
    leg.lastSeen = now;
    leg.peakGap = Math.max(leg.peakGap, gap);
    if (health !== null && Number.isFinite(health)) leg.lowestHealth = Math.min(leg.lowestHealth, health);
    if (!together) leg.outsideSince ??= now;
    else if (leg.outsideSince !== undefined) {
      leg.longestOutsideMs = Math.max(leg.longestOutsideMs, now - leg.outsideSince);
      leg.outsideSince = undefined;
    }
    if (
      !canPause ||
      !together ||
      body.distanceTo(leg.origin.body) <= FOLLOW_DISTANCE ||
      partner.distanceTo(leg.origin.partner) <= FOLLOW_DISTANCE ||
      !view.controls.grounded ||
      view.mobility?.mounted ||
      view.mobility?.landing?.supported === false
    ) {
      leg.stop = undefined;
      return;
    }
    if (
      !leg.stop ||
      body.distanceTo(leg.stop.body) > STATIONARY_TOLERANCE ||
      partner.distanceTo(leg.stop.partner) > STATIONARY_TOLERANCE
    ) {
      leg.stop = sample(body, partner, now);
      return;
    }
    if (now - leg.stop.at < ACTIVITY_SETTLE_MS) return;
    this.leg = beginLeg(view, ref, partner);
    return this.describePause(leg, body, gap, combat.contactsDuring(leg.origin.at, now));
  }

  private describePause(
    leg: Leg,
    body: Vec3,
    gap: number,
    review: ReturnType<ContactReview["contactsDuring"]>,
  ) {
    const facts = [`peak gap ${leg.peakGap.toFixed(1)}m`];
    if (leg.longestOutsideMs)
      facts.push(`longest observed stretch ${(leg.longestOutsideMs / 1000).toFixed(1)}s outside follow range`);
    if (Number.isFinite(leg.lowestHealth))
      facts.push(`your lowest sampled health ${formatHealthValue(leg.lowestHealth)} HP`);
    const { targets, deaths, injuries } = review;
    if (targets) facts.push(`${targets} target${targets === 1 ? "" : "s"} hit by you (${deaths} observed dead)`);
    if (injuries) facts.push(`${injuries} damage event${injuries === 1 ? "" : "s"} to you`);
    if (review.limited) facts.push("earlier contacts may be missing");
    return `You and ${this.partner} both stopped near ${formatBlockKey(body)} for at least ${ACTIVITY_SETTLE_MS / 1000}s, ` +
      `${gap.toFixed(1)}m apart. On this leg we observed ${facts.join(", ")}`;
  }
}
