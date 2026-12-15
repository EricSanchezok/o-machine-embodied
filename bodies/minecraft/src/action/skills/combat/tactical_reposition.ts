/**
 * Tier-1 Combat Skill (`action/skills/combat/tactical_reposition.ts`) — Unified 3D tactical
 * repositioning, pit/crevice self-escape (block step-up + natural-lip climb), overhang exit,
 * and optional emergency single-block cover/obstacle placement.
 *
 * Strictly Tier-1: imports ONLY Tier-0 `primitives/*`, read-only `observation/read/*`,
 * `knowledge/*`, and `shared/*`. Never imports `action/arbiter.ts` or hardcodes biome/village bans.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { isAirBlock } from "../../../knowledge/blocks.js";
import {
  getBestTemporaryTraversalMaterial,
  isMineTunnelDiggableBlock,
} from "../../../knowledge/mobility.js";
import { readInventory } from "../../../observation/read/inventory.js";
import { planSubterraneanPath } from "../../../observation/read/subterranean_planner.js";
import {
  assessCurrentFooting,
  evaluateTacticalPositions,
  hasLineOfSightBetween,
  hostilesToTacticalThreats,
  isSafeStandingCell,
  type TacticalGoalMode,
  type TacticalThreatInput,
} from "../../../observation/read/tactical_terrain.js";
import { findNearestHostiles } from "../../../observation/read/threats.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { formatBlockKey } from "../../../shared/coords.js";
import { delay } from "../../../shared/timing.js";
import { aimImmediate } from "../../kinematics.js";
import {
  digBlockWithTimeout,
  equipBestToolForBlock,
  placeBlockAtPosition,
} from "../primitives/blocks.js";
import { navigateToGoal } from "../primitives/navigation.js";
import {
  isSafeTemporaryPlacementCell,
  pillarUp,
  safeDescend,
} from "../primitives/traversal_primitives.js";

const { goals } = pathfinderPkg;

export interface TacticalRepositionOptions {
  store?: ObservationStore;
  threats?: readonly TacticalThreatInput[];
  goalMode?: TacticalGoalMode;
  primaryTargetPos?: Vec3 | null;
  desiredDistance?: number;
  maxRadius?: number;
  timeoutMs?: number;
  allowTerrainEscape?: boolean;
  avoidImpactPoints?: readonly Vec3[];
  isCancelled: () => boolean;
  markProgress?: () => void;
}

export interface TacticalRepositionResult {
  ok: boolean;
  summary: string;
  movedM: number;
  climbedY: number;
  escapedPit: boolean;
  usedTerrainAction: "none" | "step_up" | "natural_lip_cut";
  targetPos: Vec3 | null;
}

function minDistanceToThreats(pos: Vec3, threats: readonly TacticalThreatInput[]): number {
  if (threats.length === 0) return Number.POSITIVE_INFINITY;
  let best = Number.POSITIVE_INFINITY;
  for (const t of threats) {
    const d = pos.distanceTo(t.pos);
    if (d < best) best = d;
  }
  return best;
}

function countRangedLosHits(bot: Bot, pos: Vec3, threats: readonly TacticalThreatInput[]): number {
  const eye = pos.offset(0, 1.62, 0);
  let count = 0;
  for (const t of threats) {
    if (!t.is_ranged) continue;
    if (hasLineOfSightBetween(bot, eye, t.pos.offset(0, 1.35, 0)) !== false) {
      count++;
    }
  }
  return count;
}

/**
 * Steps quickly onto `standPos` during an emergency 3D pit-lip escape (no 10s pathfinder wait).
 */
async function stepOntoEscapeCell(
  bot: Bot,
  standPos: Vec3,
  isCancelled: () => boolean,
): Promise<boolean> {
  if (!bot.entity || isCancelled()) return false;
  const targetCenter = standPos.offset(0.5, 0, 0.5);
  const deadline = Date.now() + 1_100;
  const needsJump = standPos.y > Math.floor(bot.entity.position.y);
  try {
    while (!isCancelled() && Date.now() < deadline && bot.entity) {
      const pos = bot.entity.position;
      const horiz = Math.hypot(targetCenter.x - pos.x, targetCenter.z - pos.z);
      const dy = standPos.y - pos.y;
      if (horiz <= 0.55 && Math.abs(dy) <= 0.65 && bot.entity.onGround) {
        return true;
      }
      await aimImmediate(bot, standPos.offset(0.5, 0.5, 0.5));
      bot.setControlState("forward", true);
      bot.setControlState("sprint", horiz > 1.2);
      bot.setControlState("jump", needsJump || dy > 0.25);
      await delay(45);
    }
    if (!bot.entity) return false;
    return (
      Math.hypot(targetCenter.x - bot.entity.position.x, targetCenter.z - bot.entity.position.z) <=
        0.95 && Math.abs(standPos.y - bot.entity.position.y) <= 0.85
    );
  } finally {
    try {
      bot.setControlState("forward", false);
      bot.setControlState("sprint", false);
      bot.setControlState("jump", false);
    } catch {
      // Ignore disconnect errors.
    }
  }
}

/**
 * Executes a fast 3D pit/crevice escape when walkable pathfinding cannot climb out:
 * - Strategy A (0.4-1.2s): Jump-place 1-2 temporary blocks underfoot when headroom `+2` is clear,
 *   then step straight onto the upper rim.
 * - Strategy B (0.8-2.2s): Carve 1-3 natural stone/dirt lip blocks using `planSubterraneanPath`
 *   (automatically protecting all built blocks/doors/chests/roofs via pure material physics).
 */
async function executePitOrOverhangEscape(
  bot: Bot,
  highGroundHint: Vec3 | null,
  options: {
    store?: ObservationStore;
    isCancelled: () => boolean;
    markProgress?: () => void;
    budgetMs?: number;
  },
): Promise<"none" | "step_up" | "natural_lip_cut"> {
  if (!bot.entity || options.isCancelled()) return "none";
  const startFeet = bot.entity.position.floored();
  const budgetDeadline = Date.now() + (options.budgetMs ?? 2_200);

  // Strategy A: Fast 1-2 block temporary step-up when vertical headroom (+2) is clear.
  const cheapMaterial = getBestTemporaryTraversalMaterial(readInventory(bot).totals);
  const aboveHead = bot.blockAt(startFeet.offset(0, 2, 0));
  if (cheapMaterial && aboveHead && aboveHead.boundingBox === "empty") {
    const desiredY = highGroundHint
      ? Math.min(startFeet.y + 2, Math.max(startFeet.y + 1, highGroundHint.y))
      : startFeet.y + 2;
    const res = await pillarUp(bot, {
      material: cheapMaterial,
      targetStandY: desiredY,
      maxSteps: 2,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
      onBlockPlaced: (pos) => {
        options.store?.mobility.temporaryTraversalCells.add(formatBlockKey(pos));
      },
    });
    if (res.placed > 0 && !options.isCancelled() && bot.entity) {
      // Step sideways off the 1x1 pillar onto the first open rim cell.
      const newFeet = bot.entity.position.floored();
      let rimTarget: Vec3 | null = highGroundHint;
      for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        for (const dy of [1, 0, -1]) {
          const cand = newFeet.offset(dx, dy, dz);
          if (isSafeStandingCell(bot, cand)) {
            rimTarget = cand;
            break;
          }
        }
        if (rimTarget && rimTarget !== highGroundHint) break;
      }
      if (rimTarget) {
        await navigateToGoal(bot, new goals.GoalNear(rimTarget.x, rimTarget.y, rimTarget.z, 1.4), {
          pace: "urgent",
          maxDropDown: 2,
          timeoutMs: Math.max(600, budgetDeadline - Date.now()),
          isCancelled: options.isCancelled,
        });
      }
      return "step_up";
    }
  }

  if (options.isCancelled() || !bot.entity || Date.now() >= budgetDeadline) return "none";

  // Strategy B: Fast 1-3 step natural-lip cut (reuses 3D subterranean A* with built-block protection).
  const goal = highGroundHint
    ? ({ kind: "reach_cell", targetPos: highGroundHint, maxDist: 1.5 } as const)
    : ({ kind: "reach_surface", minSkyLight: 12 } as const);
  const plan = planSubterraneanPath(bot, bot.entity.position, goal, {
    maxSteps: 6,
    maxNodes: 900,
    bridgeBlocksAvailable: 0,
  });
  if (!plan.reachable || plan.steps.length === 0) return "none";

  let dugAny = false;
  let steppedAny = false;
  for (const step of plan.steps.slice(0, 4)) {
    if (options.isCancelled() || !bot.entity || Date.now() >= budgetDeadline) break;
    for (const cell of step.digCells) {
      if (options.isCancelled() || !bot.entity || Date.now() >= budgetDeadline) break;
      const blk = bot.blockAt(cell);
      if (!blk || isAirBlock(blk.name) || blk.boundingBox !== "block") continue;
      if (!isMineTunnelDiggableBlock(blk.name)) return dugAny ? "natural_lip_cut" : "none";
      const toolPick = await equipBestToolForBlock(bot, blk);
      if (!toolPick.ok) return dugAny ? "natural_lip_cut" : "none";
      const dug = await digBlockWithTimeout(bot, blk, options.isCancelled);
      if (!dug) break;
      dugAny = true;
      options.markProgress?.();
    }
    if (options.isCancelled() || !bot.entity) break;
    const stepped = await stepOntoEscapeCell(bot, step.standPos, options.isCancelled);
    if (stepped) {
      steppedAny = true;
      options.markProgress?.();
    } else {
      break;
    }
  }
  return dugAny || steppedAny ? "natural_lip_cut" : "none";
}

/**
 * Single-source 3D tactical reposition & retreat actuator powering in-fight `reposition` (3-8m),
 * full `retreat` (12-24m), ranged micro-peeks, and cover-seeking before eating.
 * Strictly truthful: returns `ok: true` ONLY when measurable positional or tactical improvement
 * actually occurred.
 */
export async function repositionTactically(
  bot: Bot,
  options: TacticalRepositionOptions,
): Promise<TacticalRepositionResult> {
  if (!bot.entity || options.isCancelled()) {
    return {
      ok: false,
      summary: "Reposition cancelled.",
      movedM: 0,
      climbedY: 0,
      escapedPit: false,
      usedTerrainAction: "none",
      targetPos: null,
    };
  }

  const startPos = bot.entity.position.clone();
  const liveHostiles = findNearestHostiles(bot, 22, options.store);
  const threats =
    options.threats && options.threats.length > 0
      ? options.threats
      : hostilesToTacticalThreats(liveHostiles);
  const footingBefore = assessCurrentFooting(bot, startPos, liveHostiles);
  const minThreatBefore = minDistanceToThreats(startPos, threats);
  const rangedLosBefore = countRangedLosHits(bot, startPos, threats);
  const targetLosBefore = options.primaryTargetPos
    ? hasLineOfSightBetween(bot, startPos.offset(0, 1.62, 0), options.primaryTargetPos)
    : false;

  // 1. If stranded >3.2m up on a narrow pillar/column above threats, descend safely first.
  const nearestHostile = liveHostiles[0];
  if (
    nearestHostile &&
    footingBefore.walkableExits8Dir <= 2 &&
    startPos.y - nearestHostile.pos.y > 3.2 &&
    nearestHostile.distance <= 14
  ) {
    await safeDescend(bot, {
      targetY: Math.floor(nearestHostile.pos.y),
      store: options.store,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    if (options.isCancelled() || !bot.entity) {
      return {
        ok: false,
        summary: "Reposition interrupted during safe descent.",
        movedM: 0,
        climbedY: 0,
        escapedPit: false,
        usedTerrainAction: "none",
        targetPos: null,
      };
    }
  }

  const companionEntity = Object.values(bot.players ?? {}).find(
    (p) => p.username !== bot.username && p.entity,
  )?.entity;
  const resolvedMode = options.goalMode ?? "reposition";
  const isRetreat = resolvedMode === "retreat";
  const candidates = evaluateTacticalPositions(bot, bot.entity.position, threats, {
    goalMode: resolvedMode,
    desiredDistance: options.desiredDistance ?? (isRetreat ? 18 : 10),
    ...(options.maxRadius !== undefined ? { maxRadius: options.maxRadius } : {}),
    maxDropDown: 2,
    primaryTargetPos: options.primaryTargetPos ?? null,
    companionPos: companionEntity?.position ?? null,
    lowHealth: (bot.health ?? 20) <= 13,
    avoidImpactPoints: options.avoidImpactPoints,
    maxResults: 4,
  });

  const totalTimeoutMs = options.timeoutMs ?? (isRetreat ? 3_400 : 2_400);
  const deadline = Date.now() + totalTimeoutMs;
  let chosenTarget: Vec3 | null = candidates[0]?.pos ?? footingBefore.nearestOpenHighGround?.pos ?? null;
  let usedTerrainAction: TacticalRepositionResult["usedTerrainAction"] = "none";

  // 2. Try fast walkable sprint navigation to top 2 non-step-up candidates first.
  const minMoveAccept = isRetreat ? 4.5 : 2.2;
  for (const cand of candidates.filter((c) => !c.needsStepUp).slice(0, 2)) {
    if (options.isCancelled() || !bot.entity || Date.now() >= deadline) break;
    chosenTarget = cand.pos;
    const perTryTimeout = Math.min(isRetreat ? 2_400 : 1_500, Math.max(500, deadline - Date.now()));
    const reached = await navigateToGoal(
      bot,
      new goals.GoalNear(cand.pos.x, cand.pos.y, cand.pos.z, isRetreat ? 2.0 : 1.5),
      {
        pace: "urgent",
        maxDropDown: 2,
        timeoutMs: perTryTimeout,
        isCancelled: options.isCancelled,
      },
    );
    if (reached || bot.entity.position.distanceTo(startPos) >= minMoveAccept) {
      options.markProgress?.();
      break;
    }
  }

  // 3. If trapped in a pit/pocket/overhang and walkable movement failed to break free, use 3D
  //    block step-up or natural-lip excavation to climb straight onto open ground!
  const movedAfterWalk = bot.entity ? bot.entity.position.distanceTo(startPos) : 0;
  const stillStuckInTrap =
    movedAfterWalk < 1.8 &&
    (footingBefore.isPitOrPocket ||
      footingBefore.overhead === "low_overhang" ||
      candidates[0]?.needsStepUp === true);
  if (
    options.allowTerrainEscape !== false &&
    stillStuckInTrap &&
    !options.isCancelled() &&
    bot.entity
  ) {
    const highGoal =
      candidates.find((c) => c.walkableExits >= 4)?.pos ??
      footingBefore.nearestOpenHighGround?.pos ??
      null;
    usedTerrainAction = await executePitOrOverhangEscape(bot, highGoal, {
      store: options.store,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
      budgetMs: Math.max(1_200, Math.min(2_200, deadline - Date.now() + 800)),
    });
  }

  if (!bot.entity) {
    return {
      ok: false,
      summary: "Disconnected during reposition.",
      movedM: 0,
      climbedY: 0,
      escapedPit: false,
      usedTerrainAction,
      targetPos: chosenTarget,
    };
  }

  const endPos = bot.entity.position.clone();
  const movedM = Number(endPos.distanceTo(startPos).toFixed(2));
  const climbedY = Number((endPos.y - startPos.y).toFixed(2));
  const footingAfter = assessCurrentFooting(bot, endPos, liveHostiles);
  const escapedPit =
    (footingBefore.isPitOrPocket && !footingAfter.isPitOrPocket) ||
    (footingBefore.overhead === "low_overhang" && footingAfter.overhead !== "low_overhang") ||
    (footingBefore.walkableExits8Dir <= 2 && footingAfter.walkableExits8Dir >= 4);
  const minThreatAfter = minDistanceToThreats(endPos, threats);
  const threatDelta =
    Number.isFinite(minThreatBefore) && Number.isFinite(minThreatAfter)
      ? minThreatAfter - minThreatBefore
      : 0;
  const brokeRangedLos =
    rangedLosBefore > 0 && countRangedLosHits(bot, endPos, threats) < rangedLosBefore;
  const gainedTargetLos =
    Boolean(options.primaryTargetPos) &&
    targetLosBefore === false &&
    hasLineOfSightBetween(bot, endPos.offset(0, 1.62, 0), options.primaryTargetPos!) === true;

  const ok =
    movedM >= 2.0 ||
    climbedY >= 1.5 ||
    escapedPit ||
    threatDelta >= 2.2 ||
    brokeRangedLos ||
    gainedTargetLos;

  if (ok) options.markProgress?.();

  const verb = isRetreat ? "Retreated" : "Repositioned";
  const summary = ok
    ? `${verb} ${movedM.toFixed(1)}m (dy=${climbedY >= 0 ? "+" : ""}${climbedY.toFixed(1)}${escapedPit ? ", escaped pit/overhang" : ""}${usedTerrainAction !== "none" ? `, via ${usedTerrainAction}` : ""}${brokeRangedLos ? ", broke ranged LOS" : ""}${isRetreat && footingAfter.overhead === "open_sky" && footingBefore.overhead !== "open_sky" ? ", exited to open sky" : ""}).`
    : `Could not ${isRetreat ? "retreat" : "reposition"} out of current footing (${footingBefore.walkableExits8Dir} exits, ${footingBefore.overhead}, moved ${movedM.toFixed(1)}m).`;

  return {
    ok,
    summary,
    movedM,
    climbedY,
    escapedPit,
    usedTerrainAction,
    targetPos: chosenTarget,
  };
}

/**
 * Places a single safe temporary obstacle block between the bot and a close pursuing melee threat
 * when cornered (`exits <= 2`) during urgent recovery/eating. Strictly checks
 * `isSafeTemporaryPlacementCell` and entity bounding boxes; never traps the bot itself.
 */
export async function tryPlaceTacticalObstacle(
  bot: Bot,
  threatPos: Vec3,
  options: { store?: ObservationStore; isCancelled: () => boolean; markProgress?: () => void },
): Promise<boolean> {
  if (!bot.entity || options.isCancelled()) return false;
  const material = getBestTemporaryTraversalMaterial(readInventory(bot).totals);
  if (!material) return false;

  const feet = bot.entity.position.floored();
  const dx = threatPos.x - bot.entity.position.x;
  const dz = threatPos.z - bot.entity.position.z;
  const dist = Math.hypot(dx, dz);
  if (dist < 1.35 || dist > 4.6) return false;

  const stepX = Math.abs(dx) >= Math.abs(dz) ? Math.sign(dx) : 0;
  const stepZ = Math.abs(dz) > Math.abs(dx) ? Math.sign(dz) : 0;
  const cell = feet.offset(stepX, 0, stepZ);
  if (cell.equals(feet)) return false;

  // Never place inside the threat's or bot's body hitbox.
  const cellCenter = cell.offset(0.5, 0.5, 0.5);
  if (
    Math.hypot(cellCenter.x - threatPos.x, cellCenter.z - threatPos.z) < 0.8 ||
    Math.hypot(cellCenter.x - bot.entity.position.x, cellCenter.z - bot.entity.position.z) < 0.85
  ) {
    return false;
  }
  const existing = bot.blockAt(cell);
  const floor = bot.blockAt(cell.offset(0, -1, 0));
  if (!existing || existing.boundingBox !== "empty" || !floor || floor.boundingBox !== "block") {
    return false;
  }
  if (!isSafeTemporaryPlacementCell(bot, cell)) return false;

  const placed = await placeBlockAtPosition(
    bot,
    cell,
    material,
    options.isCancelled,
    undefined,
    {},
    options.markProgress,
  );
  if (placed) {
    options.store?.mobility.temporaryTraversalCells.add(formatBlockKey(cell));
  }
  return placed;
}
