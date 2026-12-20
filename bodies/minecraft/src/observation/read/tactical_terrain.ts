/**
 * Observation Read (`observation/read/tactical_terrain.ts`) — Pure read-only 3D Tactical Terrain
 * Field & Environmental Query System (EQS) for combat positioning, anti-pit footwork, cover/LOS
 * valuation, and high-ground awareness.
 *
 * Design principles:
 * - Zero hardcoded village/base/biome classification or rigid scripted rules — purely voxel
 *   topology, line-of-sight geometry, elevation, and physical reachability.
 * - Single source of truth consumed by Perception (`snapshot.ts` -> `perception_frame.ts`),
 *   20Hz Combat Footwork (`combat.ts`), 3D Repositioning (`tactical_reposition.ts`),
 *   Combat Consume (`consume.ts`), and Locomotion (`locomotion.ts`).
 * - Non-responsibility: NEVER mutates blocks, sends packets, or executes movement.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  HAZARD_BLOCK_NAMES,
  isAirBlock,
  isDoorLikeBlock,
  isHandOpenableDoorLike,
} from "../../knowledge/blocks.js";
import { getMobCombatProfile } from "../../knowledge/combat.js";
import { stepObstacle } from "./clearance.js";
import { firstObstruction } from "./sight.js";
import type { NearbyInteractable } from "./sensors.js";

export type HostileAccessKind = "direct_los" | "open_path" | "blocked_by_barrier" | "unknown";

export interface TacticalHostileLike {
  pos: Vec3;
  name?: string;
  distance: number;
  is_ranged: boolean;
  has_los: boolean | null;
  is_neutral: boolean;
  is_provoked: boolean;
  is_swelling?: boolean;
  has_axe?: boolean;
  access?: HostileAccessKind;
}

export interface TacticalThreatInput {
  pos: Vec3;
  name?: string;
  is_swelling?: boolean;
  is_ranged?: boolean;
  has_axe?: boolean;
  has_los?: boolean | null;
}

export type TacticalOverheadKind = "open_sky" | "high_cover" | "low_overhang";
export type TacticalElevationBand = "high_ground" | "level" | "low_ground";

export interface TacticalLandmarkHint {
  pos: Vec3;
  dy: number;
  distance_m: number;
}

export interface TacticalFootingAssessment {
  walkableExits8Dir: number;
  adjacentStandingCells: number;
  isPitOrPocket: boolean;
  overhead: TacticalOverheadKind;
  elevationVsThreats: TacticalElevationBand;
  rangedLosThreatCount: number;
  adjacentDropEdges: number;
  nearestOpenHighGround: TacticalLandmarkHint | null;
  nearestPhysicalDoorway: TacticalLandmarkHint | null;
}

export type TacticalGoalMode =
  | "reposition"
  | "retreat"
  | "cover"
  | "ranged_los"
  | "high_ground"
  | "away";

export interface TacticalPositionCandidate {
  pos: Vec3;
  score: number;
  minThreatDist: number;
  walkableExits: number;
  overhead: TacticalOverheadKind;
  breaksRangedLos: boolean;
  hasClearTargetLos: boolean;
  needsStepUp: boolean;
  isDoorwayShelter: boolean;
}

export type LocalCombatStepMode = "kite" | "press" | "ranged" | "retreat";

export interface LocalCombatStepDecision {
  cell: Vec3;
  stayInPlace: boolean;
  score: number;
  walkableExits: number;
}

const COMPASS_8: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

const CARDINAL_4: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

function isCellPassableForStanding(block: ReturnType<Bot["blockAt"]>): boolean {
  if (!block) return false;
  if (HAZARD_BLOCK_NAMES.has(block.name) || block.name === "lava" || block.name === "water") {
    return false;
  }
  return block.boundingBox === "empty" || isHandOpenableDoorLike(block.name);
}

/**
 * Checks whether `cell` is a physically safe, solid-floored 2-block-tall standing position
 * (excluding lava, water, fire, cactus, magma, sweet berry bushes, powder snow, and open air).
 */
export function isSafeStandingCell(bot: Bot, cell: Vec3): boolean {
  const floor = bot.blockAt(cell.offset(0, -1, 0));
  if (
    !floor ||
    floor.boundingBox !== "block" ||
    HAZARD_BLOCK_NAMES.has(floor.name) ||
    floor.name.endsWith("_fence") ||
    floor.name.endsWith("_wall")
  ) {
    return false;
  }
  const feet = bot.blockAt(cell);
  const head = bot.blockAt(cell.offset(0, 1, 0));
  return isCellPassableForStanding(feet) && isCellPassableForStanding(head);
}

/**
 * Returns true only when `block` is a door/trapdoor/fence_gate whose blockstate `open` property
 * is explicitly `true` (never assuming a closed door is physically passable).
 */
export function isBlockOpenDoorLike(block: ReturnType<Bot["blockAt"]>): boolean {
  if (!block || !isDoorLikeBlock(block.name)) return false;
  try {
    const props =
      typeof block.getProperties === "function"
        ? (block.getProperties() as Record<string, unknown>)
        : undefined;
    return props?.open === true || props?.open === "true";
  } catch {
    return false;
  }
}

function isCellPassableWithoutOpeningDoors(block: ReturnType<Bot["blockAt"]>): boolean {
  if (!block) return false;
  if (block.name === "lava" || HAZARD_BLOCK_NAMES.has(block.name)) return false;
  if (isDoorLikeBlock(block.name)) return isBlockOpenDoorLike(block);
  return block.boundingBox === "empty";
}

/**
 * Directed local connectivity. Expand both frontiers so either enclosed endpoint
 * can prove isolation. Reverse expansion tests the same forward step (a two-block
 * drop cannot be climbed). A finite search or a missing chunk cannot prove a wall.
 */
export function hasOpenPathWithoutBarrier(
  bot: Bot, fromPos: Vec3, toPos: Vec3, maxSteps = 18,
): boolean | null {
  const start = fromPos.floored();
  const end = toPos.floored();
  if (start.equals(end)) return true;
  const lowerBound = (a: Vec3, b: Vec3) => Math.max(
    Math.abs(a.x - b.x) + Math.abs(a.z - b.z), b.y - a.y, Math.ceil((a.y - b.y) / 2),
  );
  if (lowerBound(start, end) > maxSteps) return null;
  const key = (p: Vec3) => p.x + "," + p.y + "," + p.z;
  const frontier = (p: Vec3) => ({
    queue: [p], costs: new Map([[key(p), 0]]), index: 0, incomplete: false,
  });
  const forward = frontier(start), backward = frontier(end);
  const cells = new Map<string, ReturnType<Bot["blockAt"]>>();
  for (let expanded = 0; expanded < 260; expanded++) {
    const reverse = expanded % 2 === 1;
    const side = reverse ? backward : forward;
    const other = reverse ? forward : backward;
    const cur = side.queue[side.index++];
    if (!cur) {
      if (!side.incomplete) return false;
      if (other.index >= other.queue.length) return other.incomplete ? null : false;
      continue;
    }
    const read = (p: Vec3) => {
      const k = key(p);
      if (!cells.has(k)) cells.set(k, bot.blockAt(p));
      const block = cells.get(k);
      if (!block) side.incomplete = true;
      return block ?? null;
    };
    const depth = side.costs.get(key(cur))! + 1;
    for (const [dx, dz] of CARDINAL_4) {
      for (const dy of [0, 1, -1, -2]) {
        const next = cur.offset(dx, reverse ? -dy : dy, dz);
        const k = key(next);
        if (side.costs.has(k)) continue;
        const floor = read(next.offset(0, -1, 0));
        if (!floor || (floor.boundingBox !== "block" && floor.name !== "water") ||
            HAZARD_BLOCK_NAMES.has(floor.name) || floor.name === "lava" ||
            floor.name.endsWith("_fence") || floor.name.endsWith("_wall") ||
            isDoorLikeBlock(floor.name)) continue;
        if (!isCellPassableWithoutOpeningDoors(read(next)) ||
            !isCellPassableWithoutOpeningDoors(read(next.offset(0, 1, 0)))) continue;
        const from = reverse ? next : cur;
        const to = reverse ? cur : next;
        if (dy === 1 && !isCellPassableWithoutOpeningDoors(read(from.offset(0, 2, 0)))) continue;
        if (dy < 0 && (!isCellPassableWithoutOpeningDoors(read(to.offset(0, 1 - dy, 0))) ||
            !isCellPassableWithoutOpeningDoors(read(to.offset(0, -dy, 0))))) continue;
        const remaining = reverse ? lowerBound(start, next) : lowerBound(next, end);
        if (depth + remaining > maxSteps) {
          side.incomplete = true;
          continue;
        }
        const distance = other.costs.get(k);
        if (distance !== undefined && distance + depth <= maxSteps) return true;
        side.costs.set(k, depth);
        side.queue.push(next);
      }
    }
  }
  return null;
}

export function hasLineOfSightBetween(bot: Bot, from: Vec3, to: Vec3): boolean | null {
  const { collision_blocked } = firstObstruction(bot, from, to, false);
  return collision_blocked === null ? null : !collision_blocked;
}

/**
 * Counts how many of the 8 compass directions offer an immediate walkable step (`dy in {-1, 0, +1}`)
 * without corner clipping or stepping into hazards.
 */
function surveyExits(bot: Bot, cell: Vec3, origin: Vec3) {
  let exits = 0;
  let adjacent = 0;
  for (const [dx, dz] of COMPASS_8) {
    for (const dy of [0, 1, -1]) {
      const candidate = cell.offset(dx, dy, dz);
      if (!isSafeStandingCell(bot, candidate)) continue;
      adjacent++;
      if (!stepObstacle(bot, origin, candidate.offset(0.5, 0, 0.5))) exits++;
      break;
    }
  }
  return { exits, adjacent };
}

export function countWalkableExits8Dir(bot: Bot, cell: Vec3): number {
  const feet = bot.entity.position;
  const origin = feet.floored().equals(cell) ? feet : cell.offset(0.5, 0, 0.5);
  return surveyExits(bot, cell, origin).exits;
}

/**
 * Counts cardinal directions within 1–2 unguarded steps of a steep drop (`>= 4` blocks down or
 * into lava). A solid parapet/wall at step 1 shields that direction against knockback falls.
 */
export function countAdjacentDropEdges(bot: Bot, cell: Vec3): number {
  let drops = 0;
  for (const [dx, dz] of CARDINAL_4) {
    let hasDrop = false;
    for (const step of [1, 2] as const) {
      const side = cell.offset(dx * step, 0, dz * step);
      const sideFeet = bot.blockAt(side);
      if (!sideFeet || sideFeet.boundingBox === "block") break;
      if (sideFeet.name === "lava") {
        hasDrop = true;
        break;
      }
      let foundFloor = false;
      for (let dy = 1; dy <= 3; dy++) {
        const below = bot.blockAt(side.offset(0, -dy, 0));
        if (!below) break;
        if (below.name === "lava" || HAZARD_BLOCK_NAMES.has(below.name)) {
          foundFloor = false;
          break;
        }
        if (below.boundingBox === "block" || below.name === "water") {
          foundFloor = true;
          break;
        }
      }
      if (!foundFloor) {
        hasDrop = true;
        break;
      }
    }
    if (hasDrop) drops++;
  }
  return drops;
}

/**
 * Classifies the overhead sky/cover geometry above `cell` using pure voxel geometry.
 */
export function classifyOverheadGeometry(
  bot: Bot,
  cell: Vec3,
  walkableExits: number,
): TacticalOverheadKind {
  let firstCeilingDy: number | null = null;
  for (let dy = 2; dy <= 16; dy++) {
    const above = bot.blockAt(cell.offset(0, dy, 0));
    if (!above) break;
    if (above.boundingBox === "block" && !above.name.includes("glass")) {
      firstCeilingDy = dy;
      break;
    }
  }
  if (firstCeilingDy === null) {
    const feetBlk = bot.blockAt(cell);
    if (typeof feetBlk?.skyLight === "number" && feetBlk.skyLight <= 4 && walkableExits <= 3) {
      return "low_overhang";
    }
    return "open_sky";
  }
  if (firstCeilingDy <= 3 && walkableExits <= 3) {
    return "low_overhang";
  }
  return "high_cover";
}

function findNearestOpenHighGround(bot: Bot, feet: Vec3, maxRadius = 10): TacticalLandmarkHint | null {
  let best: { pos: Vec3; dy: number; dist: number; score: number } | null = null;
  for (const r of [2, 4, 6, 8, Math.min(12, maxRadius)]) {
    for (const [dx, dz] of COMPASS_8) {
      const cx = feet.x + dx * r;
      const cz = feet.z + dz * r;
      for (let dy = 5; dy >= 1; dy--) {
        const candidate = new Vec3(cx, feet.y + dy, cz);
        if (!isSafeStandingCell(bot, candidate)) continue;
        const exits = countWalkableExits8Dir(bot, candidate);
        if (exits < 4) continue;
        const dist = Math.hypot(cx - feet.x, dy, cz - feet.z);
        const score = dist - dy * 0.4 - exits * 0.35;
        if (!best || score < best.score) {
          best = { pos: candidate, dy, dist, score };
        }
        break;
      }
    }
    if (best && r >= 6) break;
  }
  return best
    ? { pos: best.pos, dy: best.dy, distance_m: Number(best.dist.toFixed(1)) }
    : null;
}

function findNearestPhysicalDoorway(
  bot: Bot,
  feet: Vec3,
  interactables?: readonly NearbyInteractable[],
): TacticalLandmarkHint | null {
  const candidates: Vec3[] = [];
  // An empty completed neighborhood survey is evidence too. Re-scanning
  // every voxel with a predicate here would stall precisely during combat.
  if (interactables !== undefined) {
    for (const entry of interactables) {
      if (entry.category !== "door" || entry.target.endsWith("_trapdoor")) continue;
      if (!isHandOpenableDoorLike(entry.target)) continue;
      candidates.push(new Vec3(entry.pos.x, entry.pos.y, entry.pos.z));
    }
  } else {
    const found = bot.findBlocks({
      maxDistance: 14,
      count: 6,
      matching: (b) =>
        Boolean(b?.name) &&
        !b.name.endsWith("_trapdoor") &&
        isHandOpenableDoorLike(b.name),
    });
    candidates.push(...found);
  }

  let best: { pos: Vec3; dy: number; dist: number } | null = null;
  for (const pos of candidates) {
    const dist = pos.distanceTo(feet);
    if (dist > 16) continue;
    // Verify at least one adjacent cell has solid overhead cover (dy = 2..5) so we only count
    // doorways leading under a physical roof (not freestanding decorative gates in open fields).
    let hasRoofNearby = false;
    for (const [dx, dz] of CARDINAL_4) {
      for (let dy = 2; dy <= 5; dy++) {
        const roof = bot.blockAt(pos.offset(dx, dy, dz));
        if (roof && roof.boundingBox === "block") {
          hasRoofNearby = true;
          break;
        }
      }
      if (hasRoofNearby) break;
    }
    if (!hasRoofNearby) continue;
    if (!best || dist < best.dist) {
      best = { pos, dy: pos.y - feet.y, dist };
    }
  }

  return best
    ? { pos: best.pos, dy: best.dy, distance_m: Number(best.dist.toFixed(1)) }
    : null;
}

/**
 * Resolve current footing using the local survey when one is available.
 */
export function assessCurrentFooting(
  bot: Bot,
  origin: Vec3,
  hostiles: readonly TacticalHostileLike[],
  interactables?: readonly NearbyInteractable[],
): TacticalFootingAssessment {
  const feet = origin.floored();
  const { exits: walkableExits8Dir, adjacent: adjacentStandingCells } = surveyExits(bot, feet, origin);
  const adjacentDropEdges = countAdjacentDropEdges(bot, feet);
  const overhead = classifyOverheadGeometry(bot, feet, walkableExits8Dir);
  const nearestOpenHighGround = findNearestOpenHighGround(bot, feet, 10);
  const nearestPhysicalDoorway = findNearestPhysicalDoorway(bot, feet, interactables);

  // Detect topological pit/pocket: either <=2 exits flanked by solid walls >=+1y, OR a tiny
  // flat/upward reachable basin (<=10 cells within radius 4) while open higher ground sits nearby.
  let wallSides = 0;
  for (const [dx, dz] of CARDINAL_4) {
    const low = bot.blockAt(feet.offset(dx, 0, dz));
    const high = bot.blockAt(feet.offset(dx, 1, dz));
    if (low?.boundingBox === "block" || high?.boundingBox === "block") {
      wallSides++;
    }
  }
  let isPitOrPocket = walkableExits8Dir <= 2 && wallSides >= 3;
  if (!isPitOrPocket && walkableExits8Dir <= 4 && nearestOpenHighGround !== null) {
    const key = (p: Vec3) => `${p.x},${p.y},${p.z}`;
    const visited = new Set<string>([key(feet)]);
    const queue: Vec3[] = [feet];
    let escapedBasin = false;
    while (queue.length > 0 && visited.size <= 14) {
      const cur = queue.shift()!;
      if (
        Math.abs(cur.x - feet.x) >= 4 ||
        Math.abs(cur.z - feet.z) >= 4 ||
        cur.y - feet.y >= 2
      ) {
        escapedBasin = true;
        break;
      }
      for (const [dx, dz] of CARDINAL_4) {
        for (const dy of [0, 1]) {
          if (dy === 1) {
            const curAbove = bot.blockAt(cur.offset(0, 2, 0));
            if (!curAbove || !isCellPassableForStanding(curAbove)) continue;
          }
          const next = cur.offset(dx, dy, dz);
          const k = key(next);
          if (visited.has(k)) continue;
          if (!isSafeStandingCell(bot, next)) continue;
          visited.add(k);
          queue.push(next);
          break;
        }
      }
    }
    if (!escapedBasin && visited.size <= 10) {
      isPitOrPocket = true;
    }
  }

  const activeHostiles = hostiles.filter(
    (h) => (!h.is_neutral || h.is_provoked) && h.distance <= 18 && h.access !== "blocked_by_barrier",
  );
  let elevationVsThreats: TacticalElevationBand = "level";
  if (activeHostiles.length > 0) {
    const avgDy =
      activeHostiles.reduce((sum, h) => sum + (origin.y - h.pos.y), 0) / activeHostiles.length;
    if (avgDy >= 1.5) elevationVsThreats = "high_ground";
    else if (avgDy <= -1.5) elevationVsThreats = "low_ground";
  }
  const rangedLosThreatCount = activeHostiles.filter((h) => h.is_ranged && h.has_los).length;

  return {
    walkableExits8Dir,
    adjacentStandingCells,
    isPitOrPocket,
    overhead,
    elevationVsThreats,
    rangedLosThreatCount,
    adjacentDropEdges,
    nearestOpenHighGround,
    nearestPhysicalDoorway,
  };
}

/** Converts live `HostileInfo[]` into normalized threat inputs for `evaluateTacticalPositions`. */
export function hostilesToTacticalThreats(
  hostiles: readonly TacticalHostileLike[],
): TacticalThreatInput[] {
  const exposed = hostiles.filter(
    (h) => (!h.is_neutral || h.is_provoked) && h.access !== "blocked_by_barrier",
  );
  const source = exposed.length > 0 ? exposed : hostiles.filter((h) => !h.is_neutral || h.is_provoked);
  return source.slice(0, 8).map((h) => ({
    pos: h.pos,
    name: h.name,
    is_swelling: h.is_swelling,
    is_ranged: h.is_ranged,
    has_axe: h.has_axe,
    has_los: h.has_los,
  }));
}

/**
 * Unified 3D Tactical Environmental Query System (EQS, < 0.25 ms) replacing legacy 2D
 * `planRetreatWaypoint`. Ranks reachable 3D positions continuously by threat clearance,
 * exit freedom (anti-pit/anti-cliff), high-ground advantage, true 3D LOS cover / sky clearance,
 * ally cohesion, and optional nearby physical doorway shelter.
 */
export function evaluateTacticalPositions(
  bot: Bot,
  origin: Vec3,
  threats: readonly TacticalThreatInput[],
  options: {
    goalMode?: TacticalGoalMode;
    desiredDistance?: number;
    maxRadius?: number;
    maxDropDown?: number;
    primaryTargetPos?: Vec3 | null;
    companionPos?: Vec3 | null;
    lowHealth?: boolean;
    interactables?: readonly NearbyInteractable[];
    avoidImpactPoints?: readonly Vec3[];
    maxResults?: number;
  } = {},
): TacticalPositionCandidate[] {
  const feet = origin.floored();
  const goalMode = options.goalMode ?? "reposition";
  const desiredDistance = options.desiredDistance ?? (goalMode === "retreat" ? 18 : 10);
  const maxDrop = Math.max(1, Math.min(3, options.maxDropDown ?? 2));
  const hasAerialThreat = threats.some((t) => Boolean(t.name && getMobCombatProfile(t.name).isAerial));
  const rangedThreats = threats.filter((t) => t.is_ranged);
  const originExits = countWalkableExits8Dir(bot, feet);
  const originOverhead = classifyOverheadGeometry(bot, feet, originExits);
  const currentlyIndoors = originOverhead !== "open_sky";
  const originMinThreatDist =
    threats.length > 0
      ? threats.reduce((min, t) => Math.min(min, origin.distanceTo(t.pos)), Number.POSITIVE_INFINITY)
      : Number.POSITIVE_INFINITY;
  const companionMinThreatDist =
    options.companionPos && threats.length > 0
      ? threats.reduce(
          (min, t) => Math.min(min, options.companionPos!.distanceTo(t.pos)),
          Number.POSITIVE_INFINITY,
        )
      : 0;

  let repelX = 0;
  let repelZ = 0;
  for (const threat of threats) {
    const dx = origin.x - threat.pos.x;
    const dz = origin.z - threat.pos.z;
    const dist = Math.max(0.5, Math.hypot(dx, dz));
    const profile = threat.name ? getMobCombatProfile(threat.name, threat.has_axe) : null;
    const weight =
      ((profile?.dangerWeight ?? 1.0) * (threat.is_swelling ? 3.5 : 1.0)) / (dist * dist);
    repelX += (dx / dist) * weight;
    repelZ += (dz / dist) * weight;
  }
  const baseAngle =
    Math.hypot(repelX, repelZ) > 0.001
      ? Math.atan2(repelZ, repelX)
      : Math.atan2(-Math.cos(bot.entity?.yaw ?? 0), -Math.sin(bot.entity?.yaw ?? 0));

  const seen = new Set<string>();
  const rawCells: Array<{ pos: Vec3; isDoorwayShelter: boolean }> = [];
  const pushCell = (pos: Vec3, isDoorwayShelter = false) => {
    const k = `${pos.x},${pos.y},${pos.z}`;
    if (seen.has(k) || pos.equals(feet)) return;
    seen.add(k);
    rawCells.push({ pos, isDoorwayShelter });
  };

  // Sample concentric 3D rings biased toward the net threat-repulsion vector, scanning upward first
  // so high-ground ledges and pit rims are always discovered. In `retreat` mode, sample wider rings
  // and scan lower floors (`dy` down to -5) so multi-story interiors discover downstairs exits.
  const angleOffsets = [0, 0.35, -0.35, 0.75, -0.75, 1.2, -1.2, 1.7, -1.7, 2.3, -2.3, Math.PI];
  const radiusCap = options.maxRadius ?? (goalMode === "retreat" ? 20 : 15);
  const rawRadii =
    options.maxRadius !== undefined && options.maxRadius <= 4
      ? [Math.min(radiusCap, 3), Math.min(radiusCap, 2), 1]
      : goalMode === "retreat"
        ? [
            Math.min(radiusCap, Math.max(12, desiredDistance)),
            Math.min(radiusCap, 14),
            Math.min(radiusCap, 10),
            6,
          ]
        : [
            Math.min(radiusCap, Math.max(4, desiredDistance)),
            Math.min(radiusCap, Math.max(3, Math.round(desiredDistance * 0.7))),
            Math.min(radiusCap, 5),
            Math.min(radiusCap, 3),
          ];
  const radii = [...new Set(rawRadii.filter((r) => r >= 1))];
  const dyHigh = options.maxRadius !== undefined && options.maxRadius <= 4 ? 1 : 5;
  const dyLow =
    options.maxRadius !== undefined && options.maxRadius <= 4
      ? -1
      : goalMode === "retreat" && currentlyIndoors
        ? -Math.max(maxDrop, 5)
        : -maxDrop;
  for (const offset of angleOffsets) {
    const angle = baseAngle + offset;
    for (const radius of radii) {
      const cx = Math.floor(origin.x + Math.cos(angle) * radius);
      const cz = Math.floor(origin.z + Math.sin(angle) * radius);
      for (let dy = dyHigh; dy >= dyLow; dy--) {
        const candidate = new Vec3(cx, feet.y + dy, cz);
        if (!isSafeStandingCell(bot, candidate)) continue;
        pushCell(candidate, false);
        break;
      }
    }
  }

  // Inject nearest physical roofed doorway as an optional candidate (zero forced lock-in).
  const doorway = findNearestPhysicalDoorway(bot, feet, options.interactables);
  if (doorway) {
    for (const [dx, dz] of [[0, 0], ...CARDINAL_4] as const) {
      const cand = doorway.pos.offset(dx, 0, dz);
      if (isSafeStandingCell(bot, cand)) {
        pushCell(cand, true);
        break;
      }
    }
  }

  const avgThreatY =
    threats.length > 0
      ? threats.reduce((sum, t) => sum + t.pos.y, 0) / threats.length
      : origin.y;

  const scored: TacticalPositionCandidate[] = [];
  for (const { pos: candidate, isDoorwayShelter } of rawCells) {
    const exits = countWalkableExits8Dir(bot, candidate);
    const dropEdges = countAdjacentDropEdges(bot, candidate);
    const overhead = classifyOverheadGeometry(bot, candidate, exits);
    const candEye = candidate.offset(0.5, 1.62, 0.5);

    let minThreatDist = threats.length > 0 ? Number.POSITIVE_INFINITY : 12;
    let weightedClearance = 0;
    for (const threat of threats) {
      const d = candidate.distanceTo(threat.pos);
      if (d < minThreatDist) minThreatDist = d;
      const mult = threat.is_swelling ? 2.8 : 1.0;
      weightedClearance += Math.min(16, d) * mult;
    }

    const dyFromOrigin = candidate.y - feet.y;
    const horizFromOrigin = Math.hypot(candidate.x - feet.x, candidate.z - feet.z);
    if (horizFromOrigin < 1.5 && Math.abs(dyFromOrigin) < 1) continue;

    // Check true 3D cover against ranged threats and/or clear bow LOS toward primary target.
    let brokenRangedCount = 0;
    if (rangedThreats.length > 0) {
      brokenRangedCount = rangedThreats.filter(
        (rt) => hasLineOfSightBetween(bot, candEye, rt.pos.offset(0, 1.35, 0)) === false,
      ).length;
    }
    const breaksRangedLos = brokenRangedCount > 0;
    const hasClearTargetLos = options.primaryTargetPos
      ? hasLineOfSightBetween(bot, candEye, options.primaryTargetPos) === true
      : overhead === "open_sky";

    // Estimate whether reaching this higher cell likely requires a 1-2 block step-up from a pit.
    const needsStepUp = dyFromOrigin >= 2 && dyFromOrigin > horizFromOrigin * 0.9;

    // Continuous physical utility scoring:
    let score = 0;
    if (goalMode === "ranged_los") {
      score += hasClearTargetLos ? 16 : -14;
      score += overhead === "open_sky" ? 8 : overhead === "low_overhang" ? -10 : 0;
      score += Math.min(12, minThreatDist) * 1.4;
      score -= horizFromOrigin * 0.45;
    } else if (goalMode === "retreat") {
      score += Math.min(22, minThreatDist) * 3.2 + weightedClearance * 0.55;
      if (rangedThreats.length > 0) {
        score += brokenRangedCount * 9.0;
        if (brokenRangedCount === rangedThreats.length) score += 7.0;
      }
      if (currentlyIndoors && overhead === "open_sky") {
        // Strongly reward exiting an enclosed building/room to open sky when disengaging.
        score += 18.0;
      }
      if (exits <= 3 && !isDoorwayShelter) score -= 10.0;
      if (hasAerialThreat) {
        score += overhead === "high_cover" ? 5.0 : overhead === "low_overhang" ? -6.0 : 1.0;
      }
    } else {
      score += Math.min(15, minThreatDist) * 2.4 + weightedClearance * 0.45;
      if (goalMode === "cover" || rangedThreats.length > 0) {
        score += brokenRangedCount * (goalMode === "cover" ? 14.0 : 10.5);
        if (brokenRangedCount === rangedThreats.length && rangedThreats.length > 0) {
          score += 8.0;
        }
      }
      if (hasAerialThreat && (goalMode === "reposition" || goalMode === "cover")) {
        score += overhead === "high_cover" ? 6.0 : overhead === "low_overhang" ? -6.0 : 1.0;
      }
    }

    // Penalize cells landing inside predicted splash-potion / AoE hazard clouds.
    for (const impact of options.avoidImpactPoints ?? []) {
      const impactDist = Math.hypot(candidate.x + 0.5 - impact.x, candidate.z + 0.5 - impact.z);
      if (impactDist < 4.0) score -= (4.0 - impactDist) * 6.0;
    }

    // Mobility freedom: reward wide kite ground; strongly penalize dead-end pockets & cliff edges!
    score += exits * 1.35;
    if (exits <= 2 && !isDoorwayShelter) score -= 11.0;
    score -= dropEdges * 2.2;

    // Elevation advantage: reward climbing onto high ground over melee threats (NEVER penalize
    // climbing out of a pit!). In indoor `retreat` mode, do not penalize heading downstairs to exit.
    const elevAdvantage = Math.max(-2.5, Math.min(4.0, candidate.y - avgThreatY));
    score +=
      elevAdvantage *
      (goalMode === "high_ground" ? 2.6 : goalMode === "retreat" && currentlyIndoors ? 0.3 : 1.4);
    if (dyFromOrigin > 0 && dyFromOrigin <= 4 && !(goalMode === "retreat" && currentlyIndoors)) {
      score += dyFromOrigin * 0.6;
    }
    // Slight preference for directly walkable exits over step-up climbs when both score well.
    if (needsStepUp) score -= 2.0;

    if (options.companionPos) {
      const allyDist = candidate.distanceTo(options.companionPos);
      const allyIsSafer =
        goalMode !== "retreat" || companionMinThreatDist > originMinThreatDist + 2.0;
      if (allyIsSafer && allyDist >= 3 && allyDist <= 12) score += 1.8;
    }
    if (isDoorwayShelter && goalMode !== "retreat" && (options.lowHealth || threats.length >= 3)) {
      score += 3.5;
    }

    scored.push({
      pos: candidate,
      score,
      minThreatDist,
      walkableExits: exits,
      overhead,
      breaksRangedLos,
      hasClearTargetLos,
      needsStepUp,
      isDoorwayShelter,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, options.maxResults ?? 6);
}

/**
 * 20 Hz local combat footwork EQS: selects the highest-value adjacent
 * standing cell (or hold in place) for anti-pit kiting, multi-mob anti-surround, high-ground
 * holding, and safe retreat while consuming food.
 */
export function evaluateLocalCombatStep(
  bot: Bot,
  origin: Vec3,
  options: {
    primaryTargetPos: Vec3 | null;
    allThreats: readonly TacticalThreatInput[];
    allyPositions?: readonly Vec3[];
    avoidImpactPoints?: readonly Vec3[];
    mode: LocalCombatStepMode;
    preferHighGround?: boolean;
  },
): LocalCombatStepDecision {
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

  const idealDist =
    options.mode === "kite"
      ? 2.85
      : options.mode === "press"
        ? 2.45
        : options.mode === "ranged"
          ? 10.5
          : 9.0;

  let best: LocalCombatStepDecision = {
    cell: feet,
    stayInPlace: true,
    score: Number.NEGATIVE_INFINITY,
    walkableExits: countWalkableExits8Dir(bot, feet),
  };

  for (const cell of candidates) {
    // Holding preserves the real sub-block position, not the cell center.
    const center = cell.equals(feet) ? origin : cell.offset(0.5, 0, 0.5);
    const exits = countWalkableExits8Dir(bot, cell);
    const drops = countAdjacentDropEdges(bot, cell);

    let score = exits * 0.65 - drops * 2.0;
    if (exits <= 2) score -= 5.0;

    if (options.primaryTargetPos) {
      const dist = Math.hypot(
        center.x - options.primaryTargetPos.x,
        center.z - options.primaryTargetPos.z,
      );
      if (options.mode === "retreat") {
        score += Math.min(10, dist) * 2.2;
      } else {
        score -= Math.abs(dist - idealDist) * (options.mode === "ranged" ? 0.6 : 1.9);
      }
      // High-ground & downhill knockback advantage (never cede uphill footing to melee mobs).
      const dyVsTarget = Math.max(-2, Math.min(2, cell.y - options.primaryTargetPos.y));
      score += dyVsTarget * (options.preferHighGround !== false ? 1.15 : 0.4);
      if (options.mode === "ranged") {
        const clear = hasLineOfSightBetween(
          bot,
          cell.offset(0.5, 1.62, 0.5),
          options.primaryTargetPos,
        );
        score += clear ? 4.0 : -4.0;
      }
    }

    // Secondary threat anti-surround repulsion: never strafe sideways INTO another melee mob!
    for (const threat of options.allThreats) {
      if (
        options.primaryTargetPos &&
        threat.pos.distanceTo(options.primaryTargetPos) < 0.8 &&
        options.mode !== "retreat"
      ) {
        continue;
      }
      const d = center.distanceTo(threat.pos);
      if (options.mode === "retreat") {
        score += Math.min(10, d) * (threat.is_swelling ? 2.4 : 1.1);
      } else if (d < 4.5) {
        score -= (4.5 - d) * (threat.is_swelling ? 3.5 : 1.7);
      }
    }

    // Dodge unblockable splash potion landing points and lingering area_effect_cloud hazards.
    for (const impact of options.avoidImpactPoints ?? []) {
      const id = Math.hypot(center.x - impact.x, center.z - impact.z);
      if (id < 3.8) score -= (3.8 - id) * 5.0;
    }

    // Approaching from a side leaves room for a knockback to separate
    // the target from another player. It must not override cliffs or hazards.
    for (const allyPos of options.allyPositions ?? []) {
      const ad = Math.hypot(center.x - allyPos.x, center.z - allyPos.z);
      if (ad < 1.2) score -= 2.5;
      if (options.primaryTargetPos && (options.mode === "press" || options.mode === "kite")) {
        const target = options.primaryTargetPos;
        score -= blocksMelee(center, target, allyPos) ? 5 : 5 * knockbackRisk(center, target, allyPos);
      }
    }

    // Slight hysteresis for current cell to avoid micro-jitter when already in optimal band.
    if (cell.equals(feet)) score += 0.25;

    if (score > best.score) {
      best = {
        cell,
        stayInPlace: cell.equals(feet),
        score,
        walkableExits: exits,
      };
    }
  }

  return best;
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
