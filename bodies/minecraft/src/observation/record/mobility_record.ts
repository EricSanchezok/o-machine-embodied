/**
 * Observation Record (`observation/record/mobility_record.ts`) — Cohesive sub-record owning
 * cross-dimension portal transition pairing, disposable temporary traversal block tracking, and
 * intentional MLG-drop state (replacing any ad-hoc `bot.__*` monkey-patches).
 */

import type { Vec3 } from "vec3";

export interface PendingPortalDeparture {
  dimension: string;
  pos: Vec3;
  atMs: number;
  arrivedDimension?: string;
}

export class MobilityRecord {
  /** Pending cross-dimension portal departure recorded immediately before dimension respawn. */
  pendingPortalDeparture: PendingPortalDeparture | null = null;
  /** Disposable temporary blocks placed by traversal (`pillarUp`/`bridgeGap`) for clean reclaim. */
  readonly temporaryTraversalCells = new Set<string>();
  /** Set while `safeDescend` executes a deliberate controlled MLG drop so S0 reflex yields. */
  intentionalMlgDropActive = false;

  resetForBody(): void {
    this.intentionalMlgDropActive = false;
  }

  resetForWorld(): void {
    this.temporaryTraversalCells.clear();
    this.intentionalMlgDropActive = false;
  }

  clearConnection(): void {
    this.resetForWorld();
    this.pendingPortalDeparture = null;
  }
}
