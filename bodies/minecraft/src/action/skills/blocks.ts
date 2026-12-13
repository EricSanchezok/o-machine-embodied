/**
 * Action Skill (`action/skills/blocks.ts`) — Terrain, block placement, bed/door/directional block
 * placement, safe mining (with `isDigSafe`, underfoot guard, and dig timeout), and crop replanting.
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
  isAirBlock,
  isLogBlock,
  MATURE_CROP_MAX_AGE,
  REPLACEABLE_BLOCK_NAMES,
} from "../../knowledge/blocks.js";
import {
  blockToInventoryItemName,
  computePlacementLookAngles,
  HORIZONTAL_DIRECTIONS,
  matchesExpectedBlockState,
  selectPlacementFace,
} from "../../knowledge/placement.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { isWildTreeLog } from "../../observation/read/sensors.js";
import { delay } from "../../shared/timing.js";
import { syncInventoryWithServer } from "../inventory_resync.js";
import { aimAnglesImmediate, waitOnePhysicsTick } from "../kinematics.js";
import type { UnreachableBlocks } from "../reachability.js";
import { approachBlockWithinReach, navigateToGoal } from "./navigation.js";

const { goals } = pathfinderPkg;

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
 * recently marked unreachable in `UnreachableBlocks` and applying an optional live-block `postFilter`.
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

function isReplaceableForPlacement(blockName: string): boolean {
  return isAirBlock(blockName) || REPLACEABLE_BLOCK_NAMES.has(blockName);
}

/**
 * Places `itemOrBlockName` cleanly at exact coordinate `targetPosition`, supporting replaceable
 * grass/snow, double slabs, wall-attached blocks (`wall_torch`/`ladder`/`*_wall_sign`/`*_button`),
 * directional blocks (with 1-physicsTick server yaw flush), beds/doors, safe step-aside when
 * overlapping self, and pillar-up underfoot placement.
 */
export async function placeBlockAtPosition(
  bot: Bot,
  targetPosition: Vec3,
  itemOrBlockName: string,
  isCancelled: () => boolean,
  onSubmitted?: () => void,
  properties: Record<string, string | number | boolean> = {},
  markProgress?: () => void,
  expectedBlockName?: string,
): Promise<boolean> {
  if (isCancelled() || !bot.entity) return false;
  const targetBlockName = expectedBlockName ?? itemOrBlockName;
  const itemName = blockToInventoryItemName(itemOrBlockName);
  const floored = targetPosition.floored();
  const existing = bot.blockAt(floored);
  if (!existing) return false;
  const bed = targetBlockName.endsWith("_bed");
  const door = targetBlockName.endsWith("_door");
  const isSlab = targetBlockName.endsWith("_slab");
  if ((bed && properties.part === "head") || (door && properties.half === "upper")) return false;
  const facing = properties.facing === undefined ? undefined : String(properties.facing);
  const observedFacing =
    existing.name === targetBlockName && bed ? existing.getProperties().facing : facing;
  const direction =
    bed && existing.name !== targetBlockName
      ? bedDirection(bot, floored, facing)
      : HORIZONTAL_DIRECTIONS.find((d) => d.name === observedFacing);
  if (bed && !direction) return false;
  const second =
    bed && direction
      ? floored.offset(direction.dx, 0, direction.dz)
      : door
        ? floored.offset(0, 1, 0)
        : null;

  const matches = () => {
    const block = bot.blockAt(floored);
    if (
      !matchesExpectedBlockState(
        block?.name,
        block?.getProperties() as Record<string, unknown> | undefined,
        targetBlockName,
        properties,
      )
    ) {
      return false;
    }
    if (!second) return true;
    const other = bot.blockAt(second);
    if (other?.name !== targetBlockName) return false;
    const state = block!.getProperties();
    const continuation = other.getProperties();
    return (
      continuation.facing === state.facing &&
      (bed
        ? state.part === "foot" && continuation.part === "head"
        : state.half === "lower" && continuation.half === "upper")
    );
  };

  if (matches()) return true;

  // Allow completing a double slab when an existing single half-slab of the same type occupies `floored`.
  const upgradingDoubleSlab =
    isSlab &&
    properties.type === "double" &&
    existing.name === targetBlockName &&
    existing.getProperties().type !== "double";

  if (!upgradingDoubleSlab && !isReplaceableForPlacement(existing.name)) return false;
  if (second) {
    const secondBlock = bot.blockAt(second);
    if (!secondBlock || !isReplaceableForPlacement(secondBlock.name)) return false;
  }

  let referenceBlock: ReturnType<Bot["blockAt"]> = null;
  let placementFace: Vec3 | null = null;
  let clickHalf: "top" | "bottom" | undefined;
  let selectedFaceRecord: ReturnType<typeof selectPlacementFace> = null;
  if (upgradingDoubleSlab) {
    referenceBlock = existing;
    const existingType = existing.getProperties().type;
    placementFace = existingType === "top" ? new Vec3(0, -1, 0) : new Vec3(0, 1, 0);
  } else {
    const isThinOrInteractableSupport = (name: string): boolean =>
      classifyInteractableBlock(name) !== null ||
      name.endsWith("_pane") ||
      name.endsWith("_fence") ||
      name.endsWith("_wall") ||
      name.endsWith("_door") ||
      name.endsWith("_trapdoor") ||
      name === "iron_bars" ||
      name === "chain" ||
      name.includes("torch") ||
      name.includes("lantern");
    const eyeYNow = bot.entity.position.y + 1.62;
    const isVisibleFace = (face: readonly [number, number, number]): boolean => {
      // Paper 1.21.4 rejects back-face clicks: top face (+Y) of (y-1) is hidden when eyeY < y,
      // and bottom face (-Y) of (y+1) is hidden when eyeY > y + 1.
      if (face[1] === 1 && eyeYNow < floored.y + 0.02) return false;
      if (face[1] === -1 && eyeYNow > floored.y + 0.98) return false;
      return true;
    };
    const pickFace = (requireVisible: boolean, requireFullCube: boolean) =>
      selectPlacementFace(targetBlockName, properties, (dx, dy, dz) => {
        const face: [number, number, number] = [
          dx === 0 ? 0 : -dx,
          dy === 0 ? 0 : -dy,
          dz === 0 ? 0 : -dz,
        ];
        if (requireVisible && !isVisibleFace(face)) return false;
        const neighbor = bot.blockAt(floored.offset(dx, dy, dz));
        if (!neighbor || REPLACEABLE_BLOCK_NAMES.has(neighbor.name)) return false;
        if (requireFullCube && isThinOrInteractableSupport(neighbor.name)) return false;
        return true;
      });
    // Prefer visible full-cube faces -> visible any faces -> full-cube faces -> any legal face.
    selectedFaceRecord =
      pickFace(true, true) ??
      pickFace(true, false) ??
      pickFace(false, true) ??
      pickFace(false, false);
    if (selectedFaceRecord) {
      const [ox, oy, oz] = selectedFaceRecord.offset;
      const [fx, fy, fz] = selectedFaceRecord.face;
      referenceBlock = bot.blockAt(floored.offset(ox, oy, oz));
      placementFace = new Vec3(fx, fy, fz);
      clickHalf = selectedFaceRecord.half;
    }
  }
  if (!referenceBlock || !placementFace) return false;

  const effectiveProperties =
    bed && direction && properties.facing === undefined
      ? { ...properties, facing: direction.name }
      : properties;
  const lookAngles =
    !upgradingDoubleSlab && selectedFaceRecord
      ? computePlacementLookAngles(targetBlockName, effectiveProperties, selectedFaceRecord)
      : null;

  const botPosition = bot.entity.position;
  const targetCenter = floored.offset(0.5, 0.5, 0.5);
  const distanceToCenter = botPosition.distanceTo(targetCenter);
  const overlapsSelf =
    Math.abs(botPosition.x - targetCenter.x) < 0.85 &&
    Math.abs(botPosition.z - targetCenter.z) < 0.85 &&
    botPosition.y >= floored.y - 1.8 &&
    botPosition.y <= floored.y + 1.0;

  const underfoot =
    botPosition.floored().equals(floored) &&
    placementFace.y === 1 &&
    !upgradingDoubleSlab &&
    !bed &&
    !door;
  if (underfoot) {
    const headroom = bot.blockAt(floored.offset(0, 2, 0));
    if (!bot.entity.onGround || !headroom || !isReplaceableForPlacement(headroom.name)) return false;
  } else if (overlapsSelf && !upgradingDoubleSlab) {
    // Search a clean 2-ring of verified walkable cells around `floored` so standing in a blueprint
    // cell never deadlocks placement.
    const candidates: Vec3[] = [];
    for (let radius = 1; radius <= 2; radius++) {
      for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
          for (const dy of [0, 1, -1]) {
            const stand = floored.offset(dx, dy, dz);
            const feet = bot.blockAt(stand);
            const head = bot.blockAt(stand.offset(0, 1, 0));
            const below = bot.blockAt(stand.offset(0, -1, 0));
            if (
              feet?.boundingBox === "empty" &&
              head?.boundingBox === "empty" &&
              below?.boundingBox === "block"
            ) {
              candidates.push(stand);
            }
          }
        }
      }
    }
    candidates.sort((a, b) => a.distanceTo(botPosition) - b.distanceTo(botPosition));
    for (const stand of candidates.slice(0, 8)) {
      const moved = await navigateToGoal(
        bot,
        new goals.GoalBlock(stand.x, stand.y, stand.z),
        { timeoutMs: 2_200, isCancelled },
      );
      if (moved) break;
    }
  } else if (distanceToCenter > 4.2) {
    await approachBlockWithinReach(bot, floored, {
      walkThreshold: 4.2,
      standDistance: 3.0,
      maxReach: 4.8,
      timeoutMs: 5_000,
      isCancelled,
    });
  }

  if (isCancelled() || !bot.entity) return false;
  if (bot.entity.position.distanceTo(targetCenter) > 4.8) return false;

  // Refresh selected placement face using post-approach live eye height so Paper 1.21.4 never
  // rejects a back-face click after climbing stairs or stepping aside.
  if (!underfoot && !upgradingDoubleSlab) {
    const liveEyeY = bot.entity.position.y + 1.62;
    const isThinOrInteractable = (name: string): boolean =>
      classifyInteractableBlock(name) !== null ||
      name.endsWith("_pane") ||
      name.endsWith("_fence") ||
      name.endsWith("_wall") ||
      name.endsWith("_door") ||
      name.endsWith("_trapdoor") ||
      name === "iron_bars" ||
      name === "chain" ||
      name.includes("torch") ||
      name.includes("lantern");
    const isVisibleNow = (face: readonly [number, number, number]): boolean => {
      if (face[1] === 1 && liveEyeY < floored.y + 0.02) return false;
      if (face[1] === -1 && liveEyeY > floored.y + 0.98) return false;
      return true;
    };
    const pickNow = (requireVisible: boolean, requireFullCube: boolean) =>
      selectPlacementFace(targetBlockName, properties, (dx, dy, dz) => {
        const face: [number, number, number] = [
          dx === 0 ? 0 : -dx,
          dy === 0 ? 0 : -dy,
          dz === 0 ? 0 : -dz,
        ];
        if (requireVisible && !isVisibleNow(face)) return false;
        const neighbor = bot.blockAt(floored.offset(dx, dy, dz));
        if (!neighbor || REPLACEABLE_BLOCK_NAMES.has(neighbor.name)) return false;
        if (requireFullCube && isThinOrInteractable(neighbor.name)) return false;
        return true;
      });
    const refreshed =
      pickNow(true, true) ?? pickNow(true, false) ?? pickNow(false, true) ?? pickNow(false, false);
    if (refreshed) {
      const [ox, oy, oz] = refreshed.offset;
      const [fx, fy, fz] = refreshed.face;
      const refreshedRef = bot.blockAt(floored.offset(ox, oy, oz));
      if (refreshedRef) {
        selectedFaceRecord = refreshed;
        referenceBlock = refreshedRef;
        placementFace = new Vec3(fx, fy, fz);
        clickHalf = refreshed.half;
      }
    }
  }

  const item = bot.inventory.items().find((entry) => entry.name === itemName);
  if (!item) return false;

  await bot.equip(item, "hand");
  if (isCancelled()) return false;

  if (underfoot) {
    if (!bot.entity.onGround || !bot.entity.position.floored().equals(floored)) return false;
    // 1-tick programmatic-precision downward aim before pillar jump.
    await aimAnglesImmediate(bot, bot.entity.yaw, -Math.PI / 2);
    if (isCancelled() || !bot.entity.onGround || !bot.entity.position.floored().equals(floored)) {
      return false;
    }
    bot.setControlState("jump", true);
    try {
      for (let i = 0; i < 14 && bot.entity.position.y < floored.y + 1.01; i++) {
        if (isCancelled()) return false;
        await delay(25);
      }
      if (isCancelled() || bot.entity.position.y < floored.y + 1.01) return false;
    } finally {
      bot.setControlState("jump", false);
    }
  }

  const requiresSneak = !upgradingDoubleSlab && classifyInteractableBlock(referenceBlock.name) !== null;
  if (requiresSneak) bot.setControlState("sneak", true);

  // Validate state & orient BEFORE calling `onSubmitted` (never inside the swallowed try/catch!).
  let readyToPlace = false;
  try {
    const liveCell = bot.blockAt(floored);
    if (!liveCell || (!upgradingDoubleSlab && !isReplaceableForPlacement(liveCell.name))) {
      return false;
    }
    if (lookAngles) {
      // 1-tick programmatic-precision placement orientation + 1-tick flush to Paper 1.21.4.
      await aimAnglesImmediate(bot, lookAngles.yaw, lookAngles.pitch);
      await waitOnePhysicsTick(bot);
    }
    const secondBlockNow = second ? bot.blockAt(second) : null;
    if (
      isCancelled() ||
      (second && (!secondBlockNow || !isReplaceableForPlacement(secondBlockNow.name))) ||
      bot.blockAt(floored)?.stateId !== existing.stateId ||
      bot.blockAt(referenceBlock.position)?.stateId !== referenceBlock.stateId
    ) {
      return false;
    }
    readyToPlace = true;
  } finally {
    if (!readyToPlace && requiresSneak && !isCancelled()) {
      bot.setControlState("sneak", false);
    }
  }

  // Fire `onSubmitted` outside the swallowed catch so callback bugs are never silently masked.
  onSubmitted?.();
  try {
    if (!underfoot && !lookAngles && !clickHalf) {
      await bot.placeBlock(referenceBlock, placementFace);
    } else {
      const oriented = bot as Bot & {
        _placeBlockWithOptions: (
          ...args: [...Parameters<Bot["placeBlock"]>, { half?: string; forceLook?: string }]
        ) => Promise<void>;
      };
      await oriented._placeBlockWithOptions(referenceBlock, placementFace, {
        half: clickHalf,
        forceLook: underfoot || Boolean(lookAngles) ? "ignore" : undefined,
      });
    }
    markProgress?.();
  } catch {
    await delay(140);
  } finally {
    if (requiresSneak && !isCancelled()) bot.setControlState("sneak", false);
  }
  if (second && bot.blockAt(second)?.name !== targetBlockName) await delay(120);
  return matches();
}

/** Choose the site before sending any interaction. */
export function findNearbyPlacement(bot: Bot, itemName: string, facing?: string): Vec3 | null {
  const here = bot.entity.position.floored();
  for (let radius = 1; radius <= 4; radius++) {
    for (let x = -radius; x <= radius; x++) {
      for (let z = -radius; z <= radius; z++) {
        if (Math.max(Math.abs(x), Math.abs(z)) !== radius) continue;
        for (const y of [0, 1, -1]) {
          const site = here.offset(x, y, z);
          if (!clearSite(bot, site)) continue;
          if (itemName.endsWith("_bed") && !bedDirection(bot, site, facing)) continue;
          const above = bot.blockAt(site.offset(0, 1, 0));
          if (itemName.endsWith("_door") && (!above || !isReplaceableForPlacement(above.name))) {
            continue;
          }
          return site;
        }
      }
    }
  }
  return null;
}

function clearSite(bot: Bot, site: Vec3) {
  const support = bot.blockAt(site.offset(0, -1, 0));
  const atSite = bot.blockAt(site);
  return (
    !site.equals(bot.entity.position.floored()) &&
    Boolean(atSite && isReplaceableForPlacement(atSite.name)) &&
    support?.boundingBox === "block" &&
    support.name !== "farmland"
  );
}

function bedDirection(bot: Bot, foot: Vec3, facing?: string) {
  return HORIZONTAL_DIRECTIONS.find(
    (d) => (facing === undefined || facing === d.name) && clearSite(bot, foot.offset(d.dx, 0, d.dz)),
  );
}

async function digBlockWithTimeout(
  bot: Bot,
  block: NonNullable<ReturnType<Bot["blockAt"]>>,
  isCancelled: () => boolean,
): Promise<boolean> {
  const estimatedMs = typeof bot.digTime === "function" ? bot.digTime(block) : 2_000;
  const timeoutMs = Math.max(8_000, Math.min(30_000, estimatedMs * 3 + 4_000));

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(cancelPoll);
      resolve(ok);
    };
    const abortDig = () => {
      try {
        bot.stopDigging();
      } catch {
        // Ignore stopDigging error.
      }
      finish(false);
    };
    const timer = setTimeout(abortDig, timeoutMs);
    const cancelPoll = setInterval(() => {
      if (isCancelled() || !bot.entity) abortDig();
    }, 60);

    bot.dig(block).then(
      () => finish(!isCancelled()),
      () => finish(false),
    );
  });
}

/** Equips the fastest carried harvest tool for `block` using mineflayer-tool or pathfinder fallback. */
export async function equipBestToolForBlock(
  bot: Bot,
  block: NonNullable<ReturnType<Bot["blockAt"]>>,
): Promise<void> {
  const toolPlugin = (bot as unknown as { tool?: { equipForBlock: (b: unknown) => Promise<void> } })
    .tool;
  if (toolPlugin) {
    await toolPlugin.equipForBlock(block).catch(() => {});
    return;
  }
  const best = (
    bot.pathfinder as unknown as { bestHarvestTool?: (b: unknown) => unknown } | undefined
  )?.bestHarvestTool?.(block);
  if (best) {
    await bot.equip(best as Parameters<Bot["equip"]>[0], "hand").catch(() => {});
  }
}

export async function mineTargetBlock(
  bot: Bot,
  options: {
    target?: string;
    pos?: { x: number; y: number; z: number };
    replant?: boolean;
    mode?: string;
    onSubmitted?: () => void;
    markProgress?: () => void;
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
      Math.floor(options.pos.x),
      Math.floor(options.pos.y),
      Math.floor(options.pos.z),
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
  if (!initialBlock || isAirBlock(initialBlock.name)) {
    return missing;
  }
  if (targetName && initialBlock.name !== targetName) return missing;
  if (options.mode && options.mode !== "clear") {
    return { ok: false, summary: "Omit mode for harvesting or choose clear at an exact position." };
  }
  if (options.mode === "clear" && !options.pos) {
    return { ok: false, summary: "clear mode requires an exact 'pos'." };
  }

  // Enforce dig safety and underfoot protection in ALL mine modes (never only in `clear`).
  const registry = getMinecraftRegistry(bot);
  const isUndiggable =
    initialBlock.diggable === false || registry.blocksByName[initialBlock.name]?.diggable === false;
  if (
    isUndiggable ||
    !isDigSafe(bot, targetPosition) ||
    bot.entity.position.floored().offset(0, -1, 0).equals(targetPosition)
  ) {
    return {
      ok: false,
      summary: "Choose a diggable, supported location away from falling material, fluids, and directly underfoot.",
    };
  }
  if (options.mode !== "clear" && !canHarvestBlockDynamic(bot, initialBlock.name)) {
    return {
      ok: false,
      summary: `Cannot harvest '${initialBlock.name}' with these tools. For deliberate removal without drops use clear at an exact position.`,
    };
  }

  const reached = await approachBlockWithinReach(bot, targetPosition, {
    walkThreshold: 3.6,
    standDistance: 2.4,
    maxReach: 4.6,
    timeoutMs: 9_000,
    isCancelled,
  });
  if (!reached) {
    if (!isCancelled()) unreachable.mark(targetPosition);
    if (options.pos) {
      return {
        ok: false,
        summary: `Could not reach ${initialBlock.name} at (${targetPosition.x},${targetPosition.y},${targetPosition.z}).`,
      };
    }
    return missing;
  }
  if (isCancelled() || !bot.entity) return missing;

  const freshBlock = bot.blockAt(targetPosition);
  if (!freshBlock || freshBlock.name !== initialBlock.name) return missing;
  const lastBlockName = freshBlock.name;

  await toolPlugin?.equipForBlock(freshBlock).catch(() => {});
  if (isCancelled() || !bot.entity) return missing;
  if (
    !isDigSafe(bot, targetPosition) ||
    bot.entity.position.floored().offset(0, -1, 0).equals(targetPosition)
  ) {
    return missing;
  }

  options.onSubmitted?.();
  const dug = await digBlockWithTimeout(bot, freshBlock, isCancelled);
  if (!dug) return missing;
  options.markProgress?.();

  const after = bot.blockAt(targetPosition);
  if (!after || after.name === freshBlock.name) return missing;

  if (shouldReplant && Object.prototype.hasOwnProperty.call(MATURE_CROP_MAX_AGE, lastBlockName)) {
    const seedName = CROP_REPLANT_SEED[lastBlockName];
    if (seedName) {
      if (!isCancelled()) await syncInventoryWithServer(bot, 180);
      const seedItem = bot.inventory.items().find((item) => item.name === seedName);
      const soilBlock = bot.blockAt(targetPosition.offset(0, -1, 0));
      const openAir = bot.blockAt(targetPosition);
      if (
        !isCancelled() &&
        seedItem &&
        soilBlock &&
        (soilBlock.name === "farmland" || soilBlock.name === "soul_sand") &&
        openAir &&
        isAirBlock(openAir.name)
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
