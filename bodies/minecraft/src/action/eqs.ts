/**
 * Action EQS (`action/eqs.ts`) — General read-only Environment Query System for human-like
 * spatial positioning, crosshair/doorway politeness, predictive collision yielding, rain shelter,
 * and Smart Object stand-spot selection.
 *
 * Responsibility: Sample and score walkable candidate spots around a companion or ambient feature
 * with spatial hysteresis (preventing oscillation) under a `< 0.4ms` per-query budget.
 * Non-responsibility: Purely geometric & read-only — NEVER mutates blocks, clicks windows, swaps
 * inventory, or drives controls directly.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { isOverheadShelterBlock, isPartnerWorkingTool } from "../knowledge/affordances.js";
import { HAZARD_BLOCK_NAMES, isDoorLikeBlock } from "../knowledge/blocks.js";
import { getBlockProperties } from "../shared/mineflayer_ext.js";

const EQS_HAZARDS = new Set<string>([...HAZARD_BLOCK_NAMES, "farmland"]);

export interface PartnerSpatialState {
  pos: Vec3;
  yaw: number;
  pitch?: number;
  velocity?: Vec3;
  isMoving: boolean;
  isSneaking?: boolean;
  heldItem?: string | null;
}

export interface CompanionEqsInput {
  partner: PartnerSpatialState;
  spacing: string;
  committedSpot: Vec3 | null;
  isRaining?: boolean;
  isOverworld?: boolean;
}

export interface CompanionEqsResult {
  pos: Vec3;
  score: number;
  reason: string;
  switched: boolean;
  yieldUrgent: boolean;
  currentBlocked: boolean;
  sheltered: boolean;
}

export interface StandSpotOptions {
  anchorPos: Vec3;
  idealMinDist: number;
  idealMaxDist: number;
  maxRoamRadius?: number;
  partner?: PartnerSpatialState | null;
  maxPartnerDist?: number;
}

/** Mineflayer horizontal forward unit vector for `yaw` (`yaw=0` -> North `-Z`, `-PI/2` -> East `+X`). */
export function forwardVector(yaw: number): { x: number; z: number } {
  return { x: -Math.sin(yaw), z: -Math.cos(yaw) };
}

/** Mineflayer 3D gaze unit vector for `(yaw, pitch)`. */
export function gazeRayVector(yaw: number, pitch = 0): Vec3 {
  const cosPitch = Math.cos(pitch);
  return new Vec3(-Math.sin(yaw) * cosPitch, Math.sin(pitch), -Math.cos(yaw) * cosPitch);
}

/** Perpendicular distance from `point` to the clamped ray segment `[origin + minT*dir, origin + maxT*dir]`. */
export function distanceToRaySegment(
  point: Vec3,
  origin: Vec3,
  dir: Vec3,
  minT: number,
  maxT: number,
): { dist: number; t: number } {
  const rel = point.minus(origin);
  const rawT = rel.x * dir.x + rel.y * dir.y + rel.z * dir.z;
  const t = Math.max(minT, Math.min(maxT, rawT));
  const closest = origin.offset(dir.x * t, dir.y * t, dir.z * t);
  return { dist: point.distanceTo(closest), t: rawT };
}

/** Checks whether a standing cell has real overhead rain/storm cover (solid roof, overhang, or tree canopy). */
export function hasOverheadCover(bot: Bot, pos: Vec3, maxHeight = 14): boolean {
  if (typeof bot.blockAt !== "function") return false;
  const cell = pos.floored();
  for (let dy = 2; dy <= maxHeight; dy++) {
    const block = bot.blockAt(cell.offset(0, dy, 0));
    if (block && isOverheadShelterBlock(block.name, block.boundingBox)) {
      return true;
    }
  }
  return false;
}

/** Checks whether a floored cell is safe and walkable to stand on (solid safe floor + 2 clear headroom cells). */
export function isSafeStandCell(bot: Bot, cell: Vec3): boolean {
  if (typeof bot.blockAt !== "function") return false;
  const floor = bot.blockAt(cell.offset(0, -1, 0));
  const body = bot.blockAt(cell);
  const head = bot.blockAt(cell.offset(0, 1, 0));
  if (!floor || !body || !head) return false;
  if (
    EQS_HAZARDS.has(floor.name) ||
    EQS_HAZARDS.has(body.name) ||
    EQS_HAZARDS.has(head.name)
  ) {
    return false;
  }
  return (
    floor.boundingBox === "block" &&
    body.boundingBox === "empty" &&
    head.boundingBox === "empty"
  );
}

/**
 * Bounded (<0.15ms) barrier-free local BFS returning all standable cells reachable from `origin`
 * WITHOUT crossing any closed door, closed fence gate, fence, or solid wall. Keeps companion
 * flanking and ambient stand spots strictly on the same side of closed enclosures.
 */
export function collectSameSideCells(
  bot: Bot,
  origin: Vec3,
  maxRadius = 7,
  maxNodes = 160,
): Set<string> {
  const reachable = new Set<string>();
  if (typeof bot.blockAt !== "function") return reachable;
  const base = origin.floored();
  const startY = findWalkableSurfaceY(bot, base.x, base.y, base.z, 2);
  if (startY === null) return reachable;
  const start = new Vec3(base.x, startY, base.z);
  const startKey = `${start.x},${start.y},${start.z}`;
  reachable.add(startKey);
  const queue: Vec3[] = [start];
  const r2 = maxRadius * maxRadius;
  const dirs: readonly [number, number][] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  const isClosedBarrier = (blk: ReturnType<Bot["blockAt"]>): boolean => {
    if (!blk) return true;
    if (isDoorLikeBlock(blk.name)) {
      return !Boolean(getBlockProperties(blk)["open"]);
    }
    return blk.boundingBox !== "empty";
  };

  let head = 0;
  while (head < queue.length && reachable.size < maxNodes) {
    const cur = queue[head++]!;
    for (const [dx, dz] of dirs) {
      const nx = cur.x + dx;
      const nz = cur.z + dz;
      const dist2 = (nx - start.x) * (nx - start.x) + (nz - start.z) * (nz - start.z);
      if (dist2 > r2) continue;
      for (const dy of [0, 1, -1]) {
        const ny = cur.y + dy;
        const key = `${nx},${ny},${nz}`;
        if (reachable.has(key)) break;
        const feet = bot.blockAt(new Vec3(nx, ny, nz));
        const headBlk = bot.blockAt(new Vec3(nx, ny + 1, nz));
        const floor = bot.blockAt(new Vec3(nx, ny - 1, nz));
        if (!floor || floor.boundingBox !== "block" || EQS_HAZARDS.has(floor.name)) continue;
        if (
          floor.name.endsWith("_fence") ||
          floor.name.endsWith("_wall") ||
          floor.name.endsWith("_fence_gate")
        ) {
          continue;
        }
        if (isClosedBarrier(feet) || isClosedBarrier(headBlk)) continue;
        if (dy === 1) {
          const curHeadAbove = bot.blockAt(new Vec3(cur.x, cur.y + 2, cur.z));
          if (isClosedBarrier(curHeadAbove)) continue;
        }
        reachable.add(key);
        queue.push(new Vec3(nx, ny, nz));
        break;
      }
    }
  }
  return reachable;
}

/** Resolves the nearest safe walkable standing Y near `baseY` for horizontal block column `(x, z)`. */
export function findWalkableSurfaceY(
  bot: Bot,
  x: number,
  baseY: number,
  z: number,
  maxDeltaY = 2,
): number | null {
  const offsets = [0];
  for (let d = 1; d <= maxDeltaY; d++) {
    offsets.push(d, -d);
  }
  for (const dy of offsets) {
    const candidate = new Vec3(x, baseY + dy, z);
    if (isSafeStandCell(bot, candidate)) return baseY + dy;
  }
  return null;
}

/** True when standing directly beside a sheer drop (>= 3 blocks deep on at least one adjacent open side). */
export function isNearCliffDrop(bot: Bot, cell: Vec3): boolean {
  if (typeof bot.blockAt !== "function") return false;
  let sheerSides = 0;
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    const side = bot.blockAt(cell.offset(dx, 0, dz));
    if (!side || side.boundingBox !== "empty") continue;
    const drop1 = bot.blockAt(cell.offset(dx, -1, dz));
    const drop2 = bot.blockAt(cell.offset(dx, -2, dz));
    const drop3 = bot.blockAt(cell.offset(dx, -3, dz));
    if (
      drop1?.boundingBox === "empty" &&
      drop2?.boundingBox === "empty" &&
      drop3?.boundingBox === "empty"
    ) {
      sheerSides++;
    }
  }
  return sheerSides >= 1;
}

/** True when `cell` is inside or immediately blocking a doorway, gate, or 1-block-wide bottleneck. */
export function isNearDoorwayOrChoke(bot: Bot, cell: Vec3): boolean {
  if (typeof bot.blockAt !== "function") return false;
  for (const [dx, dz] of [
    [0, 0],
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    const b = bot.blockAt(cell.offset(dx, 0, dz));
    if (b && isDoorLikeBlock(b.name)) return true;
  }
  const solid = (dx: number, dz: number): boolean => {
    const b = bot.blockAt(cell.offset(dx, 0, dz));
    const u = bot.blockAt(cell.offset(dx, 1, dz));
    return Boolean((b && b.boundingBox === "block") || (u && u.boundingBox === "block"));
  };
  const eastWestChoke = solid(1, 0) && solid(-1, 0) && !solid(0, 1) && !solid(0, -1);
  const northSouthChoke = solid(0, 1) && solid(0, -1) && !solid(1, 0) && !solid(-1, 0);
  return eastWestChoke || northSouthChoke;
}

/** Detects whether `pos` is inside a confined indoor, corridor, or cave environment. */
export function isConfinedSpace(bot: Bot, pos: Vec3): boolean {
  if (typeof bot.blockAt !== "function") return false;
  const cell = pos.floored();
  let solidSides = 0;
  for (const [dx, dz] of [
    [2, 0],
    [-2, 0],
    [0, 2],
    [0, -2],
  ] as const) {
    const wall = bot.blockAt(cell.offset(dx, 1, dz));
    if (wall && wall.boundingBox === "block") solidSides++;
  }
  const ceiling = bot.blockAt(cell.offset(0, 3, 0));
  const hasLowRoof = Boolean(ceiling && ceiling.boundingBox === "block");
  return hasLowRoof || solidSides >= 2;
}

/**
 * Predicts whether a moving partner is about to walk straight into the bot's standing position
 * within ~1.0s, returning a clean perpendicular dodge direction so the bot yields 1.5–2.2m early.
 */
export function isPredictiveCollisionImminent(
  botPos: Vec3,
  partnerPos: Vec3,
  partnerVel?: Vec3 | null,
): { imminent: boolean; lateralDir: Vec3 | null; approachDist: number } {
  if (!partnerVel) return { imminent: false, lateralDir: null, approachDist: Infinity };
  const speed = Math.hypot(partnerVel.x, partnerVel.z);
  if (speed < 0.75) return { imminent: false, lateralDir: null, approachDist: Infinity };
  const toBotX = botPos.x - partnerPos.x;
  const toBotZ = botPos.z - partnerPos.z;
  const dist = Math.hypot(toBotX, toBotZ);
  if (dist > 3.1 || dist < 0.1 || Math.abs(botPos.y - partnerPos.y) > 1.8) {
    return { imminent: false, lateralDir: null, approachDist: dist };
  }
  const vx = partnerVel.x / speed;
  const vz = partnerVel.z / speed;
  const forwardProj = toBotX * vx + toBotZ * vz;
  if (forwardProj <= 0.25 || forwardProj > Math.min(3.1, speed * 1.1 + 0.8)) {
    return { imminent: false, lateralDir: null, approachDist: dist };
  }
  // Signed perpendicular offset: positive = right of partner velocity, negative = left.
  const cross = toBotX * (-vz) + toBotZ * vx;
  const perpDist = Math.abs(cross);
  if (perpDist > 1.15) {
    return { imminent: false, lateralDir: null, approachDist: dist };
  }
  const sign = cross >= 0 ? 1 : -1;
  return {
    imminent: true,
    lateralDir: new Vec3(-vz * sign, 0, vx * sign),
    approachDist: dist,
  };
}

function partnerCrosshairPenalty(point: Vec3, partner: PartnerSpatialState): number {
  const eyeOrigin = partner.pos.offset(0, 1.62, 0);
  const ray = gazeRayVector(partner.yaw, partner.pitch ?? 0);
  const working = Boolean(partner.isSneaking || isPartnerWorkingTool(partner.heldItem));
  const clearance = working ? 1.8 : 1.35;
  const maxRange = working ? 6.5 : 5.5;
  const bodyCenter = point.offset(0, 1.0, 0);
  const { dist, t } = distanceToRaySegment(bodyCenter, eyeOrigin, ray, 0.5, maxRange);
  if (t > 0.35 && t < maxRange && dist < clearance) {
    const severity = 1 - dist / clearance;
    return -(working ? 6.0 : 4.5) * (0.55 + 0.45 * severity);
  }
  return 0;
}

/**
 * Multi-criterion Environment Query System for human-like companion positioning.
 * Balances crosshair/workspace courtesy, doorway anti-blocking, predictive collision yielding,
 * open-field diagonal lead vs confined trailing, comfort spacing, rain shelter, and spatial hysteresis.
 */
export function evaluateCompanionEqs(bot: Bot, input: CompanionEqsInput): CompanionEqsResult | null {
  if (!bot.entity || typeof bot.blockAt !== "function") return null;
  const here = bot.entity.position;
  const { partner, spacing, committedSpot } = input;
  const confined = isConfinedSpace(bot, partner.pos) || isConfinedSpace(bot, here);
  const collision = isPredictiveCollisionImminent(here, partner.pos, partner.velocity);
  const hereInDoorway = isNearDoorwayOrChoke(bot, here.floored());
  const hereBlockedByCrosshair = partnerCrosshairPenalty(here, partner) < -1.5;
  const currentBlocked = collision.imminent || hereInDoorway || hereBlockedByCrosshair;

  // Determine directional frame: use partner velocity heading when moving, else partner gaze yaw.
  const partnerSpeed = partner.velocity ? Math.hypot(partner.velocity.x, partner.velocity.z) : 0;
  const frameYaw =
    partner.isMoving && partnerSpeed > 0.35 && partner.velocity
      ? Math.atan2(-partner.velocity.x, -partner.velocity.z)
      : partner.yaw;
  const fwd = forwardVector(frameYaw);
  const right = { x: Math.cos(frameYaw), z: -Math.sin(frameYaw) };

  const anchor =
    partner.isMoving && partner.velocity
      ? partner.pos.offset(partner.velocity.x * 0.55, 0, partner.velocity.z * 0.55)
      : partner.pos;

  const rings = confined
    ? [
        { radius: 2.3, anglesDeg: [-150, -115, 180, 115, 150, -85, 85] },
        { radius: 3.6, anglesDeg: [-155, 180, 155, -110, 110] },
      ]
    : [
        { radius: 2.9, anglesDeg: [-50, 50, -85, 85, -130, 130, 180] },
        { radius: 4.5, anglesDeg: [-40, 40, -75, 75, -115, 115, 180] },
        { radius: 6.0, anglesDeg: [-60, 60, -110, 110, 160, -160] },
      ];

  const sameSideCells = collectSameSideCells(bot, partner.pos, 7, 160);
  const candidateMap = new Map<string, { pos: Vec3; thetaDeg: number | null; isCommitted: boolean }>();
  const addCandidate = (worldX: number, baseY: number, worldZ: number, thetaDeg: number | null, isCommitted = false) => {
    const cx = Math.floor(worldX);
    const cz = Math.floor(worldZ);
    const y = findWalkableSurfaceY(bot, cx, Math.floor(baseY), cz, 2);
    if (y === null) return;
    if (Math.abs(y - partner.pos.y) > 2.5) return;
    const key = `${cx},${y},${cz}`;
    if (!isCommitted && sameSideCells.size > 0 && !sameSideCells.has(key)) return;
    const existing = candidateMap.get(key);
    if (!existing || isCommitted) {
      candidateMap.set(key, { pos: new Vec3(cx + 0.5, y, cz + 0.5), thetaDeg, isCommitted });
    }
  };

  for (const ring of rings) {
    for (const deg of ring.anglesDeg) {
      const rad = (deg * Math.PI) / 180;
      const dx = (fwd.x * Math.cos(rad) + right.x * Math.sin(rad)) * ring.radius;
      const dz = (fwd.z * Math.cos(rad) + right.z * Math.sin(rad)) * ring.radius;
      addCandidate(anchor.x + dx, partner.pos.y, anchor.z + dz, deg);
    }
  }

  // Always include lateral collision-yield candidates when partner is walking straight toward us.
  if (collision.imminent && collision.lateralDir) {
    for (const sideScale of [1.8, 2.5, -1.8]) {
      addCandidate(
        here.x + collision.lateralDir.x * sideScale,
        here.y,
        here.z + collision.lateralDir.z * sideScale,
        null,
      );
    }
  }

  // Include current position and committed spot so hysteresis can keep calm stillness when already good.
  addCandidate(here.x, here.y, here.z, null);
  if (committedSpot) {
    addCandidate(committedSpot.x, committedSpot.y, committedSpot.z, null, true);
  }

  const idealMin = confined ? 2.0 : 2.8;
  const idealMax = confined ? 4.3 : 6.4;
  const shelterBonusEnabled = Boolean(input.isRaining && input.isOverworld !== false && !partner.isMoving);

  let best: {
    pos: Vec3;
    score: number;
    reason: string;
    isCommitted: boolean;
    sheltered: boolean;
  } | null = null;
  let committedEval: {
    pos: Vec3;
    score: number;
    blocked: boolean;
    sheltered: boolean;
  } | null = null;

  for (const cand of candidateMap.values()) {
    const cell = cand.pos.floored();
    const distToPartner = Math.hypot(cand.pos.x - partner.pos.x, cand.pos.z - partner.pos.z);
    if (distToPartner < 1.15) continue; // Hard personal-space floor.

    let score = 0;
    const reasons: string[] = [];

    // 1. Crosshair & workspace sightline politeness.
    const crosshairPen = partnerCrosshairPenalty(cand.pos, partner);
    score += crosshairPen;
    const occludesCrosshair = crosshairPen < -1.5;
    if (!occludesCrosshair) reasons.push("clear_sight");

    // 2. Doorway & 1-block bottleneck avoidance.
    const inChoke = isNearDoorwayOrChoke(bot, cell);
    if (inChoke) {
      score -= 4.2;
    }

    // 3. Predictive collision yield courtesy (step laterally clear of oncoming partner).
    let insideCollisionCorridor = false;
    if (collision.imminent && partner.velocity) {
      const check = isPredictiveCollisionImminent(cand.pos, partner.pos, partner.velocity);
      if (check.imminent) {
        score -= 4.0;
        insideCollisionCorridor = true;
      } else {
        score += 3.5;
        reasons.push("predictive_yield");
      }
    }

    // 4. Relative bearing prior (explicit spacing OR adaptive open diagonal-lead vs confined trail).
    const relX = cand.pos.x - partner.pos.x;
    const relZ = cand.pos.z - partner.pos.z;
    const fwdDot = (relX * fwd.x + relZ * fwd.z) / Math.max(0.01, distToPartner);
    const rightDot = (relX * right.x + relZ * right.z) / Math.max(0.01, distToPartner);
    const thetaDeg = (Math.atan2(rightDot, fwdDot) * 180) / Math.PI;
    const absTheta = Math.abs(thetaDeg);

    if (spacing === "left") {
      if (thetaDeg <= -45 && thetaDeg >= -135) score += 2.4;
      else if (thetaDeg < 0) score += 0.9;
    } else if (spacing === "right") {
      if (thetaDeg >= 45 && thetaDeg <= 135) score += 2.4;
      else if (thetaDeg > 0) score += 0.9;
    } else if (spacing === "trail") {
      if (absTheta >= 130) score += 2.4;
      else if (absTheta >= 95) score += 0.8;
    } else if (confined) {
      // Confined loose: neatly trail behind/offset rather than wedging side-by-side.
      if (absTheta >= 115) {
        score += 2.0;
        reasons.push("confined_trail");
      } else if (absTheta >= 80) {
        score += 0.5;
      }
    } else if (partner.isMoving) {
      // Open moving loose: natural flank / slight forward-diagonal stride within peripheral vision!
      if (absTheta >= 35 && absTheta <= 85) {
        score += 2.1;
        reasons.push("open_diagonal_lead");
      } else if (absTheta > 85 && absTheta <= 125) {
        score += 1.6;
        reasons.push("open_flank");
      } else if (absTheta > 125) {
        score += 0.6;
      }
    } else {
      // Open stationary loose: relaxed social flank angle.
      if (absTheta >= 45 && absTheta <= 135) score += 1.3;
    }

    // 5. Comfort distance shaping.
    if (distToPartner >= idealMin && distToPartner <= idealMax) {
      score += 1.5;
    } else if (distToPartner < idealMin) {
      score -= (idealMin - distToPartner) * 1.4;
    } else {
      score -= (distToPartner - idealMax) * 0.7;
    }

    // 6. Terrain safety + gentle movement economy + rain shelter bonus when paused.
    if (isNearCliffDrop(bot, cell)) score -= 1.4;
    const travelCost = Math.hypot(cand.pos.x - here.x, cand.pos.z - here.z);
    score -= Math.min(1.6, travelCost * 0.14);

    const sheltered = shelterBonusEnabled && hasOverheadCover(bot, cand.pos);
    if (sheltered) {
      score += 1.8;
      reasons.push("rain_shelter");
    }

    // 7. Spatial hysteresis stickiness on committed spot.
    if (cand.isCommitted) {
      const blocked = occludesCrosshair || inChoke || insideCollisionCorridor || distToPartner > idealMax + 2.4;
      committedEval = { pos: cand.pos, score, blocked, sheltered };
      if (!blocked) score += 1.4;
    }

    if (!best || score > best.score) {
      best = {
        pos: cand.pos,
        score,
        reason: reasons[0] ?? (confined ? "confined_follow" : "open_follow"),
        isCommitted: cand.isCommitted,
        sheltered,
      };
    }
  }

  if (!best) return null;

  // Keep committed spot unless urgent override or new spot beats hysteresis margin (>= 1.2 above raw).
  const yieldUrgent = collision.imminent || hereInDoorway;
  if (
    committedEval &&
    !committedEval.blocked &&
    !yieldUrgent &&
    !currentBlocked &&
    !best.isCommitted &&
    best.score < committedEval.score + 1.2
  ) {
    return {
      pos: committedEval.pos,
      score: committedEval.score,
      reason: "hysteresis_hold",
      switched: false,
      yieldUrgent: false,
      currentBlocked,
      sheltered: committedEval.sheltered,
    };
  }

  return {
    pos: best.pos,
    score: best.score,
    reason: best.reason,
    switched: !best.isCommitted,
    yieldUrgent,
    currentBlocked,
    sheltered: best.sheltered,
  };
}

/**
 * Searches `1.5m..maxRadius` for the closest safe, dry overhead-sheltered spot during rain/thunder
 * (roof overhang, porch, cave mouth, or tree canopy), avoiding doorways and partner crosshair.
 */
export function evaluateShelterEqs(
  bot: Bot,
  anchorPos: Vec3,
  partner?: PartnerSpatialState | null,
  maxRadius = 7.5,
): Vec3 | null {
  if (!bot.entity || typeof bot.blockAt !== "function") return null;
  const here = bot.entity.position;
  if (hasOverheadCover(bot, here)) return here.clone();

  let bestPos: Vec3 | null = null;
  let bestScore = -Infinity;
  const radii = [2, 3.5, 5.2, Math.min(7.5, maxRadius)];
  const bearings = 12;

  for (const r of radii) {
    if (r > maxRadius) continue;
    for (let i = 0; i < bearings; i++) {
      const ang = (i / bearings) * Math.PI * 2;
      const cx = Math.floor(here.x + Math.cos(ang) * r);
      const cz = Math.floor(here.z + Math.sin(ang) * r);
      const y = findWalkableSurfaceY(bot, cx, Math.floor(here.y), cz, 2);
      if (y === null) continue;
      const pos = new Vec3(cx + 0.5, y, cz + 0.5);
      if (pos.distanceTo(anchorPos) > maxRadius + 0.5) continue;
      if (partner && pos.distanceTo(partner.pos) > maxRadius + 1.5) continue;
      if (!hasOverheadCover(bot, pos)) continue;
      const cell = pos.floored();
      if (isNearDoorwayOrChoke(bot, cell) || isNearCliffDrop(bot, cell)) continue;

      let score = 4.0 - pos.distanceTo(here) * 0.45;
      if (partner) {
        score += partnerCrosshairPenalty(pos, partner);
        if (pos.distanceTo(partner.pos) < 1.3) score -= 2.5;
      }
      if (score > bestScore) {
        bestScore = score;
        bestPos = pos;
      }
    }
  }
  return bestPos;
}

/**
 * Selects a safe, natural stand spot beside a Smart Object (`targetPos`) within `[idealMinDist, idealMaxDist]`,
 * strictly respecting anchor roam leash, partner distance, doorway clearance, and cliff safety.
 */
export function evaluateAffordanceStandSpot(
  bot: Bot,
  targetPos: Vec3,
  options: StandSpotOptions,
): Vec3 | null {
  if (!bot.entity || typeof bot.blockAt !== "function") return null;
  const here = bot.entity.position;
  const maxRoam = options.maxRoamRadius ?? 5.5;
  const maxPartner = options.maxPartnerDist ?? 7.5;
  const midDist = (options.idealMinDist + options.idealMaxDist) * 0.5;
  const distCandidates = [midDist, options.idealMaxDist];

  const sameSideCells = collectSameSideCells(bot, here, Math.ceil(maxRoam) + 1, 160);
  let bestPos: Vec3 | null = null;
  let bestScore = -Infinity;

  // Consider standing right where we are if already in a comfortable, safe spot.
  const currentDist = Math.hypot(here.x - targetPos.x, here.z - targetPos.z);
  if (
    currentDist >= options.idealMinDist &&
    currentDist <= options.idealMaxDist &&
    isSafeStandCell(bot, here.floored()) &&
    !isNearDoorwayOrChoke(bot, here.floored())
  ) {
    bestPos = here.clone();
    bestScore = 3.2;
  }

  for (const radius of distCandidates) {
    for (let i = 0; i < 8; i++) {
      const ang = (i / 8) * Math.PI * 2;
      const cx = Math.floor(targetPos.x + Math.cos(ang) * radius);
      const cz = Math.floor(targetPos.z + Math.sin(ang) * radius);
      const y = findWalkableSurfaceY(bot, cx, Math.floor(targetPos.y), cz, 2);
      if (y === null) continue;
      if (sameSideCells.size > 0 && !sameSideCells.has(`${cx},${y},${cz}`)) continue;
      const pos = new Vec3(cx + 0.5, y, cz + 0.5);
      if (pos.distanceTo(options.anchorPos) > maxRoam) continue;
      if (options.partner && pos.distanceTo(options.partner.pos) > maxPartner) continue;
      const cell = pos.floored();
      if (isNearDoorwayOrChoke(bot, cell) || isNearCliffDrop(bot, cell)) continue;
      const distToTarget = Math.hypot(pos.x - targetPos.x, pos.z - targetPos.z);
      if (distToTarget < options.idealMinDist - 0.15) continue;

      let score = 3.0 - Math.abs(distToTarget - midDist) * 0.8 - pos.distanceTo(here) * 0.25;
      if (options.partner) {
        score += partnerCrosshairPenalty(pos, options.partner);
        if (pos.distanceTo(options.partner.pos) < 1.35) score -= 3.0;
      }
      if (score > bestScore) {
        bestScore = score;
        bestPos = pos;
      }
    }
  }
  return bestPos;
}
