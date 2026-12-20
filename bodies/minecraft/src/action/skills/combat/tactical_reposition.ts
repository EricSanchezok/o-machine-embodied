/** Measure a change of exposure, footing or line of sight. No implicit construction or excavation. */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  assessCurrentFooting,
  evaluateTacticalPositions,
  hasLineOfSightBetween,
  hostilesToTacticalThreats,
  type TacticalGoalMode,
  type TacticalThreatInput,
} from "../../../observation/read/tactical_terrain.js";
import { findNearestHostiles } from "../../../observation/read/threats.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { navigateToGoal } from "../primitives/navigation.js";
import { safeDescend } from "../primitives/traversal_primitives.js";

const { goals } = pathfinderPkg;

export interface TacticalRepositionOptions {
  store?: ObservationStore;
  threats?: readonly TacticalThreatInput[];
  goalMode?: TacticalGoalMode;
  primaryTargetPos?: Vec3 | null;
  desiredDistance?: number;
  maxRadius?: number;
  timeoutMs?: number;
  partner?: string;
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
  evidence?: {
    exposed: number;
    nearest_m: number | null;
    ranged_lines: number;
    exits: number;
    partner_m?: number;
    disengaged: boolean;
  };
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

        targetPos: null,
      };
    }
  }

  const companionEntity = options.partner ? bot.players[options.partner]?.entity : undefined;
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
        obstacles: options.store?.mobility.obstacles,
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

  if (!bot.entity || options.isCancelled()) {
    return {
      ok: false,
      summary: "Disconnected during reposition.",
      movedM: 0,
      climbedY: 0,
      escapedPit: false,
      targetPos: chosenTarget,
    };
  }

  const endPos = bot.entity.position.clone();
  const movedM = Number(endPos.distanceTo(startPos).toFixed(2));
  const climbedY = Number((endPos.y - startPos.y).toFixed(2));
  const observed = findNearestHostiles(bot, 24, options.store);
  const exposed = observed.filter(
    (h) => !h.is_neutral && (h.access === "open_path" || h.access === "direct_los"),
  );
  const currentThreats = hostilesToTacticalThreats(exposed);
  const footingAfter = assessCurrentFooting(bot, endPos, observed);
  const escapedPit =
    (footingBefore.isPitOrPocket && !footingAfter.isPitOrPocket) ||
    (footingBefore.overhead === "low_overhang" && footingAfter.overhead !== "low_overhang") ||
    (footingBefore.walkableExits8Dir <= 2 && footingAfter.walkableExits8Dir >= 4);
  const minThreatAfter = minDistanceToThreats(endPos, currentThreats);
  const threatDelta =
    Number.isFinite(minThreatBefore) && Number.isFinite(minThreatAfter)
      ? minThreatAfter - minThreatBefore
      : 0;
  const rangedLines = countRangedLosHits(bot, endPos, currentThreats);
  const retained = liveHostiles.every((before) => observed.some((after) => after.id === before.id));
  const brokeRangedLos = retained && rangedLines < rangedLosBefore;
  const gainedTargetLos =
    Boolean(options.primaryTargetPos) &&
    targetLosBefore === false &&
    hasLineOfSightBetween(bot, endPos.offset(0, 1.62, 0), options.primaryTargetPos!) === true;

  const disengaged =
    liveHostiles.length > 0 &&
    retained &&
    rangedLines === 0 &&
    minThreatAfter > 7 &&
    !options.isCancelled();
  const ok =
    movedM > 0.25 &&
    (escapedPit ||
      brokeRangedLos ||
      gainedTargetLos ||
      (threatDelta >= 1.5 && rangedLines <= rangedLosBefore) ||
      disengaged);
  if (ok) options.markProgress?.();
  const partnerDistance = companionEntity ? endPos.distanceTo(companionEntity.position) : undefined;
  const evidence = {
    exposed: exposed.length,
    ranged_lines: rangedLines,
    exits: footingAfter.walkableExits8Dir,
    nearest_m: Number.isFinite(minThreatAfter) ? Number(minThreatAfter.toFixed(1)) : null,
    partner_m: partnerDistance === undefined ? undefined : Number(partnerDistance.toFixed(1)),
    disengaged,
  };
  const summary = [
    `Moved ${movedM}m, height change ${climbedY}m`,
    escapedPit && "left confined footing",
    gainedTargetLos && "gained line of sight",
    brokeRangedLos && "reduced ranged exposure",
    `${evidence.exposed} reachable threats, ${evidence.exits} exits`,
    evidence.partner_m !== undefined && `partner ${evidence.partner_m}m away`,
    disengaged ? "separated from observed threats" : "safety unconfirmed",
  ]
    .filter(Boolean)
    .join(", ");
  return { ok, summary, movedM, climbedY, escapedPit, evidence, targetPos: chosenTarget };
}
