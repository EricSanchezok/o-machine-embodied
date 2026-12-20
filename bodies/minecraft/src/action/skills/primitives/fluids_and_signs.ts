/**
 * Tier-0 Shared Action Skill (`action/skills/primitives/fluids_and_signs.ts`) — Java 1.21.4
 * protocol-accurate fluid source scooping/pouring (with raycast LOS verification, `level === 0`
 * check, safe solid ledge navigation, and interactable-face sneak protection) and sign text
 * writing (added in Phase C2).
 *
 * Strict Tier-0 Boundary: Imports ONLY `knowledge/`, `observation/`, `shared/`, `action/` core
 * helpers, and sibling `primitives/*`. NEVER imports `mobility|combat|building|logistics|social/*`.
 */

import { writeTerrain } from "../../terrain.js";
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  classifyInteractableBlock,
  isAirBlock,
  isFluidSourceBlock,
  isSignBlock,
  REPLACEABLE_BLOCK_NAMES,
} from "../../../knowledge/blocks.js";
import {
  readBlockSignText,
  sanitizeSignLines,
  signLinesMatch,
} from "../../../observation/decode/signs.js";
import { countInventoryItem, readCarriedItems } from "../../../observation/read/inventory.js";
import { findSafeFluidStandPos, scanFluidSources } from "../../../observation/read/resources.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import type { BlockActionOutcome } from "./blocks.js";
import { approachBlockWithinReach, navigateToGoal } from "./navigation.js";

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

  const scoop = async () => {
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
    } else {
      bot.activateItem();
      await delay(80);
      bot.deactivateItem();
    }
    await delay(140);
  };
  if (containerItem === "glass_bottle") {
    options.onSubmitted?.();
    await scoop();
  } else {
    await writeTerrain(
      bot,
      {
        pos: sourcePos,
        expected: "air",
        cancelled: isCancelled,
        beforeWrite: options.onSubmitted,
      },
      scoop,
    );
  }
  if (!isCancelled()) await syncInventoryWithServer(bot, 220);
  options.markProgress?.();

  const containerAfter = countInventoryItem(bot, containerItem);
  const resultAfter = countInventoryItem(bot, expectedResult);
  const gained = resultAfter > resultBefore && containerAfter < containerBefore;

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
 * Discrete ray march verifying that a ray from `eye` to `aimPoint` (on `refBlockPos`'s inner
 * face bordering `targetPos`) reaches `refBlockPos` or `targetPos` without being intercepted by
 * any intervening solid wall block.
 */
function hasClearPourRay(
  bot: Bot,
  eye: Vec3,
  targetPos: Vec3,
  refBlockPos: Vec3,
  aimPoint: Vec3,
): boolean {
  const delta = aimPoint.minus(eye);
  const dist = delta.norm();
  if (dist > 4.65 || dist < 0.25) return false;
  const steps = Math.max(10, Math.ceil(dist * 10));
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const sample = eye.plus(delta.scaled(t)).floored();
    if (sample.equals(refBlockPos)) return true;
    if (sample.equals(targetPos)) continue;
    const blk = bot.blockAt(sample);
    if (!blk) return false;
    if (!isAirBlock(blk.name) && blk.boundingBox === "block") {
      return false;
    }
  }
  return true;
}

/**
 * Safely pours `water`, `lava`, or `powder_snow` (from its carried bucket) into exact `targetPos`.
 * Finds a verified `(standPos, refBlock, refFace)` tuple with clear line-of-sight into `targetPos`
 * (including standing on a walled basin rim so basin walls never intercept the `use_item` raycast),
 * prefers non-waterloggable solid faces, sneaks on interactable backing blocks, and confirms both
 * block & bucket state.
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
      data: {
        fluid: fluidName,
        pos: { x: floored.x, y: floored.y, z: floored.z },
        already_present: true,
      },
    };
  }
  if (
    current &&
    !isAirBlock(current.name) &&
    !REPLACEABLE_BLOCK_NAMES.has(current.name) &&
    current.name !== fluidName
  ) {
    return {
      ok: false,
      summary: `Target (${floored.x},${floored.y},${floored.z}) is occupied by '${current.name}'. Clear it before pouring ${fluidName}.`,
    };
  }

  const candidateFaces: Array<{ offset: Vec3; face: Vec3 }> = [
    { offset: new Vec3(0, -1, 0), face: new Vec3(0, 1, 0) },
    { offset: new Vec3(1, 0, 0), face: new Vec3(-1, 0, 0) },
    { offset: new Vec3(-1, 0, 0), face: new Vec3(1, 0, 0) },
    { offset: new Vec3(0, 0, 1), face: new Vec3(0, 0, -1) },
    { offset: new Vec3(0, 0, -1), face: new Vec3(0, 0, 1) },
    { offset: new Vec3(0, 1, 0), face: new Vec3(0, -1, 0) },
  ];

  const selectVisibleBackingFromEye = (eye: Vec3) => {
    let fallbackWaterlog: {
      refBlock: NonNullable<ReturnType<Bot["blockAt"]>>;
      refFace: Vec3;
      aimPoint: Vec3;
    } | null = null;
    for (const cand of candidateFaces) {
      const nb = bot.blockAt(floored.plus(cand.offset));
      if (!nb || nb.boundingBox !== "block") continue;
      // For side inner walls, test upper inner lip (y+0.85) as well as center (y+0.5) so rays clear a 1-block rim.
      const candidateAims =
        cand.face.y === 0
          ? [
              nb.position.offset(0.5 + cand.face.x * 0.49, 0.85, 0.5 + cand.face.z * 0.49),
              nb.position.offset(0.5 + cand.face.x * 0.49, 0.5, 0.5 + cand.face.z * 0.49),
            ]
          : [
              nb.position.offset(
                0.5 + cand.face.x * 0.49,
                0.5 + cand.face.y * 0.49,
                0.5 + cand.face.z * 0.49,
              ),
            ];
      const aimPoint = candidateAims.find((pt) => hasClearPourRay(bot, eye, floored, nb.position, pt));
      if (!aimPoint) continue;
      const props = nb.getProperties?.();
      const waterloggable = Boolean(
        props && Object.prototype.hasOwnProperty.call(props, "waterlogged"),
      );
      if (fluidName === "water" && waterloggable) {
        fallbackWaterlog ??= { refBlock: nb, refFace: cand.face, aimPoint };
        continue;
      }
      return { refBlock: nb, refFace: cand.face, aimPoint };
    }
    return fallbackWaterlog;
  };

  // Search safe solid standing ledges around `floored` (including basin rim dy=+1) that have a
  // verified unobstructed ray onto an inner backing face of `floored`.
  const origin = bot.entity.position;
  let bestPlan: {
    standPos: Vec3;
    refBlock: NonNullable<ReturnType<Bot["blockAt"]>>;
    refFace: Vec3;
    aimPoint: Vec3;
    score: number;
  } | null = null;

  for (let dx = -3; dx <= 3; dx++) {
    for (let dz = -3; dz <= 3; dz++) {
      const horiz = Math.hypot(dx, dz);
      if (horiz < 0.9 || horiz > 3.6) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const sp = floored.offset(dx, dy, dz);
        if (sp.equals(floored)) continue;
        const feet = bot.blockAt(sp);
        const head = bot.blockAt(sp.offset(0, 1, 0));
        const below = bot.blockAt(sp.offset(0, -1, 0));
        if (!feet || !head || !below) continue;
        if (feet.boundingBox !== "empty" || head.boundingBox !== "empty") continue;
        if (below.boundingBox !== "block") continue;
        if (feet.name === "lava" || feet.name === "water" || below.name === "lava") continue;
        const eye = sp.offset(0.5, 1.62, 0.5);
        const backing = selectVisibleBackingFromEye(eye);
        if (!backing) continue;
        // Strongly prefer ledges within 1-block jump height of current feet so pathfinder reaches them without scaffold.
        const verticalPenalty = sp.y > origin.y + 1.1 ? 8 : 0;
        const score =
          verticalPenalty +
          sp.distanceTo(origin) * 0.3 +
          Math.abs(horiz - 1.6) +
          (backing.refFace.y === 1 ? -0.8 : 0);
        if (!bestPlan || score < bestPlan.score) {
          bestPlan = { standPos: sp, ...backing, score };
        }
      }
    }
  }

  const standPos = bestPlan?.standPos ?? findSafeFluidStandPos(bot, floored);
  if (!standPos) {
    return {
      ok: false,
      summary: `No safe standing ledge with clear line-of-sight near (${floored.x},${floored.y},${floored.z}) to pour ${fluidName}.`,
    };
  }
  if (bot.entity.position.distanceTo(standPos.offset(0.5, 0, 0.5)) > 1.05) {
    await navigateToGoal(bot, new goals.GoalBlock(standPos.x, standPos.y, standPos.z), {
      timeoutMs: 9_000,
      isCancelled,
    });
  }
  if (isCancelled() || !bot.entity) return { ok: false, summary: "Fluid pour cancelled." };

  if (fluidName === "lava" && bot.entity.position.floored().equals(floored)) {
    return { ok: false, summary: "Refused to pour lava onto your own feet." };
  }

  // Re-verify visible backing face from actual live eye coordinates!
  const liveEye = bot.entity.position.offset(0, 1.62, 0);
  const liveBacking = selectVisibleBackingFromEye(liveEye);
  if (!liveBacking) {
    return {
      ok: false,
      summary: `No unobstructed solid backing surface visible from (${bot.entity.position.x.toFixed(1)},${bot.entity.position.y.toFixed(1)},${bot.entity.position.z.toFixed(1)}) to pour ${fluidName} into (${floored.x},${floored.y},${floored.z}).`,
    };
  }
  const { refBlock, refFace, aimPoint } = liveBacking;

  const freshBucket = readCarriedItems(bot).find((i) => i.name === bucketName);
  if (!freshBucket) return { ok: false, summary: `No '${bucketName}' left in inventory.` };
  await bot.equip(freshBucket, "hand");
  if (isCancelled()) return { ok: false, summary: "Fluid pour cancelled." };

  const needsSneak = classifyInteractableBlock(refBlock.name) !== null;
  const bucketsBefore = countInventoryItem(bot, bucketName);

  if (needsSneak) bot.setControlState("sneak", true);
  try {
    await aimImmediate(bot, aimPoint);
    await waitOnePhysicsTick(bot);
    if (isCancelled() || !bot.entity) return { ok: false, summary: "Fluid pour cancelled." };

    await writeTerrain(
      bot,
      {
        pos: floored,
        item: bucketName,
        expected: fluidName,
        cancelled: isCancelled,
        beforeWrite: options.onSubmitted,
      },
      async () => {
        if (fluidName === "powder_snow") {
          await bot.placeBlock(refBlock, refFace).catch(() => {});
        } else {
          // Java 1.21.4 uses `use_item` raycasting onto the verified visible backing face.
          bot.activateItem();
          await delay(80);
          bot.deactivateItem();
        }
        await delay(180);
      },
    );
    if (!isCancelled()) await syncInventoryWithServer(bot, 220);
    options.markProgress?.();
  } finally {
    if (needsSneak && !isCancelled()) bot.setControlState("sneak", false);
  }

  const after = bot.blockAt(floored);
  const bucketsAfter = countInventoryItem(bot, bucketName);
  const placedOk = Boolean(after && after.name === fluidName && isFluidSourceBlock(after));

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

export interface SignOpenWaiter {
  /** Resolves `true` as soon as Paper sends `open_sign_entity` for `pos`, or `false` on timeout. */
  wait: (timeoutMs?: number) => Promise<boolean>;
  dispose: () => void;
}

/**
 * Arms a lightweight listener on `open_sign_entity` for `pos` BEFORE placing or clicking a sign
 * so the server's immediate sign-editor packet is never missed across async boundaries.
 */
export function createSignOpenWaiter(bot: Bot, pos: Vec3): SignOpenWaiter {
  const target = pos.floored();
  const client = bot._client;
  let opened = false;
  let disposed = false;
  const resolvers: Array<(ok: boolean) => void> = [];

  const onOpenSign = (packet: { location?: { x?: number; y?: number; z?: number } }) => {
    const loc = packet?.location;
    if (!loc) return;
    if (loc.x === target.x && loc.y === target.y && loc.z === target.z) {
      opened = true;
      dispose();
      for (const resolve of resolvers.splice(0)) resolve(true);
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    client?.off?.("open_sign_entity", onOpenSign);
  };

  client?.on?.("open_sign_entity", onOpenSign);

  return {
    wait: (timeoutMs = 600) => {
      if (opened) return Promise.resolve(true);
      if (disposed) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          dispose();
          const idx = resolvers.indexOf(onResolved);
          if (idx >= 0) resolvers.splice(idx, 1);
          resolve(opened);
        }, timeoutMs);
        const onResolved = (ok: boolean) => {
          clearTimeout(timer);
          resolve(ok);
        };
        resolvers.push(onResolved);
      });
    },
    dispose,
  };
}

function isSignEditInterferingItem(itemName: string): boolean {
  return (
    itemName.endsWith("_dye") ||
    itemName === "honeycomb" ||
    itemName === "ink_sac" ||
    itemName === "glow_ink_sac" ||
    isSignBlock(itemName)
  );
}

/**
 * Writes up to 4 sanitized lines (<= 45 chars each) onto a Java 1.21.4 sign block using
 * `open_sign_entity` synchronization + `update_sign` packet + `tile_entity_data` verification.
 */
export async function writeSignText(
  bot: Bot,
  pos: Vec3,
  lines: readonly string[],
  options: {
    back?: boolean;
    openFirst?: boolean;
    signOpenWaiter?: SignOpenWaiter;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected to server." };
  const { isCancelled } = options;
  const target = pos.floored();
  const signBlock = bot.blockAt(target);
  if (!signBlock || !isSignBlock(signBlock.name)) {
    options.signOpenWaiter?.dispose();
    return {
      ok: false,
      summary: `Block at (${target.x},${target.y},${target.z}) is '${signBlock?.name ?? "unloaded"}', not a sign.`,
    };
  }

  const currentDecoded = readBlockSignText(signBlock);
  if (currentDecoded.isWaxed) {
    options.signOpenWaiter?.dispose();
    return {
      ok: false,
      summary: `Sign at (${target.x},${target.y},${target.z}) is waxed and cannot be edited.`,
    };
  }

  const sanitized = sanitizeSignLines(lines);
  const currentSide = options.back ? currentDecoded.back : currentDecoded.front;
  if (signLinesMatch(currentSide, sanitized)) {
    options.signOpenWaiter?.dispose();
    return {
      ok: true,
      summary: `Sign at (${target.x},${target.y},${target.z}) already displays the requested text.`,
      data: {
        pos: { x: target.x, y: target.y, z: target.z },
        lines: sanitized,
        already_matching: true,
      },
    };
  }

  let localWaiter = options.signOpenWaiter;
  try {
    if (options.openFirst) {
      const reached = await approachBlockWithinReach(bot, target, {
        timeoutMs: 7_000,
        isCancelled,
      });
      if (!reached || isCancelled() || !bot.entity) {
        return {
          ok: false,
          summary: `Could not reach sign at (${target.x},${target.y},${target.z}) to edit it.`,
        };
      }
      // Avoid applying dye/wax/ink or placing another sign when right-clicking to open the editor.
      if (bot.heldItem && isSignEditInterferingItem(bot.heldItem.name)) {
        const neutralSlot = bot.inventory.slots
          .slice(36, 45)
          .findIndex((it) => !it || !isSignEditInterferingItem(it.name));
        if (neutralSlot >= 0) {
          bot.setQuickBarSlot(neutralSlot);
        } else {
          await bot.unequip("hand").catch(() => {});
        }
      }
      bot.setControlState("sneak", false);
      localWaiter ??= createSignOpenWaiter(bot, target);
      await aimImmediate(bot, target.offset(0.5, 0.5, 0.5));
      await waitOnePhysicsTick(bot);
      const freshBlock = bot.blockAt(target);
      if (!freshBlock || !isSignBlock(freshBlock.name)) {
        return { ok: false, summary: `Sign at (${target.x},${target.y},${target.z}) disappeared.` };
      }
      await bot.activateBlock(freshBlock).catch(() => {});
      await localWaiter.wait(650);
    } else if (localWaiter) {
      await localWaiter.wait(600);
    } else {
      await delay(120);
    }
  } finally {
    localWaiter?.dispose();
  }

  if (isCancelled() || !bot.entity) return { ok: false, summary: "Sign edit cancelled." };

  const client = bot._client;
  if (!client?.write) {
    return { ok: false, summary: "Underlying protocol client unavailable to send update_sign." };
  }

  // Listen for the server's authoritative `tile_entity_data` echo so we confirm persistence.
  let confirmed = false;
  const confirmPromise = new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.off?.("tile_entity_data", onTileEntity);
      resolve(ok);
    };
    const onTileEntity = (packet: { location?: { x?: number; y?: number; z?: number } }) => {
      const loc = packet?.location;
      if (loc && loc.x === target.x && loc.y === target.y && loc.z === target.z) {
        // Yield 1 microtask so Mineflayer's own `tile_entity_data` handler updates `column`.
        setImmediate(() => {
          const updated = bot.blockAt(target);
          const decoded = readBlockSignText(updated);
          const sideLines = options.back ? decoded.back : decoded.front;
          if (signLinesMatch(sideLines, sanitized)) {
            confirmed = true;
            finish(true);
          }
        });
      }
    };
    const timer = setTimeout(() => {
      const updated = bot.blockAt(target);
      const decoded = readBlockSignText(updated);
      const sideLines = options.back ? decoded.back : decoded.front;
      confirmed = signLinesMatch(sideLines, sanitized);
      finish(confirmed);
    }, 800);
    client.on?.("tile_entity_data", onTileEntity);
  });

  options.onSubmitted?.();
  client.write("update_sign", {
    location: { x: target.x, y: target.y, z: target.z },
    isFrontText: !options.back,
    text1: sanitized[0],
    text2: sanitized[1],
    text3: sanitized[2],
    text4: sanitized[3],
  });

  await confirmPromise;
  options.markProgress?.();

  const finalDecoded = readBlockSignText(bot.blockAt(target));
  const finalLines = options.back ? finalDecoded.back : finalDecoded.front;
  const matched = confirmed || signLinesMatch(finalLines, sanitized);

  if (!matched) {
    return {
      ok: false,
      summary: `Sent sign text for (${target.x},${target.y},${target.z}) but server did not confirm update (observed: ${JSON.stringify(finalLines)}).`,
      data: {
        pos: { x: target.x, y: target.y, z: target.z },
        expected: sanitized,
        observed: finalLines,
      },
    };
  }

  return {
    ok: true,
    summary: `Wrote sign at (${target.x},${target.y},${target.z}): ${finalLines.filter(Boolean).join(" / ") || "(blank)"}.`,
    data: {
      pos: { x: target.x, y: target.y, z: target.z },
      lines: finalLines,
    },
  };
}
