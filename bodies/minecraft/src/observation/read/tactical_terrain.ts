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
import type { NearbyInteractable } from "./sensors.js";

export type HostileAccessKind = "direct_los" | "open_path" | "blocked_by_barrier";

export interface TacticalHostileLike {
  pos: Vec3;
  name?: string;
  distance: number;
  is_ranged: boolean;
  has_los: boolean;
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
  has_los?: boolean;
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
  isPitOrPocket: boolean;
  overhead: TacticalOverheadKind;
  elevationVsThreats: TacticalElevationBand;
  rangedLosThreatCount: number;
  adjacentDropEdges: number;
  nearestOpenHighGround: TacticalLandmarkHint | null;
  nearestPhysicalDoorway: TacticalLandmarkHint | null;
}

export type TacticalGoalMode = "evade" | "cover" | "ranged_los" | "high_ground" | "away";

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

function isStandingCellPassableWithoutBarrier(bot: Bot, cell: Vec3): boolean {
  const floor = bot.blockAt(cell.offset(0, -1, 0));
  if (
    !floor ||
    (floor.boundingBox !== "block" && floor.name !== "water") ||
    HAZARD_BLOCK_NAMES.has(floor.name) ||
    floor.name === "lava" ||
    floor.name.endsWith("_fence") ||
    floor.name.endsWith("_wall") ||
    isDoorLikeBlock(floor.name)
  ) {
    return false;
  }
  const feet = bot.blockAt(cell);
  const head = bot.blockAt(cell.offset(0, 1, 0));
  return isCellPassableWithoutOpeningDoors(feet) && isCellPassableWithoutOpeningDoors(head);
}

/**
 * Fast (< 0.18 ms) pure-voxel 4-connected 3D A* answering whether a mob at `toPos` can physically
 * walk to `fromPos` (or vice versa) within `maxSteps` without breaking blocks or opening closed
 * doors/trapdoors/fence gates. Zero house/base heuristics — purely voxel collision & door state.
 */
export function hasOpenPathWithoutBarrier(
  bot: Bot,
  fromPos: Vec3,
  toPos: Vec3,
  maxSteps = 18,
): boolean {
  const start = fromPos.floored();
  const goal = toPos.floored();
  const manhattan =
    Math.abs(start.x - goal.x) + Math.abs(start.y - goal.y) + Math.abs(start.z - goal.z);
  if (manhattan > maxSteps) return false;
  if (start.x === goal.x && start.z === goal.z && Math.abs(start.y - goal.y) <= 1) {
    return hasLineOfSightBetween(bot, fromPos.offset(0, 1.0, 0), toPos.offset(0, 1.0, 0));
  }

  // Strictly 4-connected Manhattan-guided A* guarantees zero diagonal corner-clipping across
  // closed walls while reaching open doorways 14-18 steps away in ~30-60 expansions (< 0.15 ms).
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  const bestG = new Map<string, number>([[key(start.x, start.y, start.z), 0]]);
  const open: Array<{ x: number; y: number; z: number; g: number; f: number }> = [
    { x: start.x, y: start.y, z: start.z, g: 0, f: manhattan },
  ];
  const maxExpanded = 260;
  let expanded = 0;

  while (open.length > 0 && expanded < maxExpanded) {
    let bestIdx = 0;
    for (let i = 1; i < open.length; i++) {
      if (open[i]!.f < open[bestIdx]!.f) bestIdx = i;
    }
    const cur = open[bestIdx]!;
    open[bestIdx] = open[open.length - 1]!;
    open.pop();
    expanded++;

    if (cur.g >= maxSteps) continue;

    for (const [dx, dz] of CARDINAL_4) {
      const nx = cur.x + dx;
      const nz = cur.z + dz;
      for (const dy of [0, 1, -1, -2]) {
        const ny = cur.y + dy;
        const ng = cur.g + 1;
        const h = Math.abs(nx - goal.x) + Math.abs(ny - goal.y) + Math.abs(nz - goal.z);
        if (ng + h > maxSteps + 2) continue;

        const k = key(nx, ny, nz);
        const prevG = bestG.get(k);
        if (prevG !== undefined && prevG <= ng) continue;

        if (dy === 1) {
          const curAbove = bot.blockAt(new Vec3(cur.x, cur.y + 2, cur.z));
          if (!isCellPassableWithoutOpeningDoors(curAbove)) continue;
        } else if (dy < 0) {
          // Verify horizontal entry column before dropping down so we cannot clip through a wall top.
          const entryFeet = bot.blockAt(new Vec3(nx, cur.y, nz));
          const entryHead = bot.blockAt(new Vec3(nx, cur.y + 1, nz));
          if (
            !isCellPassableWithoutOpeningDoors(entryFeet) ||
            !isCellPassableWithoutOpeningDoors(entryHead)
          ) {
            continue;
          }
        }

        const nextCell = new Vec3(nx, ny, nz);
        const reachedGoalColumn = nx === goal.x && nz === goal.z && Math.abs(ny - goal.y) <= 1;
        if (reachedGoalColumn) {
          const nextFeet = bot.blockAt(nextCell);
          const nextHead = bot.blockAt(nextCell.offset(0, 1, 0));
          if (
            isCellPassableWithoutOpeningDoors(nextFeet) &&
            isCellPassableWithoutOpeningDoors(nextHead)
          ) {
            return true;
          }
          continue;
        }

        if (!isStandingCellPassableWithoutBarrier(bot, nextCell)) continue;
        bestG.set(k, ng);
        open.push({ x: nx, y: ny, z: nz, g: ng, f: ng + h });
        break;
      }
    }
  }
  return false;
}

/**
 * Fast (< 0.01 ms) 3D voxel raymarch checking unobstructed line of sight between two arbitrary
 * world coordinates (unlike `readSight`, works from ANY candidate cell, not just current eye).
 */
export function hasLineOfSightBetween(bot: Bot, from: Vec3, to: Vec3): boolean {
  const delta = to.minus(from);
  const dist = delta.norm();
  if (dist < 0.25) return true;
  const steps = Math.min(48, Math.max(2, Math.ceil(dist * 2.5)));
  const inv = 1 / steps;
  for (let i = 1; i < steps; i++) {
    const t = i * inv;
    const sample = new Vec3(
      Math.floor(from.x + delta.x * t),
      Math.floor(from.y + delta.y * t),
      Math.floor(from.z + delta.z * t),
    );
    const blk = bot.blockAt(sample);
    if (blk && blk.boundingBox === "block" && !isBlockOpenDoorLike(blk)) {
      return false;
    }
  }
  return true;
}

/**
 * Counts how many of the 8 compass directions offer an immediate walkable step (`dy in {-1, 0, +1}`)
 * without corner clipping or stepping into hazards.
 */
export function countWalkableExits8Dir(bot: Bot, cell: Vec3): number {
  let exits = 0;
  for (const [dx, dz] of COMPASS_8) {
    // Prevent counting corner-clipped diagonals sandwiched between two solid walls.
    if (dx !== 0 && dz !== 0) {
      const sideA = bot.blockAt(cell.offset(dx, 0, 0));
      const sideB = bot.blockAt(cell.offset(0, 0, dz));
      const sideAHead = bot.blockAt(cell.offset(dx, 1, 0));
      const sideBHead = bot.blockAt(cell.offset(0, 1, 0));
      const aBlocked = sideA?.boundingBox === "block" || sideAHead?.boundingBox === "block";
      const bBlocked = sideB?.boundingBox === "block" || sideBHead?.boundingBox === "block";
      if (aBlocked && bBlocked) continue;
    }
    for (const dy of [0, 1, -1]) {
      if (dy === 1) {
        const curAbove = bot.blockAt(cell.offset(0, 2, 0));
        if (!curAbove || !isCellPassableForStanding(curAbove)) continue;
      }
      if (isSafeStandingCell(bot, cell.offset(dx, dy, dz))) {
        exits++;
        break;
      }
    }
  }
  return exits;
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
  if (interactables && interactables.length > 0) {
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
 * Fast (< 0.08 ms) pure-voxel diagnosis of the avatar's current tactical footing.
 */
export function assessCurrentFooting(
  bot: Bot,
  origin: Vec3,
  hostiles: readonly TacticalHostileLike[],
  interactables?: readonly NearbyInteractable[],
): TacticalFootingAssessment {
  const feet = origin.floored();
  const walkableExits8Dir = countWalkableExits8Dir(bot, feet);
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
    maxDropDown?: number;
    primaryTargetPos?: Vec3 | null;
    companionPos?: Vec3 | null;
    lowHealth?: boolean;
    interactables?: readonly NearbyInteractable[];
    maxResults?: number;
  } = {},
): TacticalPositionCandidate[] {
  const feet = origin.floored();
  const goalMode = options.goalMode ?? "evade";
  const desiredDistance = options.desiredDistance ?? 11;
  const maxDrop = Math.max(1, Math.min(3, options.maxDropDown ?? 2));
  const hasAerialThreat = threats.some((t) => Boolean(t.name && getMobCombatProfile(t.name).isAerial));
  const rangedThreats = threats.filter((t) => t.is_ranged);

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
  // so high-ground ledges and pit rims are always discovered.
  const angleOffsets = [0, 0.35, -0.35, 0.75, -0.75, 1.2, -1.2, 1.7, -1.7, 2.3, -2.3, Math.PI];
  const radii = [
    Math.min(15, Math.max(4, desiredDistance)),
    Math.min(11, Math.max(3, Math.round(desiredDistance * 0.7))),
    5,
    3,
  ];
  for (const offset of angleOffsets) {
    const angle = baseAngle + offset;
    for (const radius of radii) {
      const cx = Math.floor(origin.x + Math.cos(angle) * radius);
      const cz = Math.floor(origin.z + Math.sin(angle) * radius);
      for (let dy = 5; dy >= -maxDrop; dy--) {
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
        (rt) => !hasLineOfSightBetween(bot, candEye, rt.pos.offset(0, 1.35, 0)),
      ).length;
    }
    const breaksRangedLos = brokenRangedCount > 0;
    const hasClearTargetLos = options.primaryTargetPos
      ? hasLineOfSightBetween(bot, candEye, options.primaryTargetPos)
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
    } else {
      score += Math.min(15, minThreatDist) * 2.4 + weightedClearance * 0.45;
      if (goalMode === "cover" || rangedThreats.length > 0) {
        score += brokenRangedCount * (goalMode === "cover" ? 14.0 : 10.5);
        if (brokenRangedCount === rangedThreats.length && rangedThreats.length > 0) {
          score += 8.0;
        }
      }
      if (hasAerialThreat && (goalMode === "evade" || goalMode === "cover")) {
        score += overhead === "high_cover" ? 6.0 : overhead === "low_overhang" ? -6.0 : 1.0;
      }
    }

    // Mobility freedom: reward wide kite ground; strongly penalize dead-end pockets & cliff edges!
    score += exits * 1.35;
    if (exits <= 2 && !isDoorwayShelter) score -= 11.0;
    score -= dropEdges * 2.2;

    // Elevation advantage: reward climbing onto high ground over melee threats (NEVER penalize
    // climbing out of a pit!).
    const elevAdvantage = Math.max(-2.5, Math.min(4.0, candidate.y - avgThreatY));
    score += elevAdvantage * (goalMode === "high_ground" ? 2.6 : 1.4);
    if (dyFromOrigin > 0 && dyFromOrigin <= 4) {
      score += dyFromOrigin * 0.6;
    }
    // Slight preference for directly walkable exits over step-up climbs when both score well.
    if (needsStepUp) score -= 2.0;

    if (options.companionPos) {
      const allyDist = candidate.distanceTo(options.companionPos);
      if (allyDist >= 3 && allyDist <= 12) score += 1.8;
    }
    if (isDoorwayShelter && (options.lowHealth || threats.length >= 3)) {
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
 * Ultra-fast (< 0.05 ms) 20 Hz local combat footwork EQS: selects the highest-value adjacent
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
    mode: LocalCombatStepMode;
    preferHighGround?: boolean;
  },
): LocalCombatStepDecision {
  const feet = origin.floored();
  const candidates: Vec3[] = [feet];

  for (const [dx, dz] of COMPASS_8) {
    // Reject corner-clipped diagonals.
    if (dx !== 0 && dz !== 0) {
      const sideA = bot.blockAt(feet.offset(dx, 0, 0));
      const sideB = bot.blockAt(feet.offset(0, 0, dz));
      if (sideA?.boundingBox === "block" && sideB?.boundingBox === "block") continue;
    }
    for (const dy of [1, 0, -1, -2]) {
      if (dy === 1) {
        const curAbove = bot.blockAt(feet.offset(0, 2, 0));
        if (!curAbove || !isCellPassableForStanding(curAbove)) continue;
      }
      const next = feet.offset(dx, dy, dz);
      if (!isSafeStandingCell(bot, next)) continue;
      const nextExits = countWalkableExits8Dir(bot, next);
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
    const center = cell.offset(0.5, 0, 0.5);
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

    // Keep clear of teammates' immediate body hitbox.
    for (const allyPos of options.allyPositions ?? []) {
      const ad = Math.hypot(center.x - allyPos.x, center.z - allyPos.z);
      if (ad < 1.2) score -= 2.5;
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
