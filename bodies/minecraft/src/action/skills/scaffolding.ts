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
 * - Dismantle temporary scaffolds strictly top-down (never dropping > 3 blocks) once elevated work
 *   finishes so finished structures leave zero stray dirt pillars.
 *
 * Non-responsibility: Does NOT hold arbiter locks or mutate `WorldRecord`.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { isAirBlock, REPLACEABLE_BLOCK_NAMES } from "../../knowledge/blocks.js";
import { isGravityBlock, PREFERRED_SCAFFOLD_MATERIALS } from "../../knowledge/placement.js";
import { readCarriedItems } from "../../observation/read/inventory.js";
import type { UnreachableBlocks } from "../reachability.js";
import { mineTargetBlock, placeBlockAtPosition, type BlockActionOutcome } from "./blocks.js";
import { navigateToGoal } from "./navigation.js";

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

  for (const candidate of PREFERRED_SCAFFOLD_MATERIALS) {
    if (spare(candidate) > 0) return candidate;
  }
  // Fallback: prefer preferred scaffold materials even if also used in blueprint (scaffolds are
  // recovered after dismantling!).
  for (const candidate of PREFERRED_SCAFFOLD_MATERIALS) {
    if ((counts.get(candidate) ?? 0) - (reserve[candidate] ?? 0) > 0 && !isGravityBlock(candidate)) {
      return candidate;
    }
  }
  return null;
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
      let columnClear = true;
      for (let y = desiredStandY + 1; y >= Math.floor(origin.y) - 6; y--) {
        const blk = bot.blockAt(new Vec3(sx, y, sz));
        if (!blk) {
          columnClear = false;
          break;
        }
        if (y <= desiredStandY && solidBlueprintCells.has(scaffoldCoordKey({ x: sx, y, z: sz }))) {
          columnClear = false;
          break;
        }
        if (y <= desiredStandY && !REPLACEABLE_BLOCK_NAMES.has(blk.name)) {
          baseY = y + 1;
          break;
        }
      }
      if (!columnClear || baseY === null) continue;
      // Ensure headroom above the desired stand elevation is clear.
      const head1 = bot.blockAt(new Vec3(sx, desiredStandY, sz));
      const head2 = bot.blockAt(new Vec3(sx, desiredStandY + 1, sz));
      if (
        !head1 ||
        !head2 ||
        !REPLACEABLE_BLOCK_NAMES.has(head1.name) ||
        !REPLACEABLE_BLOCK_NAMES.has(head2.name)
      ) {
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
 * Climbs via temporary underfoot scaffolding toward `targetWorkPos.y - 2` (up to `maxSteps` blocks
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
    !options.solidBlueprintCells.has(scaffoldCoordKey(currentFeet))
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

  const maxSteps = Math.min(8, Math.max(1, options.maxSteps ?? 4));
  let placed = 0;
  for (let step = 0; step < maxSteps; step++) {
    if (options.isCancelled() || !bot.entity) break;
    const feet = bot.entity.position.floored();
    if (feet.y >= desiredStandY) break;
    if (options.solidBlueprintCells.has(scaffoldCoordKey(feet))) break;

    const ok = await placeBlockAtPosition(
      bot,
      feet,
      material,
      options.isCancelled,
      undefined,
      {},
      options.markProgress,
    );
    if (!ok) break;
    options.scaffoldCells.add(scaffoldCoordKey(feet));
    options.onScaffoldChanged?.();
    placed++;
  }

  if (placed === 0) {
    return {
      ok: false,
      summary: `Could not place temporary ${material} scaffold at (${climbColumn.x},${climbColumn.y},${climbColumn.z}).`,
    };
  }
  const nowFeet = bot.entity.position.floored();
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
    .filter((entry) => Boolean(entry.pos))
    .sort((a, b) => {
      if (options.targetPos) {
        if (a.pos.equals(options.targetPos)) return -1;
        if (b.pos.equals(options.targetPos)) return 1;
      }
      return b.pos.y - a.pos.y || a.pos.distanceTo(bot.entity.position) - b.pos.distanceTo(bot.entity.position);
    });

  if (ordered.length === 0) {
    return { ok: true, summary: "All temporary scaffolds are already cleared." };
  }

  const maxSteps = Math.min(6, Math.max(1, options.maxSteps ?? 3));
  let cleared = 0;

  for (const entry of ordered) {
    if (cleared >= maxSteps || options.isCancelled() || !bot.entity) break;
    const live = bot.blockAt(entry.pos);
    if (!live || isAirBlock(live.name)) {
      options.scaffoldCells.delete(entry.key);
      options.onScaffoldChanged?.();
      continue;
    }

    // If standing directly on top of this top scaffold block, check if stepping safely down 1 block
    // (or stepping onto adjacent solid ground) is safe first; otherwise dig directly underneath ONLY
    // when the block below it is solid (`drop == 1`).
    const feetBelow = bot.entity.position.floored().offset(0, -1, 0);
    if (feetBelow.equals(entry.pos)) {
      const belowScaffold = bot.blockAt(entry.pos.offset(0, -1, 0));
      const safeOneBlockDrop = Boolean(belowScaffold && belowScaffold.boundingBox === "block");
      if (!safeOneBlockDrop) {
        // Step onto adjacent walkable ground before clearing.
        let steppedOff = false;
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          const adj = entry.pos.offset(dx, 1, dz);
          const f = bot.blockAt(adj);
          const h = bot.blockAt(adj.offset(0, 1, 0));
          const g = bot.blockAt(adj.offset(0, -1, 0));
          if (f?.boundingBox === "empty" && h?.boundingBox === "empty" && g?.boundingBox === "block") {
            steppedOff = await navigateToGoal(bot, new goals.GoalBlock(adj.x, adj.y, adj.z), {
              timeoutMs: 2_500,
              isCancelled: options.isCancelled,
            });
            if (steppedOff) break;
          }
        }
        if (!steppedOff) continue;
      } else {
        // Safe 1-block controlled descent directly down our own scaffold tower!
        const toolPlugin = (bot as unknown as { tool?: { equipForBlock: (b: unknown) => Promise<void> } }).tool;
        await toolPlugin?.equipForBlock(live).catch(() => {});
        if (options.isCancelled()) break;
        try {
          await bot.dig(live);
          options.markProgress?.();
          const after = bot.blockAt(entry.pos);
          if (after && isAirBlock(after.name)) {
            options.scaffoldCells.delete(entry.key);
            options.onScaffoldChanged?.();
            cleared++;
          }
        } catch {
          // Fall through to standard clear on next pass.
        }
        continue;
      }
    }

    let res = await mineTargetBlock(bot, {
      target: live.name,
      pos: { x: entry.pos.x, y: entry.pos.y, z: entry.pos.z },
      mode: "clear",
      unreachable: options.unreachable,
      markProgress: options.markProgress,
      isCancelled: options.isCancelled,
    });
    // If perched on a finished upper roof/spire (>3 blocks above remaining scaffolds), locate a
    // nearby walkable lower landing pad (e.g. balcony or ground outside the roof eave) and perform
    // a controlled non-destructive descent before retrying teardown.
    if (!res.ok && !options.isCancelled() && bot.entity && bot.entity.position.y > entry.pos.y + 3) {
      const botPos = bot.entity.position.floored();
      const landings: Array<{ pos: Vec3; score: number }> = [];
      for (let dx = -6; dx <= 6; dx++) {
        for (let dz = -6; dz <= 6; dz++) {
          for (let y = botPos.y - 2; y >= Math.max(entry.pos.y - 2, botPos.y - 8); y--) {
            const p = new Vec3(botPos.x + dx, y, botPos.z + dz);
            const feet = bot.blockAt(p);
            const head = bot.blockAt(p.offset(0, 1, 0));
            const floor = bot.blockAt(p.offset(0, -1, 0));
            if (
              feet?.boundingBox === "empty" &&
              head?.boundingBox === "empty" &&
              floor?.boundingBox === "block" &&
              !floor.name.endsWith("_wall") &&
              !floor.name.endsWith("_fence")
            ) {
              // Require an unobstructed vertical air column from `y` up to `botPos.y` so we never
              // pick indoor cells sealed underneath a solid roof.
              let openDropShaft = true;
              for (let cy = y + 2; cy <= botPos.y; cy++) {
                if (bot.blockAt(new Vec3(p.x, cy, p.z))?.boundingBox !== "empty") {
                  openDropShaft = false;
                  break;
                }
              }
              if (!openDropShaft) continue;
              const distToScaffold = p.distanceTo(entry.pos);
              const distFromBot = Math.hypot(dx, dz);
              landings.push({ pos: p, score: distFromBot * 1.4 + distToScaffold * 0.6 });
              break;
            }
          }
        }
      }
      landings.sort((a, b) => a.score - b.score);

      const safeMaxDrop = Math.min(8, Math.max(3, Math.floor((bot.health ?? 20) - 4) + 3));
      for (const landing of landings.slice(0, 4)) {
        const reached = await navigateToGoal(
          bot,
          new goals.GoalBlock(landing.pos.x, landing.pos.y, landing.pos.z),
          { maxDropDown: safeMaxDrop, timeoutMs: 4_500, isCancelled: options.isCancelled },
        );
        if (reached || (bot.entity && bot.entity.position.y <= entry.pos.y + 3)) break;
      }
      if (!options.isCancelled() && bot.entity) {
        options.unreachable.clear();
        res = await mineTargetBlock(bot, {
          target: live.name,
          pos: { x: entry.pos.x, y: entry.pos.y, z: entry.pos.z },
          mode: "clear",
          unreachable: options.unreachable,
          markProgress: options.markProgress,
          isCancelled: options.isCancelled,
        });
      }
    }
    if (res.ok) {
      options.scaffoldCells.delete(entry.key);
      options.onScaffoldChanged?.();
      cleared++;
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
        summary: `Could not clear remaining temporary scaffolds (${options.scaffoldCells.size} left).`,
      };
}
