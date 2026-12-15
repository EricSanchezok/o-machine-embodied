import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { HAZARD_BLOCK_NAMES, isAirBlock } from "../knowledge/blocks.js";
import {
  getFallCushionPriority,
  predictProjectileImpact,
} from "../knowledge/combat.js";
import { SHIELD_BLOCKABLE_PROJECTILE_NAMES } from "../knowledge/entities.js";
import type { readBodyVolume, readBreathing } from "../observation/read/self.js";
import { hasLineOfSightBetween } from "../observation/read/tactical_terrain.js";
import type { ObservationStore } from "../observation/record/store.js";
import { getEntityPhysicsFlags, getMountedVehicle } from "../shared/mineflayer_ext.js";

type Volume = ReturnType<typeof readBodyVolume>;
type Breathing = ReturnType<typeof readBreathing>;
type BodyEvidence = Pick<ObservationStore, "previousAir" | "air" | "lastMotion">;
type Clearance = "clear" | "blocked" | "unknown";

const MAX_ASCENT_WATER_DEPTH_BLOCKS = 8;

function verticalClearance(volume: Volume, breathing: Breathing): Clearance {
  const { eye, surface, isSubmerged } = breathing;
  if (!volume || isSubmerged !== true || typeof surface !== "number") return "unknown";
  if (surface <= eye.y) return "blocked";
  const { x, y, z, height, radius, cells } = volume;

  const cellMap = new Map<string, (typeof cells)[number]>();
  for (const cell of cells) {
    cellMap.set(`${cell.x},${cell.y},${cell.z}`, cell);
  }

  const centerX = Math.floor(x);
  const centerZ = Math.floor(z);
  const startEyeY = Math.floor(eye.y);

  // Walk upward through the water column (up to 8 blocks) to find the first dry air exit cell.
  let exitY: number | null = null;
  for (let step = 1; step <= MAX_ASCENT_WATER_DEPTH_BLOCKS; step++) {
    const checkY = startEyeY + step;
    const centerCell = cellMap.get(`${centerX},${checkY},${centerZ}`);
    if (!centerCell || !centerCell.name || !centerCell.shapes) return "unknown";
    if (HAZARD_BLOCK_NAMES.has(centerCell.name)) return "blocked";
    if (isAirBlock(centerCell.name) && !centerCell.waterlogged) {
      exitY = checkY;
      break;
    }
    if (centerCell.shapes.length > 0) {
      return "blocked";
    }
  }
  if (exitY === null) return "blocked";

  // Check swept body volume from feet up through the air exit cell (accounting for standing
  // height return upon surfacing) so ceilings, slabs, or shoulder-clipping overhangs still block.
  const top = Math.max(y + Math.max(height, 1.8), exitY + 1);
  for (const cell of cells) {
    if (cell.y >= top) continue;
    if (!cell.name || !cell.shapes) return "unknown";
    if (HAZARD_BLOCK_NAMES.has(cell.name)) return "blocked";
    for (const shape of cell.shapes) {
      if (shape.length !== 6 || !shape.every(Number.isFinite)) return "unknown";
      if (
        cell.x + shape[0]! < x + radius &&
        cell.x + shape[3]! > x - radius &&
        cell.z + shape[2]! < z + radius &&
        cell.z + shape[5]! > z - radius &&
        cell.y + shape[1]! < top &&
        cell.y + shape[4]! > y
      ) {
        return "blocked";
      }
    }
  }
  return "clear";
}

/** Derive local physical evidence. No polling, control or task selection. */
export function projectReflexInput(
  breathing: Breathing,
  volume: Volume,
  evidence: BodyEvidence,
  nowMs: number,
) {
  const { air, previousAir, lastMotion } = evidence;
  return {
    submerged: breathing.isSubmerged,
    airTicks: breathing.airTicks,
    // Freshness tracks the latest received air sample, NOT the prior sample.
    airAgeMs: air ? nowMs - air.observedAtMs : null,
    fallingAir:
      !!air &&
      !!previousAir &&
      air.revision > previousAir.revision &&
      air.observedAtMs >= previousAir.observedAtMs &&
      air.ticks < previousAir.ticks,
    rising: !!lastMotion?.rising && nowMs - lastMotion.observedAtMs < 250,
    clearance: verticalClearance(volume, breathing),
  };
}

export interface FallCushionReflexInput {
  triggered: boolean;
  itemName?: string;
  landingGroundPos?: Vec3;
  impactEtaMs?: number;
  isWater?: boolean;
}

/**
 * Pure geometric evidence check for lethal/heavy high-fall MLG cushioning (Decision 1A).
 * Triggers ONLY when airborne downward velocity guarantees >4.5-block fall damage and a solid
 * impact surface lies within <=360ms directly beneath the bot.
 */
export function projectFallCushionInput(
  bot: Bot,
  fallPeakY: number | null,
  store?: ObservationStore,
): FallCushionReflexInput {
  const entity = bot.entity;
  const physics = getEntityPhysicsFlags(entity);
  const wearingElytra = bot.inventory?.slots?.[6]?.name === "elytra";
  const intentionalMlg = Boolean(store?.mobility.intentionalMlgDropActive);
  if (
    !entity ||
    entity.onGround ||
    physics.isInWater ||
    physics.isInLava ||
    getMountedVehicle(bot) ||
    physics.elytraFlying ||
    wearingElytra ||
    intentionalMlg ||
    bot.isSleeping
  ) {
    return { triggered: false };
  }
  const vy = entity.velocity?.y ?? 0;
  // Terminal/falling speed past ~3.5 blocks in Minecraft exceeds -0.45 blocks/tick.
  const dropSoFar = fallPeakY !== null ? fallPeakY - entity.position.y : 0;
  if (vy > -0.45 || (fallPeakY !== null && dropSoFar < 2.4)) {
    return { triggered: false };
  }

  // Locate first solid landing surface 1..10 blocks below feet so WAN RTT has time to equip & aim.
  const pos = entity.position;
  const fx = Math.floor(pos.x);
  const fz = Math.floor(pos.z);
  const startY = Math.floor(pos.y);
  let groundPos: Vec3 | null = null;
  for (let dy = 0; dy <= 10; dy++) {
    const checkPos = new Vec3(fx, startY - dy, fz);
    const blk = bot.blockAt(checkPos);
    if (!blk) return { triggered: false }; // Unloaded column: refuse blind placement.
    if (blk.name === "water" || blk.name === "cobweb" || blk.name === "powder_snow" || blk.name === "slime_block") {
      return { triggered: false }; // Already landing on safe cushion/water.
    }
    if (blk.boundingBox === "block") {
      groundPos = checkPos;
      break;
    }
  }
  if (!groundPos) return { triggered: false };

  const distToImpact = pos.y - (groundPos.y + 1);
  if (distToImpact < 0.1 || distToImpact > 9.0) return { triggered: false };
  const totalExpectedDrop = fallPeakY !== null ? fallPeakY - (groundPos.y + 1) : distToImpact + 5.0;
  if (totalExpectedDrop < 5.0) return { triggered: false };

  // Compute ETA (ms) under downward velocity + 0.08/tick gravity.
  const ticksToImpact = distToImpact / Math.max(0.55, Math.abs(vy));
  const impactEtaMs = Math.round(ticksToImpact * 50);
  if (impactEtaMs > 620) return { triggered: false };

  const priorities = getFallCushionPriority(bot.game?.dimension);
  const carried = bot.inventory?.items?.() ?? [];
  const offhand = bot.inventory?.slots?.[45];
  for (const candidate of priorities) {
    if (
      offhand?.name === candidate ||
      carried.some((item) => item.name === candidate)
    ) {
      return {
        triggered: true,
        itemName: candidate,
        landingGroundPos: groundPos,
        impactEtaMs,
        isWater: candidate === "water_bucket",
      };
    }
  }
  return { triggered: false };
}

export interface ImminentImpactBraceInput {
  triggered: boolean;
  reason?: "creeper_blast" | "incoming_projectile" | "phantom_dive";
  facePos?: Vec3;
  holdMs?: number;
}

/**
 * Pure geometric evidence check for millisecond offhand shield brace (Decision 1A).
 * Triggers ONLY when an unmistakable imminent impact (swelling creeper <=4.5m or airborne
 * projectile ETA <=350ms directly hitting the bot) is detected and a non-cooldown shield is ready
 * in offhand. Zero movement, routing, or offensive hijacking.
 */
export function projectImminentImpactBraceInput(
  bot: Bot,
  store: ObservationStore,
  nowMs = Date.now(),
): ImminentImpactBraceInput {
  const entity = bot.entity;
  if (!entity || bot.isSleeping || bot.usingHeldItem || getEntityPhysicsFlags(entity).elytraFlying) {
    return { triggered: false };
  }
  const offhand = bot.inventory?.slots?.[45];
  if (!offhand || offhand.name !== "shield") return { triggered: false };
  if (store.combat.getItemCooldownRemainingMs("shield", nowMs) > 0) return { triggered: false };

  const selfPos = entity.position;

  // 1. Check swelling/ignited creeper inside blast range (30-tick fuse).
  for (const other of Object.values(bot.entities ?? {})) {
    if (!other || other === entity || other.name !== "creeper") continue;
    const dist = other.position.distanceTo(selfPos);
    if (dist > 4.6) continue;
    const meta = store.combat.getEntityCombatMeta(other.id);
    const swelling = (meta?.creeperSwellDir ?? 0) > 0 || meta?.creeperIgnited === true;
    if (
      swelling &&
      hasLineOfSightBetween(bot, selfPos.offset(0, 1.2, 0), other.position.offset(0, 1.0, 0))
    ) {
      return {
        triggered: true,
        reason: "creeper_blast",
        facePos: other.position.offset(0, 1.0, 0),
        holdMs: 650,
      };
    }
  }

  // 2. Check shield-blockable airborne projectiles directly intersecting bot hitbox within 350ms.
  //    Never raise a shield for unblockable magic AoE (`potion`, `dragon_fireball`, `wither_skull`),
  //    which deals full damage through shields while cutting movement speed to 30%.
  for (const other of Object.values(bot.entities ?? {})) {
    if (!other || !other.name || !SHIELD_BLOCKABLE_PROJECTILE_NAMES.has(other.name)) continue;
    if (store.combat.getEntityCombatMeta(other.id)?.arrowInGround) continue;
    const vel = other.velocity;
    if (!vel || Math.hypot(vel.x, vel.y, vel.z) < 0.2) continue;
    if (other.position.distanceTo(selfPos) > 18) continue;
    const pred = predictProjectileImpact({
      projectileName: other.name,
      pos: other.position,
      vel,
      targetPos: selfPos,
      targetHeight: entity.height ?? 1.8,
      targetRadius: 0.95,
      maxTicks: 9,
    });
    if (pred.willHit && pred.etaMs <= 350) {
      return {
        triggered: true,
        reason: "incoming_projectile",
        facePos: other.position.clone(),
        holdMs: Math.min(600, Math.max(320, pred.etaMs + 220)),
      };
    }
  }

  // 3. Check imminent diving phantom closing on the bot's hitbox within <=400ms.
  const botCenter = selfPos.offset(0, 1.0, 0);
  for (const other of Object.values(bot.entities ?? {})) {
    if (!other || other === entity || other.name !== "phantom") continue;
    const dist = other.position.distanceTo(botCenter);
    if (dist > 5.2) continue;
    if (other.position.y < selfPos.y - 0.6) continue;
    const vel = other.velocity;
    if (!vel) continue;
    const toBot = botCenter.minus(other.position);
    const norm = toBot.norm();
    if (norm < 0.1) continue;
    const closingPerTick = (toBot.x * vel.x + toBot.y * vel.y + toBot.z * vel.z) / norm;
    if (
      closingPerTick > 0.25 &&
      hasLineOfSightBetween(bot, selfPos.offset(0, 1.4, 0), other.position.offset(0, 0.3, 0))
    ) {
      const etaMs = Math.round(((Math.max(0, norm - 0.8)) / closingPerTick) * 50);
      if (etaMs <= 400) {
        return {
          triggered: true,
          reason: "phantom_dive",
          facePos: other.position.offset(0, 0.3, 0),
          holdMs: Math.min(550, Math.max(340, etaMs + 200)),
        };
      }
    }
  }

  return { triggered: false };
}
