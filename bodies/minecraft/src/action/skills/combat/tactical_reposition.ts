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
import { exposedToAvatar, findNearestHostiles, type HostileInfo } from "../../../observation/read/threats.js";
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
    changed_position: boolean;
    prior_exposure: string[];
    exposed: number;
    self_damage_observed: boolean;
    nearest_m: number | null;
    ranged_lines: number;
    exits: number;
    partner_m?: number;
    disengaged: boolean;
  };
}

function nearestDistance(threats: readonly HostileInfo[]) {
  return threats.reduce((nearest, threat) => Math.min(nearest, threat.distance), Infinity);
}

function contactDistance(threats: readonly HostileInfo[]) {
  return nearestDistance(threats.filter((threat) => !threat.is_ranged || threat.is_swelling));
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
  const contactBefore = contactDistance(liveHostiles.filter(exposedToAvatar));
  const rangedLinesBefore = footingBefore.rangedLosThreatCount;
  const targetLosBefore = options.primaryTargetPos
    ? hasLineOfSightBetween(bot, startPos.offset(0, 1.62, 0), options.primaryTargetPos)
    : false;

  const player = options.partner ? bot.players[options.partner]?.entity : undefined;
  const companionEntity = player && options.store?.mobility.transit.fresh(player) !== false ? player : undefined;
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
  const nearestAfter = nearestDistance(exposed);
  const contactAfter = contactDistance(exposed);
  const rangedLinesAfter = footingAfter.rangedLosThreatCount;
  const comparable =
    tracked.length > 0 &&
    observed.every((h) => h.access !== "unknown" && (!h.is_ranged || h.has_los !== null)) &&
    tracked.every(
      (entity) =>
        entity && bot.entities[entity.id] === entity && observed.some((h) => h.id === entity.id),
    );
  const reducedExposure = comparable && rangedLinesAfter < rangedLinesBefore;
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
  // Distance can buy time against a pursuer. An open shot remains open after backing up.
  const openedGap =
    comparable &&
    Number.isFinite(contactAfter) &&
    contactAfter - contactBefore >= 1.5 &&
    rangedLinesAfter <= rangedLinesBefore;
  const moved = movedM > 0.25;
  const ok = moved && (escapedPit || reducedExposure || gainedTargetLos || openedGap || disengaged);
  if (ok) options.markProgress?.();
  const partnerDistance = companionEntity ? endPos.distanceTo(companionEntity.position) : undefined;
  const evidence = {
    changed_position: moved,
    prior_exposure: liveHostiles.filter(exposedToAvatar).flatMap(h => h.ref ? [h.ref] : []),
    exposed: exposed.length,
    self_damage_observed: damageObserved,
    ranged_lines: rangedLinesAfter,
    exits: footingAfter.walkableExits8Dir,
    nearest_m: Number.isFinite(nearestAfter) ? Number(nearestAfter.toFixed(1)) : null,
    partner_m: partnerDistance === undefined ? undefined : Number(partnerDistance.toFixed(1)),
    disengaged,
  };
  const summary = [
    `Moved ${movedM}m, height change ${climbedY}m`,
    escapedPit && "left confined footing",
    damageObserved && "took damage en route",
    gainedTargetLos && "gained line of sight",
    openedGap && "increased distance from a close threat",
    reducedExposure && "reduced ranged exposure",
    rangedLinesAfter > 0 && `${rangedLinesAfter} open firing line(s)`,
    `${evidence.exposed} reachable threats, ${evidence.exits} exits`,
    evidence.nearest_m !== null && `nearest ${evidence.nearest_m}m away`,
    evidence.partner_m !== undefined && `partner ${evidence.partner_m}m away`,
    disengaged ? "terrain now blocks the observed threats" : "safety unconfirmed",
  ]
    .filter(Boolean)
    .join(", ");
  return { ok, summary, movedM, climbedY, escapedPit, evidence };
}
