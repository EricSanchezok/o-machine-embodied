import type { Vec3 } from "vec3";
import { companionExposure } from "../observation/read/companion.js";
import { evaluateActiveDanger, type ConnectedWorldSnapshot } from "../observation/read/snapshot.js";
import { FOLLOW_DISTANCE, FOLLOW_HEIGHT, STATIONARY_TOLERANCE } from "../shared/activity.js";
import { formatBlockKey } from "../shared/coords.js";

type Pair = { body: Vec3; partner: Vec3 };
const SETTLED_MS = 3_000;

/** Surface a real pause between legs even when the route has no named end.
 * No timer or queued work survives a gap, a new companion or a new task. */
export class FollowProgress {
  private origin?: Pair;
  private stop?: Pair & { since: number };
  private ref?: string;
  private lastSeen = 0;

  constructor(readonly partner: string) {}

  observe(view: ConnectedWorldSnapshot) {
    const name = this.partner;
    const player = view.players.find((p) => p.username === name);
    const now = view.nowMs;
    if (!player?.ref) {
      this.stop = undefined;
      return;
    }
    const body = view.position;
    const partner = player.rawPosition;
    const sample = () => ({ body: body.clone(), partner: partner.clone() });
    if (player.ref !== this.ref || now - this.lastSeen > SETTLED_MS) {
      this.origin = sample();
      this.stop = undefined;
      this.ref = player.ref;
    }
    this.lastSeen = now;
    if (
      !this.origin ||
      body.distanceTo(this.origin.body) <= FOLLOW_DISTANCE ||
      partner.distanceTo(this.origin.partner) <= FOLLOW_DISTANCE ||
      Math.abs(partner.y - body.y) > FOLLOW_HEIGHT ||
      Math.hypot(partner.x - body.x, partner.z - body.z) > FOLLOW_DISTANCE ||
      !view.controls.grounded ||
      view.mobility?.mounted ||
      view.mobility?.landing?.supported === false ||
      evaluateActiveDanger(view).hasDanger ||
      companionExposure(view, name)
    ) {
      this.stop = undefined;
      return;
    }
    if (
      !this.stop ||
      body.distanceTo(this.stop.body) > STATIONARY_TOLERANCE ||
      partner.distanceTo(this.stop.partner) > STATIONARY_TOLERANCE
    ) {
      this.stop = { ...sample(), since: now };
      return;
    }
    if (now - this.stop.since < SETTLED_MS) return;
    this.origin = sample();
    this.stop = undefined;
    return `You and ${name} have stopped near ${formatBlockKey(body)} after travelling together. Following continues. Check any work you planned here`;
  }
}
