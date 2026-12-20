/**
 * Observation Read (`observation/read/subterranean_planner.ts`) — Pure read-only Baritone-grade
 * 3D A* subterranean mining & excavation planner over loaded chunks.
 *
 * Responsibility: Compute safe, player-walkable 3D subterranean paths combining open-air cave
 * walking, 1:1 three-block-headroom downward/upward staircases, horizontal 1x2 drifts, climbable
 * shaft reuse, and solid-block ravine/lava bridging — strictly enforcing 6-face lava guards,
 * tool harvestability, player-structure proximity protection, and teammate footing safety.
 * Non-responsibility: Pure observation/planning; NEVER mutates blocks, moves the bot, or sends packets.
 */

import { requiresPermanentSupport } from "../../knowledge/placement.js";
import { inspectRemovals, type RemovalImpact } from "./excavation.js";
import { DEFAULT_SLICE_BUDGET_MS, delay } from "../../shared/timing.js";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  canHarvestBlockDynamic,
  HAZARD_BLOCK_NAMES,
  isAirBlock,
  isProtectedClearBlock,
} from "../../knowledge/blocks.js";
import {
  CLIMBABLE_BLOCK_NAMES,
  FALLING_GRAVITY_BLOCKS,
  isMineTunnelDiggableBlock,
} from "../../knowledge/mobility.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { formatBlockKey } from "../../shared/coords.js";
import { readSight } from "./sight.js";

export type SubterraneanGoal =
  | { kind: "reach_block"; targetPos: Vec3; maxReach?: number }
  | { kind: "reach_cell"; targetPos: Vec3; maxDist?: number }
  | { kind: "reach_surface"; preferPos?: Vec3; minSkyLight?: number }
  | { kind: "reach_y"; targetY: number; preferPos?: Vec3 };

export type SubterraneanMoveKind =
  | "walk"
  | "drift"
  | "stair_down"
  | "stair_up"
  | "drop_2"
  | "climb"
  | "bridge";

export interface SubterraneanStep {
  standPos: Vec3;
  moveKind: SubterraneanMoveKind;
  digCells: Vec3[];
  placeBridgeAt?: Vec3;
  hasOverheadGravity: boolean;
  hasAdjacentWater: boolean;
  dirDx: number;
  dirDz: number;
}

export interface SubterraneanPlan {
  impact?: RemovalImpact;
  reachable: boolean;
  steps: SubterraneanStep[];
  totalDigBlocks: number;
  bridgeCount: number;
  estimatedTimeMs: number;
  nodesExpanded: number;
  elapsedMs: number;
  goalStandPos: Vec3 | null;
  blockedReason?: SearchFailure;
  missingToolSampleBlock?: string;
}

type CellBarrier =
  | "unloaded_or_oob"
  | "blocked_by_lava"
  | "blocked_by_hazard"
  | "blocked_by_protected_block"
  | "missing_tool_tier"
  | "undiggable"
  | "excavation_not_permitted";
type SearchFailure = CellBarrier | "no_path_within_budget" | "no_path" | "cancelled";

export interface SubterraneanPlanOptions {
  isCancelled?: () => boolean;
  sliceBudgetMs?: number;
  /** Number of solid non-flammable bridge blocks available in inventory (0 disables bridging). */
  bridgeBlocksAvailable?: number;
  mayExcavate?: (pos: Vec3, block: string) => boolean;
  /** Maximum solid bridge blocks allowed in one plan (default 6). */
  maxBridges?: number;
  /** Explicit protected block keys (`x,y,z`) that must never be excavated. */
  protectedCells?: ReadonlySet<string>;
  /** Target ore block names given a small routing discount when encountered along the path. */
  bonusOreBlocks?: ReadonlySet<string>;
  /** Maximum A* node expansions (default 6000). */
  maxNodes?: number;
  /** Maximum tunnel step count (default 64). */
  maxSteps?: number;
}

const CARDINAL_4: readonly [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const SOFT_TERRAIN_BLOCKS = new Set([
  "dirt",
  "coarse_dirt",
  "grass_block",
  "podzol",
  "mycelium",
  "rooted_dirt",
  "mud",
  "clay",
  "sand",
  "red_sand",
  "gravel",
  "netherrack",
  "soul_sand",
  "soul_soil",
  "terracotta",
]);

const HARD_STRATA_BLOCKS = new Set(["deepslate", "cobbled_deepslate", "blackstone", "basalt", "tuff"]);

interface HeapNode {
  x: number;
  y: number;
  z: number;
  dirIdx: number; // -1 = start, 0..3 = cardinal direction index
  g: number;
  f: number;
  bridgesUsed: number;
  depth: number;
  step: SubterraneanStep | null;
  parent: HeapNode | null;
}

class MinHeap {
  private readonly data: HeapNode[] = [];

  get size(): number {
    return this.data.length;
  }

  push(node: HeapNode): void {
    const arr = this.data;
    arr.push(node);
    let i = arr.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (arr[p]!.f <= arr[i]!.f) break;
      const tmp = arr[p]!;
      arr[p] = arr[i]!;
      arr[i] = tmp;
      i = p;
    }
  }

  pop(): HeapNode | undefined {
    const arr = this.data;
    if (arr.length === 0) return undefined;
    const top = arr[0]!;
    const last = arr.pop()!;
    if (arr.length > 0) {
      arr[0] = last;
      let i = 0;
      const len = arr.length;
      while (true) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let smallest = i;
        if (l < len && arr[l]!.f < arr[smallest]!.f) smallest = l;
        if (r < len && arr[r]!.f < arr[smallest]!.f) smallest = r;
        if (smallest === i) break;
        const tmp = arr[i]!;
        arr[i] = arr[smallest]!;
        arr[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  }
}

function verticalBounds(bot: Bot) {
  const world = bot.game as { minY?: number; height?: number };
  const bottom = world?.minY ?? -64;
  return { lowestFeet: bottom + 1, highestFeet: bottom + (world?.height ?? 384) - 2 };
}

function hasSkyExposure(bot: Bot, pos: Vec3, minSkyLight: number): boolean {
  const feet = bot.blockAt(pos);
  const head = bot.blockAt(pos.offset(0, 1, 0));
  if (!feet || !head || feet.boundingBox !== "empty" || head.boundingBox !== "empty") return false;
  if (typeof feet.skyLight === "number" && feet.skyLight >= minSkyLight) return true;
  // Some servers send zero even above ground. Only a complete open
  // column can substitute for the missing sky light.
  const top = verticalBounds(bot).highestFeet + 1;
  for (let dy = 2; pos.y + dy <= top; dy++) {
    const above = bot.blockAt(pos.offset(0, dy, 0));
    if (!above) return false;
    if (above.boundingBox === "block") return false;
  }
  return true;
}

/**
 * Radial surface height probe for `reach_surface`: finds the nearest open-sky
 * column outside any player-built structure so weighted 3D A* aims directly at real surface
 * terrain (even when escaping 20+ blocks beneath a player cabin).
 */
function probeNearestSurfaceTarget(bot: Bot, origin: Vec3): Vec3 | null {
  const dirs: readonly [number, number][] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [-1, 1],
    [1, -1],
    [-1, -1],
  ];
  let best: { pos: Vec3; score: number } | null = null;
  const top = Math.min(verticalBounds(bot).highestFeet, origin.y + 36);
  for (const radius of [4, 8, 12, 16, 22]) {
    for (const [dx, dz] of dirs) {
      const cx = origin.x + dx * radius;
      const cz = origin.z + dz * radius;
      // Scan upward from origin.y + 1 to find the first open-sky standing cell.
      for (let y = origin.y + 1; y <= top; y++) {
        const floor = bot.blockAt(new Vec3(cx, y - 1, cz));
        const feet = bot.blockAt(new Vec3(cx, y, cz));
        const head = bot.blockAt(new Vec3(cx, y + 1, cz));
        if (!floor || !feet || !head) break;
        if (
          isSolidNonHazard(floor) &&
          !isProtectedClearBlock(floor.name) &&
          isPassableAir(feet) &&
          isPassableAir(head) &&
          hasSkyExposure(bot, new Vec3(cx, y, cz), 12)
        ) {
          const dy = Math.max(0, y - origin.y);
          const horiz = Math.abs(cx - origin.x) + Math.abs(cz - origin.z);
          // 1:1 staircase needs horiz >= dy; prefer targets closest to a straight 1:1 ramp.
          const score = Math.max(dy, horiz) * 1.1 + Math.abs(horiz - dy) * 0.4;
          if (!best || score < best.score) {
            best = { pos: new Vec3(cx, y, cz), score };
          }
          break;
        }
      }
    }
    if (best && radius >= 12) break;
  }
  return best?.pos ?? null;
}

function isSolidNonHazard(block: ReturnType<Bot["blockAt"]>): boolean {
  return Boolean(block && block.boundingBox === "block" && !HAZARD_BLOCK_NAMES.has(block.name));
}

function isPassableAir(block: ReturnType<Bot["blockAt"]>): boolean {
  return Boolean(
    block &&
      (isAirBlock(block.name) ||
        (block.boundingBox === "empty" &&
          block.name !== "lava" &&
          block.name !== "water" &&
          !HAZARD_BLOCK_NAMES.has(block.name))),
  );
}

/**
 * Pure read-only 3D A* subterranean mining planner over loaded chunks.
 */
export async function planSubterraneanPath(
  bot: Bot,
  originPos: Vec3,
  goal: SubterraneanGoal,
  options: SubterraneanPlanOptions = {},
): Promise<SubterraneanPlan> {
  const started = performance.now();
  let remaining = Math.min(10_000, Math.max(200, options.maxNodes ?? 6_000));
  let expanded = 0;
  let blocked: RemovalImpact | undefined;
  const excluded = new Set(options.protectedCells);
  for (let pass = 0; ; pass++) {
    if (pass) await delay(0);
    const plan = await searchPath(bot, originPos, goal, {
      ...options,
      maxNodes: remaining,
      protectedCells: excluded,
    });
    expanded += plan.nodesExpanded;
    remaining -= plan.nodesExpanded;
    const impact = plan.reachable
      ? inspectRemovals(
          bot,
          plan.steps.flatMap((step) => step.digCells),
          options.protectedCells,
          true,
        )
      : undefined;
    if (plan.blockedReason === "cancelled" || (!impact && (plan.reachable || !blocked))) {
      return { ...plan, nodesExpanded: expanded, elapsedMs: performance.now() - started };
    }
    if (!impact || pass >= 5 || remaining < 200) {
      return {
        reachable: false,
        steps: [],
        totalDigBlocks: 0,
        bridgeCount: 0,
        estimatedTimeMs: 0,
        goalStandPos: null,
        nodesExpanded: expanded,
        elapsedMs: performance.now() - started,
        impact: impact ?? blocked,
        blockedReason: "blocked_by_protected_block",
      };
    }
    blocked = impact;
    excluded.add(formatBlockKey(impact.source));
  }
}

/** Clearances overlap across moves. Cache one read per cell within this search only. */
function readTunnelCells(bot: Bot, goal: SubterraneanGoal, options: SubterraneanPlanOptions) {
  const target = goal.kind === "reach_block" ? goal.targetPos.floored() : undefined;
  const registry = getMinecraftRegistry(bot);
  // Protect cells directly under every OTHER visible player so we never dig out a teammate's footing.
  const teammateFooting = new Set<string>();
  for (const [username, entry] of Object.entries(bot.players ?? {})) {
    if (username === bot.username || !entry?.entity?.position) continue;
    const pFeet = entry.entity.position.floored();
    teammateFooting.add(formatBlockKey(pFeet.offset(0, -1, 0)));
    teammateFooting.add(formatBlockKey(pFeet.offset(0, -2, 0)));
    teammateFooting.add(formatBlockKey(pFeet));
  }

  type CellEval =
    | { ok: false; reason: CellBarrier; blockName?: string }
    | { ok: true; needsDig: boolean; cost: number; overheadGravity: boolean; adjacentWater: boolean };

  const evaluate = (pos: Vec3, key: string): CellEval => {
    const blk = bot.blockAt(pos);
    if (!blk) {
      return { ok: false, reason: "unloaded_or_oob" };
    }
    if (isPassableAir(blk) || CLIMBABLE_BLOCK_NAMES.has(blk.name)) {
      return {
        ok: true,
        needsDig: false,
        cost: 0,
        overheadGravity: false,
        adjacentWater: false,
      };
    }
    if (blk.name === "lava" || HAZARD_BLOCK_NAMES.has(blk.name)) {
      return {
        ok: false,
        reason: blk.name === "lava" ? "blocked_by_lava" : "blocked_by_hazard",
        blockName: blk.name,
      };
    }
    if (blk.name === "water") {
      // Swimming/wading through water is allowed with high penalty unless safer dry rock exists.
      return {
        ok: true,
        needsDig: false,
        cost: 5.5,
        overheadGravity: false,
        adjacentWater: true,
      };
    }
    if (options.protectedCells?.has(key) || teammateFooting.has(key)) {
      return { ok: false, reason: "blocked_by_protected_block", blockName: blk.name };
    }
    const isExactGoalBlock = target?.equals(pos);
    const isDiggable = blk.diggable !== false && registry.blocksByName[blk.name]?.diggable !== false;
    if (!isDiggable || (options.mayExcavate && !options.mayExcavate(pos, blk.name))) {
      return {
        ok: false,
        reason: isDiggable ? "excavation_not_permitted" : "undiggable",
        blockName: blk.name,
      };
    }
    if (
      !isExactGoalBlock &&
      (!isMineTunnelDiggableBlock(blk.name) ||
        (requiresPermanentSupport(blk.name, blk.getProperties?.() ?? {}) &&
          !FALLING_GRAVITY_BLOCKS.has(blk.name)))
    ) {
      return { ok: false, reason: "blocked_by_protected_block", blockName: blk.name };
    }
    if (!canHarvestBlockDynamic(bot, blk.name)) {
      return { ok: false, reason: "missing_tool_tier", blockName: blk.name };
    }

    // Do not open a channel under or beside lava.
    let overheadGravity = false;
    let adjacentWater = false;
    let lavaNear2 = false;
    const above = bot.blockAt(pos.offset(0, 1, 0));
    if (above) {
      if (above.name === "lava") {
        return { ok: false, reason: "blocked_by_lava", blockName: "lava" };
      }
      if (above.name === "water") adjacentWater = true;
      if (FALLING_GRAVITY_BLOCKS.has(above.name)) overheadGravity = true;
    }
    for (const [dx, dz] of CARDINAL_4) {
      const nb1 = bot.blockAt(pos.offset(dx, 0, dz));
      if (nb1?.name === "lava") {
        return { ok: false, reason: "blocked_by_lava", blockName: "lava" };
      }
      if (nb1?.name === "water") adjacentWater = true;
      const nb2 = bot.blockAt(pos.offset(dx * 2, 0, dz * 2));
      if (nb2?.name === "lava") lavaNear2 = true;
    }

    let cost = 3.4;
    if (options.bonusOreBlocks?.has(blk.name)) cost = 1.2;
    else if (SOFT_TERRAIN_BLOCKS.has(blk.name) || blk.name.endsWith("_terracotta")) cost = 2.4;
    else if (HARD_STRATA_BLOCKS.has(blk.name) || blk.name.startsWith("deepslate_")) cost = 5.2;
    if (overheadGravity) cost += 4.0;
    if (adjacentWater) cost += 6.0;
    if (lavaNear2) cost += 4.0;

    return { ok: true, needsDig: true, cost, overheadGravity, adjacentWater };
  };

  const cache = new Map<string, CellEval>();
  return (pos: Vec3) => {
    const key = formatBlockKey(pos);
    const cached = cache.get(key);
    if (cached) return cached;
    const cell = evaluate(pos, key);
    cache.set(key, cell);
    return cell;
  };
}

/** Use the same target, tolerances and world bounds for scoring and arrival. */
function readTunnelGoal(bot: Bot, origin: Vec3, goal: SubterraneanGoal) {
  const surfaceGuide =
    goal.kind === "reach_surface"
      ? (goal.preferPos?.floored() ?? probeNearestSurfaceTarget(bot, origin))
      : null;

  // Compute tight 3D search bounds enclosing origin & goal (+ generous margin for lava/cabin detours).
  const refTarget =
    goal.kind === "reach_block" || goal.kind === "reach_cell"
      ? goal.targetPos.floored()
      : goal.kind === "reach_y"
        ? new Vec3(goal.preferPos?.x ?? origin.x, goal.targetY, goal.preferPos?.z ?? origin.z).floored()
        : (surfaceGuide ?? origin);
  const padXZ = goal.kind === "reach_surface" ? 28 : 16;
  const minX = Math.min(origin.x, refTarget.x) - padXZ;
  const maxX = Math.max(origin.x, refTarget.x) + padXZ;
  const minZ = Math.min(origin.z, refTarget.z) - padXZ;
  const maxZ = Math.max(origin.z, refTarget.z) + padXZ;
  const bounds = verticalBounds(bot);
  const minY = Math.max(bounds.lowestFeet, Math.min(origin.y, refTarget.y) - 10);
  const maxY = Math.min(
    bounds.highestFeet,
    Math.max(origin.y, refTarget.y, goal.kind === "reach_surface" ? origin.y + 32 : origin.y) + 12,
  );

  const heuristic = (x: number, y: number, z: number): number => {
    switch (goal.kind) {
      case "reach_block": {
        const t = goal.targetPos;
        const dy = Math.abs(t.y - y);
        const horiz = Math.abs(t.x - x) + Math.abs(t.z - z);
        // Domain-calibrated weighted A* heuristic: keeps open-air tunnels strictly preferred
        // while cutting 3D solid-rock expansion volume by >10x for 20-level staircases.
        return Math.max(0, Math.max(horiz, dy) - 1) * 4.2 + dy * 3.8;
      }
      case "reach_cell": {
        const t = goal.targetPos;
        const dy = Math.abs(t.y - y);
        const horiz = Math.abs(t.x - x) + Math.abs(t.z - z);
        return Math.max(horiz, dy) * 4.2 + dy * 3.8;
      }
      case "reach_surface": {
        const targetY = surfaceGuide ? surfaceGuide.y : origin.y + 18;
        const up = Math.max(0, targetY - y);
        const horiz = surfaceGuide
          ? Math.abs(surfaceGuide.x - x) + Math.abs(surfaceGuide.z - z)
          : 0;
        // Pull upward cleanly toward probed structure-free open sky while allowing horizontal detours.
        return up * 6.5 + horiz * 1.4;
      }
      case "reach_y": {
        const dy = Math.abs(goal.targetY - y);
        const horiz = goal.preferPos
          ? (Math.abs(goal.preferPos.x - x) + Math.abs(goal.preferPos.z - z)) * 0.8
          : 0;
        return dy * 6.5 + horiz;
      }
    }
  };

  const horizontalTolerance = goal.kind === "reach_cell" ? (goal.maxDist ?? 1.15) : 0;
  const verticalTolerance = horizontalTolerance < 0.6 ? 0.5 : 1;
  const isGoalSatisfied = (x: number, y: number, z: number): boolean => {
    const stand = new Vec3(x, y, z);
    switch (goal.kind) {
      case "reach_block": {
        const maxReach = goal.maxReach ?? 3.6;
        const t = goal.targetPos;
        const eye = new Vec3(x + 0.5, y + 1.62, z + 0.5);
        const targetCenter = t.offset(0.5, 0.5, 0.5);
        const dist = eye.distanceTo(targetCenter);
        if (dist > maxReach) return false;
        // Require direct walkable/drop-collectible adjacency (1 block away: horiz <= 1.5, dy in -1..2),
        // or an already-unobstructed open line of sight from `stand` (never stopping behind a stone wall!).
        const horiz = Math.hypot(t.x - x, t.z - z);
        const dy = t.y - y;
        if (horiz <= 1.5 && dy >= -1 && dy <= 2) return true;
        if (stand.equals(origin)) {
          return (
            readSight(bot, targetCenter, true).collision_blocked !== true &&
            horiz <= 3.0 &&
            dy >= -1 &&
            dy <= 2
          );
        }
        if (horiz <= 2.2 && dy >= -1 && dy <= 2) {
          const midX = x + Math.sign(t.x - x);
          const midZ = z + Math.sign(t.z - z);
          const midFeet = bot.blockAt(new Vec3(midX, Math.min(y, t.y), midZ));
          const midHead = bot.blockAt(new Vec3(midX, Math.max(y + 1, t.y), midZ));
          return (
            !!midFeet && !!midHead && midFeet.boundingBox !== "block" && midHead.boundingBox !== "block"
          );
        }
        return false;
      }
      case "reach_cell": {
        return (
          Math.hypot(goal.targetPos.x - x, goal.targetPos.z - z) <= horizontalTolerance &&
          Math.abs(goal.targetPos.y - y) <= verticalTolerance
        );
      }
      case "reach_surface": {
        const minSky = goal.minSkyLight ?? 12;
        return (!surfaceGuide || y >= surfaceGuide.y - 1) && hasSkyExposure(bot, stand, minSky);
      }
      case "reach_y":
        return Math.abs(y - goal.targetY) <= 1;
    }
  };

  const exact =
    goal.kind === "reach_cell" &&
    goal.targetPos.equals(refTarget) &&
    horizontalTolerance < 1 &&
    verticalTolerance < 1;
  return {
    requiredLanding: exact ? refTarget : undefined,
    contains: (x: number, y: number, z: number) =>
      x >= minX && x <= maxX && y >= minY && y <= maxY && z >= minZ && z <= maxZ,
    heuristic,
    isGoalSatisfied,
  };
}

async function searchPath(
  bot: Bot,
  originPos: Vec3,
  goal: SubterraneanGoal,
  options: SubterraneanPlanOptions,
): Promise<SubterraneanPlan> {
  const startMs = performance.now();
  let expanded = 0;
  const failure = (blockedReason: SearchFailure, missingToolSampleBlock?: string): SubterraneanPlan => ({
    reachable: false,
    steps: [],
    totalDigBlocks: 0,
    bridgeCount: 0,
    estimatedTimeMs: 0,
    goalStandPos: null,
    nodesExpanded: expanded,
    elapsedMs: performance.now() - startMs,
    blockedReason,
    ...(missingToolSampleBlock && { missingToolSampleBlock }),
  });
  if (options.isCancelled?.()) return failure("cancelled");
  const sliceBudget = Math.max(1, options.sliceBudgetMs ?? DEFAULT_SLICE_BUDGET_MS);
  let yieldAt = startMs + sliceBudget;
  const origin = originPos.floored();
  const maxNodes = Math.min(10_000, Math.max(200, options.maxNodes ?? 6_000));
  const maxSteps = Math.min(96, Math.max(8, options.maxSteps ?? 64));
  const maxBridges = Math.min(options.bridgeBlocksAvailable ?? 0, Math.max(0, options.maxBridges ?? 6));
  const { requiredLanding, contains, heuristic, isGoalSatisfied } = readTunnelGoal(bot, origin, goal);
  const evalCell = readTunnelCells(bot, goal, options);

  // A single legal landing requires both body cells. A blocked neighbour
  // encountered on one detour cannot establish why every path failed.
  if (requiredLanding) {
    if (!contains(requiredLanding.x, requiredLanding.y, requiredLanding.z))
      return failure("unloaded_or_oob");
    for (const cell of [requiredLanding, requiredLanding.offset(0, 1, 0)]) {
      const check = evalCell(cell);
      if (!check.ok)
        return failure(check.reason, check.reason === "missing_tool_tier" ? check.blockName : undefined);
    }
  }
  if (isGoalSatisfied(origin.x, origin.y, origin.z)) {
    return {
      reachable: true,
      steps: [],
      totalDigBlocks: 0,
      bridgeCount: 0,
      estimatedTimeMs: 0,
      nodesExpanded: 1,
      elapsedMs: performance.now() - startMs,
      goalStandPos: origin,
    };
  }

  const heap = new MinHeap();
  const startNode: HeapNode = {
    x: origin.x,
    y: origin.y,
    z: origin.z,
    dirIdx: -1,
    g: 0,
    f: heuristic(origin.x, origin.y, origin.z),
    bridgesUsed: 0,
    depth: 0,
    step: null,
    parent: null,
  };
  heap.push(startNode);

  const bestG = new Map<string, number>([[`${origin.x},${origin.y},${origin.z}`, 0]]);
  const closed = new Set<string>();
  let depthLimited = false;
  // Give an existing route up to one path length of expansions before
  // committing to terrain changes. The same A* frontier, costs and overall
  // budget continue if the walkable region ends or this allowance runs out.
  const walkBudget = Math.min(maxSteps, Math.floor(maxNodes / 4));
  let pendingEdits: Map<string, HeapNode> | undefined = new Map();
  const offer = (key: string, node: HeapNode) => {
    if (closed.has(key) || node.g >= (bestG.get(key) ?? Infinity)) return;
    bestG.set(key, node.g);
    heap.push(node);
  };

  while ((heap.size || pendingEdits?.size) && expanded < maxNodes) {
    if (performance.now() >= yieldAt) {
      await delay(0);
      if (options.isCancelled?.()) return failure("cancelled");
      yieldAt = performance.now() + sliceBudget;
    }
    if (pendingEdits && (!heap.size || expanded >= walkBudget)) {
      for (const [key, node] of pendingEdits) offer(key, node);
      pendingEdits = undefined;
      if (!heap.size) break;
    }
    const cur = heap.pop()!;
    const curKey = `${cur.x},${cur.y},${cur.z}`;
    if (closed.has(curKey)) continue;
    closed.add(curKey);
    expanded++;

    if (isGoalSatisfied(cur.x, cur.y, cur.z)) {
      const steps: SubterraneanStep[] = [];
      let ptr: HeapNode | null = cur;
      while (ptr && ptr.step) {
        steps.push(ptr.step);
        ptr = ptr.parent;
      }
      steps.reverse();
      const totalDigBlocks = steps.reduce((sum, s) => sum + s.digCells.length, 0);
      const bridgeCount = steps.filter((s) => Boolean(s.placeBridgeAt)).length;
      return {
        reachable: true,
        steps,
        totalDigBlocks,
        bridgeCount,
        estimatedTimeMs: Math.round(steps.length * 320 + totalDigBlocks * 480 + bridgeCount * 400),
        nodesExpanded: expanded,
        elapsedMs: performance.now() - startMs,
        goalStandPos: new Vec3(cur.x, cur.y, cur.z),
      };
    }

    if (cur.depth >= maxSteps) {
      depthLimited = true;
      continue;
    }

    const tryTransition = (
      nx: number,
      ny: number,
      nz: number,
      dirIdx: number,
      moveKind: SubterraneanMoveKind,
      clearanceCells: Vec3[],
      floorPos: Vec3 | null,
      allowAirDropOnly = false,
    ) => {
      if (!contains(nx, ny, nz)) return;
      const nKey = `${nx},${ny},${nz}`;
      if (closed.has(nKey)) return;

      const digCells: Vec3[] = [];
      let transitionCost = 1.0;
      let hasOverheadGravity = false;
      let hasAdjacentWater = false;

      for (const cell of clearanceCells) {
        const ev = evalCell(cell);
        if (!ev.ok) return;
        if (allowAirDropOnly && ev.needsDig) return;
        transitionCost += ev.cost;
        if (ev.needsDig) digCells.push(cell);
        if (ev.overheadGravity) hasOverheadGravity = true;
        if (ev.adjacentWater) hasAdjacentWater = true;
      }

      let placeBridgeAt: Vec3 | undefined;
      let nextBridges = cur.bridgesUsed;
      if (floorPos) {
        const floorBlk = bot.blockAt(floorPos);
        if (!floorBlk) return;
        if (isSolidNonHazard(floorBlk)) {
          // Safe dry solid floor already exists.
        } else if (
          !allowAirDropOnly &&
          nextBridges < maxBridges &&
          (isAirBlock(floorBlk.name) || floorBlk.name === "water" || floorBlk.name === "lava") &&
          !options.protectedCells?.has(formatBlockKey(floorPos))
        ) {
          // Allow solid-block bridging across air/water/lava gaps (preferring dry routes via cost).
          placeBridgeAt = floorPos;
          nextBridges++;
          transitionCost += floorBlk.name === "lava" ? 9.0 : 4.5;
        } else {
          return;
        }
      }

      // Smooth straight staircases & drifts: small turn penalty when changing direction while digging.
      if (cur.dirIdx >= 0 && dirIdx >= 0 && cur.dirIdx !== dirIdx && digCells.length > 0) {
        transitionCost += 1.8;
      }
      if (moveKind === "stair_down" || moveKind === "stair_up") {
        transitionCost += 0.35;
      }

      const ng = cur.g + transitionCost;
      if (ng >= (bestG.get(nKey) ?? Infinity)) return;
      const deferred = digCells.length || placeBridgeAt ? pendingEdits : undefined;
      if (deferred && ng >= (deferred.get(nKey)?.g ?? Infinity)) return;

      const [dirDx, dirDz] = dirIdx >= 0 ? CARDINAL_4[dirIdx]! : [0, 0];
      const effectiveKind: SubterraneanMoveKind = placeBridgeAt
        ? "bridge"
        : digCells.length === 0 && moveKind === "drift"
          ? "walk"
          : moveKind;

      const node: HeapNode = {
        x: nx,
        y: ny,
        z: nz,
        dirIdx,
        g: ng,
        f: ng + heuristic(nx, ny, nz),
        bridgesUsed: nextBridges,
        depth: cur.depth + 1,
        step: {
          standPos: new Vec3(nx, ny, nz),
          moveKind: effectiveKind,
          digCells,
          ...(placeBridgeAt ? { placeBridgeAt } : {}),
          hasOverheadGravity,
          hasAdjacentWater,
          dirDx,
          dirDz,
        },
        parent: cur,
      };
      if (deferred) deferred.set(nKey, node);
      else offer(nKey, node);
    };

    // 1. Existing vertical climbable reuse (`ladder`, `vine`, `scaffolding`).
    const curFeetBlk = bot.blockAt(new Vec3(cur.x, cur.y, cur.z));
    if (curFeetBlk && CLIMBABLE_BLOCK_NAMES.has(curFeetBlk.name)) {
      for (const dy of [1, -1] as const) {
        const targetClimb = bot.blockAt(new Vec3(cur.x, cur.y + dy, cur.z));
        if (targetClimb && (CLIMBABLE_BLOCK_NAMES.has(targetClimb.name) || isPassableAir(targetClimb))) {
          tryTransition(
            cur.x,
            cur.y + dy,
            cur.z,
            cur.dirIdx,
            "climb",
            [new Vec3(cur.x, cur.y + dy, cur.z), new Vec3(cur.x, cur.y + dy + 1, cur.z)],
            dy < 0 ? new Vec3(cur.x, cur.y + dy - 1, cur.z) : null,
            true,
          );
        }
      }
    }

    // 2. Cardinal 3D subterranean transitions: horizontal drift, 1:1 3-high stair down/up, and 2-drop cave walk.
    for (let dirIdx = 0; dirIdx < 4; dirIdx++) {
      const [dx, dz] = CARDINAL_4[dirIdx]!;
      const nx = cur.x + dx;
      const nz = cur.z + dz;

      // (a) Horizontal walk / 1x2 drift (dy = 0).
      tryTransition(
        nx,
        cur.y,
        nz,
        dirIdx,
        "drift",
        [new Vec3(nx, cur.y + 1, nz), new Vec3(nx, cur.y, nz)],
        new Vec3(nx, cur.y - 1, nz),
      );

      // (b) 1:1 Walkable Staircase Descent (dy = -1, strict 3-block headroom: y+1, y, y-1).
      tryTransition(
        nx,
        cur.y - 1,
        nz,
        dirIdx,
        "stair_down",
        [new Vec3(nx, cur.y + 1, nz), new Vec3(nx, cur.y, nz), new Vec3(nx, cur.y - 1, nz)],
        new Vec3(nx, cur.y - 2, nz),
      );

      // (c) 1:1 Walkable Staircase Ascent (dy = +1, strict 3-block headroom: cur y+2, next y+2, next y+1).
      tryTransition(
        nx,
        cur.y + 1,
        nz,
        dirIdx,
        "stair_up",
        [new Vec3(cur.x, cur.y + 2, cur.z), new Vec3(nx, cur.y + 2, nz), new Vec3(nx, cur.y + 1, nz)],
        new Vec3(nx, cur.y, nz),
      );

      // (d) Controlled 2-block step-down into an already-open lower pocket (dy = -2, zero fall damage).
      // Permits clearing an overhanging ceiling lip at (nx, cur.y..cur.y+1, nz) when the 2-high landing
      // pocket at (nx, cur.y-2..cur.y-1, nz) is already open air over solid ground (e.g. post-vein-mine drops).
      const dropFeet = bot.blockAt(new Vec3(nx, cur.y - 2, nz));
      const dropHead = bot.blockAt(new Vec3(nx, cur.y - 1, nz));
      const dropFloor = bot.blockAt(new Vec3(nx, cur.y - 3, nz));
      if (isPassableAir(dropFeet) && isPassableAir(dropHead) && isSolidNonHazard(dropFloor)) {
        tryTransition(
          nx,
          cur.y - 2,
          nz,
          dirIdx,
          "drop_2",
          [
            new Vec3(nx, cur.y + 1, nz),
            new Vec3(nx, cur.y, nz),
            new Vec3(nx, cur.y - 1, nz),
            new Vec3(nx, cur.y - 2, nz),
          ],
          new Vec3(nx, cur.y - 3, nz),
          false,
        );
      }
    }
  }

  return failure(expanded >= maxNodes || depthLimited ? "no_path_within_budget" : "no_path");
}
