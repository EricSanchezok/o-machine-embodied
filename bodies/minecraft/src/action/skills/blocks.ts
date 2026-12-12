/**
 * Action Skill (`action/skills/blocks.ts`) — Terrain, block placement, bed placement, mining,
 * and crop replanting.
 *
 * Responsibility: Find reachable blocks (skipping `UnreachableBlocks`), safely dig/place blocks,
 * and replant mature crops when requested.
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
import { isWildTreeLog } from "../../observation/read/sensors.js";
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
  properties: Record<string, string | number | boolean> = {},
): Promise<boolean> {
  if (isCancelled() || !bot.entity) return false;
  const floored = targetPosition.floored();
  const existing = bot.blockAt(floored);
  if (!existing) return false;
  const bed = itemName.endsWith("_bed");
  const door = itemName.endsWith("_door");
  if ((bed && properties.part === "head") || (door && properties.half === "upper")) return false;
  const half = properties.half ?? properties.type;
  const facing = properties.facing === undefined ? undefined : String(properties.facing);
  const observedFacing =
    existing.name === itemName && bed ? existing.getProperties().facing : facing;
  const direction =
    bed && existing.name !== itemName
      ? bedDirection(bot, floored, facing)
      : horizontalDirections.find((d) => d.name === observedFacing);
  if ((bed || facing !== undefined) && !direction) return false;
  const yaw = direction?.yaw;
  const second =
    bed && direction
      ? floored.offset(direction.x, 0, direction.z)
      : door
        ? floored.offset(0, 1, 0)
        : null;
  const matches = () => {
    const block = bot.blockAt(floored);
    if (block?.name !== itemName) return false;
    const state = block.getProperties() as Record<string, unknown>;
    if (!Object.entries(properties).every(([key, value]) => state[key] === value)) return false;
    if (!second) return true;
    const other = bot.blockAt(second);
    if (other?.name !== itemName) return false;
    const continuation = other.getProperties();
    return (
      continuation.facing === state.facing &&
      (bed
        ? state.part === "foot" && continuation.part === "head"
        : state.half === "lower" && continuation.half === "upper")
    );
  };
  if (existing.name === itemName) return matches();
  if (!["air", "cave_air", "void_air", "water"].includes(existing.name)) return false;
  if (second && bot.blockAt(second)?.name !== "air") return false;
  let referenceBlock: ReturnType<Bot["blockAt"]> = null;
  let placementFace: Vec3 | null = null;
  for (const candidateFace of CARDINAL_PLACEMENT_FACES) {
    const { x, y, z } = candidateFace.face;
    if (properties.axis && properties.axis !== (x ? "x" : y ? "y" : "z")) continue;
    if ((half === "top" && y > 0) || (half === "bottom" && y < 0)) continue;
    if ((door || bed) && y !== 1) continue;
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

  const underfoot = botPosition.floored().equals(floored) && placementFace.y === 1;
  if (underfoot) {
    if (!bot.entity.onGround || bot.blockAt(floored.offset(0, 2, 0))?.name !== "air") return false;
  } else if (overlapsSelf) {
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
  if (underfoot) {
    if (!bot.entity.onGround || !bot.entity.position.floored().equals(floored)) return false;
    // Face the support while grounded. Turning after jumping can consume the
    // short window in which the target is no longer inside the player.
    await bot.look(bot.entity.yaw, -Math.PI / 2, true);
    if (isCancelled() || !bot.entity.onGround || !bot.entity.position.floored().equals(floored))
      return false;
    bot.setControlState("jump", true);
    try {
      for (let i = 0; i < 12 && bot.entity.position.y < floored.y + 1.01; i++) {
        if (isCancelled()) return false;
        await delay(25);
      }
      if (isCancelled() || bot.entity.position.y < floored.y + 1.01) return false;
    } finally {
      bot.setControlState("jump", false);
    }
  }
  const requiresSneak = classifyInteractableBlock(referenceBlock.name) !== null;
  if (requiresSneak) bot.setControlState("sneak", true);
  try {
    if (
      bot.blockAt(floored)?.name !== "air" &&
      !["cave_air", "void_air", "water"].includes(bot.blockAt(floored)?.name ?? "")
    )
      return false;
    if (yaw !== undefined) {
      // A forced look changes local orientation before the next movement packet.
      // Wait for the normal turn so the server sees this heading before placement.
      await bot.look(yaw + (/(_stairs|_door|_bed)$/.test(itemName) ? 0 : Math.PI), 0);
    }
    if (
      isCancelled() ||
      (second && bot.blockAt(second)?.name !== "air") ||
      bot.blockAt(floored)?.stateId !== existing.stateId ||
      bot.blockAt(referenceBlock.position)?.stateId !== referenceBlock.stateId
    )
      return false;
    onSubmitted?.();
    if (!underfoot && yaw === undefined && half !== "top" && half !== "bottom")
      await bot.placeBlock(referenceBlock, placementFace);
    else {
      // Mineflayer's regular placeBlock turns to the support before placing.
      const oriented = bot as Bot & {
        _placeBlockWithOptions: (
          ...args: [...Parameters<Bot["placeBlock"]>, { half?: string; forceLook?: string }]
        ) => Promise<void>;
      };
      await oriented._placeBlockWithOptions(referenceBlock, placementFace, {
        half: half === "top" || half === "bottom" ? half : undefined,
        forceLook: underfoot || yaw !== undefined ? "ignore" : undefined,
      });
    }
  } catch {
    await delay(140);
  } finally {
    if (requiresSneak && !isCancelled()) bot.setControlState("sneak", false);
  }
  if (second && bot.blockAt(second)?.name !== itemName) await delay(120);
  return matches();
}

/** Choose the site before sending any interaction. A missing acknowledgement
 * must never cause a second placement at a different site. */
export function findNearbyPlacement(bot: Bot, itemName: string, facing?: string): Vec3 | null {
  const here = bot.entity.position.floored();
  for (let radius = 1; radius <= 4; radius++) {
    for (let x = -radius; x <= radius; x++)
      for (let z = -radius; z <= radius; z++) {
        if (Math.max(Math.abs(x), Math.abs(z)) !== radius) continue;
        for (const y of [0, 1, -1]) {
          const site = here.offset(x, y, z);
          if (!clearSite(bot, site)) continue;
          if (itemName.endsWith("_bed") && !bedDirection(bot, site, facing)) continue;
          if (itemName.endsWith("_door") && bot.blockAt(site.offset(0, 1, 0))?.name !== "air")
            continue;
          return site;
        }
      }
  }
  return null;
}
function clearSite(bot: Bot, site: Vec3) {
  const support = bot.blockAt(site.offset(0, -1, 0));
  return (
    !site.equals(bot.entity.position.floored()) &&
    bot.blockAt(site)?.name === "air" &&
    support?.boundingBox === "block" &&
    support.name !== "farmland"
  );
}
const horizontalDirections = [
  { name: "north", x: 0, z: -1, yaw: 0 },
  { name: "south", x: 0, z: 1, yaw: Math.PI },
  { name: "west", x: -1, z: 0, yaw: Math.PI / 2 },
  { name: "east", x: 1, z: 0, yaw: -Math.PI / 2 },
];
function bedDirection(bot: Bot, foot: Vec3, facing?: string) {
  return horizontalDirections.find(
    (d) => (facing === undefined || facing === d.name) && clearSite(bot, foot.offset(d.x, 0, d.z)),
  );
}

export async function mineTargetBlock(
  bot: Bot,
  options: {
    target?: string;
    pos?: { x: number; y: number; z: number };

    replant?: boolean;
    mode?: string;
    onSubmitted?: () => void;
    unreachable: UnreachableBlocks;
    isCancelled: () => boolean;
  },
): Promise<BlockActionOutcome> {
  const { isCancelled, unreachable } = options;
  const targetName = options.target?.trim();
  const shouldReplant = options.replant === true;
  const toolPlugin = (bot as unknown as { tool?: { equipForBlock: (b: unknown) => Promise<void> } })
    .tool;

  const missing = {
    ok: false,
    summary: "Block unavailable, changed, interrupted or beyond reach. Check again.",
  };
  if (isCancelled() || !bot.entity) return missing;
  let targetPosition: Vec3 | null = null;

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

  if (!targetPosition) return missing;

  const initialBlock = bot.blockAt(targetPosition);
  if (!initialBlock || initialBlock.name === "air" || initialBlock.name === "cave_air") {
    return missing;
  }
  if (targetName && initialBlock.name !== targetName) return missing;
  if (options.mode && options.mode !== "clear")
    return { ok: false, summary: "Omit mode for harvesting or choose clear at an exact position." };
  if (options.mode === "clear") {
    if (
      !options.pos ||
      !initialBlock.diggable ||
      !isDigSafe(bot, targetPosition) ||
      bot.entity.position.floored().offset(0, -1, 0).equals(targetPosition)
    )
      return {
        ok: false,
        summary: "Choose a diggable, supported location away from falling material and fluids.",
      };
  } else if (!canHarvestBlockDynamic(bot, initialBlock.name)) {
    return {
      ok: false,
      summary: `Cannot harvest '${initialBlock.name}' with these tools. For deliberate removal without drops use clear at an exact position.`,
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
      return missing;
    }
  }
  if (isCancelled() || !bot.entity) return missing;

  const freshBlock = bot.blockAt(targetPosition);
  if (!freshBlock || freshBlock.name !== initialBlock.name) return missing;
  const lastBlockName = freshBlock.name;

  await toolPlugin?.equipForBlock(freshBlock).catch(() => {});
  if (isCancelled()) return missing;
  if (
    options.mode === "clear" &&
    (!isDigSafe(bot, targetPosition) ||
      bot.entity.position.floored().offset(0, -1, 0).equals(targetPosition))
  )
    return missing;
  options.onSubmitted?.();
  await bot.dig(freshBlock);
  const after = bot.blockAt(targetPosition);
  if (!after || after.name === freshBlock.name) return missing;

  // Pickups have their own observed target. Never walk into the newly opened cell.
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
        if (isCancelled()) return missing;
        await bot.placeBlock(soilBlock, new Vec3(0, 1, 0)).catch(() => {});
      }
    }
  }

  return {
    ok: true,
    summary: "Removed " + lastBlockName + ". Check inventory for pickup.",
    data: { block: lastBlockName, mined: 1, pos: targetPosition },
  };
}
