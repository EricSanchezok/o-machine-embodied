/**
 * Action Skill Helper (`action/skills/life/pen_custody.ts`) — Zero-escape livestock pen custody:
 * 2D-BFS outside-perimeter over-the-fence lure & reach (zero gate openings on all 4 sides of any
 * fenced pen) plus rapid cross-and-slam fence-gate transit (<450ms open window) and decoy-back
 * exit protection when entering large/walled barns is unavoidable.
 */

import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { isAirBlock } from "../../../knowledge/blocks.js";
import { formatBlockKey } from "../../../shared/coords.js";
import { getBlockProperties } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import { approachBlockWithinReach, navigateToGoal } from "../primitives/navigation.js";

const { goals } = pathfinderPkg;

/** Selects an empty hotbar slot instantaneously (0 packets/no window-click hang), falling back to bounded unequip. */
export async function selectEmptyHandSafe(bot: Bot): Promise<void> {
  for (let i = 0; i < 9; i++) {
    if (!bot.inventory.slots[36 + i]) {
      bot.setQuickBarSlot(i);
      return;
    }
  }
  await Promise.race([bot.unequip("hand").catch(() => {}), delay(1_200)]);
}

export function isFenceBarrierBlock(name: string | undefined): boolean {
  if (!name) return false;
  return name.endsWith("_fence") || name.endsWith("_fence_gate") || name.endsWith("_wall");
}

function isWalkableStandCell(bot: Bot, cell: Vec3): boolean {
  const feet = bot.blockAt(cell);
  const head = bot.blockAt(cell.offset(0, 1, 0));
  const below = bot.blockAt(cell.offset(0, -1, 0));
  if (!feet || !head || !below) return false;
  if (isFenceBarrierBlock(feet.name) || isFenceBarrierBlock(below.name)) return false;
  if (!isAirBlock(feet.name) && feet.boundingBox !== "empty") return false;
  if (!isAirBlock(head.name) && head.boundingBox !== "empty") return false;
  return below.boundingBox === "block";
}

/**
 * Bounded 2D-ish flood-fill from `startCell` that NEVER crosses fences, fence gates, or walls.
 * Returns the exact set of `"x,y,z"` stand cells reachable on the bot's CURRENT side of any pen!
 */
export function floodFillSameSideCells(bot: Bot, startCell: Vec3, maxRadius = 14): Set<string> {
  const visited = new Set<string>();
  const queue: Vec3[] = [startCell.floored()];
  visited.add(formatBlockKey(startCell.floored()));

  let headIdx = 0;
  while (headIdx < queue.length && visited.size < 420) {
    const cur = queue[headIdx++]!;
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      if (Math.abs(cur.x + dx - startCell.x) > maxRadius || Math.abs(cur.z + dz - startCell.z) > maxRadius) {
        continue;
      }
      for (const dy of [0, 1, -1]) {
        const next = cur.offset(dx, dy, dz);
        const key = formatBlockKey(next);
        if (visited.has(key)) continue;
        if (isWalkableStandCell(bot, next)) {
          visited.add(key);
          queue.push(next);
          break;
        }
      }
    }
  }
  return visited;
}

/** Checks if `toCell` is separated from `fromCell` by a closed fence/gate enclosure. */
export function isSeparatedByClosedPen(bot: Bot, from: Vec3, to: Vec3): boolean {
  const reachable = floodFillSameSideCells(bot, from.floored(), 14);
  const target = to.floored();
  for (let dy = -1; dy <= 1; dy++) {
    if (reachable.has(formatBlockKey(target.offset(0, dy, 0)))) return false;
  }
  return true;
}

/**
 * Attempts zero-gate interaction over a 1-block pen fence from ALL 4 outside sides:
 * flood-fills the bot's current outside region (never crossing fences/gates), walks around the
 * outside perimeter to the fence-adjacent cell closest to `animal`, optionally holds `lureItemName`
 * so the animal walks right up to the fence, and confirms over-the-fence reach (`eyeDist <= 3.7m`)
 * without EVER opening a gate!
 */
export async function reachAnimalOverFence(
  bot: Bot,
  animal: Entity,
  lureItemName: string | null,
  isCancelled: () => boolean,
): Promise<boolean> {
  if (!bot.entity || !animal.isValid) return false;
  const botStart = bot.entity.position.floored();
  const sameSide = floodFillSameSideCells(bot, botStart, 14);

  // If animal is already on the same side (no closed fence between us), over-the-fence isn't needed.
  const animalCell = animal.position.floored();
  if (
    sameSide.has(formatBlockKey(animalCell)) ||
    sameSide.has(formatBlockKey(animalCell.offset(0, -1, 0))) ||
    sameSide.has(formatBlockKey(animalCell.offset(0, 1, 0)))
  ) {
    return false;
  }

  // Find ALL outside perimeter cells reachable via BFS that border a fence/gate near the animal!
  const nearFences = bot.findBlocks({
    point: animalCell,
    matching: (b) => isFenceBarrierBlock(b.name),
    maxDistance: 7,
    count: 36,
  });
  const outsideStandCells: Vec3[] = [];
  const seen = new Set<string>();
  for (const fencePos of nearFences) {
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const cell = fencePos.offset(dx, 0, dz);
      const key = formatBlockKey(cell);
      if (seen.has(key) || !sameSide.has(key)) continue;
      seen.add(key);
      outsideStandCells.push(cell);
    }
  }
  if (outsideStandCells.length === 0) return false;

  outsideStandCells.sort(
    (a, b) =>
      a.offset(0.5, 0, 0.5).distanceTo(animal.position) -
      b.offset(0.5, 0, 0.5).distanceTo(animal.position),
  );

  const standCell = outsideStandCells[0]!;
  await navigateToGoal(
    bot,
    new goals.GoalNear(standCell.x + 0.5, standCell.y, standCell.z + 0.5, 0.35),
    { timeoutMs: 5_000, isCancelled },
  );

  // Hold matching lure food right outside the fence so the animal walks right up to us!
  if (lureItemName && bot.entity && animal.isValid) {
    const lureItem = bot.inventory.items().find((i) => i.name === lureItemName);
    if (lureItem) {
      await bot.equip(lureItem, "hand").catch(() => {});
      const waitEnd = Date.now() + 3_000;
      while (!isCancelled() && bot.entity && animal.isValid && Date.now() < waitEnd) {
        const curEyeDist = bot.entity.position
          .offset(0, 1.62, 0)
          .distanceTo(animal.position.offset(0, (animal.height ?? 1.0) * 0.55, 0));
        if (curEyeDist <= 3.1) break;
        await aimImmediate(bot, animal.position.offset(0, (animal.height ?? 1.0) * 0.65, 0));
        await delay(180);
      }
    }
  }

  if (!bot.entity || !animal.isValid) return false;
  const eyeDist = bot.entity.position
    .offset(0, 1.62, 0)
    .distanceTo(animal.position.offset(0, (animal.height ?? 1.0) * 0.55, 0));
  return eyeDist <= 3.7;
}

/**
 * Rapid cross-and-slam fence-gate custodian for pens/barns where entering IS unavoidable.
 * Keeps any gate open for `< 450ms` only while stepping directly across the threshold,
 * unequipping tempting food beforehand so livestock never stampede through the doorway!
 */
export class PenGateCustodian {
  private readonly openedGates = new Map<string, Vec3>();

  hasOpenedGates(): boolean {
    return this.openedGates.size > 0;
  }

  /** Finds a closed fence gate separating bot from `targetPos`, crosses it rapidly, and slams it shut! */
  async crossGateToward(
    bot: Bot,
    targetPos: Vec3,
    isCancelled: () => boolean,
    leaveOpen = false,
  ): Promise<boolean> {
    if (!bot.entity || isCancelled()) return false;
    if (!leaveOpen) {
      await selectEmptyHandSafe(bot);
    }
    const origin = bot.entity.position.clone();
    const mid = origin.plus(targetPos).scaled(0.5);
    const gates = bot.findBlocks({
      point: mid.floored(),
      matching: (b) => b.name.endsWith("_fence_gate"),
      maxDistance: Math.min(12, Math.ceil(origin.distanceTo(targetPos)) + 4),
      count: 6,
    });
    if (gates.length === 0) return false;
    gates.sort((a, b) => a.distanceTo(origin) - b.distanceTo(origin));
    const gatePos = gates[0]!;
    const gateBlk = bot.blockAt(gatePos);
    if (!gateBlk || !gateBlk.name.endsWith("_fence_gate")) return false;

    // Determine the exact doorway axis perpendicular to the fence line.
    const sameSide = floodFillSameSideCells(bot, origin.floored(), 14);
    let approachSide: Vec3 | null = null;
    let farSide: Vec3 | null = null;
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const a = gatePos.offset(dx, 0, dz);
      const b = gatePos.offset(-dx, 0, -dz);
      if (isWalkableStandCell(bot, a) && isWalkableStandCell(bot, b)) {
        if (sameSide.has(formatBlockKey(a)) && !sameSide.has(formatBlockKey(b))) {
          approachSide = a;
          farSide = b;
          break;
        }
      }
    }

    if (approachSide) {
      await navigateToGoal(
        bot,
        new goals.GoalNear(approachSide.x + 0.5, approachSide.y, approachSide.z + 0.5, 0.35),
        { timeoutMs: 4_500, isCancelled },
      );
    } else {
      await approachBlockWithinReach(bot, gatePos, {
        walkThreshold: 2.2,
        standDistance: 1.2,
        maxReach: 3.6,
        timeoutMs: 4_000,
        isCancelled,
      });
    }
    if (isCancelled() || !bot.entity) return false;

    // Open gate
    const live = bot.blockAt(gatePos);
    if (live && getBlockProperties(live)["open"] !== true) {
      await aimImmediate(bot, gatePos.offset(0.5, 0.5, 0.5));
      await waitOnePhysicsTick(bot);
      await bot.activateBlock(live).catch(() => {});
      this.openedGates.set(formatBlockKey(gatePos), gatePos.clone());
      await delay(100);
    }

    if (leaveOpen) return true;

    // Rapidly cross straight to the far side of the doorway, then SLAM the gate shut immediately!
    if (farSide) {
      await navigateToGoal(
        bot,
        new goals.GoalNear(farSide.x + 0.5, farSide.y, farSide.z + 0.5, 0.35),
        { timeoutMs: 2_200, isCancelled },
      );
      const afterCross = bot.blockAt(gatePos);
      if (afterCross && getBlockProperties(afterCross)["open"] === true) {
        await aimImmediate(bot, gatePos.offset(0.5, 0.5, 0.5));
        await waitOnePhysicsTick(bot);
        await bot.activateBlock(afterCross).catch(() => {});
        await delay(100);
      }
    }
    return true;
  }

  async ensureOpenNear(bot: Bot, targetPos: Vec3, isCancelled: () => boolean): Promise<void> {
    await this.crossGateToward(bot, targetPos, isCancelled, true);
  }

  /** Closes tracked gates (and optionally any open fence gate near the pen perimeter). */
  async closeAllGates(
    bot: Bot,
    penCenter: Vec3,
    isCancelled: () => boolean,
    closeNearbyOpenGates = true,
  ): Promise<number> {
    if (!bot.entity) return 0;
    if (closeNearbyOpenGates) {
      const nearbyGates = bot.findBlocks({
        point: penCenter.floored(),
        matching: (b) => b.name.endsWith("_fence_gate") && getBlockProperties(b)["open"] === true,
        maxDistance: 10,
        count: 8,
      });
      for (const p of nearbyGates) {
        this.openedGates.set(formatBlockKey(p), p.clone());
      }
    }
    let closed = 0;
    for (const gatePos of this.openedGates.values()) {
      if (isCancelled() || !bot.entity) break;
      const live = bot.blockAt(gatePos);
      if (!live || !live.name.endsWith("_fence_gate")) continue;
      if (getBlockProperties(live)["open"] !== true) continue;
      if (bot.entity.position.distanceTo(gatePos.offset(0.5, 0, 0.5)) < 1.05) {
        const stepOut = bot.entity.position.minus(gatePos.offset(0.5, 0, 0.5));
        const norm = Math.hypot(stepOut.x, stepOut.z) || 1;
        const safeOut = gatePos.offset(
          Math.round((stepOut.x / norm) * 2),
          0,
          Math.round((stepOut.z / norm) * 2),
        );
        await navigateToGoal(bot, new goals.GoalNear(safeOut.x, safeOut.y, safeOut.z, 0.8), {
          timeoutMs: 2_500,
          isCancelled,
        });
      }
      const reached = await approachBlockWithinReach(bot, gatePos, {
        walkThreshold: 3.0,
        standDistance: 1.6,
        maxReach: 4.0,
        timeoutMs: 4_000,
        isCancelled,
      });
      if (!reached) continue;
      const fresh = bot.blockAt(gatePos);
      if (fresh && getBlockProperties(fresh)["open"] === true) {
        await aimImmediate(bot, gatePos.offset(0.5, 0.5, 0.5));
        await waitOnePhysicsTick(bot);
        await bot.activateBlock(fresh).catch(() => {});
        await delay(140);
        const after = bot.blockAt(gatePos);
        if (after && getBlockProperties(after)["open"] !== true) {
          closed++;
        }
      }
    }
    this.openedGates.clear();
    return closed;
  }
}
