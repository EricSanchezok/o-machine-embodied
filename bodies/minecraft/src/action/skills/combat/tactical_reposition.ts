/** Measure a change of exposure, footing or line of sight. No implicit construction or excavation. */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  assessCurrentFooting,
  evaluateTacticalPositions,
  hasLineOfSightBetween,
  hostilesToTacticalThreats,
  type TacticalGoalMode,
  type TacticalThreatInput,
} from "../../../observation/read/tactical_terrain.js";
import { findNearestHostiles, type HostileInfo } from "../../../observation/read/threats.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { getEntityMaxHealth } from "../../../shared/mineflayer_ext.js";
import { navigateToGoal } from "../primitives/navigation.js";

import { combatMovementOptions, COMBAT_MAX_DROP, tacticalGoal } from "./motion.js";

interface TacticalRepositionOptions {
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

interface TacticalRepositionResult {
  ok: boolean;
  summary: string;
  movedM: number;
  climbedY: number;
  escapedPit: boolean;
  evidence?: {
    exposed: number;
    self_damage_observed: boolean;
    nearest_m: number | null;
    ranged_lines: number;
    exits: number;
    partner_m?: number;
    disengaged: boolean;
  };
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

function exposedToAvatar(hostile: HostileInfo) {
  return hostile.access === "open_path" || hostile.access === "direct_los";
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
    };
  }

  const startPos = bot.entity.position.clone();
  const priorHit = options.store?.combat.recentSelfDamages.at(-1);
  const activeThreats = () =>
    findNearestHostiles(bot, 24, options.store).filter((h) => !h.is_neutral || h.is_provoked);
  const liveHostiles = activeThreats();
  const tracked = liveHostiles.map((h) => bot.entities[h.id]);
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

  const companionEntity = options.partner ? bot.players[options.partner]?.entity : undefined;
  const resolvedMode = options.goalMode ?? "reposition";
  const isRetreat = resolvedMode === "retreat";
  const candidates = evaluateTacticalPositions(bot, bot.entity.position, threats, {
    goalMode: resolvedMode,
    desiredDistance: options.desiredDistance ?? (isRetreat ? 18 : 10),
    ...(options.maxRadius !== undefined ? { maxRadius: options.maxRadius } : {}),
    maxDropDown: COMBAT_MAX_DROP,
    primaryTargetPos: options.primaryTargetPos ?? null,
    companionPos: companionEntity?.position ?? null,
    lowHealth: bot.health <= getEntityMaxHealth(bot) * 0.65,
    avoidImpactPoints: options.avoidImpactPoints,
  });
  const goal = tacticalGoal(startPos, candidates);
  if (goal) {
    await navigateToGoal(bot, goal, {
      pace: "urgent",
      ...combatMovementOptions(options.store, threats),
      timeoutMs: options.timeoutMs ?? (isRetreat ? 3_400 : 2_400),
      isCancelled: options.isCancelled,
    });
  }

  if (!bot.entity || bot.health <= 0 || options.isCancelled()) {
    return {
      ok: false,
      summary: "Reposition interrupted.",
      movedM: 0,
      climbedY: 0,
      escapedPit: false,
    };
  }

  const endPos = bot.entity.position.clone();
  const movedM = Number(endPos.distanceTo(startPos).toFixed(2));
  const climbedY = Number((endPos.y - startPos.y).toFixed(2));
  const observed = activeThreats();
  const exposed = observed.filter(exposedToAvatar);
  const footingAfter = assessCurrentFooting(bot, endPos, observed);
  const escapedPit =
    (footingBefore.isPitOrPocket && !footingAfter.isPitOrPocket) ||
    (footingBefore.overhead === "low_overhang" && footingAfter.overhead !== "low_overhang") ||
    (footingBefore.walkableExits8Dir <= 2 && footingAfter.walkableExits8Dir >= 4);
  const minThreatAfter = minDistanceToThreats(endPos, exposed);
  const threatDelta =
    Number.isFinite(minThreatBefore) && Number.isFinite(minThreatAfter)
      ? minThreatAfter - minThreatBefore
      : 0;
  const rangedLines = countRangedLosHits(bot, endPos, exposed);
  const comparable =
    tracked.length > 0 &&
    observed.every((h) => h.access !== "unknown") &&
    tracked.every(
      (entity) =>
        entity && bot.entities[entity.id] === entity && observed.some((h) => h.id === entity.id),
    );
  const brokeRangedLos = comparable && rangedLines < rangedLosBefore;
  const lastHit = options.store?.combat.recentSelfDamages.at(-1);
  const damageObserved = !!lastHit && lastHit !== priorHit;
  const gainedTargetLos =
    Boolean(options.primaryTargetPos) &&
    targetLosBefore === false &&
    hasLineOfSightBetween(bot, endPos.offset(0, 1.62, 0), options.primaryTargetPos!) === true;

  // A pursuer can close even a large gap. Require a verified change in access.
  const disengaged =
    comparable &&
    liveHostiles.some(exposedToAvatar) &&
    observed.every((h) => h.access === "blocked_by_barrier");
  const openedGap = comparable && threatDelta >= 1.5 && rangedLines <= rangedLosBefore;
  const ok =
    movedM > 0.25 && (escapedPit || brokeRangedLos || gainedTargetLos || openedGap || disengaged);
  if (ok) options.markProgress?.();
  const partnerDistance = companionEntity ? endPos.distanceTo(companionEntity.position) : undefined;
  const evidence = {
    exposed: exposed.length,
    self_damage_observed: damageObserved,
    ranged_lines: rangedLines,
    exits: footingAfter.walkableExits8Dir,
    nearest_m: Number.isFinite(minThreatAfter) ? Number(minThreatAfter.toFixed(1)) : null,
    partner_m: partnerDistance === undefined ? undefined : Number(partnerDistance.toFixed(1)),
    disengaged,
  };
  const summary = [
    `Moved ${movedM}m, height change ${climbedY}m`,
    escapedPit && "left confined footing",
    damageObserved && "took damage en route",
    gainedTargetLos && "gained line of sight",
    brokeRangedLos && "reduced ranged exposure",
    `${evidence.exposed} reachable threats, ${evidence.exits} exits`,
    evidence.nearest_m !== null && `nearest ${evidence.nearest_m}m away`,
    evidence.partner_m !== undefined && `partner ${evidence.partner_m}m away`,
    disengaged ? "terrain now blocks the observed threats" : "safety unconfirmed",
  ]
    .filter(Boolean)
    .join(", ");
  return { ok, summary, movedM, climbedY, escapedPit, evidence };
}
