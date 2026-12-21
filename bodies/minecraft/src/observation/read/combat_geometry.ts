/** Immediate combat distances. Entity positions refer to the feet. Aim rays start at the live eye. */
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { isSword } from "../../knowledge/combat.js";
import { getEntityInteractionRange } from "../../shared/mineflayer_ext.js";
import { stepObstacle } from "./clearance.js";
import { eyeHeight } from "./self.js";
import { firstObstruction } from "./sight.js";
import { segmentEntry } from "./spatial.js";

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

/** Every nearby player matters for a clear shot, regardless of assignment. */
export function nearbyPlayerPositions(bot: Bot, center: Vec3, range: number): Vec3[] {
  return Object.values(bot.players ?? {}).flatMap(({ username, entity }) =>
    username !== bot.username &&
    entity &&
    entity !== bot.entity &&
    entity.isValid !== false &&
    entity.position.distanceTo(center) <= range
      ? [entity.position]
      : [],
  );
}

interface MeleeTarget {
  position: Vec3;
  width?: number;
  height?: number;
}

export interface MeleeApproach<Target extends MeleeTarget = MeleeTarget> {
  target: Target;
  reach: number;
  heightRatio: number;
}

export function meleeApproach<Target extends MeleeTarget>(
  bot: Bot,
  target: Target,
  heightRatio: number,
): MeleeApproach<Target> {
  return { target, heightRatio, reach: getEntityInteractionRange(bot) - 0.05 };
}

export function meleeEye(bot: Bot, feet = bot.entity.position) {
  return feet.offset(0, eyeHeight(bot), 0);
}

export function meleeBystanders(bot: Bot, melee: MeleeApproach) {
  return nearbyPlayerPositions(bot, melee.target.position, melee.reach + 3);
}

/** Minimum distance to the hitbox, before considering terrain or bystanders. */
export function eyeToHitboxDistance(eye: Vec3, target: MeleeTarget) {
  const half = (target.width || 0.6) / 2;
  const { x, y, z } = target.position;
  return Math.hypot(
    Math.max(0, Math.abs(eye.x - x) - half),
    Math.max(0, y - eye.y, eye.y - y - (target.height || 1.8)),
    Math.max(0, Math.abs(eye.z - z) - half),
  );
}

export function meleeCenter({ target, heightRatio }: MeleeApproach) {
  return target.position.offset(0, (target.height || 1.8) * heightRatio, 0);
}

/** Only the segment to first contact matters. A player or block beyond that
 * surface cannot shield the target. Missing block data never clears a swing. */
export function meleeBlocker(
  bot: Bot,
  eye: Vec3,
  aim: Vec3,
  target: MeleeTarget,
  players: readonly Vec3[],
  reach: number,
) {
  const half = (target.width || 0.6) / 2;
  const hit = segmentEntry(
    eye,
    aim,
    target.position.offset(-half, 0, -half),
    target.position.offset(half, target.height || 1.8, half),
  );
  if (hit === null || hit * eye.distanceTo(aim) > reach) return "reach";
  const contact = eye.plus(aim.minus(eye).scaled(hit));
  const trace = firstObstruction(bot, eye, contact, false);
  if (trace.collision_blocked === null) return "unknown";
  if (trace.collision_blocked) return "terrain";
  for (const pos of players) {
    // Include a small margin for movement between ticks.
    const entry = segmentEntry(
      eye,
      aim,
      pos.offset(-0.38, -0.08, -0.38),
      pos.offset(0.38, 1.88, 0.38),
    );
    if (entry !== null && entry <= hit) return "player";
  }
  return null;
}

/** Use the same openings for preview, approach, and attack. Try stable center
 * contact first, then the exposed edges and upper or lower part of the body. */
export function meleeLine(
  bot: Bot,
  eye: Vec3,
  melee: MeleeApproach,
  players: readonly Vec3[] = meleeBystanders(bot, melee),
) {
  const { target, reach } = melee;
  const blocker = (aim: Vec3) => meleeBlocker(bot, eye, aim, target, players, reach);
  const center = meleeCenter(melee);
  let blocked = blocker(center);
  if (!blocked) return { aim: center, blocked };
  const inset = (target.width || 0.6) * 0.4;
  const height = target.height || 1.8;
  for (const ratio of [melee.heightRatio, 0.9, 0.1]) {
    const level = target.position.offset(0, ratio * height, 0);
    for (const dx of [-inset, inset]) {
      for (const dz of [-inset, inset]) {
        const aim = level.offset(dx, 0, dz);
        const obstruction = blocker(aim);
        if (!obstruction) return { aim, blocked: null };
        if (obstruction === "player" || (obstruction === "unknown" && blocked !== "player"))
          blocked = obstruction;
      }
    }
  }
  return { aim: null, blocked };
}

/** A short, level move. Check continuous clearance and intermediate support.
 * Path finding and building are separate choices. */
export function canStepAcross(bot: Bot, to: Vec3, players: readonly Vec3[]) {
  const from = bot.entity.position;
  const delta = to.minus(from);
  const steps = Math.ceil(delta.norm() / 0.45);
  let here = from;
  for (let i = 1; i <= steps; i++) {
    const next = from.plus(delta.scaled(i / steps));
    if (stepObstacle(bot, here, next)) return false;
    here = next;
  }
  return !players.some(p => crowdsEntity(from, to, p));
}

/** A step can approach another body without crossing its occupied space.
 * If bodies already overlap, let the avatar step away. */
export function crowdsEntity(from: Vec3, to: Vec3, other: Vec3): boolean {
  const hit = segmentEntry(from, to, other.offset(-0.6, -1.8, -0.6), other.offset(0.6, 1.8, 0.6));
  return hit !== null && (hit > 0 || to.minus(from).dot(from.minus(other)) <= 0);
}

/** A sword sweep extends past the struck body, including players off the
 * aim ray. Include standing width and a margin for the next physics tick. */
export function risksPlayerSweep(
  bot: Bot,
  target: MeleeTarget,
  players: readonly Vec3[] = nearbyPlayerPositions(bot, target.position, CONTACT_MARGIN),
) {
  return isSword(bot.heldItem?.name) && playerInSweep(target, players);
}

export function playerInSweep(target: MeleeTarget, players: readonly Vec3[]) {
  const reach = (target.width || 0.6) / 2 + 1 + 0.6;
  const height = target.height || 1.8;
  const { x, y, z } = target.position;
  return players.some(pos =>
    Math.abs(pos.x - x) <= reach && Math.abs(pos.z - z) <= reach &&
    pos.y < y + height + 0.3 && pos.y + 1.8 > y - 0.3,
  );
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
