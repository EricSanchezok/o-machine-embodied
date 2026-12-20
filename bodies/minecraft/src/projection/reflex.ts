import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { HAZARD_BLOCK_NAMES, isAirBlock } from "../knowledge/blocks.js";
import { getFallCushionPriority, SHIELD_BRACE_LIMIT_MS } from "../knowledge/combat.js";
import { isShieldBlockableProjectile } from "../knowledge/entities.js";
import {
  readCushionSupport,
  type readBodyVolume,
  type readBreathing,
} from "../observation/read/self.js";
import { hasLineOfSightBetween } from "../observation/read/tactical_terrain.js";
import { shieldReady } from "../observation/read/shield.js";
import { findExposedFuse, findIncomingProjectiles } from "../observation/read/threats.js";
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

type FallCushionReflexInput = { triggered: false } | { triggered: true; itemName: string };

/** Prepare on approach. Use the live surface and eye reach again at contact. */
export function projectFallCushionInput(bot: Bot, fallPeakY: number | null): FallCushionReflexInput {
  const entity = bot.entity;
  const physics = getEntityPhysicsFlags(entity);
  const wearingElytra = bot.inventory?.slots?.[6]?.name === "elytra";
  if (
    !entity ||
    entity.onGround ||
    physics.isInWater ||
    physics.isInLava ||
    getMountedVehicle(bot) ||
    physics.elytraFlying ||
    wearingElytra ||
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

  const pos = entity.position;
  const groundPos = readCushionSupport(bot)?.position;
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
    if (offhand?.name === candidate || carried.some((item) => item.name === candidate)) {
      return { triggered: true, itemName: candidate };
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
 * Time a short offhand block to the predicted impact. Leave earlier intervention to S1.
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
  if (!shieldReady(bot, store, nowMs)) return { triggered: false };

  const selfPos = entity.position;

  // A full fuse outlasts the brace. Keep one local physics tick of margin
  // after the expected blast instead of spending the entire hold at ignition.
  const blast = findExposedFuse(bot, store, nowMs);
  if (blast && blast.etaMs <= SHIELD_BRACE_LIMIT_MS - 50) {
    return {
      triggered: true,
      reason: "creeper_blast",
      facePos: blast.entity.position.offset(0, 1, 0),
      holdMs: SHIELD_BRACE_LIMIT_MS,
    };
  }

  const incoming = findIncomingProjectiles(bot, store, 18, nowMs).find(
    shot => shot.target === "self" && shot.eta_ms <= 350 && isShieldBlockableProjectile(shot.name),
  );
  if (incoming) {
    return {
      triggered: true,
      reason: "incoming_projectile",
      facePos: incoming.pos,
      holdMs: Math.min(600, Math.max(320, incoming.eta_ms + 220)),
    };
  }

  // Check imminent diving phantom closing on the bot's hitbox within <=400ms.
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
