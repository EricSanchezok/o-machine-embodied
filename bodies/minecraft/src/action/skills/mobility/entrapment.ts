/**
 * Mobility Skill (`action/skills/mobility/entrapment.ts`) — Zero-heuristic L2/L3 entrapment
 * recovery (`escapeSuffocation`, `digStaircaseEscape`) and vertical climbable shaft traversal
 * (`climbVerticalShaft`).
 *
 * Reused across expedition routing (`travel.ts`), continuous locomotion (`locomotion.ts`), and
 * future Substrate C subterranean mining.
 */

import { guardedDig } from "../../removal.js";
import { readDoor, toggleDoor } from "../primitives/doorway.js";
import { withTerrainRole } from "../../terrain.js";
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  canHarvestBlockDynamic,
  isAirBlock,
  isHandOpenableTrapdoor,
  isProtectedClearBlock,
} from "../../../knowledge/blocks.js";
import {
  CLIMBABLE_BLOCK_NAMES,
  FALLING_GRAVITY_BLOCKS,
  getBestTemporaryTraversalMaterial,
  isRawNaturalTerrainBlock,
  isSoftEntrapmentBlock,
  isSuffocatingHeadBlock,
} from "../../../knowledge/mobility.js";
import { readInventory } from "../../../observation/read/inventory.js";
import { detectSealedCavity } from "../../../observation/read/terrain_graph.js";
import { formatBlockKey } from "../../../shared/coords.js";
import { getBlockProperties } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { aimImmediate } from "../../kinematics.js";
import { placeBlockAtPosition, type BlockActionOutcome } from "../primitives/blocks.js";
import { equipBestToolForBlock } from "../primitives/loadout.js";
import { navigateToGoal } from "../primitives/navigation.js";
import { isSafeTemporaryPlacementCell } from "../../../observation/read/passage.js";

const { goals } = pathfinderPkg;

/**
 * L2 Suffocation / Entanglement Self-Rescue: breaks ONLY the 1-2 natural soft blocks (`gravel`,
 * `sand`, `powder_snow`, `cobweb`, `*_leaves`, `snow`) directly inside the avatar's own head or
 * feet hitbox so falling gravel or tree canopies can never suffocate or freeze the avatar.
 */
export async function escapeSuffocation(
  bot: Bot,
  options: { isCancelled: () => boolean; markProgress?: () => void },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Suffocation rescue cancelled.", disposition: "benign" };
  }
  const feet = bot.entity.position.floored();
  const head = feet.offset(0, 1, 0);
  const headBlk = bot.blockAt(head);
  const feetBlk = bot.blockAt(feet);
  const softTargets = [headBlk, feetBlk].filter(
    (b): b is NonNullable<typeof b> => b !== null && isSoftEntrapmentBlock(b.name),
  );

  if (softTargets.length === 0) {
    // If genuinely suffocating inside a full opaque solid cube at head height (aligned 1:1 with
    // `isSuffocatingHeadBlock`), first try stepping 1 block to open air; only break if sealed.
    if (!headBlk || !isSuffocatingHeadBlock(headBlk.name, headBlk.boundingBox)) {
      return {
        ok: false,
        summary: "Avatar is not suffocating or entangled.",
        disposition: "benign",
      };
    }
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const adj = feet.offset(dx, 0, dz);
      const af = bot.blockAt(adj);
      const ah = bot.blockAt(adj.offset(0, 1, 0));
      if (af?.boundingBox === "empty" && ah?.boundingBox === "empty") {
        const stepped = await navigateToGoal(bot, new goals.GoalBlock(adj.x, adj.y, adj.z), {
          timeoutMs: 1_500,
          isCancelled: options.isCancelled,
        });
        if (stepped) {
          options.markProgress?.();
          return {
            ok: true,
            summary: `Stepped out of suffocating ${headBlk.name} to (${adj.x},${adj.y},${adj.z}).`,
          };
        }
      }
    }
    if (isProtectedClearBlock(headBlk.name)) {
      return { ok: false, summary: `Head overlaps protected block ${headBlk.name}; step aside manually.` };
    }
    softTargets.push(headBlk);
  }

  const cleared: string[] = [];
  for (const blk of softTargets) {
    if (options.isCancelled() || !bot.entity) break;
    try {
      await equipBestToolForBlock(bot, blk, options.isCancelled);
      await aimImmediate(bot, blk.position.offset(0.5, 0.5, 0.5));
      await withTerrainRole("emergency", () => guardedDig(bot, blk, options.isCancelled, true));
      cleared.push(blk.name);
      options.markProgress?.();
    } catch {
      // Try next cell if server already cleared falling block.
    }
  }
  return {
    ok: cleared.length > 0,
    summary:
      cleared.length > 0
        ? `Cleared entrapping block(s): ${cleared.join(", ")}.`
        : "Could not clear entrapping block.",
    data: { cleared },
  };
}

/**
 * Climbs up or down a vertical `ladder`, `vine`, `scaffolding`, or water `bubble_column` shaft,
 * automatically opening hand-openable wooden trapdoors capping the shaft exit.
 */
export async function climbVerticalShaft(
  bot: Bot,
  targetY: number,
  options: { isCancelled: () => boolean; markProgress?: () => void; timeoutMs?: number },
): Promise<boolean> {
  if (!bot.entity || options.isCancelled()) return false;
  const deadline = Date.now() + (options.timeoutMs ?? 8_000);
  const climbingUp = targetY > bot.entity.position.y;
  let moved = false;

  try {
    while (!options.isCancelled() && Date.now() < deadline && bot.entity) {
      const pos = bot.entity.position;
      const feet = pos.floored();
      if (climbingUp ? pos.y >= targetY - 0.15 : pos.y <= targetY + 0.5) {
        moved = true;
        break;
      }

      const feetBlk = bot.blockAt(feet);
      const headBlk = bot.blockAt(feet.offset(0, 1, 0));
      const aboveBlk = bot.blockAt(feet.offset(0, 2, 0));
      const farAboveBlk = bot.blockAt(feet.offset(0, 3, 0));
      const climbRef =
        feetBlk && (CLIMBABLE_BLOCK_NAMES.has(feetBlk.name) || feetBlk.name === "bubble_column")
          ? feetBlk
          : headBlk && (CLIMBABLE_BLOCK_NAMES.has(headBlk.name) || headBlk.name === "bubble_column")
            ? headBlk
            : null;
      const inClimbable = Boolean(climbRef);

      // Open any closed wooden trapdoor capping the top or current cell of the shaft (check 3 blocks ahead)!
      for (const checkBlk of [headBlk, aboveBlk, farAboveBlk, feetBlk]) {
        if (!checkBlk || !isHandOpenableTrapdoor(checkBlk.name)) continue;
        const door = readDoor(bot, checkBlk);
        if (door && !door.open) {
          await aimImmediate(bot, checkBlk.position.offset(0.5, 0.5, 0.5));
          if (!(await toggleDoor(bot, door, (live) => bot.activateBlock(live), options.isCancelled)))
            return false;
        }
      }

      if (!inClimbable) {
        // Step onto nearby ladder if within 3m horizontally.
        const nearbyClimb = bot.findBlock({
          maxDistance: 3.5,
          matching: (b) => Boolean(b) && CLIMBABLE_BLOCK_NAMES.has(b.name),
        });
        if (!nearbyClimb) break;
        await aimImmediate(bot, nearbyClimb.position.offset(0.5, 0.5, 0.5));
        bot.setControlState("forward", true);
        bot.setControlState("jump", climbingUp);
        await delay(120);
        moved = true;
        continue;
      }

      // Climb vertically centered inside the ladder/vine/scaffolding column!
      // Holding `jump=true` inside a ladder cell climbs cleanly at full speed (`0.2 b/tick`) WITHOUT
      // hugging the backing wall where an open trapdoor's 3px hinged lip would catch the 0.6-wide hitbox!
      const centerX = feet.x + 0.5;
      const centerZ = feet.z + 0.5;
      const offCenter = Math.hypot(pos.x - centerX, pos.z - centerZ);
      if (offCenter > 0.16) {
        await aimImmediate(bot, new Vec3(centerX, pos.y + 1.4, centerZ));
        bot.setControlState("forward", true);
      } else {
        bot.setControlState("forward", false);
      }
      bot.setControlState("jump", climbingUp);
      bot.setControlState("sneak", !climbingUp && feetBlk?.name === "scaffolding");
      moved = true;
      options.markProgress?.();
      await delay(60);
    }

    // At top of shaft: check BOTH `Math.round(targetY)` and current floored Y so stepping out
    // onto the upper deck works even when `pos.y` is 0.15 blocks shy of integer `targetY`!
    if (climbingUp && bot.entity && !options.isCancelled()) {
      const baseCell = bot.entity.position.floored();
      const candidateYs = Array.from(new Set([Math.round(targetY), baseCell.y + 1, baseCell.y]));
      let steppedLedge = false;
      for (const ly of candidateYs) {
        if (steppedLedge) break;
        const capBlk = bot.blockAt(new Vec3(baseCell.x, ly, baseCell.z));
        const capProps =
          capBlk && isHandOpenableTrapdoor(capBlk.name) ? getBlockProperties(capBlk) : null;
        const capFacing = capProps?.["open"] ? String(capProps["facing"] ?? "") : "";
        for (const [dx, dz] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ] as const) {
          // Skip direction physically walled off by an open trapdoor's vertical leaf!
          if (
            (capFacing === "west" && dx === 1) ||
            (capFacing === "east" && dx === -1) ||
            (capFacing === "north" && dz === 1) ||
            (capFacing === "south" && dz === -1)
          ) {
            continue;
          }
          const ledge = new Vec3(baseCell.x + dx, ly, baseCell.z + dz);
          const floor = bot.blockAt(ledge.offset(0, -1, 0));
          const body = bot.blockAt(ledge);
          const head = bot.blockAt(ledge.offset(0, 1, 0));
          if (
            floor?.boundingBox === "block" &&
            body?.boundingBox === "empty" &&
            head?.boundingBox === "empty"
          ) {
            await aimImmediate(bot, ledge.offset(0.5, 0.5, 0.5));
            bot.setControlState("jump", true);
            bot.setControlState("forward", true);
            await delay(420);
            steppedLedge = true;
            break;
          }
        }
      }
    }
  } finally {
    try {
      bot.setControlState("forward", false);
      bot.setControlState("jump", false);
      bot.setControlState("sneak", false);
    } catch {
      // Ignore disconnect errors.
    }
  }
  return moved;
}

/**
 * L3 Topological Zero-Exit Sealed-Cavity Escape:
 * Strictly runs ONLY when `detectSealedCavity` proves 0 non-destructive exits:
 * - Structural/artificial enclosure -> NEVER breaks a single block; returns clear Brain escalation.
 * - Natural cave/nether rock -> digs a safe 1x2 stepped staircase upward/outward with live lava,
 *   water, and falling-gravel ceiling pre-checks before every single block break.
 */
export async function digStaircaseEscape(
  bot: Bot,
  options: {
    protectedCells?: ReadonlySet<string>;
    maxSteps?: number;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome & { blockedByStructural?: boolean; notSealed?: boolean }> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Sealed-cavity escape cancelled." };
  }

  const origin = bot.entity.position.floored();
  const report = detectSealedCavity(bot, origin, {
    radius: 10,
    maxCells: 260,
    protectedCells: options.protectedCells,
  });

  if (!report.isSealed) {
    return {
      ok: false,
      notSealed: true,
      summary: "Area is not topologically sealed; non-destructive exit exists.",
    };
  }

  if (report.boundaryKind === "structural_blocks" || !report.recommendedStaircaseDir) {
    const sampleNote =
      report.structuralBlockSamples.length > 0
        ? report.structuralBlockSamples.join(", ")
        : "protected/hazardous blocks";
    return {
      ok: false,
      blockedByStructural: true,
      summary: `Enclosed inside a zero-exit space bounded by structural or hazardous blocks (${sampleNote}); refusing to auto-break. Ask a player, toggle a nearby switch/door, use a server command, or explicitly invoke act(mine).`,
      data: {
        sealed: true,
        boundary_kind: report.boundaryKind,
        structural_blocks: report.structuralBlockSamples,
      },
    };
  }

  const dir = report.recommendedStaircaseDir;
  const maxSteps = Math.min(12, Math.max(2, options.maxSteps ?? 8));
  let stepsDug = 0;

  for (let step = 0; step < maxSteps; step++) {
    if (options.isCancelled() || !bot.entity) break;
    const here = bot.entity.position.floored();
    const recheck = detectSealedCavity(bot, here, {
      radius: 8,
      maxCells: 180,
      protectedCells: options.protectedCells,
    });
    if (!recheck.isSealed) {
      return {
        ok: true,
        summary: `Escaped sealed natural cave via ${stepsDug}-step staircase to (${here.x},${here.y},${here.z}).`,
        data: { steps_dug: stepsDug, escaped: true, pos: here },
      };
    }

    // 1x2 stepped upward staircase requires clearing: headAbove `(0,+2,0)` + nextFeet `(dx,+1,dz)` + nextHead `(dx,+2,dz)`.
    const nextStand = here.offset(dir.dx, 1, dir.dz);
    const toClear = [here.offset(0, 2, 0), nextStand, nextStand.offset(0, 1, 0)];

    // Live hazard lookahead: refuse to dig if lava or water borders any block to clear!
    let hazardAhead = false;
    for (const targetPos of toClear) {
      for (const [ax, ay, az] of [
        [0, 1, 0],
        [1, 0, 0],
        [-1, 0, 0],
        [0, 0, 1],
        [0, 0, -1],
      ] as const) {
        const adj = bot.blockAt(targetPos.offset(ax, ay, az));
        if (adj && (adj.name === "lava" || adj.name === "water")) {
          hazardAhead = true;
          break;
        }
      }
      if (hazardAhead) break;
    }
    if (hazardAhead) {
      return {
        ok: stepsDug > 0,
        summary: `Halted staircase escape after ${stepsDug} step(s) due to adjacent lava/water pocket ahead.`,
        data: { steps_dug: stepsDug, hazard_ahead: true },
      };
    }

    let stepOk = true;
    for (const targetPos of toClear) {
      if (options.isCancelled() || !bot.entity) {
        stepOk = false;
        break;
      }
      const blk = bot.blockAt(targetPos);
      if (!blk || blk.boundingBox === "empty") continue;
      const cellKey = formatBlockKey(targetPos);
      if (
        options.protectedCells?.has(cellKey) ||
        !isRawNaturalTerrainBlock(blk.name) ||
        !canHarvestBlockDynamic(bot, blk.name)
      ) {
        stepOk = false;
        break;
      }
      try {
        await equipBestToolForBlock(bot, blk, options.isCancelled);
        await aimImmediate(bot, targetPos.offset(0.5, 0.5, 0.5));
        await withTerrainRole("emergency", () => guardedDig(bot, blk, options.isCancelled, true));
        options.markProgress?.();
        const above = bot.blockAt(targetPos.offset(0, 1, 0));
        if (above && FALLING_GRAVITY_BLOCKS.has(above.name)) {
          await delay(200);
          const fallen = bot.blockAt(targetPos);
          if (fallen && isRawNaturalTerrainBlock(fallen.name) && fallen.boundingBox === "block") {
            await equipBestToolForBlock(bot, fallen, options.isCancelled);
            await withTerrainRole("emergency", () =>
              guardedDig(bot, fallen, options.isCancelled, true),
            ).catch(() => {});
          }
        }
      } catch {
        stepOk = false;
        break;
      }
    }
    if (!stepOk) break;

    // Ensure solid footing under `nextStand` before stepping up!
    const nextFloorPos = nextStand.offset(0, -1, 0);
    const nextFloorBlk = bot.blockAt(nextFloorPos);
    if (nextFloorBlk && isAirBlock(nextFloorBlk.name)) {
      const mat = getBestTemporaryTraversalMaterial(readInventory(bot).totals);
      if (mat && isSafeTemporaryPlacementCell(bot, nextFloorPos, options.protectedCells)) {
        await placeBlockAtPosition(bot, nextFloorPos, mat, options.isCancelled);
      }
    }

    const stepped = await navigateToGoal(
      bot,
      new goals.GoalBlock(nextStand.x, nextStand.y, nextStand.z),
      { pace: "normal", timeoutMs: 3_000, isCancelled: options.isCancelled },
    );
    if (!stepped) {
      await aimImmediate(bot, nextStand.offset(0.5, 0.5, 0.5));
      bot.setControlState("forward", true);
      bot.setControlState("jump", true);
      await delay(320);
      bot.setControlState("forward", false);
      bot.setControlState("jump", false);
    }
    stepsDug++;
  }

  const finalHere = bot.entity ? bot.entity.position.floored() : origin;
  const finalCheck = detectSealedCavity(bot, finalHere, {
    radius: 8,
    maxCells: 180,
    protectedCells: options.protectedCells,
  });
  return {
    ok: !finalCheck.isSealed || stepsDug > 0,
    summary: !finalCheck.isSealed
      ? `Escaped sealed cave via ${stepsDug}-step staircase to (${finalHere.x},${finalHere.y},${finalHere.z}).`
      : `Dug ${stepsDug} upward staircase step(s) toward exit (now at (${finalHere.x},${finalHere.y},${finalHere.z})).`,
    data: { steps_dug: stepsDug, escaped: !finalCheck.isSealed, pos: finalHere },
  };
}
