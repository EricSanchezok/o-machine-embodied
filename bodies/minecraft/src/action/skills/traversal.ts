/**
 * Tier-0 Shared Action Skill (`action/skills/traversal.ts`) — General vertical mobility
 * (`pillarUp`, zero-damage `safeDescend`, `bridgeGap`) and unified multi-threat retreat planning
 * (`planRetreatWaypoint`).
 *
 * Reused across Substrate A (combat/evade/recovery), Building (`scaffolding.ts`), Locomotion,
 * and future Substrates B (3D traversal/vehicles) & C (branch/vein mining).
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { HAZARD_BLOCK_NAMES, isAirBlock } from "../../knowledge/blocks.js";
import { getMobCombatProfile } from "../../knowledge/combat.js";
import type { HostileInfo } from "../../observation/read/sensors.js";
import { delay } from "../../shared/timing.js";
import { aimImmediate } from "../kinematics.js";
import { placeBlockAtPosition } from "./blocks.js";
import { equipFallCushionItem } from "./loadout.js";
import {
  buildDoorAwareMovements,
  navigateToGoal,
  type DoorAwareMovementInstance,
} from "./navigation.js";

const { goals } = pathfinderPkg;

export interface PillarUpOptions {
  material: string;
  targetStandY: number;
  maxSteps?: number;
  forbiddenCells?: ReadonlySet<string>;
  isCancelled: () => boolean;
  markProgress?: () => void;
  onBlockPlaced?: (pos: Vec3) => void;
}

/**
 * Safely pillars upward in place up to `targetStandY`, stopping immediately if cancelled, damaged,
 * or encountering a forbidden cell (e.g. a solid blueprint cell).
 */
export async function pillarUp(
  bot: Bot,
  options: PillarUpOptions,
): Promise<{ placed: number; finalFeet: Vec3 }> {
  const startHealth = bot.health ?? 20;
  const maxSteps = Math.min(8, Math.max(1, options.maxSteps ?? 4));
  let placed = 0;
  for (let step = 0; step < maxSteps; step++) {
    if (options.isCancelled() || !bot.entity) break;
    if ((bot.health ?? 20) < startHealth - 0.5) break;
    const feet = bot.entity.position.floored();
    if (feet.y >= options.targetStandY) break;
    const key = `${feet.x},${feet.y},${feet.z}`;
    if (options.forbiddenCells?.has(key)) break;

    const ok = await placeBlockAtPosition(
      bot,
      feet,
      options.material,
      options.isCancelled,
      undefined,
      {},
      options.markProgress,
    );
    if (!ok) break;
    options.onBlockPlaced?.(feet.clone());
    placed++;
  }
  return {
    placed,
    finalFeet: bot.entity ? bot.entity.position.floored() : new Vec3(0, 0, 0),
  };
}

/**
 * Safely descends from an elevated roof, cliff, or 1x1 scaffold pillar toward `targetY`.
 * Strategy order (minimizing fall damage):
 * 1. Walkable step-down (`maxDropDown = 3`, 0 HP fall damage).
 * 2. Overworld MLG water-bucket drop onto an open landing pad, immediately scooping water back
 *    within 180ms so zero water spills across builds (0 HP fall damage).
 * 3. Bounded health-preserving ledge drop (`maxDropDown <= safeCeiling`, never lethal) as last resort.
 */
export async function safeDescend(
  bot: Bot,
  options: {
    targetY: number;
    preferNear?: Vec3;
    searchRadius?: number;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<boolean> {
  if (!bot.entity || options.isCancelled()) return false;
  const botPos = bot.entity.position.floored();
  if (botPos.y <= options.targetY + 3) return true;

  const radius = Math.max(3, Math.min(8, options.searchRadius ?? 6));
  const minScanY = Math.max(-64, Math.min(options.targetY - 2, botPos.y - 12));
  const landings: Array<{ pos: Vec3; drop: number; score: number }> = [];

  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      for (let y = botPos.y - 1; y >= minScanY; y--) {
        const p = new Vec3(botPos.x + dx, y, botPos.z + dz);
        const feet = bot.blockAt(p);
        const head = bot.blockAt(p.offset(0, 1, 0));
        const floor = bot.blockAt(p.offset(0, -1, 0));
        if (
          feet?.boundingBox !== "empty" ||
          head?.boundingBox !== "empty" ||
          !floor ||
          floor.boundingBox !== "block" ||
          HAZARD_BLOCK_NAMES.has(floor.name) ||
          floor.name.endsWith("_wall") ||
          floor.name.endsWith("_fence")
        ) {
          continue;
        }
        // Require an open vertical drop shaft so we never pick cells sealed beneath a roof.
        let openShaft = true;
        for (let cy = y + 2; cy <= botPos.y; cy++) {
          if (bot.blockAt(new Vec3(p.x, cy, p.z))?.boundingBox !== "empty") {
            openShaft = false;
            break;
          }
        }
        if (!openShaft) continue;
        const drop = botPos.y - y;
        const horiz = Math.hypot(dx, dz);
        const nearBias = options.preferNear ? p.distanceTo(options.preferNear) * 0.45 : 0;
        // Strongly prefer 0-damage drops (<= 3 blocks) over deep drops.
        const fallPenalty = drop <= 3 ? 0 : (drop - 3) * 1.8;
        landings.push({ pos: p, drop, score: horiz * 1.2 + nearBias + fallPenalty });
        break;
      }
    }
  }
  if (landings.length === 0) return false;
  landings.sort((a, b) => a.score - b.score);

  // Pass 1: Zero-damage step-down (<= 3 blocks).
  for (const landing of landings.filter((l) => l.drop <= 3).slice(0, 3)) {
    if (options.isCancelled() || !bot.entity) return false;
    const ok = await navigateToGoal(
      bot,
      new goals.GoalBlock(landing.pos.x, landing.pos.y, landing.pos.z),
      { maxDropDown: 3, timeoutMs: 3_500, isCancelled: options.isCancelled },
    );
    if (ok || (bot.entity && bot.entity.position.y <= options.targetY + 3)) {
      options.markProgress?.();
      return true;
    }
  }

  // Pass 2: Safe water-bucket MLG drop if carrying water_bucket in Overworld, or bounded drop.
  const isNether = String(bot.game?.dimension ?? "").includes("nether");
  const hasWaterBucket = !isNether && (bot.inventory?.items?.() ?? []).some((i) => i.name === "water_bucket");
  const safeMaxDrop = hasWaterBucket
    ? 12
    : Math.min(8, Math.max(3, Math.floor((bot.health ?? 20) - 4) + 3));

  for (const landing of landings.filter((l) => l.drop <= safeMaxDrop).slice(0, 4)) {
    if (options.isCancelled() || !bot.entity) return false;
    if (hasWaterBucket && landing.drop > 3) {
      await equipFallCushionItem(bot, bot.game?.dimension);
    }
    const startY = bot.entity.position.y;
    const ok = await navigateToGoal(
      bot,
      new goals.GoalBlock(landing.pos.x, landing.pos.y, landing.pos.z),
      { maxDropDown: safeMaxDrop, timeoutMs: 4_500, isCancelled: options.isCancelled },
    );
    // If we descended >3 blocks with water_bucket ready and water was placed, scoop it immediately.
    if (hasWaterBucket && bot.entity && startY - bot.entity.position.y >= 3.5) {
      const feetWater = bot.blockAt(bot.entity.position.floored());
      if (feetWater?.name === "water") {
        await aimImmediate(bot, feetWater.position.offset(0.5, 0.2, 0.5));
        bot.activateItem();
        await delay(90);
        bot.deactivateItem();
      }
    }
    if (ok || (bot.entity && bot.entity.position.y <= options.targetY + 3)) {
      options.markProgress?.();
      return true;
    }
  }

  return Boolean(bot.entity && bot.entity.position.y <= options.targetY + 3);
}

/**
 * Bridges up to `maxBlocks` air cells horizontally toward `targetPos` (Tier-0 seam for
 * Substrate B chasm crossing and elevated construction walkways).
 */
export async function bridgeGap(
  bot: Bot,
  options: {
    targetPos: Vec3;
    material: string;
    maxBlocks?: number;
    isCancelled: () => boolean;
    markProgress?: () => void;
    onBlockPlaced?: (pos: Vec3) => void;
  },
): Promise<number> {
  if (!bot.entity || options.isCancelled()) return 0;
  const maxBlocks = Math.min(8, Math.max(1, options.maxBlocks ?? 4));
  let placed = 0;
  const startHealth = bot.health ?? 20;

  for (let step = 0; step < maxBlocks; step++) {
    if (options.isCancelled() || !bot.entity) break;
    if ((bot.health ?? 20) < startHealth - 0.5) break;
    const feet = bot.entity.position.floored();
    const dx = options.targetPos.x - feet.x;
    const dz = options.targetPos.z - feet.z;
    if (Math.hypot(dx, dz) < 1.2) break;
    const stepX = Math.abs(dx) >= Math.abs(dz) ? Math.sign(dx) : 0;
    const stepZ = Math.abs(dz) > Math.abs(dx) ? Math.sign(dz) : 0;
    const nextFloor = feet.offset(stepX, -1, stepZ);
    const nextFeet = feet.offset(stepX, 0, stepZ);
    const floorBlk = bot.blockAt(nextFloor);
    const feetBlk = bot.blockAt(nextFeet);
    if (!floorBlk || !feetBlk || feetBlk.boundingBox !== "empty") break;
    if (isAirBlock(floorBlk.name) || floorBlk.name === "water") {
      const ok = await placeBlockAtPosition(
        bot,
        nextFloor,
        options.material,
        options.isCancelled,
        undefined,
        {},
        options.markProgress,
      );
      if (!ok) break;
      options.onBlockPlaced?.(nextFloor.clone());
      placed++;
    }
    const stepped = await navigateToGoal(
      bot,
      new goals.GoalBlock(nextFeet.x, nextFeet.y, nextFeet.z),
      { timeoutMs: 2_500, isCancelled: options.isCancelled },
    );
    if (!stepped) break;
  }
  return placed;
}

export interface RetreatThreatInput {
  pos: Vec3;
  name?: string;
  is_swelling?: boolean;
  is_ranged?: boolean;
  has_axe?: boolean;
}

/**
 * Single-source multi-threat tactical retreat planner (replaces competing `combat.ts` `GoalInvert`
 * and `locomotion.ts` single-point retreat). Computes a safe walkable waypoint maximizing weighted
 * clearance from ALL active threats (heavily weighting swelling creepers), avoiding hazards and
 * cliffs, and gently biasing toward shelter or nearby companions.
 */
export function planRetreatWaypoint(
  bot: Bot,
  origin: Vec3,
  threats: readonly RetreatThreatInput[],
  options: {
    movements?: DoorAwareMovementInstance;
    desiredDistance?: number;
    shelterPos?: Vec3 | null;
    companionPos?: Vec3 | null;
  } = {},
): Vec3 | null {
  if (threats.length === 0) return null;
  const desiredDistance = options.desiredDistance ?? 11;
  const movements =
    options.movements ??
    buildDoorAwareMovements(bot, "urgent", { allowOpenClosedDoors: true, allowDig: false });
  const maxDrop = Math.max(2, movements.maxDropDown);

  // Compute weighted repulsive escape heading away from all active threats.
  let repelX = 0;
  let repelZ = 0;
  for (const threat of threats) {
    const dx = origin.x - threat.pos.x;
    const dz = origin.z - threat.pos.z;
    const dist = Math.max(0.5, Math.hypot(dx, dz));
    const profile = threat.name ? getMobCombatProfile(threat.name, threat.has_axe) : null;
    const weight =
      ((profile?.dangerWeight ?? 1.0) * (threat.is_swelling ? 3.5 : 1.0)) / (dist * dist);
    repelX += (dx / dist) * weight;
    repelZ += (dz / dist) * weight;
  }

  const baseAngle =
    Math.hypot(repelX, repelZ) > 0.001
      ? Math.atan2(repelZ, repelX)
      : Math.atan2(-Math.cos(bot.entity.yaw), -Math.sin(bot.entity.yaw));

  let best: { pos: Vec3; score: number } | null = null;
  const angleOffsets = [0, 0.35, -0.35, 0.7, -0.7, 1.1, -1.1, 1.55, -1.55, Math.PI];

  for (const offset of angleOffsets) {
    const angle = baseAngle + offset;
    for (const radius of [Math.min(desiredDistance, 12), 8, 5]) {
      const cx = Math.floor(origin.x + Math.cos(angle) * radius);
      const cz = Math.floor(origin.z + Math.sin(angle) * radius);

      for (let dy = 2; dy >= -maxDrop; dy--) {
        const candidate = new Vec3(cx, Math.floor(origin.y) + dy, cz);
        const floor = bot.blockAt(candidate.offset(0, -1, 0));
        const feet = bot.blockAt(candidate);
        const head = bot.blockAt(candidate.offset(0, 1, 0));
        if (
          !floor ||
          floor.boundingBox !== "block" ||
          HAZARD_BLOCK_NAMES.has(floor.name) ||
          !feet ||
          feet.boundingBox !== "empty" ||
          HAZARD_BLOCK_NAMES.has(feet.name) ||
          !head ||
          head.boundingBox !== "empty" ||
          HAZARD_BLOCK_NAMES.has(head.name)
        ) {
          continue;
        }

        // Score minimum clearance from all threats + swelling creeper safety + shelter/cover bonus.
        let minThreatDist = Number.POSITIVE_INFINITY;
        let threatScore = 0;
        for (const threat of threats) {
          const d = candidate.distanceTo(threat.pos);
          if (d < minThreatDist) minThreatDist = d;
          const mult = threat.is_swelling ? 2.8 : 1.0;
          threatScore += Math.min(14, d) * mult;
        }
        const shelterBonus =
          options.shelterPos && candidate.distanceTo(options.shelterPos) < origin.distanceTo(options.shelterPos)
            ? 3.0
            : 0;
        const companionBonus =
          options.companionPos && candidate.distanceTo(options.companionPos) <= 10 ? 1.5 : 0;
        // Slight preference for staying on similar elevation (avoids jumping down cliffs unnecessarily).
        const heightPenalty = Math.abs(dy) * 0.7;
        const score = minThreatDist * 2.5 + threatScore * 0.5 + shelterBonus + companionBonus - heightPenalty;
        if (!best || score > best.score) {
          best = { pos: candidate, score };
        }
        break;
      }
    }
  }

  return best?.pos ?? null;
}

/** Converts live `HostileInfo[]` into threat inputs for `planRetreatWaypoint`. */
export function hostilesToRetreatThreats(hostiles: readonly HostileInfo[]): RetreatThreatInput[] {
  return hostiles
    .filter((h) => !h.is_neutral || h.is_provoked)
    .slice(0, 8)
    .map((h) => ({
      pos: h.pos,
      name: h.name,
      is_swelling: h.is_swelling,
      is_ranged: h.is_ranged,
      has_axe: h.has_axe,
    }));
}
