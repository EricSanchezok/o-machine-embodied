/** Choose a single, traversable stride. Contacts and safe cells are observations.
 * The action controller owns actual movement and revalidates the contact. */
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { getEntityPhysicsFlags, getMountedVehicle } from "../../shared/mineflayer_ext.js";
import { APPROACH_DISTANCE } from "../../shared/coords.js";
import { stepObstacle } from "./clearance.js";
import {
  CONTACT_MARGIN,
  canStepAcross,
  crowdsEntity,
  knockbackRisk,
  eyeToHitboxDistance,
  meleeBystanders,
  meleeCenter,
  meleeEye,
  meleeLine,
  playerInSweep,
  type MeleeApproach,
} from "./combat_geometry.js";
import {
  COMPASS_8,
  countAdjacentDropEdges,
  countWalkableExits8Dir,
  hasLineOfSightBetween,
  isSafeStandingCell,
  type TacticalThreatInput,
} from "./tactical_terrain.js";

/** A clear primary ray can still put a player inside the sword sweep.
 * Recheck the actual stance and edge at contact, after turning. */
export function readSwordOpening(bot: Bot, melee: MeleeApproach, players: readonly Vec3[]) {
  if (!playerInSweep(melee.target, players)) return;
  const posture = getEntityPhysicsFlags(bot.entity);
  const canSprint = (bot.food ?? 0) > 6 && !getMountedVehicle(bot) && !bot.controlState?.sneak &&
    !posture.crouching && !posture.isInWater && !posture.elytraFlying &&
    countAdjacentDropEdges(bot, bot.entity.position.floored()) === 0;
  return canSprint ? "sprint_required" : "unsafe";
}

const MELEE_SPACING_COST = 1.9;

type LocalCombatStep =
  | { mode: "kite" | "press"; melee: MeleeApproach; coverPosition?: Vec3 }
  | { mode: "ranged" | "retreat"; primaryTargetPos: Vec3 | null };

export interface LocalCombatStepDecision {
  cell: Vec3;
  stayInPlace: boolean;
  score: number;
  walkableExits: number;
}

/** Probe just the adjacent cell facing the target. The action can still
 * choose a different stride or find a route when this one is unavailable. */
export function readStrikeStep(bot: Bot, melee: MeleeApproach, gap: number) {
  const origin = bot.entity.position;
  // From the far corner of this cell to the centre of a diagonal neighbour.
  if (gap > 1.5 * Math.SQRT2 || !bot.entity.onGround || getMountedVehicle(bot)) return;
  const delta = melee.target.position.minus(origin);
  const horizontal = Math.hypot(delta.x, delta.z);
  if (!horizontal) return;
  const cell = origin.floored().offset(
    Math.round(delta.x / horizontal), 0, Math.round(delta.z / horizontal),
  );
  if (cell.y !== origin.y || !isSafeStandingCell(bot, cell)) return;
  const feet = cell.offset(0.5, 0, 0.5);
  const distance = origin.distanceTo(feet);
  if (distance < gap || crowdsEntity(origin, feet, melee.target.position)) return;
  const players = meleeBystanders(bot, melee);
  if (!canStepAcross(bot, feet, players)) return;
  if (meleeLine(bot, meleeEye(bot, feet), melee, players).aim) return Number(distance.toFixed(1));
}

/** Find first steps that open a stable line of contact. Search only the next
 * few strides. Hazard, footing and flank costs still apply to the step taken. */
function meleeOpenings(
  bot: Bot,
  origin: Vec3,
  candidates: readonly Vec3[],
  melee: MeleeApproach,
  players: readonly Vec3[],
) {
  const { target } = melee;
  const center = meleeCenter(melee);
  const opening = (feet: Vec3) => {
    const eye = meleeEye(bot, feet);
    if (eyeToHitboxDistance(eye, target) > melee.reach) return;
    const { aim } = meleeLine(bot, eye, melee, players);
    if (!aim) return;
    return aim.equals(center) ? "center" : "edge";
  };
  if (opening(origin)) return;
  const occupied = (from: Vec3, to: Vec3) =>
    players.some((pos) => crowdsEntity(from, to, pos)) || crowdsEntity(from, to, target.position);

  const start = origin.floored();
  const visited = new Set([start.toString()]);
  let frontier = candidates.flatMap((first) => {
    const feet = first.offset(0.5, 0, 0.5);
    if (first.equals(start) && (feet.distanceTo(origin) < 0.25 || stepObstacle(bot, origin, feet)))
      return [];
    if (occupied(origin, feet)) return [];
    visited.add(first.toString());
    return [{ first, feet }];
  });
  // Prefer a clear center to a narrow angle that movement can easily close.
  let nearestEdges: Set<Vec3> | undefined;
  const horizon = 3;
  for (let stride = 1; frontier.length; stride++) {
    const centers = new Set<Vec3>();
    const edges = new Set<Vec3>();
    for (const { first, feet } of frontier) {
      const visible = opening(feet);
      if (visible === "center") centers.add(first);
      if (visible === "edge") edges.add(first);
    }
    if (centers.size) return centers;
    if (edges.size) nearestEdges ??= edges;
    if (stride === horizon) break;
    const next: typeof frontier = [];
    for (const { first, feet } of frontier) {
      for (const [dx, dz] of COMPASS_8) {
        const cell = feet.floored().offset(dx, 0, dz);
        const key = cell.toString();
        if (visited.has(key)) continue;
        const to = cell.offset(0.5, 0, 0.5);
        if (occupied(feet, to) || !isSafeStandingCell(bot, cell) || stepObstacle(bot, feet, to))
          continue;
        visited.add(key);
        next.push({ first, feet: to });
      }
    }
    frontier = next;
  }
  return nearestEdges;
}

/** Prefer an opening only if the footing and current threats allow it. */
export function evaluateLocalCombatStep(
  bot: Bot,
  origin: Vec3,
  options: LocalCombatStep & {
    allThreats: readonly TacticalThreatInput[];
    allyPositions?: readonly Vec3[];
    avoidImpactPoints?: readonly Vec3[];
    preferHighGround?: boolean;
  },
): LocalCombatStepDecision {
  const primaryTargetPos =
    "melee" in options ? options.melee.target.position : options.primaryTargetPos;
  const feet = origin.floored();
  const candidates: Vec3[] = [feet];

  for (const [dx, dz] of COMPASS_8) {
    for (const dy of [0, 1, -1, -2]) {
      const next = feet.offset(dx, dy, dz);
      if (!isSafeStandingCell(bot, next) || stepObstacle(bot, origin, next.offset(0.5, 0, 0.5)))
        continue;
      const nextExits = dy <= -2 ? countWalkableExits8Dir(bot, next) : 0;
      // Anti-pit invariant: NEVER drop >=2 blocks into a pocket/pit with < 5 walkable exits!
      if (dy <= -2 && nextExits < 5) continue;
      candidates.push(next);
      break;
    }
  }

  const openings =
    "melee" in options && options.allyPositions?.length
      ? meleeOpenings(bot, origin, candidates, options.melee, options.allyPositions)
      : undefined;
  const cover = "melee" in options ? options.coverPosition : undefined;
  const returnGap = cover ? Math.max(APPROACH_DISTANCE, origin.distanceTo(cover)) : 0;
  const idealDistance = { kite: 2.85, press: 2.45, ranged: 10.5, retreat: 9 }[options.mode];

  let best: LocalCombatStepDecision = {
    cell: feet,
    stayInPlace: true,
    score: Number.NEGATIVE_INFINITY,
    walkableExits: countWalkableExits8Dir(bot, feet),
  };

  for (const cell of candidates) {
    // A short step within the same cell can expose the target.
    const stayInPlace = cell.equals(feet) && !openings?.has(cell);
    const center = stayInPlace ? origin : cell.offset(0.5, 0, 0.5);
    const exits = countWalkableExits8Dir(bot, cell);
    const drops = countAdjacentDropEdges(bot, cell);

    let score = exits * 0.65 - drops * 2.0;
    if (exits <= 2) score -= 5.0;

    if (primaryTargetPos) {
      const dist = Math.hypot(center.x - primaryTargetPos.x, center.z - primaryTargetPos.z);
      if (options.mode === "retreat") {
        score += Math.min(10, dist) * 2.2;
      } else if (openings) {
        if (!openings.has(cell)) score -= 5;
      } else {
        score -= Math.abs(dist - idealDistance) * (options.mode === "ranged" ? 0.6 : MELEE_SPACING_COST);
      }
      // Prefer level or higher ground.
      const dyVsTarget = Math.max(-2, Math.min(2, cell.y - primaryTargetPos.y));
      score += dyVsTarget * (options.preferHighGround !== false ? 1.15 : 0.4);
      if (options.mode === "ranged") {
        const clear = hasLineOfSightBetween(bot, cell.offset(0.5, 1.62, 0.5), primaryTargetPos);
        score += clear ? 4.0 : -4.0;
      }
    }

    // Credit a step that keeps the selected opening and a short return to the player.
    // A full block of extra separation uses up the credit. Closing stops helping at handoff range.
    if ("melee" in options && cover) {
      const extra = Math.max(APPROACH_DISTANCE, center.distanceTo(cover)) - returnGap;
      if (extra < 1) {
        const viable = openings?.has(cell) ??
          meleeLine(bot, meleeEye(bot, center), options.melee, options.allyPositions ?? []).aim;
        if (viable) score += (1 - extra) * MELEE_SPACING_COST;
      }
    }

    // Stepping into another threat can erase the advantage of a clear line.
    for (const threat of options.allThreats) {
      if (
        primaryTargetPos &&
        threat.pos.distanceTo(primaryTargetPos) < 0.8 &&
        options.mode !== "retreat"
      ) {
        continue;
      }
      const d = center.distanceTo(threat.pos);
      if (options.mode === "retreat") {
        score += Math.min(10, d) * (threat.is_swelling ? 2.4 : 1.1);
      } else if (d < CONTACT_MARGIN) {
        score -= (CONTACT_MARGIN - d) * (threat.is_swelling ? 3.5 : 1.7);
      }
    }

    // Dodge unblockable splash potion landing points and lingering area_effect_cloud hazards.
    for (const impact of options.avoidImpactPoints ?? []) {
      const distance = Math.hypot(center.x - impact.x, center.z - impact.z);
      if (distance < 3.8) score -= (3.8 - distance) * 5.0;
    }

    // Avoid squeezing into another player's space while stepping around them.
    for (const ally of options.allyPositions ?? []) {
      if (crowdsEntity(origin, center, ally)) score -= 5;
      else if (!openings && "melee" in options) {
        score -= 5 * knockbackRisk(center, options.melee.target.position, ally);
      }
    }

    // Slight hysteresis for current cell to avoid micro-jitter when already in optimal band.
    if (stayInPlace) score += 0.25;

    if (score > best.score) {
      best = {
        cell,
        stayInPlace,
        score,
        walkableExits: exits,
      };
    }
  }

  return best;
}
