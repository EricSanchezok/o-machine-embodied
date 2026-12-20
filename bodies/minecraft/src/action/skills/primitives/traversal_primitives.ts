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

import { canHarvestBlockDynamic, isAirBlock } from "../../../knowledge/blocks.js";
import { stepObstacle } from "../../../observation/read/clearance.js";
import { readPassage, isSafeTemporaryPlacementCell } from "../../../observation/read/passage.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import { mayReclaim, passageMaterial, mayConstructPassage, withTerrainRole } from "../../terrain.js";
import { readInventory } from "../../../observation/read/inventory.js";
import { placeBlockAtPosition } from "./blocks.js";
import { equipBestToolForBlock } from "./loadout.js";
import { navigateToGoal } from "./navigation.js";

const { goals } = pathfinderPkg;

/** A block acknowledgement can lead or lag the physics tick. Never act on
 * another level until both the support and the avatar have reached it. */
export async function waitForFooting(bot: Bot, cell: Vec3, cancelled: () => boolean) {
  const deadline = Date.now() + 650;
  while (!cancelled() && bot.entity && Date.now() < deadline) {
    if (bot.entity.onGround && bot.entity.position.floored().equals(cell)) {
      return !stepObstacle(bot, bot.entity.position, bot.entity.position);
    }
    await waitOnePhysicsTick(bot);
  }
  return false;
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
    if (!(await waitForFooting(bot, placedPos.offset(0, 1, 0), options.isCancelled))) break;
  }
  return {
    placed,
    placedCells,
    finalFeet: bot.entity ? bot.entity.position.floored() : new Vec3(0, 0, 0),
  };
}

/** Seek a lower foothold in a single walk-only search. A failed route never
 * authorizes stepping into open air or spending a fall cushion. */
export async function safeDescend(
  bot: Bot,
  options: {
    targetY: number;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<boolean> {
  if (!bot.entity || options.isCancelled()) return false;
  const origin = bot.entity.position.floored();
  const maxDrop = Math.min(3, origin.y - options.targetY);
  const landings = [];
  for (let dx = -6; dx <= 6; dx++) {
    for (let dz = -6; dz <= 6; dz++) {
      for (let drop = 1; drop <= maxDrop; drop++) {
        const at = origin.offset(dx + 0.5, -drop, dz + 0.5);
        if (!stepObstacle(bot, at, at)) {
          const cell = at.floored();
          landings.push(new goals.GoalBlock(cell.x, cell.y, cell.z));
        }
      }
    }
  }
  if (!landings.length) return false;
  await navigateToGoal(bot, new goals.GoalCompositeAny(landings), {
    maxDropDown: 3,
    timeoutMs: 3_500,
    isCancelled: options.isCancelled,
  });
  if (options.isCancelled() || !bot.entity?.onGround) return false;
  const at = bot.entity.position;
  if (at.y > origin.y - 1 || stepObstacle(bot, at, at)) return false;
  options.markProgress?.();
  return true;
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
