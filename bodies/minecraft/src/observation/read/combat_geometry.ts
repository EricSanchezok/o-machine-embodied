/** Immediate combat distances. All coordinates are world positions at the feet. */
import type { Vec3 } from "vec3";

export const CONTACT_MARGIN = 4.5;

/** Score a proposed heading and each actual route segment in the same units.
 * The closest pass catches crossings. The first stride distinguishes departing
 * from merely skirting an attacker who is already within striking distance.
 * This stays finite so a constrained exit can still be used. */
export function contactCost(
  from: Vec3,
  to: Vec3,
  threats: readonly { pos: Vec3; is_swelling?: boolean }[],
): number {
  const span = to.minus(from);
  const lengthSquared = span.dot(span);
  if (!lengthSquared || !threats.length) return 0;
  const stride = from.plus(span.scaled(Math.min(1, Math.SQRT2 / Math.sqrt(lengthSquared))));
  let cost = 0;
  for (const { pos, is_swelling } of threats) {
    const along = Math.min(1, Math.max(0, pos.minus(from).dot(span) / lengthSquared));
    const nearest = from.plus(span.scaled(along)).distanceTo(pos);
    if (nearest >= CONTACT_MARGIN) continue;
    const pass = CONTACT_MARGIN - nearest;
    const departure = Math.max(0, CONTACT_MARGIN - stride.distanceTo(pos));
    cost += (is_swelling ? 3.5 : 1.7) * (pass ** 2 + departure ** 2);
  }
  return cost;
}

/** Test the same swing corridor when choosing a step and before contact.
 * All positions are at the feet. Allow a margin for movement between packets. */
export function blocksMelee(origin: Vec3, target: Vec3, player: Vec3): boolean {
  const dx = target.x - origin.x,
    dz = target.z - origin.z;
  const px = player.x - origin.x,
    pz = player.z - origin.z;
  const distance = Math.hypot(dx, dz);
  if (distance < 0.1) return false;
  const along = (px * dx + pz * dz) / distance;
  if (along <= 0 || along > distance + 0.3) return false;
  const height = origin.y + 1.62 + (target.y - origin.y - 0.62) * Math.min(1, along / distance);
  return height >= player.y && height <= player.y + 1.8 && Math.abs(px * dz - pz * dx) / distance < 0.55;
}

/** Project the impact direction beyond the target. Avoid pushing a threat
 * through another player. The score vanishes for anyone behind the attacker,
 * beside the impact line or on another level. */
export function knockbackRisk(origin: Vec3, target: Vec3, bystander: Vec3): number {
  if (Math.abs(bystander.y - target.y) > 1.8) return 0;
  const dx = target.x - origin.x,
    dz = target.z - origin.z;
  const ax = bystander.x - target.x,
    az = bystander.z - target.z;
  const distance = Math.hypot(dx, dz);
  if (distance < 0.1 || Math.hypot(ax, az) > 4) return 0;
  const along = (dx * ax + dz * az) / distance;
  if (along <= 0) return 0;
  const lateral = Math.abs(dx * az - dz * ax) / distance;
  return Math.max(0, 1 - lateral / 1.8) * Math.min(1, along);
}
