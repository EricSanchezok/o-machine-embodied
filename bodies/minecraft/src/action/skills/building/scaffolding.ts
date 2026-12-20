/**
 * Action Skill (`action/skills/scaffolding.ts`) — Automatic temporary scaffolding planner &
 * executor for tall construction and top-down demolition.
 *
 * Responsibility:
 * - Pick cheap, non-gravity, non-reserved scaffold material (`scaffolding` > `dirt` > `cobblestone`
 *   > `cobbled_deepslate` > `netherrack` > abundant non-blueprint filler).
 * - Plan safe exterior/interior scaffold columns adjacent to elevated work cells (`y > feetY + 4`).
 * - Pillar-up cleanly using jump-and-place underfoot and register every placed block in the
 *   blueprint's persistent `scaffoldCells` ledger.
 * - Dismantle verified temporary supports top-down, confirming each landing before moving on.
 *
 * Non-responsibility: Does NOT hold arbiter locks or mutate `WorldRecord`.
 */

import { canStepDownScaffold, mayRemoveScaffold, withTerrainRole } from "../../terrain.js";
import { analyzeDigSafety } from "../primitives/dig_safety.js";
import { guardedDig } from "../../removal.js";
import { stepObstacle } from "../../../observation/read/clearance.js";
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { HAZARD_BLOCK_NAMES, isAirBlock, REPLACEABLE_BLOCK_NAMES } from "../../../knowledge/blocks.js";
import {
  isGravityBlock,
  isScaffoldMaterial,
  PREFERRED_SCAFFOLD_MATERIALS,
} from "../../../knowledge/placement.js";
import { readCarriedItems } from "../../../observation/read/inventory.js";
import { getToolPlugin } from "../../../shared/mineflayer_ext.js";
import type { UnreachableBlocks } from "../../reachability.js";
import { mineTargetBlock, type BlockActionOutcome } from "../primitives/blocks.js";
import { navigateToGoal } from "../primitives/navigation.js";
import { pillarUp, safeDescend, waitForFooting } from "../primitives/traversal_primitives.js";

const { goals } = pathfinderPkg;

export const scaffoldCoordKey = (pos: { x: number; y: number; z: number }) =>
  `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;

export function parseScaffoldCoordKey(key: string): Vec3 | null {
  const parts = key.split(",").map(Number);
  if (parts.length !== 3 || !parts.every(Number.isInteger)) return null;
  return new Vec3(parts[0]!, parts[1]!, parts[2]!);
}

/**
 * Selects the best cheap solid scaffold material currently carried in inventory without stealing
 * scarce items needed for remaining blueprint cells or reserved items.
 */
export function pickScaffoldMaterial(
  bot: Bot,
  blueprintMissing: Record<string, number> = {},
  reserve: Record<string, number> = {},
): string | null {
  const counts = new Map<string, number>();
  for (const item of readCarriedItems(bot)) {
    counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
  }
  const spare = (name: string) =>
    (counts.get(name) ?? 0) - (reserve[name] ?? 0) - (blueprintMissing[name] ?? 0);

  const orderedCandidates = [
    ...PREFERRED_SCAFFOLD_MATERIALS,
    ...[...counts.keys()].filter(
      (name) => isScaffoldMaterial(name) && !PREFERRED_SCAFFOLD_MATERIALS.includes(name),
    ),
  ];

  for (const candidate of orderedCandidates) {
    if (spare(candidate) > 0) return candidate;
  }
  // Fallback: prefer scaffold materials even if also used in blueprint (temporary scaffolds are
  // reclaimed top-down after construction finishes!).
  for (const candidate of orderedCandidates) {
    if ((counts.get(candidate) ?? 0) - (reserve[candidate] ?? 0) > 0 && !isGravityBlock(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Only air may receive a support. The two cells above must admit the avatar.
 */
export function isScaffoldColumnClear(
  bot: Bot,
  sx: number,
  sz: number,
  fromY: number,
  desiredStandY: number,
  solidBlueprintCells: ReadonlySet<string>,
): boolean {
  for (let y = fromY; y <= desiredStandY + 1; y++) {
    const blk = bot.blockAt(new Vec3(sx, y, sz));
    if (!blk) return false;
    const open = y < desiredStandY ? isAirBlock(blk.name) : REPLACEABLE_BLOCK_NAMES.has(blk.name);
    if (!open) return false;
    if (y <= desiredStandY && solidBlueprintCells.has(scaffoldCoordKey({ x: sx, y, z: sz }))) {
      return false;
    }
  }
  return true;
}

/**
 * Finds the best clear vertical column `(sx, sz)` within 1..3 blocks horizontally of `targetWorkPos`
 * that does not collide with solid blueprint footprint cells at the working height and has solid
 * ground underneath.
 */
export function findScaffoldBaseColumn(
  bot: Bot,
  targetWorkPos: Vec3,
  solidBlueprintCells: ReadonlySet<string>,
  desiredStandY: number,
): Vec3 | null {
  if (!bot.entity) return null;
  const origin = bot.entity.position;
  const candidates: Array<{ pos: Vec3; score: number }> = [];

  for (let dx = -3; dx <= 3; dx++) {
    for (let dz = -3; dz <= 3; dz++) {
      const horiz = Math.hypot(dx, dz);
      if (horiz < 1.0 || horiz > 3.6) continue;
      const sx = Math.floor(targetWorkPos.x) + dx;
      const sz = Math.floor(targetWorkPos.z) + dz;

      // Scan downward from `desiredStandY` to find the existing walkable floor in this column.
      let baseY: number | null = null;
      for (let y = desiredStandY; y >= Math.floor(origin.y) - 6; y--) {
        const blk = bot.blockAt(new Vec3(sx, y, sz));
        if (!blk) break;
        if (!REPLACEABLE_BLOCK_NAMES.has(blk.name)) {
          if (blk.boundingBox !== "block" || HAZARD_BLOCK_NAMES.has(blk.name)) break;
          baseY = y + 1;
          break;
        }
      }
      // A ceiling, or the top of a wall above the desired feet, is not a base.
      if (baseY === null || baseY > desiredStandY) continue;
      if (!isScaffoldColumnClear(bot, sx, sz, baseY, desiredStandY, solidBlueprintCells)) {
        continue;
      }
      const heightToClimb = Math.max(0, desiredStandY - baseY);
      const distFromBot = Math.hypot(sx + 0.5 - origin.x, sz + 0.5 - origin.z);
      candidates.push({
        pos: new Vec3(sx, baseY, sz),
        score: distFromBot * 1.2 + heightToClimb * 0.8 + Math.abs(horiz - 2.0),
      });
    }
  }

  candidates.sort((a, b) => a.score - b.score);
  return candidates[0]?.pos ?? null;
}

/**
 * Climbs via temporary underfoot scaffolding toward `targetWorkPos.y - 1` (up to `maxSteps` blocks
 * per invocation) and records every placed temporary block in `scaffoldCells`.
 */
export async function executeScaffoldClimb(
  bot: Bot,
  options: {
    targetPos: Vec3;
    solidBlueprintCells: ReadonlySet<string>;
    scaffoldCells: Set<string>;
    blueprintMissing?: Record<string, number>;
    reserve?: Record<string, number>;
    maxSteps?: number;
    isCancelled: () => boolean;
    markProgress?: () => void;
    onScaffoldChanged?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Scaffold climb cancelled." };
  }

  const material = pickScaffoldMaterial(bot, options.blueprintMissing, options.reserve);
  if (!material) {
    return {
      ok: false,
      summary:
        "No cheap scaffold blocks available in inventory (carry dirt, cobblestone, or scaffolding to reach upper layers).",
    };
  }

  // Stand at `targetPos.y - 1` so eye height (`standY + 1.62 = targetPos.y + 0.62`) is strictly
  // above `targetPos.y`, guaranteeing visible top-face placement on `targetPos.y` and side-face
  // placement up to `targetPos.y + 3`!
  const desiredStandY = Math.max(
    Math.floor(bot.entity.position.y) + 1,
    Math.floor(options.targetPos.y) - 1,
  );
  const currentFeet = bot.entity.position.floored();

  // If already standing directly on a clear scaffold column next to the target, pillar up in place!
  const horizToTarget = Math.hypot(
    currentFeet.x + 0.5 - (options.targetPos.x + 0.5),
    currentFeet.z + 0.5 - (options.targetPos.z + 0.5),
  );
  let climbColumn: Vec3 | null = null;
  if (
    horizToTarget >= 1.0 &&
    horizToTarget <= 3.8 &&
    isScaffoldColumnClear(
      bot,
      currentFeet.x,
      currentFeet.z,
      currentFeet.y,
      desiredStandY,
      options.solidBlueprintCells,
    )
  ) {
    climbColumn = currentFeet.clone();
  } else {
    climbColumn = findScaffoldBaseColumn(
      bot,
      options.targetPos,
      options.solidBlueprintCells,
      desiredStandY,
    );
    if (!climbColumn) {
      return {
        ok: false,
        summary: `Could not find a clear scaffold column near (${options.targetPos.x},${options.targetPos.y},${options.targetPos.z}).`,
      };
    }
    const reached = await navigateToGoal(
      bot,
      new goals.GoalBlock(climbColumn.x, climbColumn.y, climbColumn.z),
      { timeoutMs: 7_000, isCancelled: options.isCancelled },
    );
    if (!reached || options.isCancelled() || !bot.entity) {
      return {
        ok: false,
        summary: `Could not walk onto scaffold base (${climbColumn.x},${climbColumn.y},${climbColumn.z}).`,
      };
    }
  }

  if (bot.entity.position.floored().y >= desiredStandY) {
    return { ok: true, summary: "Reached working height on existing terrain.", data: { placed: 0 } };
  }
  const { placed, finalFeet: nowFeet } = await withTerrainRole("scaffold", () =>
    pillarUp(bot, {
      material,
      targetStandY: desiredStandY,
      maxSteps: options.maxSteps ?? 4,
      forbiddenCells: options.solidBlueprintCells,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
      onBlockPlaced: (placedPos) => {
        options.scaffoldCells.add(scaffoldCoordKey(placedPos));
        options.onScaffoldChanged?.();
      },
    }),
  );

  if (placed === 0) {
    return {
      ok: false,
      summary: `Could not place temporary ${material} scaffold at (${climbColumn.x},${climbColumn.y},${climbColumn.z}).`,
    };
  }
  return {
    ok: true,
    summary: `Placed ${placed} temporary ${material} scaffold block(s); now at (${nowFeet.x},${nowFeet.y},${nowFeet.z}).`,
    data: { placed, material, pos: nowFeet, total_scaffolds: options.scaffoldCells.size },
  };
}

/**
 * Safely dismantles up to `maxSteps` temporary scaffold blocks in top-down order.
 * Stepping off or descending one block at a time ensures the bot never digs out a tall pillar
 * from below and takes fall damage.
 */
export async function executeScaffoldClear(
  bot: Bot,
  options: {
    scaffoldCells: Set<string>;
    forbidden?: ReadonlySet<string>;
    targetPos?: Vec3;
    unreachable: UnreachableBlocks;
    maxSteps?: number;
    isCancelled: () => boolean;
    markProgress?: () => void;
    onScaffoldChanged?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Scaffold clear cancelled." };
  }

  // Prune any scaffold cells that are already air in the live world.
  for (const key of [...options.scaffoldCells]) {
    const pos = parseScaffoldCoordKey(key);
    if (!pos) {
      options.scaffoldCells.delete(key);
      continue;
    }
    const blk = bot.blockAt(pos);
    if (blk && isAirBlock(blk.name)) {
      options.scaffoldCells.delete(key);
      options.onScaffoldChanged?.();
    }
  }

  const ordered = [...options.scaffoldCells]
    .map((key) => ({ key, pos: parseScaffoldCoordKey(key)! }))
    .filter(({ pos }) => pos && (!options.targetPos || pos.equals(options.targetPos)))
    .sort((a, b) => {
      return b.pos.y - a.pos.y || a.pos.distanceTo(bot.entity.position) - b.pos.distanceTo(bot.entity.position);
    });

  if (ordered.length === 0) {
    return { ok: true, summary: "All temporary scaffolds are already cleared." };
  }

  const maxSteps = Math.min(6, Math.max(1, options.maxSteps ?? 3));
  const startHealth = bot.health ?? 20;
  let cleared = 0;

  for (const entry of ordered) {
    if (cleared >= maxSteps || options.isCancelled() || !bot.entity?.onGround) break;
    if ((bot.health ?? 20) < startHealth - 0.5) break;
    const live = bot.blockAt(entry.pos);
    if (!live || options.forbidden?.has(entry.key)) continue;
    if (isAirBlock(live.name)) {
      options.scaffoldCells.delete(entry.key);
      options.onScaffoldChanged?.();
      continue;
    }

    if (!isScaffoldMaterial(live.name)) continue;
    const underfoot = () => bot.entity?.position.floored().offset(0, -1, 0).equals(entry.pos);
    if (underfoot() && !canStepDownScaffold(bot, entry.pos)) {
      const exits = [];
      for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const next = entry.pos.offset(dx, 1, dz);
        if (!stepObstacle(bot, bot.entity.position, next.offset(0.5, 0, 0.5))) {
          exits.push(new goals.GoalBlock(next.x, next.y, next.z));
        }
      }
      if (!exits.length) continue;
      await navigateToGoal(bot, new goals.GoalCompositeAny(exits), {
        timeoutMs: 2_500,
        isCancelled: options.isCancelled,
      });
      if (!bot.entity?.onGround || underfoot()) continue;
    }

    const available = () =>
      !options.isCancelled() &&
      !!bot.entity &&
      !options.forbidden?.has(entry.key) &&
      mayRemoveScaffold(bot, entry.pos);
    if (!available()) continue;

    let submitted = false;
    const remove = () =>
      withTerrainRole("scaffold", () =>
        mineTargetBlock(bot, {
          target: live.name,
          pos: entry.pos,
          mode: "clear",
          unreachable: options.unreachable,
          isCancelled: options.isCancelled,
          onSubmitted: () => {
            submitted = true;
          },
        }),
      );
    const steppingDown = underfoot();
    try {
      if (steppingDown) {
        await getToolPlugin(bot)
          ?.equipForBlock(live)
          .catch(() => {});
        if (!available() || !analyzeDigSafety(bot, entry.pos).safe) continue;
        await withTerrainRole("scaffold", () => guardedDig(bot, live, options.isCancelled));
      } else {
        const result = await remove();
        if (!result.ok && !submitted && available() && bot.entity.position.y > entry.pos.y + 3) {
          const descended = await safeDescend(bot, {
            targetY: entry.pos.y,
            isCancelled: options.isCancelled,
            markProgress: options.markProgress,
          });
          if (descended && available()) await remove();
        }
      }
    } catch {
      // An interrupted or superseded placement remains on the inspection list.
      continue;
    }
    const after = bot.blockAt(entry.pos);
    if (!options.isCancelled() && after && isAirBlock(after.name)) {
      options.scaffoldCells.delete(entry.key);
      options.onScaffoldChanged?.();
      options.markProgress?.();
      cleared++;
      if (steppingDown && !(await waitForFooting(bot, entry.pos, options.isCancelled))) break;
    }
  }

  return cleared > 0
    ? {
        ok: true,
        summary: `Cleared ${cleared} temporary scaffold block(s) (${options.scaffoldCells.size} remaining).`,
        data: { cleared, remaining_scaffolds: options.scaffoldCells.size },
      }
    : {
        ok: false,
        summary: `Check access, support and ownership for ${options.scaffoldCells.size} remaining temporary scaffold block(s), starting at (${ordered[0]!.key}).`,
      };
}
