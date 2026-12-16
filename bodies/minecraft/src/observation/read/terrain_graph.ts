/**
 * Observation Read (`observation/read/terrain_graph.ts`) — Pure-3D loaded-chunk navigation queries:
 * 1. Exact 3D standable-cell resolver (`isStandableCell`, `resolveStandableTarget`): preserves valid
 *    multi-story floors, snaps loaded floating/buried coordinates to real standable surfaces, and
 *    projects loaded chunk-boundary frontiers ONLY when the destination chunk is genuinely unloaded.
 * 2. Direct forward open-water corridor detector (`detectForwardWaterCrossing`) for auto-boat
 *    deployment across wide water spans (>= 20m) without any 2.5D macro routing grid.
 * 3. Exact topological 3D sealed-cavity detector (`detectSealedCavity`) distinguishing genuine
 *    0-exit caves (natural terrain vs structural rooms) with zero house-guessing heuristics.
 * 4. Loaded-chunk portal & unlit obsidian frame finder (`findNearbyPortals`).
 *
 * Non-responsibility: Read-only observation; NEVER mutates blocks, sends packets, or holds locks.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  HAZARD_BLOCK_NAMES,
  isHandOpenableDoorLike,
  isProtectedClearBlock,
  isWalkableStandingFootBlock,
} from "../../knowledge/blocks.js";
import {
  CLIMBABLE_BLOCK_NAMES,
  ICE_SLIPPERY_BLOCK_NAMES,
  isRawNaturalTerrainBlock,
  PORTAL_BLOCK_NAMES,
} from "../../knowledge/mobility.js";
import { scanLoadedChunkBlocks } from "./blocks.js";
import { extractNearbyPortalsFromHits, type NearbyPortalInfo } from "./chunk_scanner.js";

export type { NearbyPortalInfo };

export interface StandableCellOptions {
  /** Allow standing in water or on climbable shafts (default true). */
  allowFluidOrClimbable?: boolean;
  /** Reject 1.5-block-tall fences/walls/gates/thin fixtures as floor support (default true). */
  rejectTallFenceSupport?: boolean;
}

export interface ResolveStandableTargetOptions {
  /** Maximum vertical snap radius (blocks) for loaded non-standable targets (default 12; 0 disables snapping). */
  maxVerticalSnap?: number;
  /** Scan the immediate 8-neighbor ring when the exact (x,z) column has no standable cell (default false). */
  allowAdjacentSnap?: boolean;
  /** Maximum horizontal distance (blocks) for an unloaded-chunk frontier relay (default 56). */
  maxFrontierBlocks?: number;
  /** Allow water/climbable targets to count as standable without snapping (default true). */
  allowFluidOrClimbable?: boolean;
}

export interface ResolvedStandableTarget {
  pos: Vec3;
  snapped: boolean;
  snapDeltaY: number;
  isFrontier: boolean;
  originalStandable: boolean;
  targetLoaded: boolean;
}

export interface ForwardWaterCrossing {
  start: Vec3;
  end: Vec3;
  spanBlocks: number;
}

/** Blocks that cannot serve as a normal walkable standing floor (1.5-tall fences/walls or thin door/pane frames). */
export function isUnstandableSupportBlock(blockName: string): boolean {
  return (
    blockName.endsWith("_fence") ||
    blockName.endsWith("_wall") ||
    blockName.endsWith("_fence_gate") ||
    blockName.endsWith("_door") ||
    blockName.endsWith("_pane") ||
    blockName === "iron_bars" ||
    blockName === "glass_pane"
  );
}

/**
 * Pure-3D exact check whether a player can legally stand inside integer cell `cell`:
 * - Non-hazard solid floor (or water/climbable when permitted)
 * - Passable feet cell (air, walkable thin floor like carpet/slab/stairs, hand-openable door, climbable, or water)
 * - Passable head cell (air, hand-openable door, climbable, or water)
 */
export function isStandableCell(
  bot: Bot,
  cell: Vec3,
  options: StandableCellOptions = {},
): boolean {
  if (typeof bot.blockAt !== "function") return false;
  const allowFluidOrClimbable = options.allowFluidOrClimbable ?? true;
  const rejectTallFenceSupport = options.rejectTallFenceSupport ?? true;

  const feet = bot.blockAt(cell);
  const head = bot.blockAt(cell.offset(0, 1, 0));
  const below = bot.blockAt(cell.offset(0, -1, 0));
  if (!feet || !head || !below) return false;

  if (
    HAZARD_BLOCK_NAMES.has(feet.name) ||
    HAZARD_BLOCK_NAMES.has(head.name) ||
    HAZARD_BLOCK_NAMES.has(below.name)
  ) {
    return false;
  }

  const feetClimbOrWater =
    allowFluidOrClimbable &&
    (feet.name === "water" || CLIMBABLE_BLOCK_NAMES.has(feet.name));
  const headPassable =
    head.boundingBox === "empty" ||
    isHandOpenableDoorLike(head.name) ||
    (allowFluidOrClimbable && (head.name === "water" || CLIMBABLE_BLOCK_NAMES.has(head.name)));
  if (!headPassable) return false;

  if (feetClimbOrWater) {
    return true;
  }

  const feetPassable =
    feet.boundingBox === "empty" ||
    isWalkableStandingFootBlock(feet.name) ||
    isHandOpenableDoorLike(feet.name);
  if (!feetPassable) return false;

  if (rejectTallFenceSupport && isUnstandableSupportBlock(below.name)) {
    return false;
  }
  const belowSolid =
    below.boundingBox === "block" ||
    (allowFluidOrClimbable && CLIMBABLE_BLOCK_NAMES.has(below.name));
  return belowSolid;
}

function findStandableInColumn(
  bot: Bot,
  x: number,
  refY: number,
  z: number,
  maxDown: number,
  maxUp: number,
  preferDownward: boolean,
  allowFluidOrClimbable: boolean,
): number | null {
  const minY = Math.max(-62, refY - maxDown);
  const maxY = Math.min(316, refY + maxUp);
  const offsets: number[] = [];
  if (preferDownward) {
    for (let d = 1; d <= maxDown; d++) offsets.push(-d);
    for (let d = 1; d <= maxUp; d++) offsets.push(d);
  } else {
    for (let d = 1; d <= maxUp; d++) offsets.push(d);
    for (let d = 1; d <= maxDown; d++) offsets.push(-d);
  }
  for (const dy of offsets) {
    const y = refY + dy;
    if (y < minY || y > maxY) continue;
    // Never snap upward across an empty interior room onto an upper story or roof.
    if (dy > 1) {
      let crossedAirLayer = false;
      for (let midY = refY + 1; midY < y; midY++) {
        const mid = bot.blockAt(new Vec3(x, midY, z));
        if (!mid || mid.boundingBox === "empty") {
          crossedAirLayer = true;
          break;
        }
      }
      if (crossedAirLayer) continue;
    }
    if (isStandableCell(bot, new Vec3(x, y, z), { allowFluidOrClimbable })) {
      return y;
    }
  }
  return null;
}

function projectLoadedChunkFrontier(
  bot: Bot,
  origin: Vec3,
  rawTarget: Vec3,
  maxFrontierBlocks: number,
  allowFluidOrClimbable: boolean,
): ResolvedStandableTarget {
  const dx = rawTarget.x - origin.x;
  const dz = rawTarget.z - origin.z;
  const totalHoriz = Math.hypot(dx, dz);
  const clampedDist = Math.min(maxFrontierBlocks, Math.max(8, totalHoriz));
  if (totalHoriz < 0.5) {
    return {
      pos: rawTarget.clone(),
      snapped: false,
      snapDeltaY: 0,
      isFrontier: true,
      originalStandable: false,
      targetLoaded: false,
    };
  }

  const baseAngle = Math.atan2(dz, dx);
  const fanAnglesDeg = [0, 15, -15, 30, -30];
  let bestFrontier: { pos: Vec3; score: number } | null = null;

  for (const deg of fanAnglesDeg) {
    const rad = baseAngle + (deg * Math.PI) / 180;
    const ux = Math.cos(rad);
    const uz = Math.sin(rad);
    let refY = Math.round(origin.y);
    let rayBest: { pos: Vec3; dist: number } | null = null;

    for (let d = 6; d <= clampedDist; d += 2) {
      const sx = Math.floor(origin.x + ux * d);
      const sz = Math.floor(origin.z + uz * d);
      const probe = bot.blockAt(new Vec3(sx, refY, sz));
      if (!probe) break; // Reached unloaded chunk boundary along this ray.

      let standY: number | null = null;
      if (isStandableCell(bot, new Vec3(sx, refY, sz), { allowFluidOrClimbable })) {
        standY = refY;
      } else {
        standY = findStandableInColumn(
          bot,
          sx,
          refY,
          sz,
          16,
          16,
          probe.boundingBox === "empty",
          allowFluidOrClimbable,
        );
      }
      if (standY !== null) {
        refY = standY;
        rayBest = { pos: new Vec3(sx + 0.5, standY, sz + 0.5), dist: d };
      }
    }

    if (rayBest) {
      const anglePenalty = Math.abs(deg) * 0.15;
      const score = rayBest.dist - anglePenalty;
      if (!bestFrontier || score > bestFrontier.score) {
        bestFrontier = { pos: rayBest.pos, score };
      }
      if (deg === 0 && rayBest.dist >= Math.min(20, clampedDist * 0.6)) {
        break;
      }
    }
  }

  if (bestFrontier) {
    return {
      pos: bestFrontier.pos,
      snapped: false,
      snapDeltaY: 0,
      isFrontier: true,
      originalStandable: false,
      targetLoaded: false,
    };
  }

  // Fallback when surrounding chunks are completely absent (e.g. minimal mock or teleport load race).
  const unitX = dx / totalHoriz;
  const unitZ = dz / totalHoriz;
  const fallback = new Vec3(
    Math.round(origin.x + unitX * clampedDist),
    Math.round(origin.y),
    Math.round(origin.z + unitZ * clampedDist),
  );
  return {
    pos: fallback,
    snapped: false,
    snapDeltaY: 0,
    isFrontier: true,
    originalStandable: false,
    targetLoaded: false,
  };
}

/**
 * Single-source pure-3D target resolver:
 * - Unloaded destination chunk (`!bot.blockAt(cell)`): projects a loaded 3D frontier hop toward `rawTarget`.
 * - Loaded & already standable (including multi-story upper floors, ladders, water): preserves exact `y`.
 * - Loaded & floating/buried (e.g. approximate surface coord floating above grass or flowers): snaps
 *   vertically within `±maxVerticalSnap` to the nearest standable surface (and optional 1-block adjacent ring).
 */
export function resolveStandableTarget(
  bot: Bot,
  origin: Vec3,
  rawTarget: Vec3,
  options: ResolveStandableTargetOptions = {},
): ResolvedStandableTarget {
  const maxVerticalSnap = options.maxVerticalSnap ?? 12;
  const allowAdjacentSnap = options.allowAdjacentSnap ?? false;
  const maxFrontierBlocks = options.maxFrontierBlocks ?? 56;
  const allowFluidOrClimbable = options.allowFluidOrClimbable ?? true;
  const cell = rawTarget.floored();

  if (typeof bot.blockAt !== "function") {
    return {
      pos: rawTarget.clone(),
      snapped: false,
      snapDeltaY: 0,
      isFrontier: false,
      originalStandable: false,
      targetLoaded: false,
    };
  }

  const feetBlock = bot.blockAt(cell);
  if (!feetBlock) {
    return projectLoadedChunkFrontier(
      bot,
      origin,
      rawTarget,
      maxFrontierBlocks,
      allowFluidOrClimbable,
    );
  }

  if (isStandableCell(bot, cell, { allowFluidOrClimbable })) {
    return {
      pos: rawTarget.clone(),
      snapped: false,
      snapDeltaY: 0,
      isFrontier: false,
      originalStandable: true,
      targetLoaded: true,
    };
  }

  if (maxVerticalSnap <= 0) {
    return {
      pos: rawTarget.clone(),
      snapped: false,
      snapDeltaY: 0,
      isFrontier: false,
      originalStandable: false,
      targetLoaded: true,
    };
  }

  const isFloatingAir = feetBlock.boundingBox === "empty";
  if (isFloatingAir) {
    // Floating mid-air target: project strictly downward to the floor directly underneath (never up through ceilings).
    const snappedY = findStandableInColumn(
      bot,
      cell.x,
      cell.y,
      cell.z,
      maxVerticalSnap,
      0,
      true,
      allowFluidOrClimbable,
    );
    if (snappedY !== null) {
      return {
        pos: new Vec3(cell.x + 0.5, snappedY, cell.z + 0.5),
        snapped: true,
        snapDeltaY: snappedY - cell.y,
        isFrontier: false,
        originalStandable: false,
        targetLoaded: true,
      };
    }
  } else {
    // Solid block target (floor block, chest, wall, workbench, or underground rock):
    // Prefer same-floor adjacent standable cells over climbing onto furniture or jumping onto a roof.
    let bestSameFloorAdj: { pos: Vec3; deltaY: number; score: number } | null = null;
    if (allowAdjacentSnap) {
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          if (dx === 0 && dz === 0) continue;
          const ax = cell.x + dx;
          const az = cell.z + dz;
          for (const dy of [0, -1]) {
            const ay = cell.y + dy;
            if (!isStandableCell(bot, new Vec3(ax, ay, az), { allowFluidOrClimbable })) continue;
            const cand = new Vec3(ax + 0.5, ay, az + 0.5);
            const score =
              Math.abs(dy) * 1.5 +
              Math.hypot(dx, dz) +
              cand.distanceTo(origin) * 0.02;
            if (!bestSameFloorAdj || score < bestSameFloorAdj.score) {
              bestSameFloorAdj = { pos: cand, deltaY: dy, score };
            }
          }
        }
      }
    }
    const cardinalSameLevelExists = Boolean(
      bestSameFloorAdj &&
        bestSameFloorAdj.deltaY === 0 &&
        Math.abs(Math.floor(bestSameFloorAdj.pos.x) - cell.x) +
          Math.abs(Math.floor(bestSameFloorAdj.pos.z) - cell.z) ===
          1,
    );
    // If targeting a solid floor slab with open air directly on top and NO adjacent floor cell at `dy=0`,
    // snap cleanly to `y+1` (standing on top of that floor block).
    if (
      !cardinalSameLevelExists &&
      isStandableCell(bot, new Vec3(cell.x, cell.y + 1, cell.z), { allowFluidOrClimbable })
    ) {
      return {
        pos: new Vec3(cell.x + 0.5, cell.y + 1, cell.z + 0.5),
        snapped: true,
        snapDeltaY: 1,
        isFrontier: false,
        originalStandable: false,
        targetLoaded: true,
      };
    }
    if (bestSameFloorAdj) {
      return {
        pos: bestSameFloorAdj.pos,
        snapped: true,
        snapDeltaY: bestSameFloorAdj.deltaY,
        isFrontier: false,
        originalStandable: false,
        targetLoaded: true,
      };
    }
    // Shallow solid surface snap (at most +2 blocks through continuous solid, never across ceilings/stories
    // and never snapping buried underground coordinates +12 blocks up to a cave roof).
    const shallowUp = Math.min(2, maxVerticalSnap);
    const snappedY = findStandableInColumn(
      bot,
      cell.x,
      cell.y,
      cell.z,
      Math.min(2, maxVerticalSnap),
      shallowUp,
      false,
      allowFluidOrClimbable,
    );
    if (snappedY !== null) {
      return {
        pos: new Vec3(cell.x + 0.5, snappedY, cell.z + 0.5),
        snapped: true,
        snapDeltaY: snappedY - cell.y,
        isFrontier: false,
        originalStandable: false,
        targetLoaded: true,
      };
    }
  }

  if (allowAdjacentSnap && isFloatingAir) {
    let bestAdj: { pos: Vec3; deltaY: number; score: number } | null = null;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dz === 0) continue;
        const ax = cell.x + dx;
        const az = cell.z + dz;
        let ay: number | null = null;
        if (isStandableCell(bot, new Vec3(ax, cell.y, az), { allowFluidOrClimbable })) {
          ay = cell.y;
        } else {
          ay = findStandableInColumn(
            bot,
            ax,
            cell.y,
            az,
            Math.min(4, maxVerticalSnap),
            0,
            true,
            allowFluidOrClimbable,
          );
        }
        if (ay === null) continue;
        const cand = new Vec3(ax + 0.5, ay, az + 0.5);
        const score =
          Math.abs(ay - cell.y) * 1.5 +
          Math.hypot(dx, dz) +
          cand.distanceTo(origin) * 0.02;
        if (!bestAdj || score < bestAdj.score) {
          bestAdj = { pos: cand, deltaY: ay - cell.y, score };
        }
      }
    }
    if (bestAdj) {
      return {
        pos: bestAdj.pos,
        snapped: true,
        snapDeltaY: bestAdj.deltaY,
        isFrontier: false,
        originalStandable: false,
        targetLoaded: true,
      };
    }
  }

  return {
    pos: rawTarget.clone(),
    snapped: false,
    snapDeltaY: 0,
    isFrontier: false,
    originalStandable: false,
    targetLoaded: true,
  };
}

function probeColumnSurfaceKind(
  bot: Bot,
  x: number,
  z: number,
  refY: number,
): { kind: "water" | "dry" | "other"; standY: number } {
  const probe = bot.blockAt(new Vec3(x, refY, z));
  if (!probe) return { kind: "other", standY: refY };
  const minY = Math.max(-62, refY - 20);
  const maxY = Math.min(316, refY + 20);
  for (let delta = 0; delta <= 20; delta++) {
    const ys = delta === 0 ? [refY] : [refY + delta, refY - delta];
    for (const y of ys) {
      if (y < minY || y > maxY) continue;
      const feet = bot.blockAt(new Vec3(x, y, z));
      const head = bot.blockAt(new Vec3(x, y + 1, z));
      const below = bot.blockAt(new Vec3(x, y - 1, z));
      if (!feet || !head || !below) continue;
      if (
        HAZARD_BLOCK_NAMES.has(feet.name) ||
        HAZARD_BLOCK_NAMES.has(head.name) ||
        HAZARD_BLOCK_NAMES.has(below.name)
      ) {
        continue;
      }
      if (feet.name === "water" || below.name === "water") {
        let topWaterY = feet.name === "water" ? y : y - 1;
        while (topWaterY < maxY && bot.blockAt(new Vec3(x, topWaterY + 1, z))?.name === "water") {
          topWaterY++;
        }
        const above = bot.blockAt(new Vec3(x, topWaterY + 1, z));
        if (above && (above.boundingBox === "empty" || above.name === "water")) {
          return { kind: "water", standY: topWaterY + 1 };
        }
        continue;
      }
      if (
        below.boundingBox === "block" &&
        !isUnstandableSupportBlock(below.name) &&
        (feet.boundingBox === "empty" || isWalkableStandingFootBlock(feet.name)) &&
        head.boundingBox === "empty"
      ) {
        if (ICE_SLIPPERY_BLOCK_NAMES.has(below.name)) {
          return { kind: "water", standY: y };
        }
        return { kind: "dry", standY: y };
      }
    }
  }
  return { kind: "other", standY: refY };
}

/**
 * Lightweight (<0.2ms) forward corridor probe for auto-boat deployment in `travelToTarget`.
 * Detects a contiguous open-water/ice crossing (`>= minSpanBlocks`, default 20m) along the
 * loaded path toward `destination` and returns entry shore, exit shore, and span length.
 */
export function detectForwardWaterCrossing(
  bot: Bot,
  origin: Vec3,
  destination: Vec3,
  options: { minSpanBlocks?: number; maxRange?: number } = {},
): ForwardWaterCrossing | null {
  if (typeof bot.blockAt !== "function") return null;
  const minSpanBlocks = options.minSpanBlocks ?? 20;
  const maxRange = options.maxRange ?? 96;
  const dx = destination.x - origin.x;
  const dz = destination.z - origin.z;
  const totalHoriz = Math.hypot(dx, dz);
  if (totalHoriz < minSpanBlocks) return null;

  const ux = dx / totalHoriz;
  const uz = dz / totalHoriz;
  const limit = Math.min(maxRange, totalHoriz);
  const step = 2;

  let refY = Math.round(origin.y);
  let lastDryPos: Vec3 | null = origin.floored();
  let waterEntryShore: Vec3 | null = null;
  let lastWaterPos: Vec3 | null = null;
  let waterRunBlocks = 0;

  for (let d = 0; d <= limit; d += step) {
    const sx = Math.round(origin.x + ux * d);
    const sz = Math.round(origin.z + uz * d);
    let sample = probeColumnSurfaceKind(bot, sx, sz, refY);
    // Tolerate a 1-block rock/pillar inside a wide water span by probing ±2 blocks laterally.
    if (sample.kind !== "water" && waterRunBlocks > 0) {
      const px = Math.round(-uz * 2);
      const pz = Math.round(ux * 2);
      const sideA = probeColumnSurfaceKind(bot, sx + px, sz + pz, refY);
      const sideB = probeColumnSurfaceKind(bot, sx - px, sz - pz, refY);
      if (sideA.kind === "water") sample = sideA;
      else if (sideB.kind === "water") sample = sideB;
    }

    if (sample.kind === "water") {
      refY = sample.standY;
      const wPos = new Vec3(sx, sample.standY, sz);
      if (waterRunBlocks === 0) {
        waterEntryShore = lastDryPos ?? wPos;
      }
      waterRunBlocks += step;
      lastWaterPos = wPos;
    } else if (sample.kind === "dry") {
      refY = sample.standY;
      const dryPos = new Vec3(sx, sample.standY, sz);
      if (waterRunBlocks >= minSpanBlocks && waterEntryShore) {
        return {
          start: waterEntryShore,
          end: dryPos,
          spanBlocks: waterRunBlocks,
        };
      }
      waterRunBlocks = 0;
      waterEntryShore = null;
      lastWaterPos = null;
      lastDryPos = dryPos;
    } else {
      if (waterRunBlocks >= minSpanBlocks && waterEntryShore && lastWaterPos) {
        return {
          start: waterEntryShore,
          end: lastWaterPos,
          spanBlocks: waterRunBlocks,
        };
      }
      waterRunBlocks = 0;
      waterEntryShore = null;
      lastWaterPos = null;
    }
  }

  if (waterRunBlocks >= minSpanBlocks && waterEntryShore && lastWaterPos) {
    return {
      start: waterEntryShore,
      end: lastWaterPos,
      spanBlocks: waterRunBlocks,
    };
  }
  return null;
}

// =============================================================================
// Exact Topological 3D Sealed-Cavity Detector (Zero House-Guessing Heuristics)
// =============================================================================

export interface SealedCavityReport {
  isSealed: boolean;
  exploredCells: number;
  hasOpenSkyAccess: boolean;
  boundaryKind: "natural_terrain" | "structural_blocks" | "mixed" | "none";
  structuralBlockSamples: string[];
  recommendedStaircaseDir: { dx: number; dz: number } | null;
}

const CARDINAL_DIRS: ReadonlyArray<{ dx: number; dz: number }> = [
  { dx: 1, dz: 0 },
  { dx: -1, dz: 0 },
  { dx: 0, dz: 1 },
  { dx: 0, dz: -1 },
];

/**
 * Performs a fast bounded 3D flood-fill around `origin` (radius 10, max 260 walkable cells) to
 * determine objectively whether the avatar is enclosed inside a zero-exit cavity (e.g. sealed cave
 * pocket or locked room) versus standing in an open room/corridor with an exit.
 *
 * Strictly distinguishes raw natural cave/nether terrain (`isRawNaturalTerrainBlock`) from
 * protected/unbreakable blocks (`isProtectedClearBlock` / `bedrock`) vs natural geological terrain.
 */
export function detectSealedCavity(
  bot: Bot,
  origin: Vec3,
  options: {
    radius?: number;
    maxCells?: number;
    protectedCells?: ReadonlySet<string>;
  } = {},
): SealedCavityReport {
  const radius = Math.max(4, Math.min(12, options.radius ?? 10));
  const maxCells = options.maxCells ?? 260;
  const start = origin.floored();
  const key = (p: Vec3) => `${p.x},${p.y},${p.z}`;
  const visited = new Set<string>([key(start)]);
  const queue: Vec3[] = [start];

  let hasOpenSkyAccess = false;
  let naturalWalls = 0;
  let structuralWalls = 0;
  const structuralSamples = new Set<string>();

  const isPassableCell = (p: Vec3): boolean => {
    const feet = bot.blockAt(p);
    const head = bot.blockAt(p.offset(0, 1, 0));
    if (!feet || !head) return false;
    const feetOk =
      feet.boundingBox === "empty" ||
      CLIMBABLE_BLOCK_NAMES.has(feet.name) ||
      isHandOpenableDoorLike(feet.name) ||
      feet.name === "water";
    const headOk =
      head.boundingBox === "empty" ||
      CLIMBABLE_BLOCK_NAMES.has(head.name) ||
      isHandOpenableDoorLike(head.name) ||
      head.name === "water";
    return feetOk && headOk && !HAZARD_BLOCK_NAMES.has(feet.name) && !HAZARD_BLOCK_NAMES.has(head.name);
  };

  const checkSkyClear = (p: Vec3): boolean => {
    for (let dy = 2; dy <= 16; dy++) {
      const b = bot.blockAt(p.offset(0, dy, 0));
      if (!b) return true; // Above loaded top counts as open sky.
      if (b.boundingBox === "block") return false;
    }
    return true;
  };

  while (queue.length > 0 && visited.size < maxCells) {
    const cur = queue.shift()!;
    // Reached the outer search frontier -> NOT sealed!
    if (
      Math.abs(cur.x - start.x) >= radius ||
      Math.abs(cur.z - start.z) >= radius ||
      cur.y - start.y >= 8
    ) {
      return {
        isSealed: false,
        exploredCells: visited.size,
        hasOpenSkyAccess,
        boundaryKind: "none",
        structuralBlockSamples: [],
        recommendedStaircaseDir: null,
      };
    }

    if (checkSkyClear(cur)) {
      hasOpenSkyAccess = true;
    }

    for (const { dx, dz } of CARDINAL_DIRS) {
      let stepped = false;
      for (const dy of [0, 1, -1, -2, -3]) {
        const next = cur.offset(dx, dy, dz);
        const k = key(next);
        if (visited.has(k)) {
          stepped = true;
          break;
        }
        const floor = bot.blockAt(next.offset(0, -1, 0));
        if (
          isPassableCell(next) &&
          floor &&
          (floor.boundingBox === "block" || floor.name === "water" || CLIMBABLE_BLOCK_NAMES.has(floor.name)) &&
          !HAZARD_BLOCK_NAMES.has(floor.name)
        ) {
          // Ensure vertical clearance when stepping up by +1.
          if (dy === 1) {
            const curAbove = bot.blockAt(cur.offset(0, 2, 0));
            if (!curAbove || curAbove.boundingBox !== "empty") continue;
          }
          visited.add(k);
          queue.push(next);
          stepped = true;
          break;
        }
      }
      if (!stepped) {
        // Inspect the wall block blocking horizontal egress at eye/feet level.
        for (const wy of [0, 1]) {
          const wallPos = cur.offset(dx, wy, dz);
          const wallBlk = bot.blockAt(wallPos);
          if (!wallBlk || wallBlk.boundingBox !== "block") continue;
          const wallKey = key(wallPos);
          if (
            options.protectedCells?.has(wallKey) ||
            isProtectedClearBlock(wallBlk.name) ||
            wallBlk.name === "iron_door" ||
            wallBlk.name === "iron_trapdoor" ||
            wallBlk.name === "bedrock"
          ) {
            structuralWalls++;
            if (structuralSamples.size < 6) structuralSamples.add(wallBlk.name);
          } else if (isRawNaturalTerrainBlock(wallBlk.name)) {
            naturalWalls++;
          } else {
            structuralWalls++;
            if (structuralSamples.size < 6) structuralSamples.add(wallBlk.name);
          }
        }
      }
    }

    // Also allow vertical climb up climbable columns inside the cavity.
    const curFeet = bot.blockAt(cur);
    if (curFeet && (CLIMBABLE_BLOCK_NAMES.has(curFeet.name) || curFeet.name === "water")) {
      const up = cur.offset(0, 1, 0);
      const uk = key(up);
      if (!visited.has(uk) && isPassableCell(up)) {
        visited.add(uk);
        queue.push(up);
      }
    }
  }

  // If the BFS hit our cell cap without exhausting the cavity, the space is large/open — not sealed!
  if (visited.size >= maxCells) {
    return {
      isSealed: false,
      exploredCells: visited.size,
      hasOpenSkyAccess,
      boundaryKind: "none",
      structuralBlockSamples: [],
      recommendedStaircaseDir: null,
    };
  }

  // Evaluate safest upward 1x2 staircase direction (natural rock only, zero lava/water/structural ahead!).
  let bestDir: { dx: number; dz: number; score: number } | null = null;
  for (const dir of CARDINAL_DIRS) {
    let dirSafe = true;
    let dirNaturalHits = 0;
    for (let stepIdx = 1; stepIdx <= 3; stepIdx++) {
      const base = start.offset(dir.dx * stepIdx, stepIdx, dir.dz * stepIdx);
      for (const dy of [-1, 0, 1, 2]) {
        const probePos = base.offset(0, dy, 0);
        const blk = bot.blockAt(probePos);
        if (!blk) {
          dirSafe = false;
          break;
        }
        if (blk.name === "lava" || blk.name === "water" || blk.name === "bedrock") {
          dirSafe = false;
          break;
        }
        if (dy >= 0 && dy <= 1 && blk.boundingBox === "block") {
          if (options.protectedCells?.has(key(probePos)) || !isRawNaturalTerrainBlock(blk.name)) {
            dirSafe = false;
            break;
          }
          dirNaturalHits++;
        }
      }
      // Check side walls of step 1..2 for adjacent lava pockets so we never breach lava!
      const perpX = -dir.dz;
      const perpZ = dir.dx;
      for (const side of [-1, 1]) {
        for (const dy of [0, 1]) {
          const sideBlk = bot.blockAt(base.offset(perpX * side, dy, perpZ * side));
          if (sideBlk?.name === "lava") {
            dirSafe = false;
            break;
          }
        }
      }
      if (!dirSafe) break;
    }
    if (dirSafe) {
      const score = 100 - dirNaturalHits;
      if (!bestDir || score > bestDir.score) {
        bestDir = { ...dir, score };
      }
    }
  }

  const boundaryKind: SealedCavityReport["boundaryKind"] =
    structuralWalls > 0 && naturalWalls === 0
      ? "structural_blocks"
      : naturalWalls > 0 && structuralWalls === 0
        ? "natural_terrain"
        : naturalWalls > 0 && structuralWalls > 0
          ? "mixed"
          : "none";

  return {
    isSealed: true,
    exploredCells: visited.size,
    hasOpenSkyAccess,
    boundaryKind,
    structuralBlockSamples: [...structuralSamples],
    recommendedStaircaseDir: bestDir ? { dx: bestDir.dx, dz: bestDir.dz } : null,
  };
}

// =============================================================================
// Loaded-Chunk Portal & Unlit Obsidian Frame Finder
// =============================================================================

/**
 * Scans loaded chunks around `bot` for active `nether_portal` / `end_portal` blocks or unlit
 * rectangular obsidian frames (`>= 2x3` vertical opening ready for `flint_and_steel`).
 */
export function findNearbyPortals(bot: Bot, maxDistance = 24): NearbyPortalInfo[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const activeHits = scanLoadedChunkBlocks(bot, PORTAL_BLOCK_NAMES, {
    maxDistance,
    maxResults: 24,
  });
  const obsidianHits = scanLoadedChunkBlocks(bot, new Set(["obsidian"]), {
    maxDistance: Math.min(maxDistance, 20),
    maxResults: 80,
  });
  return extractNearbyPortalsFromHits(
    bot,
    activeHits,
    obsidianHits.map((h) => h.pos),
    origin,
  );
}
