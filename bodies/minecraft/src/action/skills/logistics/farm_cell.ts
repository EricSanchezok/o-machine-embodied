/**
 * Action Skill (`action/skills/logistics/farm_cell.ts`) — Safe continuous harvesting of a
 * regenerating contraption cell (e.g. cobblestone generator, stone generator, basalt generator).
 *
 * Stands on a verified solid vantage outside lava/water trenches, locks raycast strictly onto
 * `targetPos`, uses `allowContainedAdjacentLava: true`, protects valuable enchanted tools by
 * preferring cheap pickaxes (and auto-crafting a backup `stone_pickaxe`), and loops cleanly up
 * to `count` harvests.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  HAZARD_BLOCK_NAMES,
  isAirBlock,
  isFluidBlock,
  REPLACEABLE_BLOCK_NAMES,
} from "../../../knowledge/blocks.js";
import { countInventoryItem } from "../../../observation/read/inventory.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import { analyzeDigSafety, digBlockWithTimeout, type BlockActionOutcome } from "../primitives/blocks.js";
import { equipBestToolForBlock } from "../primitives/loadout.js";
import { navigateToGoal } from "../primitives/navigation.js";
import { ensureExpendableTool } from "./crafting.js";

const { goals } = pathfinderPkg;

function hasDirectCellRay(bot: Bot, standFeet: Vec3, targetPos: Vec3): boolean {
  const eye = standFeet.offset(0.5, 1.62, 0.5);
  const aim = targetPos.offset(0.5, 0.5, 0.5);
  const delta = aim.minus(eye);
  const dist = delta.norm();
  if (dist < 0.7 || dist > 4.2) return false;
  const steps = Math.max(8, Math.ceil(dist * 8));
  for (let i = 1; i < steps; i++) {
    const sample = eye.plus(delta.scaled(i / steps)).floored();
    if (sample.equals(targetPos)) return true;
    const blk = bot.blockAt(sample);
    if (!blk) return false;
    if (blk.boundingBox === "block") return false;
  }
  return true;
}

/** Ranks safe solid standing spots 1..3 blocks from `targetPos` with clear ray to `targetPos`. */
export function findSafeFarmCellVantages(bot: Bot, targetPos: Vec3): Vec3[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const candidates: Array<{ pos: Vec3; score: number }> = [];

  for (let dx = -3; dx <= 3; dx++) {
    for (let dz = -3; dz <= 3; dz++) {
      const horiz = Math.hypot(dx, dz);
      if (horiz < 1.0 || horiz > 3.2) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const p = targetPos.offset(dx, dy, dz);
        const feet = bot.blockAt(p);
        const head = bot.blockAt(p.offset(0, 1, 0));
        const floor = bot.blockAt(p.offset(0, -1, 0));
        if (!feet || !head || !floor) continue;
        if (feet.boundingBox !== "empty" || head.boundingBox !== "empty") continue;
        if (floor.boundingBox !== "block") continue;
        if (
          isFluidBlock(feet.name) ||
          isFluidBlock(head.name) ||
          HAZARD_BLOCK_NAMES.has(feet.name) ||
          HAZARD_BLOCK_NAMES.has(floor.name)
        ) {
          continue;
        }
        // Keep at least 1 block clear of open lava at feet level.
        const lavaAdjacent = [
          [1, 0, 0],
          [-1, 0, 0],
          [0, 0, 1],
          [0, 0, -1],
        ].some(([ox, oy, oz]) => bot.blockAt(p.offset(ox!, oy!, oz!))?.name === "lava");
        if (lavaAdjacent) continue;

        if (!hasDirectCellRay(bot, p, targetPos)) continue;
        // Prefer standing as close as safely possible (horiz ~1.0m) so popped drops enter Minecraft's
        // 1.3-1.5m pickup magnet immediately before drifting into adjacent lava.
        // Only penalize steep vertical climbs (>2 blocks above current feet) so reachable 1-2 step
        // contraption rims remain top-ranked.
        const climbPenalty = p.y > origin.y + 2.2 ? 3.5 : p.y > origin.y + 0.5 ? 0.35 : 0;
        const distFromTarget = horiz * 1.6 + Math.abs(dy) * 0.25;
        const distFromBot = p.distanceTo(origin) * 0.12;
        candidates.push({ pos: p, score: climbPenalty + distFromTarget + distFromBot });
      }
    }
  }

  candidates.sort((a, b) => a.score - b.score);
  return candidates.map((c) => c.pos);
}

/** Finds the best safe solid standing spot 1..3 blocks from `targetPos` with clear ray. */
export function findSafeFarmCellVantage(bot: Bot, targetPos: Vec3): Vec3 | null {
  return findSafeFarmCellVantages(bot, targetPos)[0] ?? null;
}

/**
 * Safely harvests a regenerating contraption cell (e.g. cobblestone/stone/basalt generator) at
 * exact `pos`, up to `count` harvests (default 16, max 64), without damaging walls or lava sources.
 */
export async function farmRegeneratingCell(
  bot: Bot,
  options: {
    pos?: { x: number; y: number; z: number };
    count?: number;
    target?: string;
    store?: ObservationStore;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  if (!options.pos) {
    return {
      ok: false,
      summary: "mine(mode='farm_cell') requires exact target cell coordinate 'pos'.",
    };
  }
  const { isCancelled } = options;
  const serverRegistries = options.store?.getServerItemRegistries();
  const targetPos = new Vec3(
    Math.floor(options.pos.x),
    Math.floor(options.pos.y),
    Math.floor(options.pos.z),
  );
  const targetCount = Math.max(1, Math.min(64, Math.round(options.count ?? 16)));

  const vantages = findSafeFarmCellVantages(bot, targetPos);
  if (vantages.length === 0) {
    return {
      ok: false,
      summary: `No safe standing vantage with clear line-of-sight to farm cell (${targetPos.x},${targetPos.y},${targetPos.z}).`,
    };
  }

  let vantage = vantages[0]!;
  for (const candidate of vantages.slice(0, 4)) {
    if (isCancelled() || !bot.entity) break;
    if (bot.entity.position.distanceTo(candidate.offset(0.5, 0, 0.5)) <= 1.15) {
      vantage = candidate;
      break;
    }
    await navigateToGoal(bot, new goals.GoalBlock(candidate.x, candidate.y, candidate.z), {
      timeoutMs: 6_500,
      isCancelled,
    });
    if (bot.entity && bot.entity.position.distanceTo(candidate.offset(0.5, 0, 0.5)) <= 1.15) {
      vantage = candidate;
      break;
    }
  }
  bot.clearControlStates();
  if (isCancelled() || !bot.entity) return { ok: false, summary: "farm_cell cancelled." };

  let harvestedBlockName = options.target ?? "cobblestone";
  const initialTrackedCount = countInventoryItem(bot, harvestedBlockName);
  let mined = 0;
  let craftedBackupTools = 0;
  let lastAbortReason = "";

  for (let i = 0; i < targetCount; i++) {
    if (isCancelled() || !bot.entity) break;

    // Wait up to 3.2s for the contraption cell to regenerate a solid diggable block.
    const regenDeadline = Date.now() + 3_200;
    let liveBlock = bot.blockAt(targetPos);
    while (
      !isCancelled() &&
      (!liveBlock ||
        isAirBlock(liveBlock.name) ||
        isFluidBlock(liveBlock.name) ||
        REPLACEABLE_BLOCK_NAMES.has(liveBlock.name)) &&
      Date.now() < regenDeadline
    ) {
      await delay(100);
      liveBlock = bot.blockAt(targetPos);
    }

    if (
      !liveBlock ||
      isAirBlock(liveBlock.name) ||
      isFluidBlock(liveBlock.name) ||
      REPLACEABLE_BLOCK_NAMES.has(liveBlock.name)
    ) {
      lastAbortReason = `Cell (${targetPos.x},${targetPos.y},${targetPos.z}) did not regenerate within 3.2s (currently '${liveBlock?.name ?? "air"}').`;
      break;
    }

    if (mined === 0) harvestedBlockName = liveBlock.name;
    if (options.target && liveBlock.name !== options.target) {
      lastAbortReason = `Expected '${options.target}' at (${targetPos.x},${targetPos.y},${targetPos.z}), found '${liveBlock.name}'.`;
      break;
    }

    const safety = analyzeDigSafety(bot, targetPos, { allowContainedAdjacentLava: true });
    if (!safety.safe) {
      lastAbortReason = safety.reason ?? `Unsafe to mine cell (${targetPos.x},${targetPos.y},${targetPos.z}).`;
      break;
    }

    let toolChoice = await equipBestToolForBlock(bot, liveBlock, isCancelled, { serverRegistries });
    if (!toolChoice.ok) {
      // Auto-craft an expendable stone pickaxe if current tool broke or hit durability floor.
      const crafted = await ensureExpendableTool(bot, "pickaxe", {
        isCancelled,
        markProgress: options.markProgress,
      });
      if (crafted) {
        craftedBackupTools++;
        // Return to the cell after visiting a workstation.
        if (bot.entity.position.distanceTo(vantage.offset(0.5, 0, 0.5)) > 1.35) {
          await navigateToGoal(bot, new goals.GoalBlock(vantage.x, vantage.y, vantage.z), {
            timeoutMs: 6_000,
            isCancelled,
          });
        }
        const recheck = bot.blockAt(targetPos);
        if (!recheck || isAirBlock(recheck.name) || isFluidBlock(recheck.name)) continue;
        liveBlock = recheck;
        toolChoice = await equipBestToolForBlock(bot, liveBlock, isCancelled, { serverRegistries });
      }
      if (!toolChoice.ok) {
        lastAbortReason = toolChoice.reason ?? "No safe pickaxe available to continue farming.";
        break;
      }
    }

    // Lock aim squarely onto targetPos center so adjacent walls/lava are never touched.
    await aimImmediate(bot, targetPos.offset(0.5, 0.5, 0.5));
    await waitOnePhysicsTick(bot);
    if (isCancelled() || !bot.entity) break;

    const dug = await digBlockWithTimeout(
      bot,
      liveBlock,
      isCancelled,
      serverRegistries,
      false,
      options.onSubmitted,
    );
    if (!dug) {
      lastAbortReason = `Failed to break '${liveBlock.name}' at (${targetPos.x},${targetPos.y},${targetPos.z}).`;
      break;
    }
    mined++;
    options.markProgress?.();
    // Brief pause so drops fly into pickup radius while the next block regenerates.
    await delay(140);
  }

  // Brief final settle to collect the last popped drop before syncing.
  if (mined > 0 && !isCancelled()) {
    await delay(260);
    await syncInventoryWithServer(bot, 220);
  }

  const finalTrackedCount = countInventoryItem(bot, harvestedBlockName);
  const netCollected = Math.max(0, finalTrackedCount - initialTrackedCount);

  return {
    ok: mined > 0,
    summary:
      mined > 0
        ? `Farmed ${mined}/${targetCount} '${harvestedBlockName}' from regenerating cell (${targetPos.x},${targetPos.y},${targetPos.z}) (+${netCollected} in inventory${craftedBackupTools > 0 ? `, auto-crafted ${craftedBackupTools} backup pickaxe` : ""}).${lastAbortReason ? ` Stopped early: ${lastAbortReason}` : ""}`
        : lastAbortReason || `Could not farm cell (${targetPos.x},${targetPos.y},${targetPos.z}).`,
    data: {
      block: harvestedBlockName,
      pos: { x: targetPos.x, y: targetPos.y, z: targetPos.z },
      mined,
      requested: targetCount,
      collected: netCollected,
      crafted_backup_tools: craftedBackupTools,
      ...(lastAbortReason ? { stop_reason: lastAbortReason } : {}),
    },
  };
}
