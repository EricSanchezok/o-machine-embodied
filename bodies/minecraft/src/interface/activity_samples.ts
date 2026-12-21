import type { Vec3 } from "vec3";
import type { ConnectedWorldSnapshot } from "../observation/read/snapshot.js";
import { inFollowRange } from "../shared/activity.js";

/** A journey and an encounter have different boundaries but use the same measurements. */
export class ActivitySamples {
  lowestHealth = Infinity;
  private gap?: number;
  private peakGap?: number;
  private outsideSince?: number;
  private longestOutsideMs = 0;

  observe({ position, nowMs, health }: ConnectedWorldSnapshot, partner?: Vec3) {
    if (health !== null && Number.isFinite(health)) this.lowestHealth = Math.min(this.lowestHealth, health);
    if (!partner) {
      // Time out of sight is not evidence of distance.
      this.gap = undefined;
      this.outsideSince = undefined;
      return false;
    }
    this.gap = position.distanceTo(partner);
    this.peakGap = Math.max(this.peakGap ?? 0, this.gap);
    const together = inFollowRange(position, partner);
    if (!together) this.outsideSince ??= nowMs;
    if (this.outsideSince !== undefined) {
      this.longestOutsideMs = Math.max(this.longestOutsideMs, nowMs - this.outsideSince);
      if (together) this.outsideSince = undefined;
    }
    return together;
  }

  describeGap(relation: "apart" | "away") {
    if (this.gap === undefined) return;
    const range = this.outsideSince === undefined ? "within" : "outside";
    return `${this.gap.toFixed(1)}m ${relation}, ${range} follow range`;
  }

  describeSpacing() {
    if (this.peakGap === undefined) return [];
    const facts = [`peak gap ${this.peakGap.toFixed(1)}m`];
    if (this.longestOutsideMs)
      facts.push(`longest observed stretch ${(this.longestOutsideMs / 1000).toFixed(1)}s outside follow range`);
    return facts;
  }
}
