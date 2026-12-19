/**
 * Action Skill (`action/skills/blocks.ts`) — Terrain, block placement, bed/door/directional block
 * placement, safe mining (with `isDigSafe`, underfoot guard, and dig timeout), and crop replanting.
 *
 * Responsibility: Find reachable blocks (skipping `UnreachableBlocks`), safely dig/place blocks,
 * and replant mature crops when requested.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or manage landmarks.
 */
import { guardedDig, protectedCellsFor } from "../../removal.js";

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { getCropSpec } from "../../../knowledge/agriculture.js";
import {
  canHarvestBlockDynamic,
  classifyInteractableBlock,
  isAirBlock,
  isLogBlock,
  isSignBlock,
  REPLACEABLE_BLOCK_NAMES,
} from "../../../knowledge/blocks.js";
import {
  blockToInventoryItemName,
  computePlacementLookAngles,
  HORIZONTAL_DIRECTIONS,
  isHangingEntityItem,
  isPlaceableEntityItem,
  matchesExpectedBlockState,
  selectPlacementFace,
} from "../../../knowledge/placement.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import type { ActionOutcomeDisposition } from "../../../shared/actions.js";
import type { ServerItemRegistries } from "../../../observation/decode/items.js";
import { findNearbyDrops } from "../../../observation/read/sensors.js";
import { readSight } from "../../../observation/read/sight.js";
import { getBlockInteractionRange } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import {
  aimAnglesImmediate,
  getLiveEyeHeight,
  waitOnePhysicsTick,
} from "../../kinematics.js";
import type { UnreachableBlocks } from "../../reachability.js";
import {
  findNearbyPlacement,
  isReplaceableForPlacement,
  placeEntityItemAtPosition,
  resolveBedDirection,
  type PlacedEntityInfo,
  type PlacementFailureCode,
  type PlacementOutcome,
} from "./entity_placement.js";

export {
  findNearbyPlacement,
  type PlacedEntityInfo,
  type PlacementFailureCode,
  type PlacementOutcome,
} from "./entity_placement.js";
import {
  ensureJava1214DigTimeCompat,
  estimateAccurateDigTimeMs,
  selectSmartToolForBlock,
  type SmartToolSelection,
} from "./loadout.js";
import {
  approachBlockWithinReach,
  collectNearbyDrops,
  navigateToGoal,
} from "./navigation.js";

import {
  analyzeDigSafety,
  isDigSafe,
  type DigSafetyOptions,
  type DigSafetyReport,
} from "./dig_safety.js";

export {
  analyzeDigSafety,
  isDigSafe,
  type DigSafetyOptions,
  type DigSafetyReport,
} from "./dig_safety.js";
export { ensureJava1214DigTimeCompat, estimateAccurateDigTimeMs } from "./loadout.js";

const { goals } = pathfinderPkg;

export interface BlockActionOutcome {
  ok: boolean;
  summary: string;
  data?: Record<string, unknown>;
  disposition?: ActionOutcomeDisposition;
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

const isThinOrInteractableSupport = (name: string): boolean =>
  classifyInteractableBlock(name) !== null ||
  isSignBlock(name) ||
  name.endsWith("_pane") ||
  name.endsWith("_fence") ||
  name.endsWith("_wall") ||
  name.endsWith("_door") ||
  name.endsWith("_trapdoor") ||
  name === "iron_bars" ||
  name === "chain" ||
  name.includes("torch") ||
  name.includes("lantern");

/**
 * Places `itemOrBlockName` cleanly at exact coordinate `targetPosition` and returns a structured
 * outcome with exact failure diagnostics (`no_support`, `out_of_reach`, `occupied`, etc.).
 */
export async function placeBlockAtPositionDetailed(
  bot: Bot,
  targetPosition: Vec3,
  itemOrBlockName: string,
  isCancelled: () => boolean,
  onSubmitted?: () => void,
  properties: Record<string, string | number | boolean> = {},
  markProgress?: () => void,
  expectedBlockName?: string,
): Promise<PlacementOutcome> {
  const fail = (code: PlacementFailureCode, detail: string): PlacementOutcome => ({
    ok: false,
    code,
    detail,
  });
  if (isCancelled() || !bot.entity) return fail("cancelled", "Placement cancelled.");
  const targetBlockName = expectedBlockName ?? itemOrBlockName;
  const itemName = blockToInventoryItemName(itemOrBlockName);
  const floored = targetPosition.floored();
  if (protectedCellsFor(bot)?.has([floored.x, floored.y, floored.z].join(",")))
    return fail("cancelled", "That position is protected by the current task.");
  const coordStr = `(${floored.x}, ${floored.y}, ${floored.z})`;
  const existing = bot.blockAt(floored);
  if (!existing) return fail("unloaded", `Chunk at ${coordStr} is not loaded.`);
  const bed = targetBlockName.endsWith("_bed");
  const door = targetBlockName.endsWith("_door");
  const isSlab = targetBlockName.endsWith("_slab");
  const placeableEntity = !expectedBlockName && isPlaceableEntityItem(itemName);
  const hangingEntity = placeableEntity && isHangingEntityItem(itemName);
  const armorStand = placeableEntity && itemName === "armor_stand";
  if ((bed && properties.part === "head") || (door && properties.half === "upper")) {
    return fail("invalid_part", `Place bed at foot or door at lower half instead of ${coordStr}.`);
  }
  const facing = properties.facing === undefined ? undefined : String(properties.facing);
  const observedFacing =
    existing.name === targetBlockName && bed ? existing.getProperties().facing : facing;
  const direction =
    bed && existing.name !== targetBlockName
      ? resolveBedDirection(bot, floored, facing)
      : HORIZONTAL_DIRECTIONS.find((d) => d.name === observedFacing);
  if (bed && !direction) {
    return fail("occupied", `No clear adjacent cell for bed head at ${coordStr}.`);
  }
  const second =
    bed && direction
      ? floored.offset(direction.dx, 0, direction.dz)
      : door || armorStand
        ? floored.offset(0, 1, 0)
        : null;

  const matches = () => {
    if (placeableEntity) return false;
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

  if (matches()) return { ok: true };

  // Allow completing a double slab when an existing single half-slab of the same type occupies `floored`.
  const upgradingDoubleSlab =
    isSlab &&
    properties.type === "double" &&
    existing.name === targetBlockName &&
    existing.getProperties().type !== "double";

  if (!upgradingDoubleSlab && !isReplaceableForPlacement(existing.name)) {
    return fail("occupied", `Cell ${coordStr} is already occupied by '${existing.name}'.`);
  }
  if (second) {
    const secondBlock = bot.blockAt(second);
    if (!secondBlock || !isReplaceableForPlacement(secondBlock.name)) {
      return fail(
        "occupied",
        `Second cell (${second.x}, ${second.y}, ${second.z}) is blocked by '${secondBlock?.name ?? "unloaded"}'.`,
      );
    }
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
    const eyePosNow = bot.entity.position.offset(0, getLiveEyeHeight(bot), 0);
    const isVisibleFace = (face: readonly [number, number, number]): boolean => {
      // Paper 1.21.4 rejects back-face clicks: verify the player's eye is on the front half-space
      // of the clicked face (vertical for all blocks, and horizontal too for hanging entities so we
      // pick the wall face facing the player rather than the back of an adjacent pillar).
      if (face[1] === 1 && eyePosNow.y < floored.y + 0.02) return false;
      if (face[1] === -1 && eyePosNow.y > floored.y + 0.98) return false;
      if (hangingEntity) {
        if (face[0] === 1 && eyePosNow.x < floored.x + 0.02) return false;
        if (face[0] === -1 && eyePosNow.x > floored.x + 0.98) return false;
        if (face[2] === 1 && eyePosNow.z < floored.z + 0.02) return false;
        if (face[2] === -1 && eyePosNow.z > floored.z + 0.98) return false;
      }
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
  if (!referenceBlock || !placementFace) {
    return fail(
      "no_support",
      `Cannot place '${itemName}' at ${coordStr}: no valid adjacent solid support face (add a temporary support block first).`,
    );
  }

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
    !hangingEntity &&
    Math.abs(botPosition.x - targetCenter.x) < 0.85 &&
    Math.abs(botPosition.z - targetCenter.z) < 0.85 &&
    botPosition.y >= floored.y - 1.8 &&
    botPosition.y <= floored.y + 1.0;

  const underfoot =
    !placeableEntity &&
    botPosition.floored().equals(floored) &&
    placementFace.y === 1 &&
    !upgradingDoubleSlab &&
    !bed &&
    !door;
  if (underfoot) {
    const headroom = bot.blockAt(floored.offset(0, 2, 0));
    if (!bot.entity.onGround || !headroom || !isReplaceableForPlacement(headroom.name)) {
      return fail("headroom_blocked", `Cannot pillar underfoot at ${coordStr}: headroom blocked or airborne.`);
    }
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
      const moved = await navigateToGoal(bot, new goals.GoalBlock(stand.x, stand.y, stand.z), {
        timeoutMs: 2_200,
        isCancelled,
      });
      if (moved) break;
    }
  } else {
    const reach = getBlockInteractionRange(bot);
    const maxPlaceReach = reach + 0.3;
    const walkThreshold = Math.max(4.2, reach - 0.3);
    if (Math.min(distanceToCenter, botPosition.offset(0, 1.62, 0).distanceTo(targetCenter)) > walkThreshold) {
      await approachBlockWithinReach(bot, floored, {
        walkThreshold,
        standDistance: Math.min(Math.max(3.0, reach - 1.5), 6.0),
        maxReach: maxPlaceReach,
        timeoutMs: 5_000,
        isCancelled,
      });
    }
  }

  if (isCancelled() || !bot.entity) return fail("cancelled", "Placement cancelled.");
  const maxPlaceReach = getBlockInteractionRange(bot) + 0.3;
  const liveDist = Math.min(bot.entity.position.distanceTo(targetCenter), bot.entity.position.offset(0, 1.62, 0).distanceTo(targetCenter));
  if (liveDist > maxPlaceReach) return fail("out_of_reach", `Cannot place '${itemName}' at ${coordStr}: ${liveDist.toFixed(1)}m away (max reach ${maxPlaceReach.toFixed(1)}m; path or scaffold closer first).`);

  // Refresh selected placement face using post-approach live eye height so Paper 1.21.4 never
  // rejects a back-face click after climbing stairs or stepping aside.
  if (!underfoot && !upgradingDoubleSlab) {
    const liveEyePos = bot.entity.position.offset(0, getLiveEyeHeight(bot), 0);
    const isVisibleNow = (face: readonly [number, number, number]): boolean => {
      if (face[1] === 1 && liveEyePos.y < floored.y + 0.02) return false;
      if (face[1] === -1 && liveEyePos.y > floored.y + 0.98) return false;
      if (hangingEntity) {
        if (face[0] === 1 && liveEyePos.x < floored.x + 0.02) return false;
        if (face[0] === -1 && liveEyePos.x > floored.x + 0.98) return false;
        if (face[2] === 1 && liveEyePos.z < floored.z + 0.02) return false;
        if (face[2] === -1 && liveEyePos.z > floored.z + 0.98) return false;
      }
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
        if (
          requireFullCube &&
          (neighbor.boundingBox !== "block" || isThinOrInteractableSupport(neighbor.name))
        ) {
          return false;
        }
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
  if (!item) return fail("no_item", `No '${itemName}' in inventory to place at ${coordStr}.`);

  await bot.equip(item, "hand");
  if (isCancelled()) return fail("cancelled", "Placement cancelled.");

  if (underfoot) {
    if (!bot.entity.onGround || !bot.entity.position.floored().equals(floored)) {
      return fail("headroom_blocked", `Moved off ${coordStr} before underfoot pillar jump.`);
    }
    // 1-tick programmatic-precision downward aim before pillar jump.
    await aimAnglesImmediate(bot, bot.entity.yaw, -Math.PI / 2);
    if (isCancelled() || !bot.entity.onGround || !bot.entity.position.floored().equals(floored)) {
      return fail("cancelled", "Underfoot pillar cancelled.");
    }
    bot.setControlState("jump", true);
    try {
      for (let i = 0; i < 14 && bot.entity.position.y < floored.y + 1.01; i++) {
        if (isCancelled()) return fail("cancelled", "Underfoot pillar cancelled.");
        await delay(25);
      }
      if (isCancelled() || bot.entity.position.y < floored.y + 1.01) {
        return fail("headroom_blocked", `Jump failed to clear ${coordStr} for underfoot placement.`);
      }
    } finally {
      bot.setControlState("jump", false);
    }
  }

  const requiresSneak =
    !upgradingDoubleSlab &&
    (classifyInteractableBlock(referenceBlock.name) !== null || isSignBlock(referenceBlock.name));
  if (requiresSneak) bot.setControlState("sneak", true);

  // Validate state & orient BEFORE calling `onSubmitted` (never inside the swallowed try/catch!).
  let readyToPlace = false;
  try {
    const liveCell = bot.blockAt(floored);
    if (!liveCell || (!upgradingDoubleSlab && !isReplaceableForPlacement(liveCell.name))) {
      return fail("occupied", `Cell ${coordStr} changed to '${liveCell?.name ?? "unloaded"}' before click.`);
    }
    if (lookAngles) {
      // 1-tick programmatic-precision placement orientation + 1-tick flush to Paper 1.21.4.
      await aimAnglesImmediate(bot, lookAngles.yaw, lookAngles.pitch);
      await waitOnePhysicsTick(bot);
    } else if (requiresSneak) {
      // Flush `start_sneaking` entity_action to Paper 1.21.4 BEFORE clicking an interactable/sign face!
      await waitOnePhysicsTick(bot);
    }
    const secondBlockNow = second ? bot.blockAt(second) : null;
    if (
      isCancelled() ||
      protectedCellsFor(bot)?.has([floored.x, floored.y, floored.z].join(",")) ||
      (second && protectedCellsFor(bot)?.has([second.x, second.y, second.z].join(","))) ||
      (second && (!secondBlockNow || !isReplaceableForPlacement(secondBlockNow.name))) ||
      bot.blockAt(floored)?.stateId !== existing.stateId ||
      bot.blockAt(referenceBlock.position)?.stateId !== referenceBlock.stateId
    ) {
      return fail("occupied", `Target or support at ${coordStr} changed before placement click.`);
    }
    readyToPlace = true;
  } finally {
    if (!readyToPlace && requiresSneak && !isCancelled()) {
      bot.setControlState("sneak", false);
    }
  }

  // Entity-placeable items (`item_frame`, `glow_item_frame`, `painting`, `armor_stand`) spawn a
  // Minecraft entity rather than modifying the air block at `floored`.
  if (placeableEntity) {
    return placeEntityItemAtPosition({
      bot,
      itemName,
      floored,
      targetCenter,
      referenceBlock,
      placementFace,
      requiresSneak,
      isCancelled,
      onSubmitted,
      markProgress,
    });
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
  if (matches()) return { ok: true };
  const liveAfter = bot.blockAt(floored);
  return fail(
    "server_rejected",
    liveAfter && liveAfter.name !== "air"
      ? `Placed '${liveAfter.name}' at ${coordStr}, but blockstate did not match requested ${targetBlockName} ${JSON.stringify(properties)}.`
      : `Server rejected placing '${itemName}' at ${coordStr} (check line of sight, support face visibility, or entity overlap).`,
  );
}

/** Boolean convenience wrapper around `placeBlockAtPositionDetailed`. */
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
  const res = await placeBlockAtPositionDetailed(
    bot,
    targetPosition,
    itemOrBlockName,
    isCancelled,
    onSubmitted,
    properties,
    markProgress,
    expectedBlockName,
  );
  return res.ok;
}

export async function digBlockWithTimeout(
  bot: Bot,
  block: NonNullable<ReturnType<Bot["blockAt"]>>,
  isCancelled: () => boolean,
  serverRegistries?: ServerItemRegistries,
  manageFalls = false,
  beforeWrite?: () => void,
): Promise<boolean> {
  // Always ensure `bot.digTime` is 1.21.4 Data-Component-safe BEFORE `bot.dig(block)` invokes it!
  if (typeof (block as unknown as { digTime?: unknown }).digTime === "function") {
    ensureJava1214DigTimeCompat(bot, serverRegistries);
  }
  const estimatedMs = estimateAccurateDigTimeMs(bot, block, serverRegistries);
  // Allow enough headroom if water flow briefly lifts `onGround` (5x dig slowdown) during dig!
  const waterAdjacent =
    bot.blockAt(block.position.offset(0, 1, 0))?.name === "water" ||
    bot.blockAt(bot.entity.position.floored())?.name === "water";
  const waterMultiplier = waterAdjacent ? 6 : 3;
  const timeoutMs = Math.max(12_000, Math.min(65_000, estimatedMs * waterMultiplier + 6_000));

  return new Promise<boolean>((resolve, reject) => {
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

    let submitted = false;
    guardedDig(bot, block, isCancelled, undefined, manageFalls, () => {
      beforeWrite?.();
      submitted = true;
    }).then(
      () => finish(!isCancelled()),
      (err: unknown) => {
        if (!submitted && !settled) {
          reject(err);
          finish(false);
          return;
        }
        if (process.env["OMACHINE_DEBUG_DIG"] === "1") {
          console.error("[digBlockWithTimeout error]", block.name, err);
        }
        finish(false);
      },
    );
  });
}

/**
 * Equips the smartest 1.21.4 component-enchantment-aware harvest tool for `block` while enforcing
 * the valuable-tool durability shatter-guard (`VALUABLE_TOOL_DURABILITY_FLOOR = 12`).
 */
export async function equipBestToolForBlock(
  bot: Bot,
  block: NonNullable<ReturnType<Bot["blockAt"]>>,
  options: {
    serverRegistries?: ServerItemRegistries;
    preferSilkTouch?: boolean;
    preferFortune?: boolean;
    allowFragileValuable?: boolean;
  } = {},
): Promise<SmartToolSelection> {
  if (typeof (block as unknown as { digTime?: unknown }).digTime === "function") {
    ensureJava1214DigTimeCompat(bot, options.serverRegistries);
  }
  let selection = selectSmartToolForBlock(bot, block, options);
  if (selection.ok && selection.item) {
    const isAlreadyEquipped = () =>
      Boolean(
        bot.heldItem &&
          bot.heldItem.name === selection.item!.name &&
          (bot.heldItem.slot === selection.item!.slot ||
            selection.item!.slot < 36 ||
            selection.item!.slot > 44),
      );
    if (!isAlreadyEquipped()) {
      let equipThrew = false;
      try {
        await bot.equip(selection.item, "hand");
      } catch {
        equipThrew = true;
      }
      const blockDef = getMinecraftRegistry(bot).blocksByName[block.name] as
        | { harvestTools?: Record<string, boolean> }
        | undefined;
      const harvestTools = block.harvestTools ?? blockDef?.harvestTools;
      const requiresHarvestTool = Boolean(harvestTools && Object.keys(harvestTools).length > 0);
      const hasRealHotbar = typeof bot.setQuickBarSlot === "function";
      const holdingValidHarvestTool = () =>
        Boolean(bot.heldItem && harvestTools?.[String(bot.heldItem.type)]);

      if (equipThrew || (requiresHarvestTool && hasRealHotbar && !holdingValidHarvestTool())) {
        await syncInventoryWithServer(bot, 220);
        const refreshed = selectSmartToolForBlock(bot, block, options);
        if (refreshed.ok && refreshed.item) {
          selection = refreshed;
          if (selection.item.slot >= 36 && selection.item.slot <= 44 && hasRealHotbar) {
            bot.setQuickBarSlot(selection.item.slot - 36);
            await delay(60);
          } else {
            await bot.equip(selection.item, "hand").catch(() => {});
            await delay(80);
          }
        }
        // Final hotbar fallback so a main-inventory swap glitch never mines ore with a torch/sword.
        if (requiresHarvestTool && hasRealHotbar && !holdingValidHarvestTool()) {
          const hotbarValid = bot.inventory
            .items()
            .find((it) => it.slot >= 36 && it.slot <= 44 && Boolean(harvestTools?.[String(it.type)]));
          if (hotbarValid) {
            bot.setQuickBarSlot(hotbarValid.slot - 36);
            await delay(60);
          }
        }
        if (requiresHarvestTool && hasRealHotbar && !holdingValidHarvestTool()) {
          return {
            ...selection,
            ok: false,
            reason: `Failed to equip harvest tool '${selection.itemName}' for ${block.name} (held='${bot.heldItem?.name ?? "empty"}').`,
          };
        }
      }
    }
  }
  return selection;
}

export async function mineTargetBlock(
  bot: Bot,
  options: {
    target?: string;
    pos?: { x: number; y: number; z: number };
    replant?: boolean;
    mode?: string;
    serverRegistries?: ServerItemRegistries;
    allowContainedAdjacentLava?: boolean;
    allowDousedLavaBelow?: boolean;
    allowUnderwater?: boolean;
    allowGravityAbove?: boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
    unreachable: UnreachableBlocks;
    isCancelled: () => boolean;
  },
): Promise<BlockActionOutcome> {
  const { isCancelled, unreachable } = options;
  const targetName = options.target?.trim();
  const shouldReplant = options.replant === true;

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
  if (options.mode && options.mode !== "clear" && options.mode !== "harvest") {
    return { ok: false, summary: "Omit mode for harvesting or choose clear at an exact position." };
  }
  if (options.mode === "clear" && !options.pos) {
    return { ok: false, summary: "clear mode requires an exact 'pos'." };
  }

  // Enforce 6-face dig safety and underfoot protection in ALL mine modes.
  const safetyOpts: DigSafetyOptions = {
    allowContainedAdjacentLava: options.allowContainedAdjacentLava,
    allowDousedLavaBelow: options.allowDousedLavaBelow,
    allowUnderwater: options.allowUnderwater,
    allowGravityAbove: options.allowGravityAbove,
  };
  const registry = getMinecraftRegistry(bot);
  const isUndiggable =
    initialBlock.diggable === false || registry.blocksByName[initialBlock.name]?.diggable === false;
  const preSafety = analyzeDigSafety(bot, targetPosition, safetyOpts);
  if (isUndiggable || !preSafety.safe) {
    return {
      ok: false,
      summary:
        preSafety.reason ??
        "Choose a diggable, supported location away from falling material, fluids, and directly underfoot.",
      data: {
        ...(preSafety.hazard ? { hazard: preSafety.hazard } : {}),
        ...(preSafety.mitigation ? { mitigation: preSafety.mitigation } : {}),
      },
    };
  }
  if (options.mode !== "clear" && !canHarvestBlockDynamic(bot, initialBlock.name)) {
    return {
      ok: false,
      summary: `Cannot harvest '${initialBlock.name}' with these tools. For deliberate removal without drops use clear at an exact position.`,
    };
  }

  // Decouple demolition/clearing reach (full server interaction range, e.g. 12m) from survival
  // harvesting reach (<= 5.0m + unobstructed line of sight) so mining never shatters buried ores
  // through solid rock walls and traps drops in unreachable sealed stone cavities!
  const isClearMode = options.mode === "clear";
  const serverReach = getBlockInteractionRange(bot);
  const mineReach = isClearMode ? serverReach : Math.min(serverReach, 5.0);
  const reached = await approachBlockWithinReach(bot, targetPosition, {
    walkThreshold: Math.max(3.6, mineReach - 0.9),
    standDistance: Math.min(Math.max(2.4, mineReach - 2.0), isClearMode ? 5.0 : 3.2),
    maxReach: mineReach + 0.1,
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

  if (!isClearMode) {
    const sight = readSight(bot, targetPosition.offset(0.5, 0.5, 0.5), true);
    if (sight.collision_blocked === true) {
      if (!isCancelled()) unreachable.mark(targetPosition);
      return {
        ok: false,
        summary: `${initialBlock.name} at (${targetPosition.x},${targetPosition.y},${targetPosition.z}) is behind solid rock (${sight.first_collision?.name ?? "wall"}); use mine(mode='tunnel_to', pos={x:${targetPosition.x},y:${targetPosition.y},z:${targetPosition.z}}) to dig a walkable tunnel there or mine(mode='vein', target=...) for exposed/buried ore veins.`,
        data: { blocked_by_wall: sight.first_collision?.name ?? "wall" },
      };
    }
  }

  const freshBlock = bot.blockAt(targetPosition);
  if (!freshBlock || freshBlock.name !== initialBlock.name) return missing;
  const lastBlockName = freshBlock.name;

  const toolPick = await equipBestToolForBlock(bot, freshBlock, {
    serverRegistries: options.serverRegistries,
  });
  if (!toolPick.ok && options.mode !== "clear") {
    return {
      ok: false,
      summary: toolPick.reason,
      data: toolPick.blockedValuableTool
        ? { blocked_valuable_tool: toolPick.blockedValuableTool }
        : undefined,
    };
  }
  if (isCancelled() || !bot.entity) return missing;
  const liveSafety = analyzeDigSafety(bot, targetPosition, safetyOpts);
  if (!liveSafety.safe) {
    return {
      ok: false,
      summary: liveSafety.reason ?? missing.summary,
      data: liveSafety.hazard ? { hazard: liveSafety.hazard } : undefined,
    };
  }

  const dug = await digBlockWithTimeout(
    bot,
    freshBlock,
    isCancelled,
    options.serverRegistries,
    false,
    options.onSubmitted,
  );
  if (!dug) return missing;
  options.markProgress?.();

  const after = bot.blockAt(targetPosition);
  if (!after || after.name === freshBlock.name) return missing;

  const cropSpec = shouldReplant ? getCropSpec(lastBlockName) : null;
  if (cropSpec && cropSpec.family === "single_replant" && cropSpec.replantItem && !cropSpec.sideAttachedSoil) {
    const seedName = cropSpec.replantItem;
    if (!isCancelled()) await syncInventoryWithServer(bot, 180);
    const seedItem = bot.inventory.items().find((item) => item.name === seedName);
    const soilBlock = bot.blockAt(targetPosition.offset(0, -1, 0));
    const openAir = bot.blockAt(targetPosition);
    if (
      !isCancelled() &&
      seedItem &&
      soilBlock &&
      cropSpec.validSoils.includes(soilBlock.name) &&
      openAir &&
      isAirBlock(openAir.name)
    ) {
      await bot.equip(seedItem, "hand").catch(() => {});
      if (isCancelled()) return missing;
      await bot.placeBlock(soilBlock, new Vec3(0, 1, 0)).catch(() => {});
    }
  }

  // Lightweight loot pickup after non-`clear` single-block mining so drops don't sit scattered.
  if (options.mode !== "clear" && !isCancelled() && bot.entity) {
    let drops = findNearbyDrops(bot, undefined, 5).filter(
      (d) => d.pos.distanceTo(targetPosition.offset(0.5, 0.5, 0.5)) <= 4.5,
    );
    if (drops.length === 0) {
      await delay(160);
      if (!isCancelled() && bot.entity) {
        drops = findNearbyDrops(bot, undefined, 5).filter(
          (d) => d.pos.distanceTo(targetPosition.offset(0.5, 0.5, 0.5)) <= 4.5,
        );
      }
    }
    const needsPickupStep =
      bot.entity &&
      drops.some(
        (d) =>
          Math.hypot(d.pos.x - bot.entity.position.x, d.pos.z - bot.entity.position.z) > 0.75,
      );
    if (needsPickupStep && !isCancelled()) {
      await collectNearbyDrops(bot, targetPosition, {
        maxRadius: 5,
        timeoutMs: 3_000,
        isCancelled,
        markProgress: options.markProgress,
      });
    }
  }

  return {
    ok: true,
    summary: "Removed " + lastBlockName + ". Check inventory for pickup.",
    data: {
      block: lastBlockName,
      mined: 1,
      pos: targetPosition,
      tool: toolPick.itemName ?? "hand",
    },
  };
}
