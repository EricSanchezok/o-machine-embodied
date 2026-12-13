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

import {
  canHarvestBlockDynamic,
  HAZARD_BLOCK_NAMES,
  isAirBlock,
  isBedBlock,
  isContainerBlock,
  isDoorLikeBlock,
  isFurnaceBlock,
  isHandOpenableTrapdoor,
} from "../../knowledge/blocks.js";
import { getMobCombatProfile } from "../../knowledge/combat.js";
import {
  CLIMBABLE_BLOCK_NAMES,
  ELYTRA_MIN_TAKEOFF_DURABILITY,
  FALLING_GRAVITY_BLOCKS,
  getBestTemporaryTraversalMaterial,
  isBoatItemName,
  isRawNaturalTerrainBlock,
  isSoftEntrapmentBlock,
} from "../../knowledge/mobility.js";
import { readCarriedItems, readInventory } from "../../observation/read/inventory.js";
import { readSelfMobilityState } from "../../observation/read/self.js";
import type { HostileInfo } from "../../observation/read/sensors.js";
import {
  detectSealedCavity,
  planMacroTerrainRoute,
} from "../../observation/read/terrain_graph.js";
import type { ObservationStore } from "../../observation/record/store.js";
import { delay } from "../../shared/timing.js";
import { aimImmediate } from "../kinematics.js";
import { equipBestToolForBlock, placeBlockAtPosition, type BlockActionOutcome } from "./blocks.js";
import { elytraTravelToTarget } from "./flight.js";
import { equipFallCushionItem } from "./loadout.js";
import {
  buildDoorAwareMovements,
  navigateToGoal,
  type DoorAwareMovementInstance,
} from "./navigation.js";
import { deployBoatOnWater, driveBoatToTarget, rideMountToTarget } from "./vehicles.js";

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
  const key = `${cell.x},${cell.y},${cell.z}`;
  if (forbiddenCells?.has(key)) return false;

  const existing = bot.blockAt(cell);
  if (existing && (isDoorLikeBlock(existing.name) || isContainerBlock(existing.name) || isBedBlock(existing.name))) {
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
  const hasWaterBucket = !isNether && (bot.inventory?.items?.() ?? []).some((i) => i.name === "water_bucket");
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
      // Step intentionally off the ledge toward `landing.pos` while aiming straight down at the landing floor!
      await aimImmediate(bot, new Vec3(landing.pos.x + 0.5, startY, landing.pos.z + 0.5));
      bot.setControlState("forward", true);
      let waterPlacedPos: Vec3 | null = null;
      const dropDeadline = Date.now() + 4_500;
      (bot as unknown as { __intentionalMlgDrop?: boolean }).__intentionalMlgDrop = true;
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
              const bucket = (bot.inventory?.items?.() ?? []).find((i) => i.name === "water_bucket");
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
          if (pos.y <= landing.pos.y + 1.2 && (bot.entity.onGround || (bot.entity as { isInWater?: boolean }).isInWater)) {
            break;
          }
          await delay(35);
        }
      } finally {
        (bot as unknown as { __intentionalMlgDrop?: boolean }).__intentionalMlgDrop = false;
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
 * Substrate B chasm crossing and elevated construction walkways).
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
      options.store?.temporaryTraversalCells.delete(`${pos.x},${pos.y},${pos.z}`);
      reclaimed++;
      options.markProgress?.();
    } catch {
      // Non-fatal cleanup attempt; continue cleanly.
    }
  }
  return reclaimed;
}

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
    return { ok: false, summary: "Suffocation rescue cancelled." };
  }
  const feet = bot.entity.position.floored();
  const head = feet.offset(0, 1, 0);
  const targets = [head, feet]
    .map((p) => bot.blockAt(p))
    .filter((b): b is NonNullable<typeof b> => b !== null && isSoftEntrapmentBlock(b.name));

  if (targets.length === 0) {
    return { ok: false, summary: "Avatar is not entangled in any soft suffocating block." };
  }

  const cleared: string[] = [];
  for (const blk of targets) {
    if (options.isCancelled() || !bot.entity) break;
    try {
      await equipBestToolForBlock(bot, blk);
      await aimImmediate(bot, blk.position.offset(0.5, 0.5, 0.5));
      await bot.dig(blk, true);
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
        const props = (checkBlk as { getProperties?: () => Record<string, unknown> }).getProperties?.() ?? {};
        if (!props["open"]) {
          await aimImmediate(bot, checkBlk.position.offset(0.5, 0.5, 0.5));
          await bot.activateBlock(checkBlk).catch(() => {});
          await delay(110);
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
          capBlk && isHandOpenableTrapdoor(capBlk.name)
            ? ((capBlk as { getProperties?: () => Record<string, unknown> }).getProperties?.() ?? {})
            : null;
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
 * L3 Topological Zero-Exit Sealed-Cavity Escape (Tier-0 seam also reused by Substrate C mining!).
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
    // Re-check if we broke through to open sky or an open corridor!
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
    const toClear = [
      here.offset(0, 2, 0),
      nextStand,
      nextStand.offset(0, 1, 0),
    ];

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
      const cellKey = `${targetPos.x},${targetPos.y},${targetPos.z}`;
      if (
        options.protectedCells?.has(cellKey) ||
        !isRawNaturalTerrainBlock(blk.name) ||
        !canHarvestBlockDynamic(bot, blk.name)
      ) {
        stepOk = false;
        break;
      }
      try {
        await equipBestToolForBlock(bot, blk);
        await aimImmediate(bot, targetPos.offset(0.5, 0.5, 0.5));
        await bot.dig(blk, true);
        options.markProgress?.();
        // If a falling gravel/sand block drops into the cleared cell, wait 180ms & clear it too!
        const above = bot.blockAt(targetPos.offset(0, 1, 0));
        if (above && FALLING_GRAVITY_BLOCKS.has(above.name)) {
          await delay(200);
          const fallen = bot.blockAt(targetPos);
          if (fallen && isRawNaturalTerrainBlock(fallen.name) && fallen.boundingBox === "block") {
            await equipBestToolForBlock(bot, fallen);
            await bot.dig(fallen, true).catch(() => {});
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
      // Direct climb fallback if pathfinder hesitates on fresh 1x2 tunnel step.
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

/**
 * Unified single-track Substrate B smart expedition router (`travelToTarget`):
 * 1. L2 suffocation self-rescue if trapped in gravel/cobweb/leaves.
 * 2. If already mounted -> delegates directly to 1.21.4 vehicle/mount controller.
 * 3. Plans 5ms loaded-chunk Macro Terrain Route (`planMacroTerrainRoute`).
 * 4. Decision 2A auto-Elytra (>60m outdoors with durability>20 & safe fireworks) and auto-Boat
 *    (water crossings >=24m with carried boat -> deploy, cross, dismount & reclaim!).
 * 5. Stepwise 3D execution (climbable shafts, zero-damage `safeDescend`, self-cleaning temporary
 *    bridge/pillar when allowed, and L3 topological sealed-cavity escape).
 */
export async function travelToTarget(
  bot: Bot,
  destination: Vec3,
  options: {
    arrivalRange?: number;
    standExactCell?: boolean;
    allowTerrainBlocks?: boolean;
    allowAutoBoat?: boolean;
    allowAutoElytra?: boolean;
    forbiddenCells?: ReadonlySet<string>;
    store?: ObservationStore;
    timeoutMs?: number;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Travel cancelled." };
  }

  const arrivalRange = options.arrivalRange ?? 1.8;
  const deadline = Date.now() + (options.timeoutMs ?? 40_000);

  // 0. L2 Suffocation/Entanglement self-rescue before moving!
  const mobility = options.store ? readSelfMobilityState(bot, options.store) : null;
  if (mobility?.suffocating_or_trapped.blocked) {
    await escapeSuffocation(bot, { isCancelled: options.isCancelled, markProgress: options.markProgress });
    if (options.isCancelled() || !bot.entity) return { ok: false, summary: "Travel cancelled." };
  }

  // 1. If already mounted on a boat/horse/strider/minecart -> pilot it directly, then finish exact final steps on foot!
  if ((bot as unknown as { vehicle?: unknown }).vehicle) {
    const rideRes = await rideMountToTarget(bot, destination, {
      dismountOnArrival: true,
      timeoutMs: Math.max(8_000, deadline - Date.now()),
      store: options.store,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    if (!rideRes.ok || options.isCancelled() || !bot.entity) return rideRes;
    const postDist = bot.entity.position.distanceTo(destination);
    const exactOk = options.standExactCell
      ? bot.entity.position.floored().equals(destination.floored())
      : postDist <= arrivalRange;
    if (exactOk) return rideRes;
    // Dismounted cleanly right next to destination — fall through to walk the last 1-3m onto the exact target cell!
  }

  // 2. Decision 2A Auto-Elytra for long outdoor expeditions (>60m) with safe rockets & durability > 20!
  const startHoriz = Math.hypot(
    destination.x - bot.entity.position.x,
    destination.z - bot.entity.position.z,
  );
  if (
    options.allowAutoElytra !== false &&
    startHoriz >= 60 &&
    mobility &&
    mobility.elytra.in_inventory &&
    mobility.elytra.remaining_durability >= ELYTRA_MIN_TAKEOFF_DURABILITY &&
    mobility.safe_fireworks_count > 0
  ) {
    const flightRes = await elytraTravelToTarget(bot, destination, {
      store: options.store,
      timeoutMs: Math.min(35_000, Math.max(10_000, deadline - Date.now())),
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    if (flightRes.ok && bot.entity.position.distanceTo(destination) <= Math.max(arrivalRange, 4.0)) {
      return flightRes;
    }
    if (options.isCancelled() || !bot.entity) return { ok: false, summary: "Travel cancelled." };
  }

  // 3. Macro-guided 3D iterative travel loop (handles multi-chunk expeditions, boats, cliffs, climbs & caves).
  const carried = readCarriedItems(bot);
  const carriedBoat = carried.find((i) => isBoatItemName(i.name))?.name ?? null;
  const hasWaterBucket =
    !String(bot.game?.dimension ?? "").includes("nether") &&
    carried.some((i) => i.name === "water_bucket");

  const targetCell = destination.floored();
  const hasReachedTarget = (): boolean => {
    if (!bot.entity) return false;
    if (options.standExactCell) {
      return bot.entity.position.floored().equals(targetCell);
    }
    return bot.entity.position.distanceTo(destination) <= arrivalRange;
  };

  for (let hop = 0; hop < 8 && Date.now() < deadline && !options.isCancelled() && bot.entity; hop++) {
    const here = bot.entity.position;
    if (hasReachedTarget()) break;

    const macro = planMacroTerrainRoute(bot, here, destination, {
      hasBoat: Boolean(carriedBoat && options.allowAutoBoat !== false),
      hasWaterBucket,
      allowBridge: options.allowTerrainBlocks !== false,
    });

    // Decision 2A Auto-Boat when crossing a >=24m water span with a carried boat!
    const boatSeg = macro.segments.find((s) => s.mode === "boat" && s.spanBlocks >= 20);
    if (
      boatSeg &&
      carriedBoat &&
      options.allowAutoBoat !== false &&
      here.distanceTo(boatSeg.start) <= 22
    ) {
      if (here.distanceTo(boatSeg.start) > 4.5) {
        await navigateToGoal(
          bot,
          new goals.GoalNear(boatSeg.start.x, boatSeg.start.y, boatSeg.start.z, 3.0),
          { pace: "urgent", timeoutMs: 8_000, isCancelled: options.isCancelled },
        );
      }
      if (options.isCancelled() || !bot.entity) break;
      const deployed = await deployBoatOnWater(bot, {
        boatItem: carriedBoat,
        isCancelled: options.isCancelled,
        markProgress: options.markProgress,
      });
      if (deployed.ok) {
        await driveBoatToTarget(bot, boatSeg.end, {
          reclaimBoatOnArrival: true,
          timeoutMs: Math.min(35_000, Math.max(8_000, deadline - Date.now())),
          store: options.store,
          isCancelled: options.isCancelled,
          markProgress: options.markProgress,
        });
        options.markProgress?.();
        continue;
      }
    }

    // Check if target is vertically reachable via a nearby ladder/vine/scaffolding shaft!
    if (Math.abs(destination.y - here.y) >= 3 && Math.hypot(destination.x - here.x, destination.z - here.z) <= 10) {
      const climbBlk = bot.findBlock({
        maxDistance: 5,
        matching: (b) => Boolean(b) && CLIMBABLE_BLOCK_NAMES.has(b.name),
      });
      if (climbBlk) {
        if (climbBlk.position.distanceTo(here) > 2.0) {
          await navigateToGoal(
            bot,
            new goals.GoalBlock(climbBlk.position.x, climbBlk.position.y, climbBlk.position.z),
            { pace: "normal", timeoutMs: 4_000, isCancelled: options.isCancelled },
          );
        }
        const climbed = await climbVerticalShaft(bot, destination.y, {
          isCancelled: options.isCancelled,
          markProgress: options.markProgress,
        });
        if (climbed) continue;
      }
    }

    // Walk/navigate to the Macro nextRelay (or exact destination cell on final hop).
    const hopTarget = macro.isFinal ? destination : macro.nextRelay;
    const beforeHopPos = bot.entity.position.clone();
    const goal =
      macro.isFinal && options.standExactCell
        ? new goals.GoalBlock(Math.floor(hopTarget.x), Math.floor(hopTarget.y), Math.floor(hopTarget.z))
        : new goals.GoalNear(hopTarget.x, hopTarget.y, hopTarget.z, macro.isFinal ? arrivalRange : 3.2);
    const navOk = await navigateToGoal(bot, goal, {
      pace: "normal",
      timeoutMs: Math.min(10_000, Math.max(3_000, deadline - Date.now())),
      isCancelled: options.isCancelled,
    });
    if (options.isCancelled() || !bot.entity) break;
    if (navOk || bot.entity.position.distanceTo(beforeHopPos) >= 2.0) {
      options.markProgress?.();
      if (hasReachedTarget()) break;
      continue;
    }

    // --- Self-Healing 3D Recovery Ladder (only when local A* stalled / returned noPath!) ---
    // R1: L2 Suffocation/Leaf/Cobweb clearance
    const suff = await escapeSuffocation(bot, {
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    if (suff.ok) continue;

    // R2: Safe zero-damage cliff descent if destination is >3 blocks lower!
    if (bot.entity.position.y - destination.y > 3.2) {
      const descended = await safeDescend(bot, {
        targetY: Math.floor(destination.y),
        preferNear: destination,
        isCancelled: options.isCancelled,
        markProgress: options.markProgress,
      });
      if (descended) continue;
    }

    // R3: Self-cleaning temporary bridge or climb pillar (when allowed and material available).
    if (options.allowTerrainBlocks !== false) {
      const mat = getBestTemporaryTraversalMaterial(readInventory(bot).totals);
      if (mat) {
        if (destination.y - bot.entity.position.y >= 2.5) {
          const pillared = await pillarUp(bot, {
            material: mat,
            targetStandY: Math.min(Math.floor(destination.y), Math.floor(bot.entity.position.y) + 5),
            forbiddenCells: options.forbiddenCells,
            isCancelled: options.isCancelled,
            markProgress: options.markProgress,
            onBlockPlaced: (p) => options.store?.temporaryTraversalCells.add(`${p.x},${p.y},${p.z}`),
          });
          if (pillared.placed > 0) {
            // Try stepping onto adjacent upper ledge, then reclaim temporary pillar blocks cleanly!
            const stepForward = await navigateToGoal(
              bot,
              new goals.GoalNear(hopTarget.x, hopTarget.y, hopTarget.z, 2.5),
              { pace: "normal", timeoutMs: 3_500, isCancelled: options.isCancelled },
            );
            if (stepForward) {
              await reclaimTemporaryTraversalBlocks(bot, pillared.placedCells, {
                isCancelled: options.isCancelled,
                markProgress: options.markProgress,
                store: options.store,
              });
            }
            continue;
          }
        }
        const bridged = await bridgeGap(bot, {
          targetPos: hopTarget,
          material: mat,
          maxBlocks: 6,
          forbiddenCells: options.forbiddenCells,
          isCancelled: options.isCancelled,
          markProgress: options.markProgress,
          onBlockPlaced: (p) => options.store?.temporaryTraversalCells.add(`${p.x},${p.y},${p.z}`),
        });
        if (bridged > 0) continue;
      }
    }

    // R4: L3 Topological Zero-Exit Sealed-Cavity Escape (escalates cleanly on structural rooms!).
    const cav = await digStaircaseEscape(bot, {
      protectedCells: options.forbiddenCells,
      maxSteps: 8,
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    if (cav.blockedByStructural) return cav;
    if (cav.ok) continue;

    // No recovery step made progress; exit honestly so Brain/Cerebellum can choose an alternate plan.
    break;
  }

  const finalPos = bot.entity.position;
  const remaining = finalPos.distanceTo(destination);
  const feetCell = finalPos.floored();
  const arrived =
    !options.isCancelled() &&
    (options.standExactCell
      ? feetCell.equals(targetCell)
      : remaining <= Math.max(arrivalRange, 2.2));
  return {
    ok: arrived,
    summary: arrived
      ? `Arrived at (${feetCell.x}, ${feetCell.y}, ${feetCell.z}) (dist=${remaining.toFixed(1)}m).`
      : `Could not fully reach (${Math.floor(destination.x)}, ${Math.floor(destination.y)}, ${Math.floor(destination.z)}); stopped ${remaining.toFixed(1)}m away at (${feetCell.x}, ${feetCell.y}, ${feetCell.z}).`,
    data: {
      pos: { x: finalPos.x, y: finalPos.y, z: finalPos.z },
      feet_cell: feetCell,
      distance_m: Number(remaining.toFixed(1)),
      arrived,
    },
  };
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
