/**
 * Observation Read (`observation/read/threats.ts`) — Pure read-only entity threat, projectile,
 * and nearby player sensors over Mineflayer's 360° client entity table.
 *
 * Responsibility: Scan hostile/provoked mobs (with 1.21.4 combat telemetry & LOS), predict
 * incoming projectile trajectories, and capture nearby player poses/gaze samples.
 * Non-responsibility: Does NOT mutate `ObservationStore` or rank Cerebellum actions.
 */

import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

import {
  CREEPER_BLAST_RADIUS,
  CREEPER_FUSE_TICKS,
  getMobCombatProfile,
  predictProjectileImpact,
} from "../../knowledge/combat.js";
import {
  isHostileMob,
  isPassivelyNeutralMob,
  PROJECTILE_ENTITY_NAMES,
  PROVOKABLE_NEUTRAL_MOBS,
  RANGED_HOSTILE_NAMES,
} from "../../knowledge/entities.js";
import { getCompassDirectionFromDelta } from "../../shared/coords.js";
import { getEntityPhysicsFlags } from "../../shared/mineflayer_ext.js";
import { extractEntityDisplayName, normalizeMobDisplayName } from "../decode/entities.js";
import { hasActiveFuse, type CompanionAttackRecord } from "../record/combat_telemetry.js";
import type { ObservationStore } from "../record/store.js";
import {
  eyeToHitboxDistance,
  meleeApproach,
  meleeEye,
  meleeLine,
  nearbyPlayerPositions,
} from "./combat_geometry.js";
import { readSight } from "./sight.js";
import {
  hasLineOfSightBetween,
  hasOpenPathWithoutBarrier,
  type HostileAccessKind,
} from "./tactical_terrain.js";

export type { HostileAccessKind };

export interface NearbyPlayerFact {
  ref: string | null;
  username: string;
  distance_m: number;
  relative_dir: string;
  compass: string;
  pos: { x: number; y: number; z: number };
  /** Unrounded entity position for deriving player gaze geometry. */
  rawPosition: Vec3;
  gazeSamples: Array<{ distance: number; name: string | null }>;
  height_diff: number;
  yaw: number;
  pitch: number;
  rawYaw: number;
  rawPitch: number;
  velocity?: Vec3;
  is_sprinting?: boolean;
  is_sneaking: boolean;
  held_item: string | null;
  nearby_threats: string[];
  tossBlocked?: boolean;
}

export interface HostileInfo {
  ref?: string | null;
  name: string;
  display_name?: string;
  id: number;
  distance: number;
  height_diff: number;
  pos: Vec3;
  velocity: { x: number; y: number; z: number };
  relative_dir: string;
  is_ranged: boolean;
  magic_splash: boolean;
  is_neutral: boolean;
  is_provoked: boolean;
  has_los: boolean | null;
  access: HostileAccessKind;
  is_swelling: boolean;
  swell_elapsed_ms: number | null;
  is_charging_ranged: boolean;
  has_axe: boolean;
  near_player: string | null;
  targeting_player: string | null;
  exposed_players?: string[];
  threat_score: number;
  melee?: MeleeOpening;
}

type MeleeOpening =
  | { opening: "out_of_reach"; minimum_approach_m: number }
  | { opening: "clear" | "player_in_way" | "angle_needed" };

/** Preview the same geometry checked at the swing. A gap is a straight-line
 * lower bound, never a route or a guarantee that the target will stay put. */
export function readMeleeOpening(bot: Bot, hostile: HostileInfo): MeleeOpening | undefined {
  if (hostile.is_neutral || hostile.access === "unknown" || hostile.access === "blocked_by_barrier")
    return;
  const target = bot.entities[hostile.id];
  if (!target) return;
  const profile = getMobCombatProfile(hostile.name, hostile.has_axe);
  const melee = meleeApproach(bot, target, profile.aimHeightRatio);
  const eye = meleeEye(bot);
  const gap = eyeToHitboxDistance(eye, target) - melee.reach;
  if (gap > 0)
    return { opening: "out_of_reach", minimum_approach_m: Math.floor(gap * 10) / 10 };
  const players = nearbyPlayerPositions(bot, target.position, melee.reach + 3);
  const { aim, screened } = meleeLine(eye, melee, players);
  if (screened) return { opening: "player_in_way" };
  if (!aim) return { opening: "angle_needed" };
  const visible = hasLineOfSightBetween(bot, eye, aim);
  if (visible !== null) return { opening: visible ? "clear" : "angle_needed" };
}

export interface IncomingProjectileInfo {
  id: number;
  ref: string | null;
  name: string;
  pos: Vec3;
  vel: Vec3;
  target: "self" | string;
  eta_ms: number;
  distance_m: number;
}

/** A nearby mob can be a target without exposing the avatar to an imminent blast. */
export function findExposedFuse(
  bot: Bot,
  store: ObservationStore | undefined,
  nowMs = Date.now(),
  minRange = 0,
) {
  if (!bot.entity || !store) return null;
  const origin = bot.entity.position;
  const clock = store.server.get("set_ticking_state") as
    | { tick_rate?: number; is_frozen?: boolean }
    | undefined;
  if (clock?.is_frozen) return null;
  const rate = clock?.tick_rate;
  const tickMs = rate && Number.isFinite(rate) && rate > 0 ? 1000 / rate : 50;
  let threat: { entity: Bot["entity"]; distance: number; etaMs: number; blastRadius: number } | null =
    null;
  for (const entity of Object.values(bot.entities ?? {})) {
    if (entity?.name !== "creeper" || entity.isValid === false) continue;
    const meta = store.combat.getEntityCombatMeta(entity.id);
    if (!meta || !hasActiveFuse(meta)) continue;
    const distance = entity.position.distanceTo(origin);
    const etaMs = CREEPER_FUSE_TICKS * tickMs - (nowMs - (meta.creeperSwellSinceMs ?? meta.updatedAtMs));
    const blastRadius = CREEPER_BLAST_RADIUS * (meta.creeperPowered ? 2 : 1);
    if (
      distance > Math.max(minRange, blastRadius) ||
      (threat && (etaMs > threat.etaMs || (etaMs === threat.etaMs && distance >= threat.distance)))
    )
      continue;
    if (!store.mobility.transit.fresh(entity) || store.combat.observedDeath(entity)) continue;
    if (!hasLineOfSightBetween(bot, origin.offset(0, 1.2, 0), entity.position.offset(0, 1, 0))) continue;
    threat = { entity, distance, etaMs, blastRadius };
  }
  return threat;
}

function getRelativeDirection(bot: Bot, targetPosition: Vec3): string {
  const botPosition = bot.entity.position;
  const deltaX = targetPosition.x - botPosition.x;
  const deltaZ = targetPosition.z - botPosition.z;
  const yaw = bot.entity.yaw;
  const forwardX = -Math.sin(yaw);
  const forwardZ = -Math.cos(yaw);
  const rightX = Math.cos(yaw);
  const rightZ = -Math.sin(yaw);
  const forwardProjection = deltaX * forwardX + deltaZ * forwardZ;
  const rightProjection = deltaX * rightX + deltaZ * rightZ;
  const degrees = (Math.atan2(rightProjection, forwardProjection) * 180) / Math.PI;
  if (Math.abs(degrees) <= 35) return "ahead";
  if (Math.abs(degrees) >= 145) return "behind";
  if (degrees > 35 && degrees < 115) return "right";
  if (degrees >= 115) return "behind-right";
  if (degrees < -35 && degrees > -115) return "left";
  return "behind-left";
}

function entityHoldsAxe(entity: {
  name?: string;
  heldItem?: { name?: string } | null;
  equipment?: ReadonlyArray<{ name?: string } | null>;
}): boolean {
  if (entity.name === "vindicator" || entity.name === "piglin_brute") return true;
  if (entity.heldItem?.name?.endsWith("_axe")) return true;
  const eq = entity.equipment;
  if (Array.isArray(eq)) {
    return eq.some((slot) => Boolean(slot?.name?.endsWith("_axe")));
  }
  return false;
}

function entityHoldsRangedWeapon(entity: {
  name?: string;
  heldItem?: { name?: string } | null;
  equipment?: ReadonlyArray<{ name?: string } | null>;
}): boolean {
  if (entity.name === "drowned") {
    const eq = entity.equipment;
    return (
      entity.heldItem?.name === "trident" ||
      (Array.isArray(eq) && eq.some((slot) => slot?.name === "trident"))
    );
  }
  return Boolean(entity.name && RANGED_HOSTILE_NAMES.has(entity.name));
}

/** Use one approach envelope for the avatar and other players. Only a
 * clear shot extends it beyond close pursuit. */
export function withinExposure(distance: number, rangedLine: boolean): boolean {
  return distance <= (rangedLine ? 20 : 7.5);
}

export function currentAttacker(bot: Bot, store: ObservationStore, injury: CompanionAttackRecord) {
  const id = injury.attackerEntityId;
  const entity = id === null ? null : bot.entities[id];
  if (!entity || entity.isValid === false) return null;
  return injury.attackerRef && store.entityRef(entity.id, entity.uuid) === injury.attackerRef
    ? entity.id
    : null;
}

export function findNearestHostiles(
  bot: Bot,
  maxDistance = 24,
  store?: ObservationStore,
): HostileInfo[] {
  if (!bot.entity) return [];
  const nowMs = Date.now();
  const origin = bot.entity.position;
  const otherPlayerPositions: Array<{ username: string; pos: Vec3 }> = [];
  for (const [username, player] of Object.entries(bot.players)) {
    if (
      username === bot.username ||
      !player.entity ||
      (store && !store.mobility.transit.fresh(player.entity))
    )
      continue;
    otherPlayerPositions.push({ username, pos: player.entity.position });
  }

  const companionAttackers = new Map<number, string>();
  if (store) {
    for (const rec of store.combat.getActiveCompanionAttacks(nowMs)) {
      const id = currentAttacker(bot, store, rec);
      const player = bot.players[rec.playerUsername]?.entity;
      if (id === null) continue;
      if (player && rec.victimRef && store.entityRef(player.id, player.uuid) !== rec.victimRef)
        continue;
      companionAttackers.set(id, rec.playerUsername);
    }
  }

  const hostiles: HostileInfo[] = [];
  for (const entity of Object.values(bot.entities)) {
    if (
      !entity ||
      entity === bot.entity ||
      !entity.name ||
      entity.isValid === false ||
      (store && (!store.mobility.transit.fresh(entity) || store.combat.observedDeath(entity)))
    )
      continue;
    const isProvoked = Boolean(store?.combat.isNeutralProvoked(entity.id, nowMs));
    const isStandardHostile = isHostileMob(bot, entity.name);
    const isProvokable = PROVOKABLE_NEUTRAL_MOBS.has(entity.name);
    if (!isStandardHostile && !(isProvokable && isProvoked)) continue;

    const distance = entity.position.distanceTo(origin);
    if (distance > maxDistance) continue;

    const sightTarget = entity.position.offset(0, (entity.height ?? 1.8) * 0.65, 0);
    const blocked = readSight(bot, sightTarget, false).collision_blocked;
    const hasLos = blocked === null ? null : !blocked;
    const path = !hasLos && distance <= 16
      ? hasOpenPathWithoutBarrier(bot, entity.position, origin, 18) : null;
    const access: HostileAccessKind = hasLos ? "direct_los" : path ? "open_path"
      : blocked && path === false ? "blocked_by_barrier" : "unknown";

    let nearPlayer: string | null = null;
    const exposedPlayers: string[] = [];
    const ranged = entityHoldsRangedWeapon(entity);
    for (const playerEntry of otherPlayerPositions) {
      const separation = entity.position.distanceTo(playerEntry.pos);
      if (withinExposure(separation, ranged)) {
        const playerAccessible =
          hasLineOfSightBetween(bot, sightTarget, playerEntry.pos.offset(0, 1.4, 0)) ||
          (withinExposure(separation, false) && hasOpenPathWithoutBarrier(bot, entity.position, playerEntry.pos, 10));
        if (playerAccessible) {
          exposedPlayers.push(playerEntry.username);
          if (exposedPlayers.length === 1) nearPlayer = playerEntry.username;
        }
        if (nearPlayer === null) {
          nearPlayer = playerEntry.username;
        }
      }
    }
    const confirmedAttackingPlayer = companionAttackers.get(entity.id) ?? null;
    const meta = store?.combat.getEntityCombatMeta(entity.id);
    const isSwelling = hasActiveFuse(meta);
    const swellElapsedMs =
      isSwelling && meta?.creeperSwellSinceMs
        ? Math.max(0, nowMs - meta.creeperSwellSinceMs)
        : null;
    const isChargingRanged = Boolean(
      meta?.pillagerCharging ||
        meta?.ghastCharging ||
        (meta?.handActive && entityHoldsRangedWeapon(entity)),
    );
    const hasAxe = entityHoldsAxe(entity);
    const isNeutralUnprovoked =
      isPassivelyNeutralMob(entity.name) && !isProvoked && !meta?.endermanAggro;
    // Proximity and line of sight establish exposure, never who caused damage.
    const targetingPlayer = confirmedAttackingPlayer;
    const profile = getMobCombatProfile(entity.name, hasAxe);
    let threatScore = (28 - Math.min(28, distance)) * profile.dangerWeight;
    if (access === "direct_los") threatScore += 16;
    else if (access === "open_path") threatScore += 8;
    else if (access === "blocked_by_barrier") threatScore *= 0.25;
    if (confirmedAttackingPlayer) threatScore += 28;
    else if (exposedPlayers.length && !isNeutralUnprovoked) threatScore += 10;
    if (isSwelling && access !== "blocked_by_barrier") threatScore += 40;
    if (isChargingRanged && hasLos) threatScore += 14;
    if (isProvoked || meta?.endermanAggro) threatScore += 12;
    if (isNeutralUnprovoked) threatScore *= 0.15;

    const rawDisplayName = extractEntityDisplayName(entity);
    const rawCustomMeta = Array.isArray((entity as { metadata?: unknown[] }).metadata)
      ? (entity as { metadata: unknown[] }).metadata[2]
      : undefined;
    const displayName = normalizeMobDisplayName(rawDisplayName, entity.name, rawCustomMeta);
    const vel = entity.velocity;
    hostiles.push({
      name: entity.name,
      ...(displayName ? { display_name: displayName } : {}),
      id: entity.id,
      distance,
      height_diff: Math.round(entity.position.y - origin.y),
      pos: entity.position.clone(),
      velocity: {
        x: Number((vel?.x ?? 0).toFixed(3)),
        y: Number((vel?.y ?? 0).toFixed(3)),
        z: Number((vel?.z ?? 0).toFixed(3)),
      },
      relative_dir: getRelativeDirection(bot, entity.position),
      is_ranged: ranged,
      magic_splash: entity.name === "witch",
      is_neutral: isNeutralUnprovoked,
      is_provoked: isProvoked || Boolean(meta?.endermanAggro),
      has_los: hasLos,
      access,
      is_swelling: isSwelling,
      swell_elapsed_ms: swellElapsedMs,
      is_charging_ranged: isChargingRanged,
      has_axe: hasAxe,
      near_player: nearPlayer,
      targeting_player: targetingPlayer,
      exposed_players: isNeutralUnprovoked ? [] : exposedPlayers,
      threat_score: Number(threatScore.toFixed(1)),
    });
  }
  hostiles.sort((a, b) => b.threat_score - a.threat_score || a.distance - b.distance);
  return hostiles;
}

/**
 * Scans all airborne combat projectiles (arrows, fireballs, tridents, wind charges) in 360°
 * client memory and predicts imminent impacts against the bot or nearby companion players.
 */
export function findIncomingProjectiles(
  bot: Bot,
  store?: ObservationStore,
  maxDistance = 32,
): IncomingProjectileInfo[] {
  if (!bot.entity) return [];
  const selfPos = bot.entity.position;
  const companions: Array<{ username: string; pos: Vec3 }> = [];
  for (const [username, player] of Object.entries(bot.players)) {
    if (
      username === bot.username ||
      !player.entity ||
      (store && !store.mobility.transit.fresh(player.entity))
    )
      continue;
    if (player.entity.position.distanceTo(selfPos) <= 24) {
      companions.push({ username, pos: player.entity.position });
    }
  }

  const incoming: IncomingProjectileInfo[] = [];
  for (const entity of Object.values(bot.entities)) {
    if (
      !entity ||
      !entity.name ||
      !PROJECTILE_ENTITY_NAMES.has(entity.name) ||
      (store && !store.mobility.transit.fresh(entity))
    )
      continue;
    if (store?.combat.getEntityCombatMeta(entity.id)?.arrowInGround) continue;
    const dist = entity.position.distanceTo(selfPos);
    if (dist > maxDistance) continue;
    const vel = entity.velocity;
    if (!vel || Math.hypot(vel.x, vel.y, vel.z) < 0.08) continue;

    const selfPred = predictProjectileImpact({
      projectileName: entity.name,
      pos: entity.position,
      vel,
      targetPos: selfPos,
      targetHeight: bot.entity.height ?? 1.8,
      targetRadius: 1.05,
    });
    if (selfPred.willHit && selfPred.etaMs <= 1_200) {
      incoming.push({
        id: entity.id,
        ref: store?.entityRef(entity.id, entity.uuid) ?? null,
        name: entity.name,
        pos: entity.position.clone(),
        vel: vel.clone(),
        target: "self",
        eta_ms: selfPred.etaMs,
        distance_m: Number(dist.toFixed(1)),
      });
      continue;
    }

    for (const mate of companions) {
      const matePred = predictProjectileImpact({
        projectileName: entity.name,
        pos: entity.position,
        vel,
        targetPos: mate.pos,
        targetHeight: 1.8,
        targetRadius: 1.05,
      });
      if (matePred.willHit && matePred.etaMs <= 1_200) {
        incoming.push({
          id: entity.id,
          ref: store?.entityRef(entity.id, entity.uuid) ?? null,
          name: entity.name,
          pos: entity.position.clone(),
          vel: vel.clone(),
          target: mate.username,
          eta_ms: matePred.etaMs,
          distance_m: Number(dist.toFixed(1)),
        });
        break;
      }
    }
  }
  incoming.sort((a, b) => a.eta_ms - b.eta_ms);
  return incoming;
}

/**
 * Pure read-only scan of nearby players (returns raw pose/yaw/pitch without mutating `WorldRecord`).
 */
export function findNearbyPlayers(
  bot: Bot,
  store: ObservationStore,
  hostiles: readonly HostileInfo[],
  maxDistance = 64,
): NearbyPlayerFact[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const players: NearbyPlayerFact[] = [];

  for (const [username, player] of Object.entries(bot.players)) {
    if (
      username === bot.username ||
      !player.entity ||
      (store && !store.mobility.transit.fresh(player.entity))
    )
      continue;
    const playerEntity = player.entity as Bot["entity"] & {
      heldItem?: { name?: string } | null;
      metadata?: unknown[];
    };
    const playerPosition = playerEntity.position;
    const distance = playerPosition.distanceTo(origin);
    if (distance > maxDistance) continue;

    const heldItem = playerEntity.heldItem?.name ?? null;
    const playerYaw = typeof playerEntity.yaw === "number" ? playerEntity.yaw : 0;
    const playerPitch = typeof playerEntity.pitch === "number" ? playerEntity.pitch : 0;
    const entityFlags = playerEntity.metadata?.[0];
    const isSneaking = getEntityPhysicsFlags(playerEntity).crouching;
    const nearbyThreats = hostiles
      .filter((hostile) => {
        if (hostile.is_neutral || hostile.pos.distanceTo(playerPosition) > 8.0) return false;
        // Require same-floor vertical proximity (<=3.5m) or direct LOS so a mob sealed on another
        // story never triggers false alarms beside a teammate on a different floor.
        if (Math.abs(hostile.pos.y - playerPosition.y) <= 3.5) return true;
        return (
          hasLineOfSightBetween(
            bot,
            hostile.pos.offset(0, 1.2, 0),
            playerPosition.offset(0, 1.4, 0),
          ) === true
        );
      })
      .slice(0, 3)
      .map((hostile) => `${hostile.name}@${hostile.pos.distanceTo(playerPosition).toFixed(1)}m`);

    players.push({
      ref: store.entityRef(playerEntity.id, playerEntity.uuid),
      username: player.username || username,
      distance_m: Number(distance.toFixed(1)),
      relative_dir: getRelativeDirection(bot, playerPosition),
      compass: getCompassDirectionFromDelta(
        playerPosition.x - origin.x,
        playerPosition.z - origin.z,
      ),
      pos: {
        x: Math.round(playerPosition.x),
        y: Math.round(playerPosition.y),
        z: Math.round(playerPosition.z),
      },
      rawPosition: playerPosition.clone(),
      gazeSamples: [3, 6, 9, 13].map((sampleDist) => {
        const horizontal = sampleDist * Math.cos(playerPitch);
        const point = playerPosition.offset(
          -Math.sin(playerYaw) * horizontal,
          1.62 + Math.sin(playerPitch) * sampleDist,
          -Math.cos(playerYaw) * horizontal,
        );
        return { distance: sampleDist, name: bot.blockAt(point.floored())?.name ?? null };
      }),
      height_diff: Math.round(playerPosition.y - origin.y),
      yaw: Number(playerYaw.toFixed(2)),
      pitch: Number(playerPitch.toFixed(2)),
      rawYaw: playerYaw,
      rawPitch: playerPitch,
      is_sneaking: isSneaking,
      velocity: playerEntity.velocity?.clone(),
      is_sprinting: typeof entityFlags === "number" ? (entityFlags & 8) !== 0 : undefined,
      held_item: heldItem,
      nearby_threats: nearbyThreats,
    });
  }

  players.sort((a, b) => a.distance_m - b.distance_m);
  return players;
}
