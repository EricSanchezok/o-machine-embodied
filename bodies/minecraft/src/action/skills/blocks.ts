/**
 * Action Skill (`action/skills/blocks.ts`) — Terrain, block placement, bed placement, mining,
 * crop harvesting/replanting, and stepped shaft excavation primitives.
 *
 * Responsibility: Find reachable blocks (skipping `UnreachableBlocks`), safely dig/place blocks,
 * harvest/replant mature crops, and excavate stepped shafts safely.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or manage landmarks.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  canHarvestBlockDynamic,
  classifyInteractableBlock,
  CROP_REPLANT_SEED,
  isLogBlock,
  MATURE_CROP_MAX_AGE,
  REPLACEABLE_BLOCK_NAMES,
} from "../../knowledge/blocks.js";
import { syncInventoryWithServer } from "../inventory_resync.js";
import { countInventoryItem, isWildTreeLog } from "../../observation/read/sensors.js";
import { delay } from "../../shared/timing.js";
import type { UnreachableBlocks } from "../reachability.js";
import { navigateToGoal } from "./navigation.js";

const { goals } = pathfinderPkg;

const CARDINAL_PLACEMENT_FACES: Array<{ offset: Vec3; face: Vec3 }> = [
  { offset: new Vec3(0, -1, 0), face: new Vec3(0, 1, 0) },
  { offset: new Vec3(1, 0, 0), face: new Vec3(-1, 0, 0) },
  { offset: new Vec3(-1, 0, 0), face: new Vec3(1, 0, 0) },
  { offset: new Vec3(0, 0, 1), face: new Vec3(0, 0, -1) },
  { offset: new Vec3(0, 0, -1), face: new Vec3(0, 0, 1) },
  { offset: new Vec3(0, 1, 0), face: new Vec3(0, -1, 0) },
];

export interface BlockActionOutcome {
  ok: boolean;
  summary: string;
  data?: Record<string, unknown>;
}

/**
 * Verifies that digging `targetPosition` will not release adjacent lava or drop unsupported
 * sand/gravel/water onto the companion.
 */
export function isDigSafe(bot: Bot, targetPosition: Vec3): boolean {
  const blockAbove = bot.blockAt(targetPosition.offset(0, 1, 0));
  if (
    blockAbove &&
    (blockAbove.name === "lava" ||
      blockAbove.name === "water" ||
      blockAbove.name === "sand" ||
      blockAbove.name === "red_sand" ||
      blockAbove.name === "gravel")
  ) {
    return false;
  }
  const sideOffsets = [
    new Vec3(1, 0, 0),
    new Vec3(-1, 0, 0),
    new Vec3(0, 0, 1),
    new Vec3(0, 0, -1),
    new Vec3(0, -1, 0),
  ];
  for (const offset of sideOffsets) {
    const neighbor = bot.blockAt(targetPosition.plus(offset));
    if (neighbor && neighbor.name === "lava") {
      return false;
    }
  }
  return true;
}

/**
 * Finds the nearest reachable blocks matching `predicate` while skipping any coordinates
 * recently marked unreachable in `UnreachableBlocks` and applying an optional live-block `postFilter`
 * (guards against Mineflayer passing prototype blocks with `position === null` into `matching`).
 */
export function findReachableBlocks(
  bot: Bot,
  unreachable: UnreachableBlocks,
  predicate: (block: NonNullable<ReturnType<Bot["blockAt"]>>) => boolean,
  maxDistance: number,
  maxCandidates = 8,
  postFilter?: (position: Vec3, block: NonNullable<ReturnType<Bot["blockAt"]>>) => boolean,
): Vec3[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const rawPositions = bot.findBlocks({
    matching: (block) => Boolean(block) && predicate(block),
    maxDistance,
    count: Math.max(maxCandidates * 4, 32),
  });
  const reachable: Vec3[] = [];
  const sortedPositions = rawPositions
    .filter((position) => !unreachable.isUnreachable(position))
    .sort((a, b) => a.distanceTo(origin) - b.distanceTo(origin));

  for (const position of sortedPositions) {
    if (reachable.length >= maxCandidates) break;
    if (postFilter) {
      const block = bot.blockAt(position);
      if (!block || !postFilter(position, block)) continue;
    }
    reachable.push(position);
  }
  return reachable;
}

/**
 * Places `itemName` cleanly at exact coordinate `targetPosition`.
 * Sneaks automatically when placing against an interactable reference block (chest, table, door,
 * furnace, bed) so Minecraft places the block instead of opening/toggling the neighbor.
 */
export async function placeBlockAtPosition(
  bot: Bot,
  targetPosition: Vec3,
  itemName: string,
  isCancelled: () => boolean,
  onSubmitted?: () => void,
): Promise<boolean> {
  if (isCancelled() || !bot.entity) return false;
  const floored = targetPosition.floored();
  const existingBlock = bot.blockAt(floored);
  if (!existingBlock) return false;
  if (!REPLACEABLE_BLOCK_NAMES.has(existingBlock.name)) {
    return existingBlock.name === itemName;
  }

  if (
    existingBlock.name !== "air" &&
    existingBlock.name !== "cave_air" &&
    existingBlock.name !== "void_air" &&
    existingBlock.name !== "water"
  ) {
    await bot.dig(existingBlock).catch(() => {});
    if (isCancelled()) return false;
  }

  let referenceBlock: ReturnType<Bot["blockAt"]> = null;
  let placementFace: Vec3 | null = null;
  for (const candidateFace of CARDINAL_PLACEMENT_FACES) {
    const neighbor = bot.blockAt(floored.plus(candidateFace.offset));
    if (neighbor && !REPLACEABLE_BLOCK_NAMES.has(neighbor.name)) {
      referenceBlock = neighbor;
      placementFace = candidateFace.face;
      break;
    }
  }
  if (!referenceBlock || !placementFace) return false;

  const botPosition = bot.entity.position;
  const targetCenter = floored.offset(0.5, 0.5, 0.5);
  const distanceToCenter = botPosition.distanceTo(targetCenter);
  const overlapsSelf =
    Math.abs(botPosition.x - targetCenter.x) < 0.85 &&
    Math.abs(botPosition.z - targetCenter.z) < 0.85 &&
    botPosition.y >= floored.y - 1.8 &&
    botPosition.y <= floored.y + 1.0;

  if (overlapsSelf) {
    // Step cleanly off the exact target block so Minecraft allows placing into it.
    const stepOffsets = [
      [1.8, 0],
      [-1.8, 0],
      [0, 1.8],
      [0, -1.8],
      [1.5, 1.5],
      [-1.5, -1.5],
    ] as const;
    for (const [offsetX, offsetZ] of stepOffsets) {
      const standTarget = floored.offset(offsetX, 0, offsetZ);
      const moved = await navigateToGoal(
        bot,
        new goals.GoalNear(standTarget.x, floored.y, standTarget.z, 0.8),
        { timeoutMs: 2_500, isCancelled },
      );
      if (moved) break;
    }
  } else if (distanceToCenter > 4.2) {
    const verticalDelta = floored.y - botPosition.y;
    const approachGoal =
      verticalDelta >= -1 && verticalDelta <= 4
        ? new goals.GoalNear(floored.x, floored.y, floored.z, 3.0)
        : new goals.GoalNear(floored.x, floored.y, floored.z, 3.5);
    await navigateToGoal(bot, approachGoal, { timeoutMs: 5_000, isCancelled });
  }

  if (isCancelled() || !bot.entity) return false;
  if (bot.entity.position.distanceTo(targetCenter) > 4.8) return false;

  const item = bot.inventory.items().find((entry) => entry.name === itemName);
  if (!item) return false;

  await bot.equip(item, "hand");
  if (isCancelled()) return false;
  const requiresSneak = classifyInteractableBlock(referenceBlock.name) !== null;
  if (requiresSneak) bot.setControlState("sneak", true);
  try {
    if (
      bot.blockAt(floored)?.name !== "air" &&
      !["cave_air", "void_air", "water"].includes(bot.blockAt(floored)?.name ?? "")
    )
      return false;
    onSubmitted?.();
    await bot.placeBlock(referenceBlock, placementFace);
    if (!isCancelled()) await syncInventoryWithServer(bot);
    return bot.blockAt(floored)?.name === itemName;
  } catch {
    await delay(140);
    if (!isCancelled()) await syncInventoryWithServer(bot);
    const placedBlock = bot.blockAt(floored);
    return placedBlock?.name === itemName;
  } finally {
    if (requiresSneak && !isCancelled()) bot.setControlState("sneak", false);
  }
}

/**
 * Places a complete 2-block Minecraft bed (`*_bed`) on flat adjacent ground with 2-block
 * horizontal clearance, facing along the open head direction.
 */
export async function placeBedSafely(
  bot: Bot,
  isCancelled: () => boolean,
  preferredBedName?: string,
): Promise<Vec3 | null> {
  if (!bot.entity || isCancelled()) return null;
  const bedItem = preferredBedName
    ? bot.inventory.items().find((item) => item.name === preferredBedName)
    : bot.inventory.items().find((item) => item.name.endsWith("_bed"));
  if (!bedItem) return null;

  const baseCell = bot.entity.position.floored();
  const bedOrientations: Array<{ dx: number; dz: number; yaw: number }> = [
    { dx: 0, dz: -1, yaw: 0 },
    { dx: 1, dz: 0, yaw: -Math.PI / 2 },
    { dx: 0, dz: 1, yaw: Math.PI },
    { dx: -1, dz: 0, yaw: Math.PI / 2 },
  ];

  for (let radius = 1; radius <= 4; radius++) {
    for (let offsetX = -radius; offsetX <= radius; offsetX++) {
      for (let offsetZ = -radius; offsetZ <= radius; offsetZ++) {
        if (Math.abs(offsetX) !== radius && Math.abs(offsetZ) !== radius) continue;
        for (const offsetY of [0, 1, -1]) {
          const footCell = baseCell.offset(offsetX, offsetY, offsetZ);
          const footCurrent = bot.blockAt(footCell);
          const footSupport = bot.blockAt(footCell.offset(0, -1, 0));
          if (
            !footCurrent ||
            !REPLACEABLE_BLOCK_NAMES.has(footCurrent.name) ||
            !footSupport ||
            REPLACEABLE_BLOCK_NAMES.has(footSupport.name) ||
            footSupport.name === "water" ||
            footSupport.name === "lava" ||
            footSupport.name === "farmland"
          ) {
            continue;
          }
          for (const orientation of bedOrientations) {
            const headCell = footCell.offset(orientation.dx, 0, orientation.dz);
            const headCurrent = bot.blockAt(headCell);
            const headSupport = bot.blockAt(headCell.offset(0, -1, 0));
            if (
              !headCurrent ||
              !REPLACEABLE_BLOCK_NAMES.has(headCurrent.name) ||
              !headSupport ||
              REPLACEABLE_BLOCK_NAMES.has(headSupport.name) ||
              headSupport.name === "water" ||
              headSupport.name === "lava" ||
              headSupport.name === "farmland"
            ) {
              continue;
            }
            const botCell = bot.entity.position.floored();
            if (
              (footCell.x === botCell.x && footCell.z === botCell.z) ||
              (headCell.x === botCell.x && headCell.z === botCell.z)
            ) {
              continue;
            }

            if (bot.entity.position.distanceTo(footCell.offset(0.5, 0, 0.5)) > 3.4) {
              await navigateToGoal(
                bot,
                new goals.GoalNear(footCell.x, footCell.y, footCell.z, 2.4),
                { timeoutMs: 4_000, isCancelled },
              );
            }
            if (isCancelled()) return null;

            for (const cell of [footCell, headCell]) {
              const obstructing = bot.blockAt(cell);
              if (
                obstructing &&
                obstructing.name !== "air" &&
                obstructing.name !== "cave_air" &&
                obstructing.name !== "void_air"
              ) {
                await bot.dig(obstructing).catch(() => {});
                if (isCancelled()) return null;
              }
            }

            await bot.equip(bedItem, "hand");
            if (isCancelled()) return null;
            await bot.look(orientation.yaw, -0.35, true);
            await delay(100);
            if (isCancelled()) return null;
            const floorReference = bot.blockAt(footCell.offset(0, -1, 0));
            if (!floorReference) continue;
            try {
              await bot.placeBlock(floorReference, new Vec3(0, 1, 0));
            } catch {
              // Paper may reject packet ACK slightly after placing the 2-block bed.
            }
            await delay(160);
            if (!isCancelled()) await syncInventoryWithServer(bot);
            const placedBed = bot.blockAt(footCell);
            if (placedBed && placedBed.name.endsWith("_bed")) {
              return footCell;
            }
          }
        }
      }
    }
  }
  return null;
}

/**
 * Places ANY carried placeable item cleanly on nearby flat ground (or full 2-block bed).
 */
export async function placeItemOnNearbyGround(
  bot: Bot,
  itemName: string,
  isCancelled: () => boolean,
): Promise<Vec3 | null> {
  if (!bot.entity || countInventoryItem(bot, itemName) === 0 || isCancelled()) {
    return null;
  }
  if (itemName.endsWith("_bed")) {
    return placeBedSafely(bot, isCancelled, itemName);
  }
  const baseCell = bot.entity.position.floored();
  const isTorch =
    itemName === "torch" || itemName === "soul_torch" || itemName === "redstone_torch";
  const searchRadii = isTorch ? [0, 1, 2] : [1, 2, 3, 4];

  for (const radius of searchRadii) {
    for (let offsetX = -radius; offsetX <= radius; offsetX++) {
      for (let offsetZ = -radius; offsetZ <= radius; offsetZ++) {
        if (Math.abs(offsetX) !== radius && Math.abs(offsetZ) !== radius) continue;
        for (const offsetY of [0, 1, -1]) {
          if (isCancelled()) return null;
          const candidatePos = baseCell.offset(offsetX, offsetY, offsetZ);
          const currentBlock = bot.blockAt(candidatePos);
          const supportBlock = bot.blockAt(candidatePos.offset(0, -1, 0));
          if (
            !currentBlock ||
            !REPLACEABLE_BLOCK_NAMES.has(currentBlock.name) ||
            !supportBlock ||
            REPLACEABLE_BLOCK_NAMES.has(supportBlock.name) ||
            supportBlock.name === "water" ||
            supportBlock.name === "lava" ||
            supportBlock.name === "farmland"
          ) {
            continue;
          }
          const placed = await placeBlockAtPosition(bot, candidatePos, itemName, isCancelled);
          if (placed) {
            return candidatePos;
          }
        }
      }
    }
  }
  return null;
}

/**
 * Harvests up to `maxCrops` mature crops (`wheat`, `carrots`, `potatoes`, `beetroots`,
 * `nether_wart`) and immediately replants the matching seeds without trampling farmland.
 */
export async function harvestAndReplantCrops(
  bot: Bot,
  maxCrops: number,
  isCancelled: () => boolean,
): Promise<{ harvested: number; replanted: number }> {
  if (!bot.entity) return { harvested: 0, replanted: 0 };

  const candidatePositions = bot.findBlocks({
    matching: (block) => Object.prototype.hasOwnProperty.call(MATURE_CROP_MAX_AGE, block.name),
    maxDistance: 18,
    count: 24,
  });

  const matureCrops: Array<{ pos: Vec3; name: string }> = [];
  for (const position of candidatePositions) {
    const block = bot.blockAt(position);
    if (!block) continue;
    const maxAge = MATURE_CROP_MAX_AGE[block.name];
    if (maxAge !== undefined && (block.metadata ?? 0) >= maxAge) {
      matureCrops.push({ pos: position.clone(), name: block.name });
    }
  }
  matureCrops.sort(
    (a, b) => a.pos.distanceTo(bot.entity.position) - b.pos.distanceTo(bot.entity.position),
  );

  let harvested = 0;
  let replanted = 0;
  for (const crop of matureCrops.slice(0, maxCrops)) {
    if (isCancelled()) break;
    if (bot.entity.position.distanceTo(crop.pos) > 3.0) {
      await navigateToGoal(bot, new goals.GoalNear(crop.pos.x, crop.pos.y, crop.pos.z, 2.2), {
        pace: "cautious",
        timeoutMs: 5_000,
        isCancelled,
      });
    }
    if (isCancelled()) break;

    const freshBlock = bot.blockAt(crop.pos);
    if (!freshBlock || freshBlock.name !== crop.name) continue;
    await bot.dig(freshBlock).catch(() => {});
    harvested += 1;
    await delay(220);

    const seedName = CROP_REPLANT_SEED[crop.name];
    if (seedName) {
      let seedItem = bot.inventory.items().find((item) => item.name === seedName);
      if (!seedItem) {
        await navigateToGoal(bot, new goals.GoalNear(crop.pos.x, crop.pos.y, crop.pos.z, 0.9), {
          pace: "cautious",
          timeoutMs: 2_000,
          isCancelled,
        });
        await delay(180);
        if (!isCancelled()) await syncInventoryWithServer(bot);
        seedItem = bot.inventory.items().find((item) => item.name === seedName);
      }
      const farmlandBlock = bot.blockAt(crop.pos.offset(0, -1, 0));
      const clearedSpace = bot.blockAt(crop.pos);
      if (
        !isCancelled() &&
        seedItem &&
        farmlandBlock &&
        (farmlandBlock.name === "farmland" || farmlandBlock.name === "soul_sand") &&
        clearedSpace &&
        (clearedSpace.name === "air" || clearedSpace.name === "cave_air")
      ) {
        await bot.equip(seedItem, "hand").catch(() => {});
        if (isCancelled()) break;
        try {
          await bot.placeBlock(farmlandBlock, new Vec3(0, 1, 0));
          replanted += 1;
        } catch {
          // Ignore if crop tile became obstructed.
        }
      }
    }
  }

  if (harvested > 0) {
    if (!isCancelled()) await syncInventoryWithServer(bot);
  }
  return { harvested, replanted };
}

/**
 * Mines up to `count` blocks matching `target` (or exact `pos`) using the best tool in inventory,
 * skipping unreachable blocks and wild-tree filtering natural logs.
 */
export async function mineTargetBlocks(
  bot: Bot,
  options: {
    target?: string;
    pos?: { x: number; y: number; z: number };
    count?: number;
    replant?: boolean;
    onSubmitted?: () => void;
    unreachable: UnreachableBlocks;
    isCancelled: () => boolean;
  },
): Promise<BlockActionOutcome> {
  const { isCancelled, unreachable } = options;
  const targetName = options.target?.trim();
  const desiredCount = Math.max(1, Math.min(16, Math.round(options.count ?? 1)));
  const shouldReplant = options.replant !== false;
  const toolPlugin = (bot as unknown as { tool?: { equipForBlock: (b: unknown) => Promise<void> } })
    .tool;

  let minedCount = 0;
  let lastBlockName = targetName ?? "block";

  for (let iteration = 0; iteration < desiredCount; iteration++) {
    if (isCancelled() || !bot.entity) break;

    let targetPosition: Vec3 | null = null;
    if (options.pos && iteration > 0) break;
    if (options.pos) {
      targetPosition = new Vec3(
        Math.round(options.pos.x),
        Math.round(options.pos.y),
        Math.round(options.pos.z),
      );
    } else if (targetName) {
      const searchDistance = isLogBlock(targetName) ? 32 : 24;
      const candidates = findReachableBlocks(
        bot,
        unreachable,
        (block) => block.name === targetName,
        searchDistance,
        6,
        (position, block) => !isLogBlock(block.name) || isWildTreeLog(bot, position),
      );
      targetPosition = candidates[0] ?? null;
    } else {
      return { ok: false, summary: "mine requires 'target' (block name) or exact 'pos'." };
    }

    if (!targetPosition) break;

    const initialBlock = bot.blockAt(targetPosition);
    if (!initialBlock || initialBlock.name === "air" || initialBlock.name === "cave_air") {
      break;
    }
    if (targetName && initialBlock.name !== targetName) break;
    if (!canHarvestBlockDynamic(bot, initialBlock.name)) {
      return {
        ok: false,
        summary: `Cannot harvest '${initialBlock.name}' with current tools in inventory (upgrade pickaxe/tool first).`,
      };
    }

    if (bot.entity.position.distanceTo(targetPosition.offset(0.5, 0.5, 0.5)) > 3.6) {
      const reached = await navigateToGoal(
        bot,
        new goals.GoalNear(targetPosition.x, targetPosition.y, targetPosition.z, 2.4),
        { timeoutMs: 9_000, isCancelled },
      );
      if (!reached && bot.entity.position.distanceTo(targetPosition) > 4.6) {
        unreachable.mark(targetPosition);
        if (options.pos) {
          return {
            ok: false,
            summary: `Could not reach ${initialBlock.name} at (${targetPosition.x},${targetPosition.y},${targetPosition.z}).`,
          };
        }
        continue;
      }
    }
    if (isCancelled() || !bot.entity) break;

    const freshBlock = bot.blockAt(targetPosition);
    if (!freshBlock || freshBlock.name !== initialBlock.name) continue;
    lastBlockName = freshBlock.name;

    await toolPlugin?.equipForBlock(freshBlock).catch(() => {});
    if (isCancelled()) break;
    options.onSubmitted?.();
    await bot.dig(freshBlock);
    const after = bot.blockAt(targetPosition);
    if (!after || after.name === freshBlock.name) break;
    minedCount += 1;

    // Step gently onto the drop to collect it.
    if (!isCancelled()) {
      await navigateToGoal(
        bot,
        new goals.GoalNear(targetPosition.x, targetPosition.y, targetPosition.z, 0.9),
        { timeoutMs: 2_200, isCancelled },
      );
      await delay(180);
    }

    // Replant mature crops automatically when enabled.
    if (shouldReplant && Object.prototype.hasOwnProperty.call(MATURE_CROP_MAX_AGE, lastBlockName)) {
      const seedName = CROP_REPLANT_SEED[lastBlockName];
      if (seedName) {
        if (!isCancelled()) await syncInventoryWithServer(bot);
        const seedItem = bot.inventory.items().find((item) => item.name === seedName);
        const soilBlock = bot.blockAt(targetPosition.offset(0, -1, 0));
        const openAir = bot.blockAt(targetPosition);
        if (
          !isCancelled() &&
          seedItem &&
          soilBlock &&
          (soilBlock.name === "farmland" || soilBlock.name === "soul_sand") &&
          openAir &&
          openAir.name === "air"
        ) {
          await bot.equip(seedItem, "hand").catch(() => {});
          if (isCancelled()) break;
          await bot.placeBlock(soilBlock, new Vec3(0, 1, 0)).catch(() => {});
        }
      }
    }
  }

  if (minedCount > 0 && !isCancelled()) await syncInventoryWithServer(bot);
  return {
    ok: minedCount > 0,
    summary:
      minedCount > 0
        ? `Harvested ${minedCount}x ${lastBlockName}.`
        : `No reachable ${targetName ?? "target block"} could be mined.`,
    data: { block: lastBlockName, mined: minedCount },
  };
}

/**
 * Safely digs a short stepped shaft downward in search of exposed stone/ores, stopping
 * immediately on lava/gravel hazards and placing a torch when lighting drops.
 */
export async function digSteppedStoneShaft(
  bot: Bot,
  isCancelled: () => boolean,
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const toolPlugin = (bot as unknown as { tool?: { equipForBlock: (b: unknown) => Promise<void> } })
    .tool;
  const baseCell = bot.entity.position.floored();
  const forwardX = Math.round(-Math.sin(bot.entity.yaw)) || 1;
  const forwardZ = Math.round(-Math.cos(bot.entity.yaw));
  let dugCount = 0;

  for (let step = 1; step <= 3 && !isCancelled(); step++) {
    const stepTargets = [
      baseCell.offset(forwardX * step, 1 - step, forwardZ * step),
      baseCell.offset(forwardX * step, -step, forwardZ * step),
    ];
    for (const targetPos of stepTargets) {
      if (isCancelled()) break;
      const block = bot.blockAt(targetPos);
      if (!block || REPLACEABLE_BLOCK_NAMES.has(block.name) || block.name === "bedrock") continue;
      if (!isDigSafe(bot, targetPos)) {
        return {
          ok: false,
          summary: `Stopped digging at (${targetPos.x},${targetPos.y},${targetPos.z}) due to lava/falling block hazard`,
        };
      }
      await toolPlugin?.equipForBlock(block).catch(() => {});
      if (isCancelled()) break;
      await bot.dig(block).catch(() => {});
      dugCount += 1;
      if (block.name === "stone" || block.name === "deepslate" || block.name.endsWith("_ore")) {
        if (!isCancelled()) await syncInventoryWithServer(bot);
        return { ok: true, summary: `Reached and harvested ${block.name} safely` };
      }
    }
  }

  const feetCell = bot.entity.position.floored();
  const lightLevel = bot.blockAt(feetCell)?.light ?? 15;
  if (lightLevel <= 7 && countInventoryItem(bot, "torch") > 0 && !isCancelled()) {
    await placeBlockAtPosition(bot, feetCell, "torch", isCancelled).catch(() => {});
  }
  if (!isCancelled()) await syncInventoryWithServer(bot);
  return {
    ok: dugCount > 0,
    summary: `Dug ${dugCount} safe stepped block(s) searching for stone`,
  };
}
