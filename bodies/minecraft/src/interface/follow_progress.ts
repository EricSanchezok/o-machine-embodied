import type { Vec3 } from "vec3";
import type { ConnectedWorldSnapshot } from "../observation/read/snapshot.js";
import type { ContactReview } from "../observation/record/combat_telemetry.js";
import { ACTIVITY_SETTLE_MS, FOLLOW_DISTANCE, STATIONARY_TOLERANCE } from "../shared/activity.js";
import { formatBlockKey } from "../shared/coords.js";
import { formatHealthValue } from "../shared/mineflayer_ext.js";
import { ActivitySamples } from "./activity_samples.js";

type Sample = { body: Vec3; partner: Vec3; at: number };
type Leg = {
  origin: Sample;
  ref: string;
  connection: number;
  world: number;
  lastSeen: number;
  samples: ActivitySamples;
  stop?: Sample;
};

function sample(body: Vec3, partner: Vec3, at: number): Sample {
  return { body: body.clone(), partner: partner.clone(), at };
}

function beginLeg(view: ConnectedWorldSnapshot, ref: string, partner: Vec3): Leg {
  const { position: body, nowMs: now, connection, world } = view;
  return {
    origin: sample(body, partner, now), ref, connection, world, lastSeen: now,
    samples: new ActivitySamples(),
  };
}

/** One observation interval per shared pause. A gap is not evidence of stillness. */
export class FollowProgress {
  private leg?: Leg;

  constructor(readonly partner: string) {}

  interruptPause(): void {
    if (this.leg) this.leg.stop = undefined;
  }

  observe(view: ConnectedWorldSnapshot, combat: ContactReview, canPause: boolean) {
    const player = view.players.find((p) => p.username === this.partner);
    if (!player?.ref) {
      this.leg = undefined;
      return;
    }
    const { position: body, nowMs: now, connection, world } = view;
    const { pos: partner, ref } = player;
    let leg = this.leg;
    if (
      !leg || leg.ref !== ref || leg.connection !== connection || leg.world !== world ||
      now < leg.lastSeen || now - leg.lastSeen > ACTIVITY_SETTLE_MS
    ) {
      leg = beginLeg(view, ref, partner);
      this.leg = leg;
    }
    leg.lastSeen = now;
    const together = leg.samples.observe(view, partner);
    if (
      !canPause ||
      !together ||
      body.distanceTo(leg.origin.body) <= FOLLOW_DISTANCE ||
      partner.distanceTo(leg.origin.partner) <= FOLLOW_DISTANCE ||
      !view.controls.grounded ||
      view.mobility?.mounted ||
      view.mobility?.landing?.supported === false
    ) {
      this.interruptPause();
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
    return this.describePause(leg.samples, body, combat.contactsDuring(leg.origin.at, now));
  }

  private describePause(
    samples: ActivitySamples,
    body: Vec3,
    review: ReturnType<ContactReview["contactsDuring"]>,
  ) {
    const { lowestHealth } = samples;
    const gap = samples.describeGap("apart");
    if (gap === undefined) return;
    const facts = samples.describeSpacing();
    if (Number.isFinite(lowestHealth))
      facts.push(`your lowest sampled health ${formatHealthValue(lowestHealth)} HP`);
    const { targets, deaths, injuries } = review;
    if (targets) facts.push(`${targets} target${targets === 1 ? "" : "s"} hit by you (${deaths} observed dead)`);
    if (injuries) facts.push(`${injuries} damage event${injuries === 1 ? "" : "s"} to you`);
    if (review.limited) facts.push("earlier contacts may be missing");
    return `You and ${this.partner} both stopped near ${formatBlockKey(body)} for at least ${ACTIVITY_SETTLE_MS / 1000}s, ` +
      `${gap}. On this leg we observed ${facts.join(", ")}`;
  }
}
