/**
 * Observation Record (`observation/record/mobility_record.ts`) — Cohesive sub-record owning
 * cross-dimension portal transition pairing, companion footsteps and failed route edges, and
 * intentional MLG-drop state (replacing any ad-hoc `bot.__*` monkey-patches).
 */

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

/** Track only the current companion. A gap in vision cannot become an observed edge. */
export class CompanionTrail {
  owner?: string;
  readonly steps: Footstep[] = [];
  private segment = 0;
  private lastObserved?: Vec3;
  private lastAtMs = 0;

  reset() {
    this.steps.length = 0;
    this.owner = undefined;
    this.lastObserved = undefined;
    this.segment = 0;
    this.lastAtMs = 0;
  }

  track(owner: string, pos: Vec3, now: number) {
    if (
      owner !== this.owner ||
      (this.lastObserved &&
        this.lastObserved.distanceTo(pos) > Math.max(3, (now - this.lastAtMs) * 0.012))
    ) {
      this.reset();
    }
    this.owner = owner;
    this.lastObserved = pos.clone();
    this.lastAtMs = now;
    while (this.steps[0] && this.steps[0].atMs < now - 12_000) this.steps.shift();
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
    if (last && (last.pos.distanceTo(pos) > 2 || atMs - last.atMs > 800)) this.gap();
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
  /** Set while `safeDescend` executes a deliberate controlled MLG drop so S0 reflex yields. */
  intentionalMlgDropActive = false;

  resetForBody(): void {
    this.transit.enter();
    this.companion.reset();
    this.obstacles.clear();
    this.intentionalMlgDropActive = false;
  }

  resetForWorld(): void {
    this.companion.reset();
    this.obstacles.clear();
    this.intentionalMlgDropActive = false;
  }

  clearConnection(): void {
    this.resetForWorld();
    this.pendingPortalDeparture = null;
  }
}
