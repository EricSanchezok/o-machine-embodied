/**
 * Strict Tier-0 Action Skill (`action/skills/primitives/traversal_primitives.ts`) —
 * General low-level vertical/horizontal mobility primitives (`isSafeTemporaryPlacementCell`,
 * `pillarUp`, zero-damage `safeDescend`, `extendPassage`, `reclaimTemporaryTraversalBlocks`).
 *
 * Boundary: STRICT Tier-0 — may ONLY import sibling `primitives/*`, `action/kinematics`,
 * `observation/*`, `knowledge/*`, and `shared/*`. NEVER imports Tier-1/Tier-2 skill directories.
 */
import { guardedDig } from "../../removal.js";

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { canHarvestBlockDynamic, HAZARD_BLOCK_NAMES, isAirBlock } from "../../../knowledge/blocks.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { readPassage, isSafeTemporaryPlacementCell } from "../../../observation/read/passage.js";
import { getEntityPhysicsFlags } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { aimImmediate } from "../../kinematics.js";
import { mayReclaim, passageMaterial, mayConstructPassage, withTerrainRole } from "../../terrain.js";
import { readInventory } from "../../../observation/read/inventory.js";
import { placeBlockAtPosition } from "./blocks.js";
import { equipBestToolForBlock, equipFallCushionItem } from "./loadout.js";
import { navigateToGoal } from "./navigation.js";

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
 * Reclaims disposable temporary blocks placed by `pillarUp` (top-down within reach, never mining
 * the block directly under the avatar's own feet) so wilderness/cave traversal leaves zero mess.
 */
export async function reclaimTemporaryTraversalBlocks(
  bot: Bot,
  cells: readonly Vec3[],
  options: {
    isCancelled: () => boolean;
    markProgress?: () => void;
    material: string;
  },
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
    const owns = () => mayReclaim(bot, pos, options.material);
    if (blk.name !== options.material || !owns() || !canHarvestBlockDynamic(bot, blk.name)) continue;
    try {
      await equipBestToolForBlock(bot, blk, options.isCancelled);
      await aimImmediate(bot, pos.offset(0.5, 0.5, 0.5));
      await withTerrainRole("cleanup", () =>
        guardedDig(bot, blk, () => options.isCancelled() || !owns(), true),
      );
      if (!isAirBlock(bot.blockAt(pos)?.name)) continue;
      reclaimed++;
      options.markProgress?.();
    } catch {
      // Non-fatal cleanup attempt; continue cleanly.
    }
  }
  return reclaimed;
}

function planPassage(bot: Bot, from: Vec3, target: Vec3, forbiddenCells?: ReadonlySet<string>) {
  const counts = readInventory(bot).totals;
  const material = passageMaterial(bot, counts);
  if (!material) return;
  const passage = readPassage(bot, from, target);
  if (
    !passage ||
    !mayConstructPassage(bot, material, counts[material] ?? 0, passage.cells) ||
    !passage.cells.every((p) => isSafeTemporaryPlacementCell(bot, p, forbiddenCells))
  )
    return;
  return { ...passage, material };
}

export function canExtendPassage(bot: Bot, from: Vec3, target: Vec3) {
  return !!planPassage(bot, from, target);
}

/** Advance one support only. Re-read the rest of the span after every change. */
export async function extendPassage(
  bot: Bot,
  target: Vec3,
  options: {
    frontier?: Vec3;
    isCancelled: () => boolean;
    markProgress?: () => void;
    forbiddenCells?: ReadonlySet<string>;
  },
) {
  if (!bot.entity?.onGround || options.isCancelled()) return false;
  const from = options.frontier?.floored();
  if (
    from &&
    !from.equals(bot.entity.position.floored()) &&
    planPassage(bot, from, target, options.forbiddenCells)
  ) {
    const reached = await navigateToGoal(bot, new goals.GoalBlock(from.x, from.y, from.z), {
      pace: "cautious",
      timeoutMs: 4_000,
      isCancelled: options.isCancelled,
    });
    if (
      !reached ||
      !bot.entity?.onGround ||
      options.isCancelled() ||
      !from.equals(bot.entity.position.floored())
    )
      return false;
  }
  const span = planPassage(bot, bot.entity.position, target, options.forbiddenCells);
  if (!span) return false;
  const { material, start, cells, landing } = span;
  const pos = cells[0]!;
  const step = { ...options, material, maxSteps: 1 };
  return withTerrainRole("passage", async () => {
    if (span.kind === "bridge") {
      return placeBlockAtPosition(
        bot,
        pos,
        material,
        options.isCancelled,
        undefined,
        {},
        options.markProgress,
      );
    }
    const raised = await pillarUp(bot, { ...step, targetStandY: start.y + 1 });
    if (!raised.placed || options.isCancelled()) return false;
    if (cells.length === 1) {
      const goal = landing.floored();
      const reached = await navigateToGoal(bot, new goals.GoalBlock(goal.x, goal.y, goal.z), {
        pace: "cautious",
        timeoutMs: 1_800,
        isCancelled: options.isCancelled,
      });
      if (reached) await reclaimTemporaryTraversalBlocks(bot, raised.placedCells, step);
    }
    return true;
  });
}
