/**
 * Observation Read (`observation/read/threats.ts`) — Pure read-only entity threat, projectile,
 * and nearby player sensors over Mineflayer's 360° client entity table.
 *
 * Responsibility: Scan hostile/provoked mobs (with 1.21.4 combat telemetry & LOS), predict
 * incoming projectile trajectories, and capture nearby player poses/gaze samples.
 * Non-responsibility: Does NOT mutate `ObservationStore` or rank Cerebellum actions.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  bowReleaseInMs,
  CREEPER_BLAST_RADIUS,
  CREEPER_FUSE_TICKS,
  SHIELD_BRACE_LIMIT_MS,
  getMobCombatProfile,
  predictProjectileImpact,
  type Vec3Like,
} from "../../knowledge/combat.js";
import {
  isHostileMob,
  isPassivelyNeutralMob,
  isShieldBlockableProjectile,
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
  meleeBystanders,
  meleeEye,
  meleeLine,
} from "./combat_geometry.js";
import { readStrikeStep, readSwordOpening } from "./combat_footwork.js";
import { readServerTickMs } from "./server.js";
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
  pos: Vec3;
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

export interface PlayerExposure {
  player: string;
  distance: number;
  rangedLine: boolean;
  shieldStep?: number;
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
  bow_release_in_ms?: number;
  has_axe: boolean;
  near_player: string | null;
  targeting_player: string | null;
  playerExposures?: PlayerExposure[];
  threat_score: number;
  melee?: MeleeOpening;
  separationSinceHit?: { player: string; change: number };
}

type MeleeOpening =
  | { opening: "out_of_reach"; minimum_approach_m: number; strike_step_m?: number }
  | { opening: "clear"; sword?: ReturnType<typeof readSwordOpening> }
  | { opening: "player_in_way" | "angle_needed" };

/** Preview the same geometry checked at the swing. A gap is a straight-line
 * lower bound, never a route or a guarantee that the target will stay put. */
export function readMeleeOpening(bot: Bot, hostile: HostileInfo): MeleeOpening | undefined {
  if (hostile.is_neutral || hostile.access === "unknown" || hostile.access === "blocked_by_barrier")
    return;
  const target = bot.entities[hostile.id];
  if (!target || target.isValid === false) return;
  const profile = getMobCombatProfile(hostile.name, hostile.has_axe);
  const melee = meleeApproach(bot, target, profile.aimHeightRatio);
  const eye = meleeEye(bot);
  const gap = eyeToHitboxDistance(eye, target) - melee.reach;
  if (gap > 0) {
    const step = hostile.has_los && !profile.isAerial ? readStrikeStep(bot, melee, gap) : undefined;
    return {
      opening: "out_of_reach",
      minimum_approach_m: Math.floor(gap * 10) / 10,
      ...(step === undefined ? {} : { strike_step_m: step }),
    };
  }
  const players = meleeBystanders(bot, melee);
  const { aim, blocked } = meleeLine(bot, eye, melee, players);
  if (blocked === "unknown") return;
  if (blocked === "player") return { opening: "player_in_way" };
  if (!aim) return { opening: "angle_needed" };
  const sword = readSwordOpening(bot, melee, players);
  return { opening: "clear", ...(sword && { sword }) };
}

export interface IncomingProjectileInfo {
  id: number;
  ref: string | null;
  name: string;
  pos: Vec3;
  impactPoint: Vec3;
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
  const tickMs = readServerTickMs(store);
  if (tickMs === null) return null;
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
    if (
      !store.mobility.transit.fresh(entity) ||
      store.combat.observedDeath(entity, store.entityRef(entity.id, entity.uuid))
    )
      continue;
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

export function exposedToAvatar(hostile: HostileInfo) {
  return hostile.access === "open_path" || hostile.access === "direct_los";
}

export function withinEvasionRange(hostile: HostileInfo) {
  return (
    (!hostile.is_neutral || hostile.is_provoked) &&
    exposedToAvatar(hostile) &&
    withinExposure(hostile.distance, !!hostile.is_ranged && !!hostile.has_los)
  );
}

export function currentAttacker(bot: Bot, store: ObservationStore, injury: CompanionAttackRecord) {
  const id = injury.attackerEntityId;
  const entity = id === null ? null : bot.entities[id];
  if (!entity || entity.isValid === false) return null;
  return injury.attackerRef && store.entityRef(entity.id, entity.uuid) === injury.attackerRef
    ? entity.id
    : null;
}

function* trackedPlayers(bot: Bot, store?: ObservationStore) {
  for (const [key, player] of Object.entries(bot.players ?? {})) {
    const username = player.username || key;
    const entity = player.entity;
    if (!entity || username === bot.username || entity.isValid === false) continue;
    if (bot.entities[entity.id] && bot.entities[entity.id] !== entity) continue;
    if (store && !store.mobility.transit.fresh(entity)) continue;
    yield { username, entity };
  }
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
  for (const { username, entity } of trackedPlayers(bot, store)) {
    otherPlayerPositions.push({ username, pos: entity.position });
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
      (store && !store.mobility.transit.fresh(entity))
    )
      continue;
    const isProvoked = Boolean(store?.combat.isNeutralProvoked(entity.id, nowMs));
    const isStandardHostile = isHostileMob(bot, entity.name);
    const isProvokable = PROVOKABLE_NEUTRAL_MOBS.has(entity.name);
    if (!isStandardHostile && !(isProvokable && isProvoked)) continue;

    const distance = entity.position.distanceTo(origin);
    if (distance > maxDistance) continue;
    const ref = store?.entityRef(entity.id, entity.uuid) ?? null;
    if (store?.combat.observedDeath(entity, ref)) continue;

    const sightTarget = entity.position.offset(0, (entity.height ?? 1.8) * 0.65, 0);
    const blocked = readSight(bot, sightTarget, false).collision_blocked;
    const hasLos = blocked === null ? null : !blocked;
    const path = !hasLos && distance <= 16
      ? hasOpenPathWithoutBarrier(bot, entity.position, origin, 18) : null;
    const access: HostileAccessKind = hasLos ? "direct_los" : path ? "open_path"
      : blocked && path === false ? "blocked_by_barrier" : "unknown";

    let nearPlayer: string | null = null;
    const playerExposures: PlayerExposure[] = [];
    const ranged = entityHoldsRangedWeapon(entity);
    for (const playerEntry of otherPlayerPositions) {
      const separation = entity.position.distanceTo(playerEntry.pos);
      if (!withinExposure(separation, ranged)) continue;
      nearPlayer ??= playerEntry.username;
      const line = hasLineOfSightBetween(bot, sightTarget, playerEntry.pos.offset(0, 1.4, 0));
      if (
        line ||
        (withinExposure(separation, false) &&
          hasOpenPathWithoutBarrier(bot, entity.position, playerEntry.pos, 10))
      ) {
        playerExposures.push({
          player: playerEntry.username,
          distance: separation,
          rangedLine: ranged && line === true,
        });
        if (playerExposures.length === 1) nearPlayer = playerEntry.username;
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
      meta?.pillagerCharging || meta?.ghastCharging || (meta?.handActive && ranged),
    );
    const tickMs = store && hasLos && meta?.handActive && entity.heldItem?.name === "bow"
      ? readServerTickMs(store) : null;
    const release = tickMs !== null && meta?.handActiveSinceMs != null
      ? bowReleaseInMs(nowMs - meta.handActiveSinceMs, tickMs) : undefined;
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
    else if (playerExposures.length && !isNeutralUnprovoked) threatScore += 10;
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
      ref,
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
      ...(release === undefined ? {} : { bow_release_in_ms: release }),
      has_axe: hasAxe,
      near_player: nearPlayer,
      targeting_player: targetingPlayer,
      playerExposures: isNeutralUnprovoked ? [] : playerExposures,
      threat_score: Number(threatScore.toFixed(1)),
    });
  }
  hostiles.sort((a, b) => b.threat_score - a.threat_score || a.distance - b.distance);
  return hostiles;
}

function projectileTargets(bot: Bot, store?: ObservationStore) {
  const self = bot.entity;
  const targets = [{ name: "self", pos: self.position, height: self.height ?? 1.8 }];
  for (const { username, entity } of trackedPlayers(bot, store)) {
    if (entity.position.distanceTo(self.position) <= 24)
      targets.push({ name: username, pos: entity.position, height: entity.height ?? 1.8 });
  }

  return targets;
}

function crossesKnownBlock(bot: Bot, origin: Vec3, path: readonly Vec3Like[]) {
  let from = origin;
  for (const { x, y, z } of path) {
    const to = new Vec3(x, y, z);
    if (hasLineOfSightBetween(bot, from, to) === false) return true;
    from = to;
  }
  return false;
}

/** Velocity, metadata and duplicate positions cannot restart the flight. */
export function findIncomingProjectiles(
  bot: Bot,
  store?: ObservationStore,
  maxDistance = 32,
  nowMs = Date.now(),
): IncomingProjectileInfo[] {
  const self = bot.entity;
  if (!self) return [];
  let targets: ReturnType<typeof projectileTargets> | undefined;
  const incoming: IncomingProjectileInfo[] = [];
  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity?.name || !PROJECTILE_ENTITY_NAMES.has(entity.name)) continue;
    if (entity.isValid === false || (store && !store.mobility.transit.fresh(entity))) continue;
    const meta = store?.combat.getEntityCombatMeta(entity.id);
    if (meta?.arrowInGround) continue;
    const distance = entity.position.distanceTo(self.position);
    if (distance > maxDistance) continue;
    const vel = entity.velocity;
    if (!vel || Math.hypot(vel.x, vel.y, vel.z) < 0.08) continue;
    const ageMs = Math.max(0, nowMs - (meta?.projectilePositionAtMs ?? nowMs));
    targets ??= projectileTargets(bot, store);
    for (const target of targets) {
      const prediction = predictProjectileImpact({
        projectileName: entity.name,
        pos: entity.position,
        vel,
        targetPos: target.pos,
        targetHeight: target.height,
        targetRadius: 1.05,
      });
      const remainingMs = prediction.etaMs - ageMs;
      if (!prediction.willHit || remainingMs <= 0 || remainingMs > 1_200) continue;
      if (crossesKnownBlock(bot, entity.position, prediction.arcSamples)) continue;
      incoming.push({
        id: entity.id,
        ref: store?.entityRef(entity.id, entity.uuid) ?? null,
        name: entity.name,
        pos: entity.position.clone(),
        impactPoint: new Vec3(prediction.impactPoint.x, prediction.impactPoint.y, prediction.impactPoint.z),
        target: target.name,
        eta_ms: remainingMs,
        distance_m: Number(distance.toFixed(1)),
      });
      break;
    }
  }
  return incoming.sort((a, b) => a.eta_ms - b.eta_ms);
}

/** Reserve two ticks for geometry and server contact after the forecast.
 * A longer lead belongs to a voluntary action, not the immediate brace. */
export function findImminentShieldImpact(incoming: readonly IncomingProjectileInfo[]) {
  return incoming.find(
    shot => shot.target === "self" &&
      shot.eta_ms <= SHIELD_BRACE_LIMIT_MS - 100 &&
      isShieldBlockableProjectile(shot.name),
  );
}

/** Footwork avoids predicted splash points and observed lingering clouds. */
export function findUnblockableHazardPoints(bot: Bot, incoming: readonly IncomingProjectileInfo[]) {
  if (!bot.entity) return [];
  const points: Vec3[] = [];
  for (const shot of incoming) {
    if (shot.target === "self" && shot.eta_ms <= 1_000 && !isShieldBlockableProjectile(shot.name))
      points.push(shot.impactPoint);
  }
  for (const entity of Object.values(bot.entities ?? {})) {
    if (entity?.isValid && entity.name === "area_effect_cloud" && entity.position.distanceTo(bot.entity.position) <= 7.5)
      points.push(entity.position.clone());
  }
  return points;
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

  for (const { username, entity } of trackedPlayers(bot, store)) {
    const playerEntity = entity as Bot["entity"] & {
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
    const nearbyThreats: string[] = [];
    for (const hostile of hostiles) {
      const exposure = hostile.playerExposures?.find((entry) => entry.player === username);
      if (!exposure) continue;
      nearbyThreats.push(`${hostile.name}@${exposure.distance.toFixed(1)}m (#${hostile.id})`);
      if (nearbyThreats.length === 3) break;
    }

    players.push({
      ref: store.entityRef(playerEntity.id, playerEntity.uuid),
      username,
      distance_m: Number(distance.toFixed(1)),
      relative_dir: getRelativeDirection(bot, playerPosition),
      compass: getCompassDirectionFromDelta(
        playerPosition.x - origin.x,
        playerPosition.z - origin.z,
      ),
      pos: playerPosition.clone(),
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
