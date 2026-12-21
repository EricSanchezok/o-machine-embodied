/**
 * Observation Record (`observation/record/mobility_record.ts`) — Cohesive sub-record owning
 * cross-dimension portal transition pairing, companion footsteps and failed route edges.
 */

import { ACTIVITY_SETTLE_MS, inFollowRange } from "../../shared/activity.js";
import { TransitRecord } from "./transit.js";
import type { Vec3 } from "vec3";

export interface PendingPortalDeparture {
  dimension: string;
  pos: Vec3;
  atMs: number;
  arrivedDimension?: string;
}

export interface Footstep {
  pos: Vec3;
  atMs: number;
  segment: number;
  cells: Array<{ pos: Vec3; ref: string }>;
}

const SPACING_WINDOW_MS = 30_000;
const TRAIL_GAP_MS = 800;

/** Track only the current companion. A gap in vision cannot become an observed edge. */
export class CompanionTrail {
  owner?: string;
  player?: string;
  private readonly peaks: Array<{ at: number; distance: number }> = [];
  readonly steps: Footstep[] = [];
  private segment = 0;
  private lastObserved?: Vec3;
  private contact?: { ref: string; atMs: number; body: Vec3; partner: Vec3 };
  private lastAtMs = 0;

  reset() {
    this.steps.length = 0;
    this.owner = undefined;
    this.player = undefined;
    this.peaks.length = 0;
    this.lastObserved = undefined;
    this.contact = undefined;
    this.segment = 0;
    this.lastAtMs = 0;
  }

  track(player: string, owner: string, pos: Vec3, body: Vec3, now: number) {
    if (
      player !== this.player || owner !== this.owner || now < this.lastAtMs ||
      (this.lastObserved &&
        this.lastObserved.distanceTo(pos) > Math.max(3, (now - this.lastAtMs) * 0.012))
    ) {
      this.reset();
    }
    this.owner = owner;
    this.player = player;
    // A newer, wider gap outlasts every smaller one. Keep only candidates for
    // the rolling maximum, independently of which footsteps are walkable.
    const distance = body.distanceTo(pos);
    this.expireSpacing(now);
    while (this.peaks.length && this.peaks.at(-1)!.distance <= distance) this.peaks.pop();
    if (this.peaks.at(-1)?.at !== now) this.peaks.push({ at: now, distance });
    this.lastObserved = pos.clone();
    if (now - this.lastAtMs > TRAIL_GAP_MS) this.contact = undefined;
    if (inFollowRange(body, pos)) {
      this.contact = { ref: owner, atMs: now, body: body.clone(), partner: this.lastObserved };
    }
    this.lastAtMs = now;
    while (this.steps[0] && this.steps[0].atMs < now - 12_000) this.steps.shift();
  }

  /** Last observed pair within walking range. A peak alone cannot explain who moved. */
  recentContact(now: number) {
    if (!this.contact || now < this.lastAtMs || now - this.lastAtMs > TRAIL_GAP_MS) return;
    if (now - this.contact.atMs <= ACTIVITY_SETTLE_MS) return this.contact;
  }

  private expireSpacing(now: number) {
    while (this.peaks.length && now - this.peaks[0]!.at > SPACING_WINDOW_MS) this.peaks.shift();
  }

  recentSpacing(now: number) {
    const peak = this.peaks.find(sample => now - sample.at <= SPACING_WINDOW_MS);
    if (!this.player || !peak || now < this.lastAtMs) return;
    return {
      player: this.player,
      window_ms: SPACING_WINDOW_MS,
      peak_m: Number(peak.distance.toFixed(2)),
      peak_at_ms: peak.at,
    };
  }

  /** Discard a traversed prefix, including any old points now behind the body. */
  advance(here: Vec3) {
    for (let index = this.steps.length - 1; index >= 0; index--) {
      if (here.distanceTo(this.steps[index]!.pos) < 0.65) {
        this.steps.splice(0, index + 1);
        return;
      }
    }
  }

  invalidate(cell: Vec3) {
    for (let index = this.steps.length - 1; index >= 0; index--) {
      const step = this.steps[index]!;
      if (step.cells.some(({ pos }) => pos.equals(cell))) this.steps.splice(index, 1);
    }
  }

  gap() {
    if (this.steps.at(-1)?.segment === this.segment) this.segment++;
  }

  append(pos: Vec3, atMs: number, cells: Footstep["cells"]) {
    const last = this.steps.at(-1);
    if (last && (last.pos.distanceTo(pos) > 2 || atMs - last.atMs > TRAIL_GAP_MS)) this.gap();
    if (
      last &&
      last.segment === this.segment &&
      last.pos.distanceTo(pos) < 0.4 &&
      last.cells.every((c, i) => cells[i]?.ref === c.ref)
    ) {
      last.atMs = atMs;
      return;
    }
    this.steps.push({ pos: pos.clone(), atMs, cells, segment: this.segment });
    if (this.steps.length > 64) this.steps.shift();
  }
}

/** A local failed edge adds cost, never forbids the only life-saving direction. */
export class RouteObstacles {
  private readonly failed = new Map<string, { until: number; evidence: string }>();

  constructor(private readonly reference: (pos: Vec3) => string | null) {}

  private evidence(from: Vec3, to: Vec3) {
    return [from, to]
      .flatMap((pos) => [-1, 0, 1, 2].map((dy) => this.reference(pos.offset(0, dy, 0))))
      .join("/");
  }

  record(from: Vec3, to: Vec3, now = Date.now()) {
    const key = from.floored() + ">" + to.floored();
    if (this.failed.size >= 32) this.failed.delete(this.failed.keys().next().value!);
    this.failed.set(key, { until: now + 12_000, evidence: this.evidence(from, to) });
  }

  penalty(from: Vec3, to: Vec3, now = Date.now()) {
    if (!this.failed.size) return 0;
    const key = from.floored() + ">" + to.floored();
    const entry = this.failed.get(key);
    if (!entry) return 0;
    if (now < entry.until && entry.evidence === this.evidence(from, to)) return 24;
    this.failed.delete(key);
    return 0;
  }

  clear() {
    this.failed.clear();
  }
}

export class MobilityRecord {
  readonly transit = new TransitRecord();
  readonly obstacles: RouteObstacles;

  constructor(reference: (pos: Vec3) => string | null) {
    this.obstacles = new RouteObstacles(reference);
  }
  readonly companion = new CompanionTrail();
  /** Pending cross-dimension portal departure recorded immediately before dimension respawn. */
  pendingPortalDeparture: PendingPortalDeparture | null = null;

  resetForBody(): void {
    this.transit.enter();
    this.companion.reset();
    this.obstacles.clear();
  }

  resetForWorld(): void {
    this.companion.reset();
    this.obstacles.clear();
  }

  clearConnection(): void {
    this.resetForWorld();
    this.pendingPortalDeparture = null;
  }
}
