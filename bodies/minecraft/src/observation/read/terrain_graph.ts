/**
 * Observation Read (`observation/read/terrain_graph.ts`) — Client-side loaded-chunk omniscience:
 * 1. Fast (<5ms) 2.5D Macro Terrain Graph A* planner replacing blind straight-line chunk relays.
 * 2. Exact topological 3D sealed-cavity detector (`detectSealedCavity`) distinguishing genuine
 *    0-exit caves (natural terrain vs structural rooms) with zero house-guessing heuristics.
 * 3. Loaded-chunk portal & unlit obsidian frame finder (`findNearbyPortals`).
 *
 * Non-responsibility: Read-only observation; NEVER mutates blocks, sends packets, or holds locks.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  HAZARD_BLOCK_NAMES,
  isAirBlock,
  isBuiltBlockName,
  isHandOpenableDoorLike,
  isProtectedClearBlock,
} from "../../knowledge/blocks.js";
import {
  CLIMBABLE_BLOCK_NAMES,
  ICE_SLIPPERY_BLOCK_NAMES,
  isRawNaturalTerrainBlock,
  PORTAL_BLOCK_NAMES,
} from "../../knowledge/mobility.js";
import { scanLoadedChunkBlocks } from "./blocks.js";

export type MacroTerrainCellKind =
  | "dry_land"
  | "ice"
  | "water"
  | "climbable"
  | "lava"
  | "unloaded"
  | "blocked";

export type MacroSegmentMode =
  | "walk"
  | "boat"
  | "swim"
  | "descend"
  | "bridge"
  | "climb"
  | "frontier";

export interface MacroRouteSegment {
  mode: MacroSegmentMode;
  start: Vec3;
  end: Vec3;
  spanBlocks: number;
}

export interface MacroTerrainRoute {
  waypoints: Vec3[];
  segments: MacroRouteSegment[];
  nextRelay: Vec3;
  isFinal: boolean;
  reachableInLoadedChunks: boolean;
  waterCrossingSpan: number;
  hasLavaBarrier: boolean;
}

interface ColumnSample {
  kind: MacroTerrainCellKind;
  standY: number;
}

function sampleLoadedColumn(bot: Bot, x: number, z: number, refY: number): ColumnSample {
  const probeMid = bot.blockAt(new Vec3(x, Math.round(refY), z));
  if (!probeMid) return { kind: "unloaded", standY: Math.round(refY) };

  const minY = Math.max(-62, Math.round(refY) - 24);
  const maxY = Math.min(316, Math.round(refY) + 24);

  // Search outward from refY so cave floors, bridges, and surface hills are all captured accurately.
  for (let delta = 0; delta <= 24; delta++) {
    const candidates = delta === 0 ? [Math.round(refY)] : [Math.round(refY) + delta, Math.round(refY) - delta];
    for (const y of candidates) {
      if (y < minY || y > maxY) continue;
      const feet = bot.blockAt(new Vec3(x, y, z));
      const head = bot.blockAt(new Vec3(x, y + 1, z));
      const below = bot.blockAt(new Vec3(x, y - 1, z));
      if (!feet || !head || !below) continue;

      if (feet.name === "lava" || below.name === "lava") {
        if (head.boundingBox === "empty") return { kind: "lava", standY: y };
        continue;
      }
      if (feet.name === "water" || below.name === "water") {
        // Walk up to top water surface if submerged (distinguish `feet=water` vs `below=water`!).
        let topWaterY = feet.name === "water" ? y : y - 1;
        while (topWaterY < maxY && bot.blockAt(new Vec3(x, topWaterY + 1, z))?.name === "water") {
          topWaterY++;
        }
        const aboveWater = bot.blockAt(new Vec3(x, topWaterY + 1, z));
        if (aboveWater && (aboveWater.boundingBox === "empty" || aboveWater.name === "water")) {
          return { kind: "water", standY: topWaterY + 1 };
        }
        continue;
      }
      if (CLIMBABLE_BLOCK_NAMES.has(feet.name)) {
        return { kind: "climbable", standY: y };
      }
      if (
        below.boundingBox === "block" &&
        !HAZARD_BLOCK_NAMES.has(below.name) &&
        (feet.boundingBox === "empty" || isHandOpenableDoorLike(feet.name)) &&
        !HAZARD_BLOCK_NAMES.has(feet.name) &&
        (head.boundingBox === "empty" || isHandOpenableDoorLike(head.name)) &&
        !HAZARD_BLOCK_NAMES.has(head.name)
      ) {
        if (ICE_SLIPPERY_BLOCK_NAMES.has(below.name)) {
          return { kind: "ice", standY: y };
        }
        return { kind: "dry_land", standY: y };
      }
    }
  }
  return { kind: "blocked", standY: Math.round(refY) };
}

/**
 * Plans a fast (<5ms) coarse 2.5D macro route over client-loaded chunks from `origin` toward
 * `destination`, automatically routing around cliffs, lava lakes, and walls while identifying
 * wide water crossings suitable for automatic boat deployment.
 */
export function planMacroTerrainRoute(
  bot: Bot,
  origin: Vec3,
  destination: Vec3,
  options: {
    hasBoat?: boolean;
    hasWaterBucket?: boolean;
    hasStrider?: boolean;
    allowBridge?: boolean;
    step?: number;
    maxNodes?: number;
  } = {},
): MacroTerrainRoute {
  const step = Math.max(2, Math.min(6, options.step ?? 4));
  const maxNodes = options.maxNodes ?? 900;
  const totalHoriz = Math.hypot(destination.x - origin.x, destination.z - origin.z);

  const sx = Math.round(origin.x / step);
  const sz = Math.round(origin.z / step);
  const gx = Math.round(destination.x / step);
  const gz = Math.round(destination.z / step);

  if (totalHoriz <= 6) {
    const end = destination.floored();
    return {
      waypoints: [end],
      segments: [{ mode: "walk", start: origin.floored(), end, spanBlocks: Math.round(totalHoriz) }],
      nextRelay: end,
      isFinal: true,
      reachableInLoadedChunks: true,
      waterCrossingSpan: 0,
      hasLavaBarrier: false,
    };
  }

  const colCache = new Map<string, ColumnSample>();
  const getCol = (cx: number, cz: number, refY: number): ColumnSample => {
    const k = `${cx},${cz}`;
    let hit = colCache.get(k);
    if (!hit) {
      hit = sampleLoadedColumn(bot, cx * step, cz * step, refY);
      colCache.set(k, hit);
    }
    return hit;
  };

  interface Node {
    cx: number;
    cz: number;
    y: number;
    kind: MacroTerrainCellKind;
    g: number;
    f: number;
    parent: Node | null;
  }

  const startKey = `${sx},${sz}`;
  const startNode: Node = {
    cx: sx,
    cz: sz,
    y: Math.round(origin.y),
    kind: getCol(sx, sz, origin.y).kind,
    g: 0,
    f: Math.hypot(gx - sx, gz - sz),
    parent: null,
  };

  const open: Node[] = [startNode];
  const bestG = new Map<string, number>([[startKey, 0]]);
  const closed = new Set<string>();
  let closestToGoal: Node = startNode;
  let closestGoalDist = Math.hypot(gx - sx, gz - sz);
  let reachedGoal: Node | null = null;
  let hasLavaBarrier = false;

  const dirs: ReadonlyArray<[number, number, number]> = [
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, 1],
    [1, 1, 1.414],
    [1, -1, 1.414],
    [-1, 1, 1.414],
    [-1, -1, 1.414],
  ];

  let expanded = 0;
  while (open.length > 0 && expanded < maxNodes) {
    // Pop lowest-f node.
    let bestIdx = 0;
    for (let i = 1; i < open.length; i++) {
      if (open[i]!.f < open[bestIdx]!.f) bestIdx = i;
    }
    const cur = open.splice(bestIdx, 1)[0]!;
    const curKey = `${cur.cx},${cur.cz}`;
    if (closed.has(curKey)) continue;
    closed.add(curKey);
    expanded++;

    const distToGoal = Math.hypot(gx - cur.cx, gz - cur.cz);
    if (distToGoal < closestGoalDist) {
      closestGoalDist = distToGoal;
      closestToGoal = cur;
    }
    if (distToGoal <= 1.5) {
      reachedGoal = cur;
      break;
    }

    for (const [dx, dz, distMult] of dirs) {
      const nx = cur.cx + dx;
      const nz = cur.cz + dz;
      const nKey = `${nx},${nz}`;
      if (closed.has(nKey)) continue;

      const sample = getCol(nx, nz, cur.y);
      if (sample.kind === "blocked") continue;
      if (sample.kind === "unloaded") {
        // Unloaded frontier stops expansion past loaded chunks while still allowing closest frontier progress.
        continue;
      }

      const dy = sample.standY - cur.y;
      let cellCost = 1.0;
      if (sample.kind === "lava") {
        hasLavaBarrier = true;
        if (options.hasStrider) cellCost = 1.6;
        else if (options.allowBridge) cellCost = 6.5;
        else continue;
      } else if (sample.kind === "water") {
        cellCost = options.hasBoat ? 0.45 : 2.6;
      } else if (sample.kind === "ice") {
        cellCost = options.hasBoat ? 0.35 : 0.9;
      } else if (sample.kind === "climbable") {
        cellCost = 1.25;
      }

      // Vertical climb/drop penalty over a `step`-block stride.
      if (dy > step + 1) {
        if (!options.allowBridge) cellCost += dy * 3.5;
        else cellCost += dy * 1.4;
      } else if (dy > 1) {
        cellCost += dy * 0.6;
      } else if (dy < -3) {
        const drop = Math.abs(dy);
        if (drop > 14 && !options.hasWaterBucket) continue;
        cellCost += options.hasWaterBucket ? drop * 0.45 : drop * 1.8;
      }

      const ng = cur.g + distMult * cellCost;
      if (ng >= (bestG.get(nKey) ?? Number.POSITIVE_INFINITY)) continue;
      bestG.set(nKey, ng);
      const h = Math.hypot(gx - nx, gz - nz);
      open.push({
        cx: nx,
        cz: nz,
        y: sample.standY,
        kind: sample.kind,
        g: ng,
        f: ng + h * 0.95,
        parent: cur,
      });
    }
  }

  const endNode = reachedGoal ?? closestToGoal;
  const rawNodes: Node[] = [];
  let cursor: Node | null = endNode;
  while (cursor) {
    rawNodes.push(cursor);
    cursor = cursor.parent;
  }
  rawNodes.reverse();

  // Build waypoints & merged terrain segments.
  const segments: MacroRouteSegment[] = [];
  let waterCrossingSpan = 0;
  let currentRunWater = 0;

  for (let i = 1; i < rawNodes.length; i++) {
    const prev = rawNodes[i - 1]!;
    const curr = rawNodes[i]!;
    const pPos = new Vec3(prev.cx * step, prev.y, prev.cz * step);
    const cPos = new Vec3(curr.cx * step, curr.y, curr.cz * step);
    const span = Math.round(pPos.distanceTo(cPos));
    const dy = curr.y - prev.y;

    let mode: MacroSegmentMode = "walk";
    if (curr.kind === "water") {
      mode = options.hasBoat ? "boat" : "swim";
      currentRunWater += span;
      if (currentRunWater > waterCrossingSpan) waterCrossingSpan = currentRunWater;
    } else {
      currentRunWater = 0;
      if (curr.kind === "lava") mode = "bridge";
      else if (curr.kind === "climbable") mode = "climb";
      else if (dy < -3) mode = "descend";
    }

    const lastSeg = segments.at(-1);
    if (lastSeg && lastSeg.mode === mode) {
      lastSeg.end = cPos;
      lastSeg.spanBlocks += span;
    } else {
      // When transitioning from boat/swim onto dry land, extend the boat segment's target to the
      // actual dry shore node (`cPos`) so the boat beaches right against the shoreline instead of
      // dismounting 4-7 blocks out in open water!
      if (lastSeg && (lastSeg.mode === "boat" || lastSeg.mode === "swim") && mode === "walk") {
        lastSeg.end = cPos;
      }
      segments.push({ mode, start: pPos, end: cPos, spanBlocks: span });
    }
  }

  const waypoints = rawNodes.slice(1).map((n) => new Vec3(n.cx * step, n.y, n.cz * step));
  if (reachedGoal) {
    waypoints.push(destination.floored());
  }

  // Pick a relay ~28-36 blocks along the macro path (or final destination if close).
  let nextRelay = reachedGoal ? destination.floored() : waypoints.at(-1) ?? destination.floored();
  if (waypoints.length > 0) {
    for (const wp of waypoints) {
      if (wp.distanceTo(origin) >= 24) {
        nextRelay = wp;
        break;
      }
    }
  }

  // If no loaded cells could be expanded at all (e.g. completely unloaded), project one step along vector.
  if (waypoints.length === 0) {
    const unitX = (destination.x - origin.x) / Math.max(1, totalHoriz);
    const unitZ = (destination.z - origin.z) / Math.max(1, totalHoriz);
    const hop = Math.min(32, totalHoriz);
    const fallback = new Vec3(
      Math.round(origin.x + unitX * hop),
      Math.round(origin.y),
      Math.round(origin.z + unitZ * hop),
    );
    return {
      waypoints: [fallback],
      segments: [{ mode: "frontier", start: origin.floored(), end: fallback, spanBlocks: Math.round(hop) }],
      nextRelay: fallback,
      isFinal: totalHoriz <= 36,
      reachableInLoadedChunks: false,
      waterCrossingSpan: 0,
      hasLavaBarrier,
    };
  }

  return {
    waypoints,
    segments,
    nextRelay,
    isFinal: Boolean(reachedGoal && nextRelay.distanceTo(destination) <= 6),
    reachableInLoadedChunks: Boolean(reachedGoal),
    waterCrossingSpan,
    hasLavaBarrier,
  };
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
 * structural/functional blocks (`isBuiltBlockName` / `isProtectedClearBlock`) with zero heuristics.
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
            isBuiltBlockName(wallBlk.name) ||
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

export interface NearbyPortalInfo {
  kind: "nether_portal" | "end_portal" | "unlit_nether_frame";
  pos: Vec3;
  igniteFloorPos?: Vec3;
  distance_m: number;
}

/**
 * Scans loaded chunks around `bot` for active `nether_portal` / `end_portal` blocks or unlit
 * rectangular obsidian frames (`>= 2x3` vertical opening ready for `flint_and_steel`).
 */
export function findNearbyPortals(bot: Bot, maxDistance = 24): NearbyPortalInfo[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const results: NearbyPortalInfo[] = [];

  // 1. Active portal blocks via loaded-chunk scan.
  const activeHits = scanLoadedChunkBlocks(bot, PORTAL_BLOCK_NAMES, {
    maxDistance,
    maxResults: 24,
  });
  const seenCluster = new Set<string>();
  for (const hit of activeHits) {
    const clusterKey = `${Math.floor(hit.pos.x / 4)},${Math.floor(hit.pos.y / 4)},${Math.floor(hit.pos.z / 4)}`;
    if (seenCluster.has(clusterKey)) continue;
    seenCluster.add(clusterKey);
    // Walk down to bottom-most portal block so the bot steps cleanly into the portal floor.
    let floorPos = hit.pos.clone();
    while (bot.blockAt(floorPos.offset(0, -1, 0))?.name === hit.name) {
      floorPos = floorPos.offset(0, -1, 0);
    }
    results.push({
      kind: hit.name === "end_portal" || hit.name === "end_gateway" ? "end_portal" : "nether_portal",
      pos: floorPos,
      distance_m: Number(floorPos.distanceTo(origin).toFixed(1)),
    });
  }

  // 2. Unlit obsidian portal frames (check obsidian cells with 3 air cells above and obsidian cap).
  const obsidianHits = scanLoadedChunkBlocks(bot, new Set(["obsidian"]), {
    maxDistance: Math.min(maxDistance, 20),
    maxResults: 80,
  });
  const seenFrames = new Set<string>();
  for (const hit of obsidianHits) {
    const p = hit.pos;
    // Check both X-oriented and Z-oriented frames where `p` is the inner bottom floor obsidian.
    for (const [ax, az] of [
      [1, 0],
      [0, 1],
    ] as const) {
      const fKey = `${p.x},${p.y},${p.z},${ax},${az}`;
      if (seenFrames.has(fKey)) continue;
      const b2 = bot.blockAt(p.offset(ax, 0, az));
      if (b2?.name !== "obsidian") continue;
      // Verify 2x3 air interior above `(p, p+axis)` and solid obsidian pillars + top lintel!
      let interiorAir = true;
      for (let h = 1; h <= 3; h++) {
        const a1 = bot.blockAt(p.offset(0, h, 0));
        const a2 = bot.blockAt(p.offset(ax, h, az));
        if (!isAirBlock(a1?.name) || !isAirBlock(a2?.name)) {
          interiorAir = false;
          break;
        }
      }
      if (!interiorAir) continue;
      // Check side pillars & top lintel (height 3..5).
      let frameValid = false;
      for (let topH = 4; topH <= 6; topH++) {
        const t1 = bot.blockAt(p.offset(0, topH, 0));
        const t2 = bot.blockAt(p.offset(ax, topH, az));
        if (t1?.name === "obsidian" && t2?.name === "obsidian") {
          let sidesOk = true;
          for (let h = 1; h < topH; h++) {
            const left = bot.blockAt(p.offset(-ax, h, -az));
            const right = bot.blockAt(p.offset(ax * 2, h, az * 2));
            if (left?.name !== "obsidian" || right?.name !== "obsidian") {
              sidesOk = false;
              break;
            }
          }
          if (sidesOk) {
            frameValid = true;
            break;
          }
        }
      }
      if (frameValid) {
        seenFrames.add(fKey);
        const insidePos = p.offset(0, 1, 0);
        results.push({
          kind: "unlit_nether_frame",
          pos: insidePos,
          igniteFloorPos: p.clone(),
          distance_m: Number(insidePos.distanceTo(origin).toFixed(1)),
        });
      }
    }
  }

  return results.sort((a, b) => a.distance_m - b.distance_m).slice(0, 6);
}
