/**
 * Action Ambient (`action/ambient.ts`) — Zero-world-write Smart Objects & Ambient Human Presence
 * coordinator across 8 broad ecological families.
 *
 * Responsibility:
 * - During relaxed idle (`hold`) or companion pauses (`follow` with stationary partner), discover
 *   context-relevant ambient affordances (rain shelter, campfires/hearths, cliff/sunset overlooks,
 *   friendly animals/villagers, flowers/water/crystals, workshop stations, partner activity
 *   mirroring, and underground dark-passage vigilance).
 * - Apply habituation decay, global pacing cooldowns, and a strict roam leash (`<= 5.5m` from
 *   anchor / `<= 7.5m` from partner).
 * - Preempt immediately (`< 50ms`) on threats, pinned holds, explicit gaze, or partner movement.
 *
 * Non-responsibility: NEVER breaks/places blocks, clicks windows, interacts with doors/chests,
 * equips/drops items, or overrides explicit S1/S2 actions.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { getWeatherState } from "../shared/mineflayer_ext.js";

import {
  type AffordanceKind,
  classifyAffordanceBlock,
  classifyAffordanceEntity,
  isPartnerWorkingTool,
} from "../knowledge/affordances.js";
import type { AmbientLookTarget } from "./attention.js";
import {
  evaluateAffordanceStandSpot,
  evaluateShelterEqs,
  gazeRayVector,
  hasOverheadCover,
  isConfinedSpace,
  type PartnerSpatialState,
} from "./eqs.js";

export interface AmbientActivitySummary {
  kind: AffordanceKind;
  label: string;
  mode: "glance" | "drift" | "shelter";
}

export interface AmbientUpdateInput {
  bot: Bot;
  mode: "hold" | "follow";
  anchorPos: Vec3;
  partner?: PartnerSpatialState | null;
  allowAmbientDrift: boolean;
  hasDanger: boolean;
  gazeIsNatural: boolean;
  nowMs?: number;
}

export interface AmbientUpdateResult {
  moveTo: Vec3 | null;
  lookTarget: AmbientLookTarget | null;
  crouchHold: boolean;
  activity: AmbientActivitySummary | null;
}

interface ActiveAmbientState {
  key: string;
  kind: AffordanceKind;
  label: string;
  mode: "glance" | "drift" | "shelter";
  moveTo: Vec3 | null;
  lookPos: Vec3 | null;
  entityId?: number;
  direction?: { yaw: number; pitch: number };
  crouchFriendly: boolean;
  crouchStartedAtMs: number | null;
  arrivedAtMs: number | null;
  startedAtMs: number;
  expiresAtMs: number;
}

interface CandidateAffordance {
  key: string;
  kind: AffordanceKind;
  label: string;
  score: number;
  canDrift: boolean;
  targetPos: Vec3 | null;
  lookPos: Vec3 | null;
  entityId?: number;
  direction?: { yaw: number; pitch: number };
  idealMinDist: number;
  idealMaxDist: number;
  crouchFriendly: boolean;
  durationMs: number;
}

const SCAN_INTERVAL_MS = 1_600;
const HABITUATION_COOLDOWN_MS = 60_000;
const DRIFT_COOLDOWN_MS = 11_000;
const GLANCE_COOLDOWN_MS = 5_000;
const MAX_ROAM_RADIUS = 5.5;
const MAX_PARTNER_RADIUS = 7.5;
const BRIEF_CROUCH_MS = 900;

function readTimePhase(bot: Bot): "dawn" | "day" | "dusk" | "night" {
  const raw = (bot.time as { timeOfDay?: number } | undefined)?.timeOfDay;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return "day";
  const t = ((raw % 24_000) + 24_000) % 24_000;
  if (t >= 23_000 || t < 1_000) return "dawn";
  if (t < 11_500) return "day";
  if (t < 13_500) return "dusk";
  return "night";
}

function isOverworldDimension(bot: Bot): boolean {
  const dim = String((bot.game as { dimension?: string } | undefined)?.dimension ?? "overworld")
    .toLowerCase();
  return !dim.includes("nether") && !dim.includes("end");
}

function isBotRaining(bot: Bot): boolean {
  const weather = getWeatherState(bot);
  return weather.isRaining || weather.rainState > 0 || weather.thunderState > 0;
}

function isUndergroundDark(bot: Bot, pos: Vec3): boolean {
  if (!isConfinedSpace(bot, pos)) return false;
  const block = typeof bot.blockAt === "function" ? bot.blockAt(pos.floored()) : null;
  const sky = (block as { skyLight?: number } | null)?.skyLight;
  const light = (block as { light?: number } | null)?.light;
  if (typeof sky === "number" && sky === 0 && (typeof light !== "number" || light <= 8)) {
    return true;
  }
  return pos.y < 52 && (typeof light !== "number" || light <= 7);
}

/**
 * Detects an open scenic overlook direction (sheer >= 4-block drop 4–7 blocks ahead with unobstructed
 * eye-level horizon) or dawn/dusk horizon direction outdoors.
 */
function findScenicOverlook(
  bot: Bot,
  here: Vec3,
  timePhase: "dawn" | "day" | "dusk" | "night",
  confined: boolean,
): { yaw: number; pitch: number; label: string; key: string; score: number } | null {
  if (confined || typeof bot.blockAt !== "function") return null;
  const cell = here.floored();
  const bearings = [0, Math.PI / 4, Math.PI / 2, (3 * Math.PI) / 4, Math.PI, -(3 * Math.PI) / 4, -Math.PI / 2, -Math.PI / 4];

  for (const yaw of bearings) {
    const dx = -Math.sin(yaw);
    const dz = -Math.cos(yaw);
    // Eye-level sightline 2..5 blocks ahead must be open air.
    const sight2 = bot.blockAt(here.offset(dx * 2, 1.5, dz * 2).floored());
    const sight4 = bot.blockAt(here.offset(dx * 4, 1.5, dz * 4).floored());
    if (!sight2 || sight2.boundingBox !== "empty" || !sight4 || sight4.boundingBox !== "empty") {
      continue;
    }
    // Check for >= 4-block vertical drop 5 blocks ahead.
    const probeX = Math.floor(here.x + dx * 5);
    const probeZ = Math.floor(here.z + dz * 5);
    let hasGroundWithinDrop = false;
    for (let dy = 0; dy >= -4; dy--) {
      const b = bot.blockAt(new Vec3(probeX, cell.y + dy, probeZ));
      if (b && b.boundingBox === "block") {
        hasGroundWithinDrop = true;
        break;
      }
    }
    if (!hasGroundWithinDrop) {
      return {
        yaw,
        pitch: -0.1,
        label: "scenic cliff overlook",
        key: `overlook:${Math.round(yaw * 2)}`,
        score: timePhase === "dawn" || timePhase === "dusk" ? 1.9 : 1.35,
      };
    }
  }

  // Dawn/dusk sunset horizon (East = -PI/2 at dawn, West = +PI/2 at dusk) when horizon is clear.
  if (timePhase === "dawn" || timePhase === "dusk") {
    const yaw = timePhase === "dawn" ? -Math.PI / 2 : Math.PI / 2;
    const dx = -Math.sin(yaw);
    const dz = -Math.cos(yaw);
    const ahead = bot.blockAt(here.offset(dx * 4, 1.5, dz * 4).floored());
    if (ahead && ahead.boundingBox === "empty") {
      return {
        yaw,
        pitch: 0.08,
        label: timePhase === "dawn" ? "sunrise horizon" : "sunset horizon",
        key: `horizon:${timePhase}`,
        score: 1.55,
      };
    }
  }
  return null;
}

/** Finds a dark open passage direction underground for natural cave vigilance glance. */
function findDarkPassageDirection(bot: Bot, here: Vec3): { yaw: number; pitch: number; key: string } | null {
  if (typeof bot.blockAt !== "function") return null;
  const dirs = [
    { yaw: 0, dx: 0, dz: -1 },
    { yaw: Math.PI, dx: 0, dz: 1 },
    { yaw: -Math.PI / 2, dx: 1, dz: 0 },
    { yaw: Math.PI / 2, dx: -1, dz: 0 },
  ];
  let darkest: { yaw: number; light: number; key: string } | null = null;
  for (const d of dirs) {
    const probe = bot.blockAt(here.offset(d.dx * 3, 1, d.dz * 3).floored());
    if (!probe || probe.boundingBox !== "empty") continue;
    const light = (probe as { light?: number }).light ?? 7;
    if (!darkest || light < darkest.light) {
      darkest = { yaw: d.yaw, light, key: `cave_check:${d.dx},${d.dz}` };
    }
  }
  return darkest ? { yaw: darkest.yaw, pitch: -0.04, key: darkest.key } : null;
}

export class AmbientPresenceController {
  private active: ActiveAmbientState | null = null;
  private lastScanAtMs = 0;
  private nextDriftAllowedAtMs = 0;
  private nextGlanceAllowedAtMs = 0;
  private readonly habituatedUntilMs = new Map<string, number>();

  reset(): void {
    this.active = null;
    this.lastScanAtMs = 0;
    this.nextDriftAllowedAtMs = 0;
    this.nextGlanceAllowedAtMs = 0;
    this.habituatedUntilMs.clear();
  }

  /** Immediately aborts any ambient drift/glance (called on threats, tasks, or partner movement). */
  clearActive(): void {
    this.active = null;
  }

  getActiveSummary(nowMs = Date.now()): AmbientActivitySummary | null {
    if (!this.active || nowMs >= this.active.expiresAtMs) return null;
    return { kind: this.active.kind, label: this.active.label, mode: this.active.mode };
  }

  /**
   * Evaluates and advances zero-world-write ambient presence for one locomotion/idle tick.
   * Lightweight (`O(1)` between throttled scans; `< 0.4ms` on scan ticks).
   */
  update(input: AmbientUpdateInput): AmbientUpdateResult {
    const nowMs = input.nowMs ?? Date.now();
    const { bot, anchorPos, partner, allowAmbientDrift, hasDanger, gazeIsNatural } = input;
    const empty: AmbientUpdateResult = {
      moveTo: null,
      lookTarget: null,
      crouchHold: false,
      activity: null,
    };

    if (!bot.entity || hasDanger || !gazeIsNatural) {
      this.active = null;
      return empty;
    }

    const here = bot.entity.position;
    const raining = isBotRaining(bot) && isOverworldDimension(bot);

    // Maintain active ambient state if still valid.
    if (this.active) {
      const stillValid = this.validateActive(bot, here, anchorPos, partner, allowAmbientDrift, raining, nowMs);
      if (stillValid) {
        return this.renderActive(here, nowMs);
      }
      this.finishActive(nowMs);
    }

    // Throttle spatial affordance scans to keep 50ms loop ultra-light.
    if (nowMs - this.lastScanAtMs < SCAN_INTERVAL_MS) {
      return empty;
    }
    this.lastScanAtMs = nowMs;
    this.pruneHabituation(nowMs);

    // 1. High-priority ecological reflex: seek nearby dry shelter when outdoors in rain/thunder.
    if (raining && allowAmbientDrift && !hasOverheadCover(bot, here)) {
      const shelterSpot = evaluateShelterEqs(bot, anchorPos, partner, 7.5);
      if (shelterSpot && shelterSpot.distanceTo(here) > 0.6) {
        this.active = {
          key: `shelter:${Math.floor(shelterSpot.x)},${Math.floor(shelterSpot.z)}`,
          kind: "weather_shelter",
          label: "sheltering from rain",
          mode: "shelter",
          moveTo: shelterSpot,
          lookPos: null,
          direction: { yaw: Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0, pitch: 0.08 },
          crouchFriendly: false,
          crouchStartedAtMs: null,
          arrivedAtMs: null,
          startedAtMs: nowMs,
          expiresAtMs: nowMs + 25_000,
        };
        return this.renderActive(here, nowMs);
      }
    }

    // 2. Gather candidate affordances across the remaining 7 broad families.
    const candidates = this.scanAffordances(bot, here, anchorPos, partner, raining, nowMs);
    if (candidates.length === 0) return empty;
    candidates.sort((a, b) => b.score - a.score);

    const canDriftNow =
      allowAmbientDrift &&
      nowMs >= this.nextDriftAllowedAtMs &&
      !isUndergroundDark(bot, here);
    const canGlanceNow = nowMs >= this.nextGlanceAllowedAtMs;

    for (const cand of candidates) {
      if (canDriftNow && cand.canDrift && cand.targetPos) {
        const standSpot = evaluateAffordanceStandSpot(bot, cand.targetPos, {
          anchorPos,
          idealMinDist: cand.idealMinDist,
          idealMaxDist: cand.idealMaxDist,
          maxRoamRadius: MAX_ROAM_RADIUS,
          partner,
          maxPartnerDist: MAX_PARTNER_RADIUS,
        });
        if (standSpot) {
          const needsWalk = standSpot.distanceTo(here) > 0.65;
          this.active = {
            key: cand.key,
            kind: cand.kind,
            label: cand.label,
            mode: needsWalk ? "drift" : "glance",
            moveTo: needsWalk ? standSpot : null,
            lookPos: cand.lookPos,
            entityId: cand.entityId,
            direction: cand.direction,
            crouchFriendly: cand.crouchFriendly,
            crouchStartedAtMs: null,
            arrivedAtMs: needsWalk ? null : nowMs,
            startedAtMs: nowMs,
            expiresAtMs: nowMs + cand.durationMs + (needsWalk ? 3_500 : 0),
          };
          return this.renderActive(here, nowMs);
        }
      }
      if (canGlanceNow) {
        this.active = {
          key: cand.key,
          kind: cand.kind,
          label: cand.label,
          mode: "glance",
          moveTo: null,
          lookPos: cand.lookPos,
          entityId: cand.entityId,
          direction: cand.direction,
          crouchFriendly: false,
          crouchStartedAtMs: null,
          arrivedAtMs: nowMs,
          startedAtMs: nowMs,
          expiresAtMs: nowMs + Math.min(4_500, cand.durationMs),
        };
        return this.renderActive(here, nowMs);
      }
    }

    return empty;
  }

  private validateActive(
    bot: Bot,
    here: Vec3,
    anchorPos: Vec3,
    partner: PartnerSpatialState | null | undefined,
    allowAmbientDrift: boolean,
    raining: boolean,
    nowMs: number,
  ): boolean {
    const act = this.active;
    if (!act || nowMs >= act.expiresAtMs) return false;
    if ((act.mode === "drift" || act.mode === "shelter") && !allowAmbientDrift) return false;
    if (act.mode === "shelter") {
      if (!raining) return false;
      if (partner && here.distanceTo(partner.pos) > MAX_PARTNER_RADIUS + 1.5) return false;
      if (act.moveTo && here.distanceTo(act.moveTo) < 0.85) {
        act.arrivedAtMs ??= nowMs;
      }
      return true;
    }
    if (here.distanceTo(anchorPos) > MAX_ROAM_RADIUS + 1.0) return false;
    if (partner && here.distanceTo(partner.pos) > MAX_PARTNER_RADIUS + 1.0) return false;
    if (act.entityId !== undefined) {
      const ent = bot.entities?.[act.entityId];
      if (!ent?.position || ent.position.distanceTo(here) > 10.5) return false;
    }
    if (act.moveTo && here.distanceTo(act.moveTo) < 0.85) {
      if (act.arrivedAtMs === null) {
        act.arrivedAtMs = nowMs;
      }
      act.moveTo = null;
    }
    return true;
  }

  private renderActive(here: Vec3, nowMs: number): AmbientUpdateResult {
    const act = this.active!;
    const stillWalking = Boolean(act.moveTo && here.distanceTo(act.moveTo) > 0.75);
    let crouchHold = false;
    if (!stillWalking && act.crouchFriendly && act.arrivedAtMs !== null) {
      if (act.crouchStartedAtMs === null && nowMs - act.arrivedAtMs >= 500) {
        act.crouchStartedAtMs = nowMs;
      }
      if (act.crouchStartedAtMs !== null && nowMs - act.crouchStartedAtMs < BRIEF_CROUCH_MS) {
        crouchHold = true;
      }
    }
    const lookTarget: AmbientLookTarget | null = stillWalking
      ? null
      : {
          reason: act.label,
          pos: act.lookPos,
          entityId: act.entityId,
          direction: act.direction,
          expiresAtMs: act.expiresAtMs,
        };
    return {
      moveTo: stillWalking ? act.moveTo : null,
      lookTarget,
      crouchHold,
      activity: { kind: act.kind, label: act.label, mode: act.mode },
    };
  }

  private finishActive(nowMs: number): void {
    const act = this.active;
    this.active = null;
    if (!act) return;
    if (act.kind !== "weather_shelter") {
      this.habituatedUntilMs.set(act.key, nowMs + HABITUATION_COOLDOWN_MS);
    }
    if (act.mode === "drift") {
      this.nextDriftAllowedAtMs = nowMs + DRIFT_COOLDOWN_MS;
      this.nextGlanceAllowedAtMs = nowMs + GLANCE_COOLDOWN_MS;
    } else if (act.mode === "glance") {
      this.nextGlanceAllowedAtMs = nowMs + GLANCE_COOLDOWN_MS;
    }
  }

  private pruneHabituation(nowMs: number): void {
    if (this.habituatedUntilMs.size <= 32) return;
    for (const [k, until] of this.habituatedUntilMs) {
      if (until <= nowMs) this.habituatedUntilMs.delete(k);
    }
  }

  private isHabituated(key: string, nowMs: number): boolean {
    return (this.habituatedUntilMs.get(key) ?? 0) > nowMs;
  }

  private scanAffordances(
    bot: Bot,
    here: Vec3,
    anchorPos: Vec3,
    partner: PartnerSpatialState | null | undefined,
    raining: boolean,
    nowMs: number,
  ): CandidateAffordance[] {
    const candidates: CandidateAffordance[] = [];
    const timePhase = readTimePhase(bot);
    const isNightOrDusk = timePhase === "night" || timePhase === "dusk";
    const confined = isConfinedSpace(bot, here);
    const undergroundDark = isUndergroundDark(bot, here);

    // Family 8: Underground dark-passage vigilance (suppresses casual curiosity in dark caves).
    if (undergroundDark) {
      const passage = findDarkPassageDirection(bot, here);
      if (passage && !this.isHabituated(passage.key, nowMs)) {
        candidates.push({
          key: passage.key,
          kind: "underground_caution",
          label: "checking dark cave passage",
          score: 2.0,
          canDrift: false,
          targetPos: null,
          lookPos: null,
          direction: { yaw: passage.yaw, pitch: passage.pitch },
          idealMinDist: 0,
          idealMaxDist: 0,
          crouchFriendly: false,
          durationMs: 3_200,
        });
      }
      return candidates;
    }

    // Family 7: Social mirroring (peek gently at what a nearby working/sneaking partner is looking at).
    if (
      partner &&
      !partner.isMoving &&
      (partner.isSneaking || isPartnerWorkingTool(partner.heldItem))
    ) {
      const dist = here.distanceTo(partner.pos);
      const key = `mirror:${Math.floor(partner.pos.x / 2)},${Math.floor(partner.pos.z / 2)}`;
      if (dist >= 2.0 && dist <= 7.0 && !this.isHabituated(key, nowMs)) {
        const ray = gazeRayVector(partner.yaw, partner.pitch ?? 0);
        const focusPoint = partner.pos.offset(0, 1.5, 0).plus(ray.scaled(3.2));
        candidates.push({
          key,
          kind: "social_mirroring",
          label: "glancing at partner activity",
          score: 1.65,
          canDrift: false,
          targetPos: null,
          lookPos: focusPoint,
          idealMinDist: 0,
          idealMaxDist: 0,
          crouchFriendly: false,
          durationMs: 3_200,
        });
      }
    }

    // Family 4: Living company (friendly animals, pets, villagers, modded passive creatures).
    for (const entity of Object.values(bot.entities ?? {})) {
      if (!entity || !entity.isValid || !entity.position || entity.id === bot.entity?.id) continue;
      const dist = entity.position.distanceTo(here);
      if (dist > 8.0 || Math.abs(entity.position.y - here.y) > 3.0) continue;
      const info = classifyAffordanceEntity(entity);
      if (!info) continue;
      const key = `entity:${entity.id}`;
      if (this.isHabituated(key, nowMs)) continue;
      const proximityBoost = Math.max(0.4, 1.25 - dist * 0.08);
      candidates.push({
        key,
        kind: "living_company",
        label: info.label,
        score: info.baseWeight * proximityBoost,
        canDrift: info.crouchFriendly && dist <= 6.0,
        targetPos: entity.position.clone(),
        lookPos: null,
        entityId: entity.id,
        idealMinDist: info.idealMinDist,
        idealMaxDist: info.idealMaxDist,
        crouchFriendly: info.crouchFriendly,
        durationMs: 4_800,
      });
    }

    // Families 2, 5, 6: Compact bounded local block scan (radius 6, dy -1..2, step 1 -> fast & bounded).
    if (typeof bot.blockAt === "function") {
      const center = here.floored();
      const bestByKind = new Map<string, CandidateAffordance>();
      for (let dx = -5; dx <= 5; dx++) {
        for (let dz = -5; dz <= 5; dz++) {
          const distSq = dx * dx + dz * dz;
          if (distSq === 0 || distSq > 30) continue;
          for (let dy = -1; dy <= 2; dy++) {
            const cell = center.offset(dx, dy, dz);
            const block = bot.blockAt(cell);
            if (!block) continue;
            const props =
              typeof (block as { getProperties?: () => Record<string, unknown> }).getProperties ===
              "function"
                ? (block as { getProperties: () => Record<string, unknown> }).getProperties()
                : null;
            const info = classifyAffordanceBlock(block.name, props);
            if (!info) continue;

            const key = `block:${info.kind}:${cell.x},${cell.y},${cell.z}`;
            if (this.isHabituated(key, nowMs)) continue;
            const worldCenter = new Vec3(cell.x + 0.5, cell.y + 0.65, cell.z + 0.5);
            if (worldCenter.distanceTo(anchorPos) > MAX_ROAM_RADIUS + 2.5) continue;

            // Context multipliers (no hardcoded scripts — smooth ecological weighting).
            let ctxMult = 1.0;
            if (info.kind === "warmth_hearth") {
              ctxMult = isNightOrDusk || raining ? 2.1 : 0.95;
            } else if (info.kind === "workshop_study") {
              ctxMult = confined || isNightOrDusk || raining ? 1.45 : 0.9;
            } else if (info.kind === "nature_curiosity") {
              ctxMult = !confined && !isNightOrDusk && !raining ? 1.35 : 0.55;
            }

            const dist = Math.sqrt(distSq);
            const score = info.baseWeight * ctxMult * Math.max(0.45, 1.15 - dist * 0.08);
            const prev = bestByKind.get(info.kind);
            if (!prev || score > prev.score) {
              bestByKind.set(info.kind, {
                key,
                kind: info.kind,
                label: info.label,
                score,
                canDrift: info.kind === "warmth_hearth" || info.kind === "workshop_study" || info.kind === "nature_curiosity",
                targetPos: worldCenter,
                lookPos: worldCenter,
                idealMinDist: info.idealMinDist,
                idealMaxDist: info.idealMaxDist,
                crouchFriendly: info.crouchFriendly,
                durationMs: info.kind === "warmth_hearth" ? 6_500 : 5_000,
              });
            }
          }
        }
      }
      for (const item of bestByKind.values()) {
        candidates.push(item);
      }
    }

    // Family 3: Scenic cliff overlook or dawn/dusk horizon.
    const overlook = findScenicOverlook(bot, here, timePhase, confined);
    if (overlook && !this.isHabituated(overlook.key, nowMs)) {
      candidates.push({
        key: overlook.key,
        kind: "scenic_overlook",
        label: overlook.label,
        score: overlook.score,
        canDrift: false,
        targetPos: null,
        lookPos: null,
        direction: { yaw: overlook.yaw, pitch: overlook.pitch },
        idealMinDist: 0,
        idealMaxDist: 0,
        crouchFriendly: false,
        durationMs: 5_200,
      });
    }

    return candidates;
  }
}
