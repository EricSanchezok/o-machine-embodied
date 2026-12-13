/**
 * Strict Tier-0 Action Skill (`action/skills/primitives/traversal_primitives.ts`) —
 * General low-level vertical/horizontal mobility primitives (`isSafeTemporaryPlacementCell`,
 * `pillarUp`, zero-damage `safeDescend`, `bridgeGap`, `reclaimTemporaryTraversalBlocks`) and
 * unified multi-threat tactical retreat planning (`planRetreatWaypoint`).
 *
 * Boundary: STRICT Tier-0 — may ONLY import sibling `primitives/*`, `action/kinematics`,
 * `observation/*`, `knowledge/*`, and `shared/*`. NEVER imports Tier-1/Tier-2 skill directories.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  canHarvestBlockDynamic,
  HAZARD_BLOCK_NAMES,
  isAirBlock,
  isBedBlock,
  isContainerBlock,
  isDoorLikeBlock,
  isFurnaceBlock,
} from "../../../knowledge/blocks.js";
import { getMobCombatProfile } from "../../../knowledge/combat.js";
import type { HostileInfo } from "../../../observation/read/threats.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { formatBlockKey } from "../../../shared/coords.js";
import { getEntityPhysicsFlags } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { aimImmediate } from "../../kinematics.js";
import { equipBestToolForBlock, placeBlockAtPosition } from "./blocks.js";
import { equipFallCushionItem } from "./loadout.js";
import {
  buildDoorAwareMovements,
  navigateToGoal,
  type DoorAwareMovementInstance,
} from "./navigation.js";

const { goals } = pathfinderPkg;

/**
 * Verifies the 4 exact zero-heuristic invariants before placing any temporary traversal block:
 * 1. Never overwrite/obstruct doorways, gates, or trapdoors.
 * 2. Never block adjacent containers, furnaces, or beds.
 * 3. Never trample farmland/crops directly below.
 * 4. Never place inside an active blueprint footprint or explicit `forbiddenCells`.
 */
export function isSafeTemporaryPlacementCell(
  bot: Bot,
  pos: Vec3,
  forbiddenCells?: ReadonlySet<string>,
): boolean {
  const cell = pos.floored();
  if (forbiddenCells?.has(formatBlockKey(cell))) return false;

  const existing = bot.blockAt(cell);
  if (
    existing &&
    (isDoorLikeBlock(existing.name) ||
      isContainerBlock(existing.name) ||
      isBedBlock(existing.name))
  ) {
    return false;
  }
  const below = bot.blockAt(cell.offset(0, -1, 0));
  if (below?.name === "farmland") return false;

  // Never seal the direct front/top face of a doorway, chest, furnace, or bed.
  for (const [dx, dy, dz] of [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
    [0, -1, 0],
  ] as const) {
    const adj = bot.blockAt(cell.offset(dx, dy, dz));
    if (!adj) continue;
    if (
      isDoorLikeBlock(adj.name) ||
      isContainerBlock(adj.name) ||
      isFurnaceBlock(adj.name) ||
      isBedBlock(adj.name)
    ) {
      return false;
    }
  }
  return true;
}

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
 * hitting a ceiling, or encountering a forbidden/functional cell.
 */
export async function pillarUp(
  bot: Bot,
  options: PillarUpOptions,
): Promise<{ placed: number; placedCells: Vec3[]; finalFeet: Vec3 }> {
  const startHealth = bot.health ?? 20;
  const maxSteps = Math.min(8, Math.max(1, options.maxSteps ?? 4));
  let placed = 0;
  const placedCells: Vec3[] = [];
  for (let step = 0; step < maxSteps; step++) {
    if (options.isCancelled() || !bot.entity) break;
    if ((bot.health ?? 20) < startHealth - 0.5) break;
    const feet = bot.entity.position.floored();
    if (feet.y >= options.targetStandY) break;
    if (!isSafeTemporaryPlacementCell(bot, feet, options.forbiddenCells)) break;
    // Ensure ceiling headroom (+2 above feet) so we never suffocate into a solid roof!
    const ceiling = bot.blockAt(feet.offset(0, 2, 0));
    if (!ceiling || ceiling.boundingBox !== "empty") break;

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
    const placedPos = feet.clone();
    placedCells.push(placedPos);
    options.onBlockPlaced?.(placedPos);
    placed++;
  }
  return {
    placed,
    placedCells,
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
    store?: ObservationStore;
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
        const fallPenalty = drop <= 3 ? 0 : (drop - 3) * 1.8;
        landings.push({ pos: p, drop, score: horiz * 1.2 + nearBias + fallPenalty });
        break;
      }
    }
  }
  if (landings.length === 0) return false;
  landings.sort((a, b) => a.score - b.score);

  // Pass 1: Zero-damage step-down (<= 3 blocks). Only return true when actually within 2 blocks of targetY!
  for (const landing of landings.filter((l) => l.drop <= 3).slice(0, 3)) {
    if (options.isCancelled() || !bot.entity) return false;
    await navigateToGoal(
      bot,
      new goals.GoalBlock(landing.pos.x, landing.pos.y, landing.pos.z),
      { maxDropDown: 3, timeoutMs: 3_500, isCancelled: options.isCancelled },
    );
    if (bot.entity && bot.entity.position.y <= options.targetY + 2) {
      options.markProgress?.();
      return true;
    }
  }

  // Pass 2: Safe water-bucket MLG drop if carrying water_bucket in Overworld, or bounded drop.
  const isNether = String(bot.game?.dimension ?? "").includes("nether");
  const hasWaterBucket =
    !isNether && (bot.inventory?.items?.() ?? []).some((i) => i.name === "water_bucket");
  const safeMaxDrop = hasWaterBucket
    ? 24
    : Math.min(8, Math.max(3, Math.floor((bot.health ?? 20) - 4) + 3));

  for (const landing of landings.filter((l) => l.drop > 3 && l.drop <= safeMaxDrop).slice(0, 4)) {
    if (options.isCancelled() || !bot.entity) return false;
    if (hasWaterBucket) {
      await equipFallCushionItem(bot, bot.game?.dimension);
    }
    const startY = bot.entity.position.y;

    // Walk toward the cliff edge directly overlooking `landing.pos`, then step off and execute
    // a clean 20Hz MLG water-bucket catch + instant scoop (0 HP fall damage, 0 stray water)!
    const edgeTarget = new Vec3(landing.pos.x + 0.5, startY, landing.pos.z + 0.5);
    await navigateToGoal(
      bot,
      new goals.GoalNear(edgeTarget.x, startY, edgeTarget.z, 1.8),
      { maxDropDown: 3, timeoutMs: 3_000, isCancelled: options.isCancelled },
    );
    if (options.isCancelled() || !bot.entity) return false;

    if (bot.entity.position.y > landing.pos.y + 3) {
      await aimImmediate(bot, new Vec3(landing.pos.x + 0.5, startY, landing.pos.z + 0.5));
      bot.setControlState("forward", true);
      let waterPlacedPos: Vec3 | null = null;
      const dropDeadline = Date.now() + 4_500;
      if (options.store) options.store.mobility.intentionalMlgDropActive = true;
      try {
        while (!options.isCancelled() && Date.now() < dropDeadline && bot.entity) {
          const pos = bot.entity.position;
          const horizToLanding = Math.hypot(
            landing.pos.x + 0.5 - pos.x,
            landing.pos.z + 0.5 - pos.z,
          );
          if (horizToLanding < 0.85 || !bot.entity.onGround) {
            bot.setControlState("forward", horizToLanding > 0.65);
          }
          // Once airborne and falling toward the landing floor, pre-aim straight down & deploy water <= 4.35m!
          if (!bot.entity.onGround && (bot.entity.velocity?.y ?? 0) < -0.15) {
            const floorDist = pos.y - landing.pos.y;
            await aimImmediate(bot, new Vec3(pos.x, landing.pos.y - 0.1, pos.z));
            if (hasWaterBucket && !waterPlacedPos && floorDist <= 4.35 && floorDist > 0.1) {
              const bucket = (bot.inventory?.items?.() ?? []).find(
                (i) => i.name === "water_bucket",
              );
              if (bucket && bot.heldItem?.name !== "water_bucket") {
                await bot.equip(bucket, "hand").catch(() => {});
              }
              bot.activateItem();
              await delay(45);
              bot.activateItem();
              bot.deactivateItem();
              waterPlacedPos = pos.floored();
            }
          }
          if (
            pos.y <= landing.pos.y + 1.2 &&
            (bot.entity.onGround || getEntityPhysicsFlags(bot.entity).isInWater)
          ) {
            break;
          }
          await delay(35);
        }
      } finally {
        if (options.store) options.store.mobility.intentionalMlgDropActive = false;
        bot.setControlState("forward", false);
      }

      // Immediately scoop any MLG water placed on touchdown so zero water spills!
      if (hasWaterBucket && bot.entity) {
        await delay(90);
        const searchCenters = [
          bot.entity.position.floored(),
          bot.entity.position.floored().offset(0, -1, 0),
          landing.pos,
        ];
        for (const c of searchCenters) {
          const wBlk = bot.blockAt(c);
          if (wBlk?.name === "water") {
            const emptyBucket = (bot.inventory?.items?.() ?? []).find((i) => i.name === "bucket");
            if (emptyBucket && bot.heldItem?.name !== "bucket") {
              await bot.equip(emptyBucket, "hand").catch(() => {});
            }
            await aimImmediate(bot, wBlk.position.offset(0.5, 0.2, 0.5));
            bot.activateItem();
            await delay(100);
            bot.deactivateItem();
            break;
          }
        }
      }
    }

    if (bot.entity && bot.entity.position.y <= options.targetY + 3) {
      options.markProgress?.();
      return true;
    }
  }

  return Boolean(bot.entity && bot.entity.position.y <= options.targetY + 3);
}

/**
 * Bridges up to `maxBlocks` air cells horizontally toward `targetPos` (Tier-0 seam for
 * chasm crossing and elevated construction walkways).
 */
export async function bridgeGap(
  bot: Bot,
  options: {
    targetPos: Vec3;
    material: string;
    maxBlocks?: number;
    forbiddenCells?: ReadonlySet<string>;
    isCancelled: () => boolean;
    markProgress?: () => void;
    onBlockPlaced?: (pos: Vec3) => void;
  },
): Promise<number> {
  if (!bot.entity || options.isCancelled()) return 0;
  const maxBlocks = Math.min(8, Math.max(1, options.maxBlocks ?? 6));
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
    if (isAirBlock(floorBlk.name) || floorBlk.name === "water" || floorBlk.name === "lava") {
      if (!isSafeTemporaryPlacementCell(bot, nextFloor, options.forbiddenCells)) break;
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

/**
 * Reclaims disposable temporary blocks placed by `pillarUp` (top-down within reach, never mining
 * the block directly under the avatar's own feet) so wilderness/cave traversal leaves zero mess.
 */
export async function reclaimTemporaryTraversalBlocks(
  bot: Bot,
  cells: readonly Vec3[],
  options: { isCancelled: () => boolean; markProgress?: () => void; store?: ObservationStore },
): Promise<number> {
  if (!bot.entity || options.isCancelled() || cells.length === 0) return 0;
  let reclaimed = 0;
  const ordered = [...cells].sort((a, b) => b.y - a.y);
  const standFloor = bot.entity.position.floored().offset(0, -1, 0);

  for (const pos of ordered) {
    if (options.isCancelled() || !bot.entity) break;
    if (pos.equals(standFloor)) continue;
    if (pos.distanceTo(bot.entity.position) > 4.4) continue;
    const blk = bot.blockAt(pos);
    if (!blk || isAirBlock(blk.name) || blk.name === "water" || blk.name === "lava") continue;
    if (!canHarvestBlockDynamic(bot, blk.name)) continue;
    try {
      await equipBestToolForBlock(bot, blk);
      await aimImmediate(bot, pos.offset(0.5, 0.5, 0.5));
      await bot.dig(blk, true);
      options.store?.mobility.temporaryTraversalCells.delete(formatBlockKey(pos));
      reclaimed++;
      options.markProgress?.();
    } catch {
      // Non-fatal cleanup attempt; continue cleanly.
    }
  }
  return reclaimed;
}

export interface RetreatThreatInput {
  pos: Vec3;
  name?: string;
  is_swelling?: boolean;
  is_ranged?: boolean;
  has_axe?: boolean;
}

/**
 * Single-source multi-threat tactical retreat planner. Computes a safe walkable waypoint maximizing
 * weighted clearance from ALL active threats (heavily weighting swelling creepers), avoiding
 * hazards and cliffs, and gently biasing toward shelter or nearby companions.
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

        let minThreatDist = Number.POSITIVE_INFINITY;
        let threatScore = 0;
        for (const threat of threats) {
          const d = candidate.distanceTo(threat.pos);
          if (d < minThreatDist) minThreatDist = d;
          const mult = threat.is_swelling ? 2.8 : 1.0;
          threatScore += Math.min(14, d) * mult;
        }
        const shelterBonus =
          options.shelterPos &&
          candidate.distanceTo(options.shelterPos) < origin.distanceTo(options.shelterPos)
            ? 3.0
            : 0;
        const companionBonus =
          options.companionPos && candidate.distanceTo(options.companionPos) <= 10 ? 1.5 : 0;
        const heightPenalty = Math.abs(dy) * 0.7;
        const score =
          minThreatDist * 2.5 + threatScore * 0.5 + shelterBonus + companionBonus - heightPenalty;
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
