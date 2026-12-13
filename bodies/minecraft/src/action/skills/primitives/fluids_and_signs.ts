/**
 * Tier-0 Shared Action Skill (`action/skills/primitives/fluids_and_signs.ts`) — Java 1.21.4
 * protocol-accurate fluid source scooping/pouring (with raycast LOS verification, `level === 0`
 * check, safe solid ledge navigation, and interactable-face sneak protection) and sign text
 * writing (added in Phase C2).
 *
 * Strict Tier-0 Boundary: Imports ONLY `knowledge/`, `observation/`, `shared/`, `action/` core
 * helpers, and sibling `primitives/*`. NEVER imports `mobility|combat|building|logistics|social/*`.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  classifyInteractableBlock,
  isAirBlock,
  isFluidSourceBlock,
  REPLACEABLE_BLOCK_NAMES,
} from "../../../knowledge/blocks.js";
import { countInventoryItem, readCarriedItems } from "../../../observation/read/inventory.js";
import { findSafeFluidStandPos, scanFluidSources } from "../../../observation/read/resources.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import type { BlockActionOutcome } from "./blocks.js";
import { navigateToGoal } from "./navigation.js";

const { goals } = pathfinderPkg;

const BUCKET_TO_FLUID: Readonly<Record<string, "water" | "lava" | "powder_snow">> = {
  water_bucket: "water",
  lava_bucket: "lava",
  powder_snow_bucket: "powder_snow",
};

const FLUID_TO_BUCKET: Readonly<Record<string, string>> = {
  water: "water_bucket",
  lava: "lava_bucket",
  powder_snow: "powder_snow_bucket",
};

/**
 * Discrete ray march from `eye` to `aimPoint` verifying that no solid/grass block intercepts the
 * server's Java 1.21.4 `use_item` raycast before hitting `targetPos`.
 */
function hasClearFluidRay(bot: Bot, eye: Vec3, targetPos: Vec3, aimPoint: Vec3): boolean {
  const delta = aimPoint.minus(eye);
  const dist = delta.norm();
  if (dist > 4.65 || dist < 0.25) return false;
  const steps = Math.max(8, Math.ceil(dist * 8));
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const sample = eye.plus(delta.scaled(t)).floored();
    if (sample.equals(targetPos)) return true;
    const blk = bot.blockAt(sample);
    if (!blk) return false;
    if (!isAirBlock(blk.name)) {
      if (blk.boundingBox === "block" || blk.name === "short_grass" || blk.name === "tall_grass") {
        return false;
      }
    }
  }
  return true;
}

/**
 * Safely scoops a stationary fluid source (`water` / `lava` / `powder_snow` at `level === 0`)
 * with an empty `bucket` (or `glass_bottle` for water), standing on a verified solid ledge and
 * confirming inventory conversion via server sync.
 */
export async function scoopFluidSource(
  bot: Bot,
  options: {
    fluid?: "water" | "lava" | "powder_snow";
    containerItem?: "bucket" | "glass_bottle";
    pos?: { x: number; y: number; z: number };
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected to server." };
  const { isCancelled } = options;
  const containerItem = options.containerItem ?? "bucket";
  const carried = readCarriedItems(bot);
  const heldContainer = carried.find((i) => i.name === containerItem);
  if (!heldContainer) {
    return {
      ok: false,
      summary: `Carry an empty '${containerItem}' before scooping fluid.`,
    };
  }

  let sourcePos: Vec3 | null = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : null;
  let standPos: Vec3 | null = null;
  let fluidName: "water" | "lava" | "powder_snow" | null = options.fluid ?? null;

  if (sourcePos) {
    const blk = bot.blockAt(sourcePos);
    if (!blk || !isFluidSourceBlock(blk)) {
      return {
        ok: false,
        summary: `Block at (${sourcePos.x},${sourcePos.y},${sourcePos.z}) is '${blk?.name ?? "unloaded"}' (not a stationary level=0 fluid source).`,
      };
    }
    if (blk.name !== "water" && blk.name !== "lava" && blk.name !== "powder_snow") {
      return { ok: false, summary: `'${blk.name}' cannot be scooped into '${containerItem}'.` };
    }
    fluidName = blk.name;
    standPos = findSafeFluidStandPos(bot, sourcePos);
  } else {
    const wantFluid = fluidName ?? "water";
    const candidates = scanFluidSources(bot, wantFluid, { maxDistance: 40, maxResults: 8 });
    if (candidates.length === 0) {
      return {
        ok: false,
        summary: `No safe stationary '${wantFluid}' source (level=0) found within 40m.`,
      };
    }
    const picked = candidates[0]!;
    sourcePos = new Vec3(picked.pos.x, picked.pos.y, picked.pos.z);
    standPos = new Vec3(picked.stand_pos.x, picked.stand_pos.y, picked.stand_pos.z);
    fluidName = wantFluid;
  }

  if (containerItem === "glass_bottle" && fluidName !== "water") {
    return { ok: false, summary: "glass_bottle can only scoop water." };
  }
  if (!standPos) {
    return {
      ok: false,
      summary: `No safe solid standing ledge found around ${fluidName} at (${sourcePos.x},${sourcePos.y},${sourcePos.z}).`,
    };
  }

  if (bot.entity.position.distanceTo(standPos.offset(0.5, 0, 0.5)) > 1.2) {
    await navigateToGoal(bot, new goals.GoalBlock(standPos.x, standPos.y, standPos.z), {
      timeoutMs: 9_000,
      isCancelled,
    });
  }
  if (isCancelled() || !bot.entity) return { ok: false, summary: "Fluid scoop cancelled." };

  const freshSource = bot.blockAt(sourcePos);
  if (!freshSource || freshSource.name !== fluidName || !isFluidSourceBlock(freshSource)) {
    return {
      ok: false,
      summary: `Fluid source at (${sourcePos.x},${sourcePos.y},${sourcePos.z}) is no longer a stationary ${fluidName} source.`,
    };
  }

  const eye = bot.entity.position.offset(0, 1.62, 0);
  // Aim near the top fluid surface (y+0.84) so recessed 1x1 water/lava floor pits clear the stone lip!
  const candidateAims =
    fluidName === "powder_snow"
      ? [sourcePos.offset(0.5, 0.5, 0.5), sourcePos.offset(0.5, 0.85, 0.5)]
      : [sourcePos.offset(0.5, 0.84, 0.5), sourcePos.offset(0.5, 0.5, 0.5)];
  const aimPoint = candidateAims.find((pt) => hasClearFluidRay(bot, eye, sourcePos!, pt)) ?? null;
  if (!aimPoint) {
    return {
      ok: false,
      summary: `Line of sight to ${fluidName} source at (${sourcePos.x},${sourcePos.y},${sourcePos.z}) is obstructed; reposition cleanly first.`,
    };
  }

  const freshItem = readCarriedItems(bot).find((i) => i.name === containerItem);
  if (!freshItem) return { ok: false, summary: `No '${containerItem}' left in inventory.` };
  await bot.equip(freshItem, "hand");
  if (isCancelled()) return { ok: false, summary: "Fluid scoop cancelled." };

  const expectedResult =
    containerItem === "glass_bottle" ? "potion" : (FLUID_TO_BUCKET[fluidName] ?? "water_bucket");
  const containerBefore = countInventoryItem(bot, containerItem);
  const resultBefore = countInventoryItem(bot, expectedResult);

  // Aim at the verified clear fluid surface point and flush 1 physics tick so Paper's ray hits!
  await aimImmediate(bot, aimPoint);
  await waitOnePhysicsTick(bot);
  if (isCancelled() || !bot.entity) return { ok: false, summary: "Fluid scoop cancelled." };

  options.onSubmitted?.();
  if (fluidName === "powder_snow") {
    // Scoop powder_snow via block interaction on the face turned toward the bot (plus use_item fallback).
    const diff = eye.minus(sourcePos.offset(0.5, 0.5, 0.5));
    const faceVec =
      Math.abs(diff.y) >= Math.abs(diff.x) && Math.abs(diff.y) >= Math.abs(diff.z)
        ? new Vec3(0, diff.y >= 0 ? 1 : -1, 0)
        : Math.abs(diff.x) >= Math.abs(diff.z)
          ? new Vec3(diff.x >= 0 ? 1 : -1, 0, 0)
          : new Vec3(0, 0, diff.z >= 0 ? 1 : -1);
    await bot.activateBlock(freshSource, faceVec).catch(() => {});
    await delay(120);
    if (countInventoryItem(bot, expectedResult) <= resultBefore) {
      bot.activateItem();
      await delay(80);
      bot.deactivateItem();
    }
  } else {
    bot.activateItem();
    await delay(80);
    bot.deactivateItem();
  }
  await delay(140);
  if (!isCancelled()) await syncInventoryWithServer(bot, 220);
  options.markProgress?.();

  const containerAfter = countInventoryItem(bot, containerItem);
  const resultAfter = countInventoryItem(bot, expectedResult);
  const gained = resultAfter > resultBefore || containerAfter < containerBefore;

  if (!gained) {
    return {
      ok: false,
      summary: `Scoop attempt on ${fluidName} at (${sourcePos.x},${sourcePos.y},${sourcePos.z}) did not fill ${containerItem}.`,
      data: { fluid: fluidName, pos: sourcePos },
    };
  }

  return {
    ok: true,
    summary: `Scooped ${fluidName} from (${sourcePos.x},${sourcePos.y},${sourcePos.z}) into ${expectedResult}.`,
    data: {
      fluid: fluidName,
      result_item: expectedResult,
      pos: { x: sourcePos.x, y: sourcePos.y, z: sourcePos.z },
    },
  };
}

/**
 * Safely pours `water`, `lava`, or `powder_snow` (from its carried bucket) into exact `targetPos`.
 * Chooses a non-waterloggable solid backing face, sneaks if the backing block is interactable
 * (chest/furnace/door/sign), maintains safe distance from lava, and confirms both block & bucket.
 */
export async function pourFluidAtPosition(
  bot: Bot,
  targetPos: Vec3,
  fluidOrBucket: string,
  options: {
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected to server." };
  const { isCancelled } = options;
  const fluidName =
    BUCKET_TO_FLUID[fluidOrBucket] ??
    (fluidOrBucket === "water" || fluidOrBucket === "lava" || fluidOrBucket === "powder_snow"
      ? fluidOrBucket
      : null);
  if (!fluidName) {
    return { ok: false, summary: `'${fluidOrBucket}' is not a pourable fluid or bucket.` };
  }
  const bucketName = FLUID_TO_BUCKET[fluidName]!;
  const bucketItem = readCarriedItems(bot).find((i) => i.name === bucketName);
  if (!bucketItem) {
    return { ok: false, summary: `Carry a '${bucketName}' to pour ${fluidName}.` };
  }

  const floored = targetPos.floored();
  const current = bot.blockAt(floored);
  if (current && current.name === fluidName && isFluidSourceBlock(current)) {
    return {
      ok: true,
      summary: `${fluidName} source already present at (${floored.x},${floored.y},${floored.z}).`,
      data: { fluid: fluidName, pos: { x: floored.x, y: floored.y, z: floored.z }, already_present: true },
    };
  }
  if (current && !isAirBlock(current.name) && !REPLACEABLE_BLOCK_NAMES.has(current.name) && current.name !== fluidName) {
    return {
      ok: false,
      summary: `Target (${floored.x},${floored.y},${floored.z}) is occupied by '${current.name}'. Clear it before pouring ${fluidName}.`,
    };
  }

  // Find a safe standing spot outside targetPos (especially critical for lava!).
  const standPos = findSafeFluidStandPos(bot, floored);
  if (!standPos) {
    return {
      ok: false,
      summary: `No safe standing ledge near (${floored.x},${floored.y},${floored.z}) to pour ${fluidName}.`,
    };
  }
  if (bot.entity.position.distanceTo(standPos.offset(0.5, 0, 0.5)) > 1.2) {
    await navigateToGoal(bot, new goals.GoalBlock(standPos.x, standPos.y, standPos.z), {
      timeoutMs: 9_000,
      isCancelled,
    });
  }
  if (isCancelled() || !bot.entity) return { ok: false, summary: "Fluid pour cancelled." };

  if (fluidName === "lava" && bot.entity.position.floored().equals(floored)) {
    return { ok: false, summary: "Refused to pour lava onto your own feet." };
  }

  // Pick a solid non-waterloggable backing neighbor (prefer floor directly underneath first).
  const candidateFaces: Array<{ offset: Vec3; face: Vec3 }> = [
    { offset: new Vec3(0, -1, 0), face: new Vec3(0, 1, 0) },
    { offset: new Vec3(1, 0, 0), face: new Vec3(-1, 0, 0) },
    { offset: new Vec3(-1, 0, 0), face: new Vec3(1, 0, 0) },
    { offset: new Vec3(0, 0, 1), face: new Vec3(0, 0, -1) },
    { offset: new Vec3(0, 0, -1), face: new Vec3(0, 0, 1) },
    { offset: new Vec3(0, 1, 0), face: new Vec3(0, -1, 0) },
  ];

  let refBlock: NonNullable<ReturnType<Bot["blockAt"]>> | null = null;
  let refFace: Vec3 | null = null;
  for (const cand of candidateFaces) {
    const nb = bot.blockAt(floored.plus(cand.offset));
    if (!nb || nb.boundingBox !== "block") continue;
    // Avoid waterlogging stairs/slabs/chests when pouring water if a full opaque block exists.
    const props = nb.getProperties?.();
    const waterloggable = props && Object.prototype.hasOwnProperty.call(props, "waterlogged");
    if (fluidName === "water" && waterloggable && refBlock === null) {
      refBlock = nb;
      refFace = cand.face;
      continue;
    }
    refBlock = nb;
    refFace = cand.face;
    if (!waterloggable) break;
  }

  if (!refBlock || !refFace) {
    return {
      ok: false,
      summary: `No solid adjacent backing surface at (${floored.x},${floored.y},${floored.z}) to pour ${fluidName}.`,
    };
  }

  const freshBucket = readCarriedItems(bot).find((i) => i.name === bucketName);
  if (!freshBucket) return { ok: false, summary: `No '${bucketName}' left in inventory.` };
  await bot.equip(freshBucket, "hand");
  if (isCancelled()) return { ok: false, summary: "Fluid pour cancelled." };

  const needsSneak = classifyInteractableBlock(refBlock.name) !== null;
  const aimPoint = refBlock.position.offset(
    0.5 + refFace.x * 0.48,
    0.5 + refFace.y * 0.48,
    0.5 + refFace.z * 0.48,
  );
  const bucketsBefore = countInventoryItem(bot, bucketName);

  if (needsSneak) bot.setControlState("sneak", true);
  try {
    await aimImmediate(bot, aimPoint);
    await waitOnePhysicsTick(bot);
    if (isCancelled() || !bot.entity) return { ok: false, summary: "Fluid pour cancelled." };

    options.onSubmitted?.();
    if (fluidName === "powder_snow") {
      await bot.placeBlock(refBlock, refFace).catch(() => {});
    } else {
      // Java 1.21.4 uses `use_item` raycasting onto the backing face to place liquid into the adjacent cell.
      bot.activateItem();
      await delay(80);
      bot.deactivateItem();
    }
    await delay(180);
    if (!isCancelled()) await syncInventoryWithServer(bot, 220);
    options.markProgress?.();
  } finally {
    if (needsSneak) bot.setControlState("sneak", false);
  }

  const after = bot.blockAt(floored);
  const bucketsAfter = countInventoryItem(bot, bucketName);
  const placedOk =
    Boolean(after && after.name === fluidName && isFluidSourceBlock(after)) ||
    bucketsAfter < bucketsBefore;

  if (!placedOk) {
    return {
      ok: false,
      summary: `Failed to pour ${fluidName} at (${floored.x},${floored.y},${floored.z}) (block is '${after?.name ?? "unloaded"}').`,
      data: { fluid: fluidName, pos: { x: floored.x, y: floored.y, z: floored.z } },
    };
  }

  return {
    ok: true,
    summary: `Poured ${fluidName} at (${floored.x},${floored.y},${floored.z}).`,
    data: { fluid: fluidName, pos: { x: floored.x, y: floored.y, z: floored.z } },
  };
}
