/**
 * Action Skill (`action/skills/life/farming.ts`) — Complete Java 1.21.4 agriculture, horticulture,
 * soil tilling, bone-meal fertilization, composting, safe campfire beekeeping, and campfire cooking.
 *
 * Covers ALL 4 crop harvest families:
 *   1. `single_replant` (wheat, carrots, potatoes, beetroots, nether_wart, torchflower, pitcher_crop, cocoa)
 *   2. `stalk_preserve_base` (sugar_cane, cactus, bamboo, kelp, twisting_vines, weeping_vines, chorus_flower)
 *   3. `stem_gourd` (melon, pumpkin — strictly protecting attached/unattached gourd stems)
 *   4. `interact_harvest` (sweet_berry_bush, cave_vines / glow_berries — right-click only, never break)
 */

import { writeTerrain } from "../../terrain.js";
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  CROP_SPECS,
  getCropSpec,
  isCropStateMature,
  PLANTABLE_SEED_SPECS,
  PROTECTED_CROP_STEM_BLOCKS,
  TILLABLE_SOIL_BLOCKS,
  type CropSpec,
} from "../../../knowledge/agriculture.js";
import { isAirBlock, isFluidBlock } from "../../../knowledge/blocks.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { extractItemEnchantments } from "../../../observation/decode/items.js";
import { countInventoryItem } from "../../../observation/read/inventory.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { getBlockProperties } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import type { UnreachableBlocks } from "../../reachability.js";
import { digBlockWithTimeout, type BlockActionOutcome } from "../primitives/blocks.js";
import { equipBestToolForBlock } from "../primitives/loadout.js";
import { approachBlockWithinReach, navigateToGoal } from "../primitives/navigation.js";

const { goals } = pathfinderPkg;

const FACING_OFFSETS: Readonly<Record<string, readonly [number, number, number]>> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  west: [-1, 0, 0],
  east: [1, 0, 0],
};

function isSameStalkFamily(a: string, b: string): boolean {
  if (a === b) return true;
  if ((a === "kelp" || a === "kelp_plant") && (b === "kelp" || b === "kelp_plant")) return true;
  if (
    (a === "twisting_vines" || a === "twisting_vines_plant") &&
    (b === "twisting_vines" || b === "twisting_vines_plant")
  ) {
    return true;
  }
  if (
    (a === "weeping_vines" || a === "weeping_vines_plant") &&
    (b === "weeping_vines" || b === "weeping_vines_plant")
  ) {
    return true;
  }
  return false;
}

/** Checks Java 1.21.4 4-block Chebyshev hydration (water or waterlogged block at dy=0..1). */
export function isSoilHydrated(bot: Bot, soilPos: Vec3): boolean {
  for (let dx = -4; dx <= 4; dx++) {
    for (let dz = -4; dz <= 4; dz++) {
      for (let dy = 0; dy <= 1; dy++) {
        const blk = bot.blockAt(soilPos.offset(dx, dy, dz));
        if (!blk) continue;
        if (blk.name === "water") return true;
        const props = getBlockProperties(blk);
        if (props["waterlogged"] === true) return true;
      }
    }
  }
  return false;
}

/** Equips a Fortune tool (0 durability loss on instant-break crops) or preferred axe when helpful. */
async function equipBestCropTool(
  bot: Bot,
  block: NonNullable<ReturnType<Bot["blockAt"]>>,
  spec: CropSpec,
  isCancelled: () => boolean,
  store?: ObservationStore,
): Promise<void> {
  if (isCancelled()) return;
  const registry = getMinecraftRegistry(bot);
  const serverRegistries = store?.getServerItemRegistries();

  if (spec.benefitsFromFortune && spec.family === "single_replant") {
    let bestItem: (typeof bot.inventory.items extends () => (infer T)[] ? T : never) | null = null;
    let bestFortune = 0;
    for (const item of bot.inventory.items()) {
      const enchants = extractItemEnchantments(item, registry, serverRegistries);
      const fortune = enchants.find((e) => e.name === "fortune")?.level ?? 0;
      if (fortune > bestFortune) {
        bestFortune = fortune;
        bestItem = item;
      }
    }
    if (bestItem && bestFortune > 0) {
      await bot.equip(bestItem, "hand").catch(() => {});
      return;
    }
  }
  if (spec.family === "stem_gourd" || spec.preferredTool === "axe") {
    await equipBestToolForBlock(bot, block, isCancelled, { serverRegistries }).catch(() => {});
  }
}

async function selectSafeEmptyHand(bot: Bot): Promise<void> {
  for (let i = 0; i < 9; i++) {
    if (!bot.inventory.slots[36 + i]) {
      bot.setQuickBarSlot(i);
      return;
    }
  }
}

const PLAYER_FOOTPRINT_HALF_WIDTH = 0.35;
const FARM_DROP_HAZARD_BLOCKS = new Set([
  "cactus",
  "sweet_berry_bush",
  "campfire",
  "soul_campfire",
  "lava",
  "fire",
  "soul_fire",
]);

/**
 * Physics-true overlap check between an entity standing on any full-height OR sub-full-height
 * soil block (`farmland` 0.9375, `soul_sand` 0.875, `mud` 0.875, `grass_block`/`dirt` 1.0, etc.)
 * and the target planting cell `(cropPos)`.
 */
export function isEntityOverlappingPlantCell(
  entityPos: Vec3,
  soilPos: Vec3,
  cropPos: Vec3,
): boolean {
  const overlapsX =
    entityPos.x + PLAYER_FOOTPRINT_HALF_WIDTH > cropPos.x &&
    entityPos.x - PLAYER_FOOTPRINT_HALF_WIDTH < cropPos.x + 1;
  const overlapsZ =
    entityPos.z + PLAYER_FOOTPRINT_HALF_WIDTH > cropPos.z &&
    entityPos.z - PLAYER_FOOTPRINT_HALF_WIDTH < cropPos.z + 1;
  const overlapsY = entityPos.y >= soilPos.y + 0.5 && entityPos.y <= cropPos.y + 1.0;
  return overlapsX && overlapsZ && overlapsY;
}

/** Reads the true top collision surface height (`0..1`) of a supporting soil block. */
export function getBlockTopSurfaceY(
  block: { shapes?: number[][] } | null | undefined,
): number {
  const shapes = block?.shapes;
  if (Array.isArray(shapes) && shapes.length > 0) {
    let maxY = 0;
    for (const s of shapes) {
      if (Array.isArray(s) && typeof s[4] === "number" && s[4] > maxY) {
        maxY = s[4];
      }
    }
    if (maxY > 0 && maxY <= 1) return maxY;
  }
  return 1.0;
}

function orderCropPositionsNearestNeighbor<T extends { pos: Vec3 }>(
  start: Vec3,
  items: readonly T[],
): T[] {
  const remaining = [...items];
  const ordered: T[] = [];
  let cursor = start;
  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestScore = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const p = remaining[i]!.pos;
      const score =
        Math.hypot(p.x + 0.5 - cursor.x, p.z + 0.5 - cursor.z) + Math.abs(p.y - cursor.y) * 0.6;
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    // Preserve top-down order within the same (x, z) stalk column (e.g. cactus/chorus_flower).
    const pickedPos = remaining[bestIdx]!.pos;
    for (let i = 0; i < remaining.length; i++) {
      const p = remaining[i]!.pos;
      if (p.x === pickedPos.x && p.z === pickedPos.z && p.y > remaining[bestIdx]!.pos.y) {
        bestIdx = i;
      }
    }
    const chosen = remaining.splice(bestIdx, 1)[0]!;
    ordered.push(chosen);
    cursor = chosen.pos.offset(0.5, 0, 0.5);
  }
  return ordered;
}

async function stepAsideFromPlantCell(
  bot: Bot,
  cropPos: Vec3,
  isCancelled: () => boolean,
): Promise<void> {
  try {
    bot.setControlState?.("jump", false);
  } catch {
    // ignore mock bots without control states
  }
  for (const [ox, oz] of [
    [0, 1],
    [0, -1],
    [1, 0],
    [-1, 0],
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ] as const) {
    if (isCancelled()) return;
    const adj = cropPos.offset(ox, 0, oz);
    const adjFeet = bot.blockAt(adj);
    const adjHead = bot.blockAt(adj.offset(0, 1, 0));
    const adjBelow = bot.blockAt(adj.offset(0, -1, 0));
    if (
      adjFeet &&
      adjFeet.boundingBox !== "block" &&
      !FARM_DROP_HAZARD_BLOCKS.has(adjFeet.name) &&
      (!adjHead || adjHead.boundingBox !== "block") &&
      adjBelow &&
      adjBelow.boundingBox === "block"
    ) {
      await navigateToGoal(bot, new goals.GoalBlock(adj.x, adj.y, adj.z), {
        timeoutMs: 1_800,
        isCancelled,
      });
      return;
    }
  }
}

async function plantSeedAtCell(
  bot: Bot,
  seedName: string,
  soilPos: Vec3,
  cropPos: Vec3,
  validSoils: readonly string[],
  options: {
    sideFace?: Vec3;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
  },
): Promise<boolean> {
  const { isCancelled, sideFace } = options;
  for (let attempt = 0; attempt < 2 && !isCancelled(); attempt++) {
    const soilBlk = bot.blockAt(soilPos);
    const cellNow = bot.blockAt(cropPos);
    if (!soilBlk || !validSoils.includes(soilBlk.name) || !cellNow || !isAirBlock(cellNow.name)) {
      return false;
    }
    if (!sideFace && bot.entity && isEntityOverlappingPlantCell(bot.entity.position, soilPos, cropPos)) {
      await stepAsideFromPlantCell(bot, cropPos, isCancelled);
      if (isCancelled() || !bot.entity) return false;
    }
    const curSeed = bot.inventory.items().find((i) => i.name === seedName);
    if (!curSeed) return false;
    await bot.equip(curSeed, "hand").catch(() => {});
    const faceVec = sideFace ?? new Vec3(0, 1, 0);
    const aimPoint = sideFace
      ? soilPos.offset(0.5 + sideFace.x * 0.5, 0.5 + sideFace.y * 0.5, 0.5 + sideFace.z * 0.5)
      : soilPos.offset(0.5, getBlockTopSurfaceY(soilBlk), 0.5);
    await aimImmediate(bot, aimPoint);
    await waitOnePhysicsTick(bot);
    const crop = Object.values(CROP_SPECS).find((spec) => spec.replantItem === seedName);
    if (bot.heldItem?.name !== seedName) return false;
    await writeTerrain(
      bot,
      {
        pos: cropPos,
        item: seedName,
        expected: crop?.block ?? seedName,
        cancelled: isCancelled,
        beforeWrite: options.onSubmitted,
      },
      () => bot.placeBlock(soilBlk, faceVec).catch(() => {}),
    );
    await delay(130);
    const afterPlant = bot.blockAt(cropPos);
    if (afterPlant && !isAirBlock(afterPlant.name)) {
      return true;
    }
  }
  return false;
}

function hasInventoryRoomForDrops(bot: Bot): boolean {
  const slots = bot.inventory?.slots;
  if (!Array.isArray(slots)) return true;
  for (let i = 9; i < 45; i++) {
    const slot = slots[i];
    if (!slot) return true;
    const maxStack = typeof slot.stackSize === "number" && slot.stackSize > 0 ? slot.stackSize : 64;
    if (slot.count < maxStack) return true;
  }
  return false;
}

async function sweepNearbyCropDrops(
  bot: Bot,
  center: Vec3,
  radius: number,
  isCancelled: () => boolean,
  budgetMs = 12_000,
): Promise<void> {
  const deadline = Date.now() + budgetMs;
  const attempted = new Set<number>();

  while (!isCancelled() && bot.entity && Date.now() < deadline) {
    if (!hasInventoryRoomForDrops(bot)) break;
    const liveDrops = Object.values(bot.entities ?? {})
      .filter(
        (e) =>
          Boolean(e) &&
          e.isValid !== false &&
          e.name === "item" &&
          !attempted.has(e.id) &&
          e.position.distanceTo(center) <= radius,
      )
      .sort(
        (a, b) =>
          a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position),
      );
    if (liveDrops.length === 0) break;

    const drop = liveDrops[0]!;
    attempted.add(drop.id);
    const cell = drop.position.floored();
    const cellBlk = bot.blockAt(cell);
    const aboveBlk = bot.blockAt(cell.offset(0, 1, 0));
    if (
      (cellBlk && FARM_DROP_HAZARD_BLOCKS.has(cellBlk.name)) ||
      (aboveBlk && FARM_DROP_HAZARD_BLOCKS.has(aboveBlk.name))
    ) {
      continue;
    }
    const dist = bot.entity.position.distanceTo(drop.position);
    if (dist <= 0.85) {
      await delay(90);
      continue;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 200) break;
    await navigateToGoal(
      bot,
      new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.45),
      { timeoutMs: Math.min(2_600, remainingMs), isCancelled },
    );
  }
}

/**
 * Harvests mature crops across ALL 4 Java 1.21.4 crop families within `radius` (default 18m),
 * preserving farmland, stalk bottom/top anchors, gourd stems, and berry/cave-vine plants,
 * using Fortune where beneficial, and replanting single-replant & cocoa crops when `replant !== false`.
 */
export async function harvestFarmArea(
  bot: Bot,
  options: {
    target?: string;
    pos?: { x: number; y: number; z: number };
    count?: number;
    replant?: boolean;
    radius?: number;
    store?: ObservationStore;
    unreachable: UnreachableBlocks;
    isCancelled: () => boolean;
    shouldYieldForDialogue?: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled, store, unreachable } = options;
  const registry = getMinecraftRegistry(bot);
  const serverRegistries = store?.getServerItemRegistries();
  const center = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : bot.entity.position.floored();
  const radius = Math.max(4, Math.min(32, options.radius ?? 18));
  const maxHarvests = Math.max(1, Math.min(128, options.count ?? 48));
  const shouldReplant = options.replant !== false;
  const filterTarget = options.target?.trim().toLowerCase() || null;

  const cropBlockNames = new Set<string>();
  for (const name of Object.keys(CROP_SPECS)) {
    if (filterTarget && !name.includes(filterTarget) && filterTarget !== "all" && filterTarget !== "crops") {
      continue;
    }
    cropBlockNames.add(name);
  }
  if (cropBlockNames.size === 0) {
    return {
      ok: false,
      summary: `No recognized crop type matches '${options.target ?? ""}'.`,
    };
  }

  // Direct farm-band 3D scan (`dy in [-4..+6]`) avoids `bot.findBlocks` `count` starvation caused
  // by hundreds of natural jungle bamboo stalks or underground cave_vines below/above the farm!
  const rawPositions: Vec3[] = [];
  for (let dy = -4; dy <= 6; dy++) {
    const y = center.y + dy;
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        if (dx * dx + dz * dz > radius * radius) continue;
        const p = new Vec3(center.x + dx, y, center.z + dz);
        const blk = bot.blockAt(p);
        if (blk && cropBlockNames.has(blk.name)) {
          rawPositions.push(p);
        }
      }
    }
  }

  // Classify actionable cells while strictly enforcing stalk anchor & stem preservation!
  const candidates: Array<{ pos: Vec3; spec: CropSpec; name: string; facing?: string }> = [];
  const seenStalkColumns = new Set<string>();

  for (const pos of rawPositions) {
    if (unreachable.isUnreachable(pos)) continue;
    const blk = bot.blockAt(pos);
    if (!blk || PROTECTED_CROP_STEM_BLOCKS.has(blk.name)) continue;
    const spec = getCropSpec(blk.name);
    if (!spec) continue;
    const props = getBlockProperties(blk);

    if (spec.family === "stalk_preserve_base") {
      if (spec.preserveAnchor === "top") {
        // Weeping vines: NEVER break the top anchor block!
        const above = bot.blockAt(pos.offset(0, 1, 0));
        if (!above || !isSameStalkFamily(above.name, blk.name)) continue;
      } else {
        // Sugar cane / cactus / bamboo / kelp / twisting_vines / chorus_flower:
        // NEVER break the bottom anchor block!
        const below = bot.blockAt(pos.offset(0, -1, 0));
        if (!below || !isSameStalkFamily(below.name, blk.name)) continue;
        // For cactus, break top-down so drops don't hit the bottom cactus and vanish;
        // for sugar_cane/bamboo/kelp/twisting_vines, only target y = base + 1 once per column!
        if (blk.name !== "cactus" && blk.name !== "chorus_flower") {
          const below2 = bot.blockAt(pos.offset(0, -2, 0));
          if (below2 && isSameStalkFamily(below2.name, blk.name)) {
            continue; // Not the 2nd block from base; skip so we break base+1 cleanly once!
          }
          const colKey = `${pos.x},${pos.z},${blk.name}`;
          if (seenStalkColumns.has(colKey)) continue;
          seenStalkColumns.add(colKey);
        }
      }
      candidates.push({ pos, spec, name: blk.name });
      continue;
    }

    if (!isCropStateMature(blk.name, props, registry)) continue;
    // Never uproot decorative `torchflower` planted on non-farmland grass/dirt/pots.
    if (blk.name === "torchflower") {
      const below = bot.blockAt(pos.offset(0, -1, 0));
      if (!below || !spec.validSoils.includes(below.name)) continue;
    }
    candidates.push({
      pos,
      spec,
      name: blk.name,
      facing: typeof props["facing"] === "string" ? props["facing"] : undefined,
    });
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      summary: `No mature ${filterTarget ? `'${filterTarget}' ` : ""}crops found within ${radius}m.`,
    };
  }

  // Greedy nearest-neighbor traversal reduces back-and-forth zigzagging and maximizes passive pickup.
  const orderedCandidates = orderCropPositionsNearestNeighbor(bot.entity.position, candidates);

  const harvestedByCrop: Record<string, number> = {};
  const skippedReasons: string[] = [];
  let harvestedTotal = 0;
  let replantedTotal = 0;
  let yieldedForDialogue = false;
  const approachStop = () => isCancelled() || Boolean(options.shouldYieldForDialogue?.());

  for (const entry of orderedCandidates) {
    if (isCancelled() || !bot.entity || harvestedTotal >= maxHarvests) break;
    if (options.shouldYieldForDialogue?.()) {
      yieldedForDialogue = true;
      break;
    }
    const live = bot.blockAt(entry.pos);
    if (!live || live.name !== entry.name) continue;
    if (PROTECTED_CROP_STEM_BLOCKS.has(live.name)) continue;

    // Re-verify stalk anchor right before cutting so we never destroy a root block.
    if (entry.spec.family === "stalk_preserve_base") {
      const anchorOffset = entry.spec.preserveAnchor === "top" ? 1 : -1;
      const anchor = bot.blockAt(entry.pos.offset(0, anchorOffset, 0));
      if (!anchor || !isSameStalkFamily(anchor.name, live.name)) continue;
    }

    const reached = await approachBlockWithinReach(bot, entry.pos, {
      timeoutMs: 6_500,
      isCancelled: approachStop,
    });
    if (options.shouldYieldForDialogue?.()) {
      yieldedForDialogue = true;
      break;
    }
    if (!reached) {
      if (!isCancelled()) unreachable.mark(entry.pos);
      if (skippedReasons.length < 8) skippedReasons.push(`unreach:${entry.name}@${entry.pos.x},${entry.pos.y},${entry.pos.z}`);
      continue;
    }
    if (isCancelled() || !bot.entity) break;

    const fresh = bot.blockAt(entry.pos);
    if (!fresh || fresh.name !== entry.name) continue;

    // Family 4: right-click harvest (sweet_berry_bush, cave_vines) — NEVER break plant!
    if (entry.spec.family === "interact_harvest") {
      await selectSafeEmptyHand(bot);
      await aimImmediate(bot, entry.pos.offset(0.5, 0.5, 0.5));
      await waitOnePhysicsTick(bot);
      options.onSubmitted?.();
      await bot.activateBlock(fresh).catch(() => {});
      await delay(180);
      harvestedTotal++;
      harvestedByCrop[entry.name] = (harvestedByCrop[entry.name] ?? 0) + 1;
      options.markProgress?.();
      continue;
    }

    // Families 1, 2, 3: dig safely with Fortune / Axe when helpful.
    await equipBestCropTool(bot, fresh, entry.spec, isCancelled, store);
    if (isCancelled()) break;
    if (isCancelled() || !bot.entity) break;
    await aimImmediate(bot, entry.pos.offset(0.5, 0.5, 0.5));
    await waitOnePhysicsTick(bot);
    const dug = await digBlockWithTimeout(
      bot,
      fresh,
      isCancelled,
      serverRegistries,
      false,
      options.onSubmitted,
    );
    if (!dug) {
      if (skippedReasons.length < 8) skippedReasons.push(`dig_fail:${entry.name}@${entry.pos.x},${entry.pos.y},${entry.pos.z}`);
      continue;
    }
    harvestedTotal++;
    harvestedByCrop[entry.name] = (harvestedByCrop[entry.name] ?? 0) + 1;
    options.markProgress?.();

    // Immediate replant for single_replant crops (including cocoa on jungle_log side!).
    if (shouldReplant && entry.spec.replantItem && !isCancelled()) {
      await delay(140);
      let seedItem = bot.inventory.items().find((i) => i.name === entry.spec.replantItem);
      if (!seedItem) {
        // If bag started without carried seeds, step over freshly dropped nearby seeds first.
        await sweepNearbyCropDrops(bot, entry.pos.offset(0.5, 0.5, 0.5), 2.6, isCancelled, 1_400);
        await syncInventoryWithServer(bot, 160);
        seedItem = bot.inventory.items().find((i) => i.name === entry.spec.replantItem);
      }
      if (seedItem && !isCancelled()) {
        if (entry.spec.sideAttachedSoil && entry.facing) {
          const off = FACING_OFFSETS[entry.facing];
          if (off) {
            const logPos = entry.pos.offset(off[0], off[1], off[2]);
            const plantedOk = await plantSeedAtCell(
              bot,
              entry.spec.replantItem,
              logPos,
              entry.pos,
              entry.spec.validSoils,
              { sideFace: new Vec3(-off[0], -off[1], -off[2]), isCancelled },
            );
            if (plantedOk) replantedTotal++;
          }
        } else {
          const soilPos = entry.pos.offset(0, -1, 0);
          const plantedOk = await plantSeedAtCell(
            bot,
            entry.spec.replantItem,
            soilPos,
            entry.pos,
            entry.spec.validSoils,
            { isCancelled },
          );
          if (plantedOk) replantedTotal++;
        }
      }
    }

    // Periodic local sweep every 8 harvests vacuums drops in passing across all 4 crop families.
    if (
      harvestedTotal > 0 &&
      harvestedTotal % 8 === 0 &&
      !isCancelled() &&
      !options.shouldYieldForDialogue?.() &&
      bot.entity
    ) {
      await sweepNearbyCropDrops(bot, bot.entity.position.clone(), 5.5, approachStop, 3_500);
    }
    if (options.shouldYieldForDialogue?.()) {
      yieldedForDialogue = true;
      break;
    }
  }

  if (harvestedTotal > 0 && !isCancelled()) {
    if (!yieldedForDialogue) {
      await sweepNearbyCropDrops(bot, center, radius + 3, approachStop, 12_000);
    }
    await syncInventoryWithServer(bot, 220);
  }

  const candidateByCrop: Record<string, number> = {};
  for (const c of candidates) {
    candidateByCrop[c.name] = (candidateByCrop[c.name] ?? 0) + 1;
  }
  const remainingMature = Math.max(0, candidates.length - harvestedTotal);
  const breakdown = Object.entries(harvestedByCrop)
    .map(([k, v]) => `${k}×${v}`)
    .join(", ");
  if (yieldedForDialogue) {
    const progressText =
      harvestedTotal > 0
        ? `Harvested ${harvestedTotal} mature crop(s) (${breakdown})${replantedTotal > 0 ? ` and replanted ${replantedTotal}` : ""}`
        : "Paused crop harvest before cutting the next cell";
    return {
      ok: true,
      summary: `${progressText}, paused cleanly because new player dialogue arrived${remainingMature > 0 ? ` (${remainingMature} mature remaining nearby)` : ""}.`,
      data: {
        harvested_total: harvestedTotal,
        replanted_total: replantedTotal,
        remaining_mature: remainingMature,
        harvested_by_crop: harvestedByCrop,
        candidates_by_crop: candidateByCrop,
        yielded_for_dialogue: true,
        ...(skippedReasons.length > 0 ? { skipped: skippedReasons } : {}),
      },
    };
  }
  return {
    ok: harvestedTotal > 0,
    summary:
      harvestedTotal > 0
        ? `Harvested ${harvestedTotal} mature crop(s) (${breakdown})${replantedTotal > 0 ? ` and replanted ${replantedTotal}` : ""}${remainingMature > 0 ? ` (${remainingMature} mature remaining nearby)` : ""}.`
        : "Could not harvest any mature crops.",
    data: {
      harvested_total: harvestedTotal,
      replanted_total: replantedTotal,
      remaining_mature: remainingMature,
      harvested_by_crop: harvestedByCrop,
      candidates_by_crop: candidateByCrop,
      ...(skippedReasons.length > 0 ? { skipped: skippedReasons } : {}),
    },
  };
}

/** Plants carried seeds/crops onto matching empty farmland, soul_sand, sand, dirt, or jungle_log faces. */
export async function plantFarmArea(
  bot: Bot,
  options: {
    target?: string;
    pos?: { x: number; y: number; z: number };
    count?: number;
    radius?: number;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled } = options;
  const center = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : bot.entity.position.floored();
  const radius = Math.max(4, Math.min(28, options.radius ?? 16));
  const maxPlant = Math.max(1, Math.min(128, options.count ?? 48));

  const requestedSeed = options.target?.trim() || null;
  const seedKey = requestedSeed
    ? Object.keys(PLANTABLE_SEED_SPECS).find(
        (k) => k === requestedSeed || PLANTABLE_SEED_SPECS[k]!.block === requestedSeed,
      )
    : Object.keys(PLANTABLE_SEED_SPECS).find((k) => countInventoryItem(bot, k) > 0);
  if (!seedKey) {
    return {
      ok: false,
      summary: requestedSeed
        ? `'${requestedSeed}' is not a recognized plantable seed/crop.`
        : "No plantable seeds or crops in inventory.",
    };
  }
  const spec = PLANTABLE_SEED_SPECS[seedKey]!;
  if (countInventoryItem(bot, seedKey) === 0) {
    return { ok: false, summary: `No '${seedKey}' in inventory to plant.` };
  }

  const validSoilSet = new Set(spec.validSoils);
  // Direct 3D farm-band scan (`dy in [-4..+6]`) filters inline for empty planting spots so large
  // farms with hundreds of already-planted soil blocks never starve `count`.
  const openSpots: Array<{ pos: Vec3; soilPos: Vec3; sideFace?: Vec3 }> = [];
  for (let dy = -4; dy <= 6; dy++) {
    const y = center.y + dy;
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        if (dx * dx + dz * dz > radius * radius) continue;
        const soilPos = new Vec3(center.x + dx, y, center.z + dz);
        const soilBlk = bot.blockAt(soilPos);
        if (!soilBlk || !validSoilSet.has(soilBlk.name)) continue;

        if (spec.sideAttached) {
          for (const [, off] of Object.entries(FACING_OFFSETS)) {
            const cropPos = soilPos.offset(off[0], off[1], off[2]);
            const sideAir = bot.blockAt(cropPos);
            if (sideAir && isAirBlock(sideAir.name)) {
              openSpots.push({ pos: cropPos, soilPos, sideFace: new Vec3(off[0], off[1], off[2]) });
            }
          }
          continue;
        }

        const cropPos = soilPos.offset(0, 1, 0);
        const above = bot.blockAt(cropPos);
        if (!above || !isAirBlock(above.name)) continue;
        if (seedKey === "sugar_cane") {
          const hasWaterAdj = Object.values(FACING_OFFSETS).some(([ox, oy, oz]) => {
            const b = bot.blockAt(soilPos.offset(ox, oy, oz));
            return b?.name === "water" || getBlockProperties(b)["waterlogged"] === true;
          });
          if (!hasWaterAdj) continue;
        }
        openSpots.push({ pos: cropPos, soilPos });
      }
    }
  }

  const orderedSpots = orderCropPositionsNearestNeighbor(bot.entity.position, openSpots);

  let planted = 0;
  for (const spot of orderedSpots) {
    if (isCancelled() || !bot.entity || planted >= maxPlant) break;
    if (countInventoryItem(bot, seedKey) === 0) break;

    const reached = await approachBlockWithinReach(bot, spot.soilPos, {
      walkThreshold: 3.4,
      standDistance: 2.2,
      maxReach: 4.4,
      timeoutMs: 5_000,
      isCancelled,
    });
    if (!reached || isCancelled()) continue;

    const ok = await plantSeedAtCell(bot, seedKey, spot.soilPos, spot.pos, spec.validSoils, {
      sideFace: spot.sideFace,
      isCancelled,
      onSubmitted: options.onSubmitted,
    });
    if (ok) {
      planted++;
      options.markProgress?.();
    }
  }

  const remainingEmpty = Math.max(0, orderedSpots.length - planted);
  return {
    ok: planted > 0,
    summary:
      planted > 0
        ? `Planted ${planted} '${seedKey}' onto nearby ${spec.validSoils[0]}${remainingEmpty > 0 ? ` (${remainingEmpty} empty spot(s) remaining)` : ""}.`
        : `No clear ${spec.validSoils.join("/")} spots found within ${radius}m for '${seedKey}'.`,
    data: { seed: seedKey, planted, remaining_empty_spots: remainingEmpty },
  };
}

/** Tills dirt/grass into farmland with a carried hoe, enforcing 4-block water hydration by default. */
export async function tillFarmland(
  bot: Bot,
  options: {
    pos?: { x: number; y: number; z: number };
    count?: number;
    requireHydrated?: boolean;
    radius?: number;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled } = options;
  const hoe = bot.inventory.items().find((i) => i.name.endsWith("_hoe"));
  if (!hoe) return { ok: false, summary: "No hoe in inventory to till farmland." };

  const center = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : bot.entity.position.floored();
  const radius = Math.max(2, Math.min(18, options.radius ?? 8));
  const maxTill = Math.max(1, Math.min(128, options.count ?? 16));
  const requireHydrated = options.requireHydrated !== false;

  let skippedDry = 0;
  const candidateSpots: Array<{ pos: Vec3 }> = [];
  if (options.pos && options.count === 1) {
    candidateSpots.push({ pos: center });
  } else {
    for (let dy = -4; dy <= 6; dy++) {
      const y = center.y + dy;
      for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
          if (dx * dx + dz * dz > radius * radius) continue;
          const spot = new Vec3(center.x + dx, y, center.z + dz);
          const blk = bot.blockAt(spot);
          const above = bot.blockAt(spot.offset(0, 1, 0));
          if (!blk || !TILLABLE_SOIL_BLOCKS.has(blk.name) || !above || !isAirBlock(above.name)) {
            continue;
          }
          if (requireHydrated && !isSoilHydrated(bot, spot)) {
            skippedDry++;
            continue;
          }
          candidateSpots.push({ pos: spot });
        }
      }
    }
  }

  const orderedSpots = orderCropPositionsNearestNeighbor(bot.entity.position, candidateSpots);
  let tilled = 0;

  for (const { pos: spot } of orderedSpots) {
    if (isCancelled() || !bot.entity || tilled >= maxTill) break;
    const abovePos = spot.offset(0, 1, 0);
    const blk = bot.blockAt(spot);
    const above = bot.blockAt(abovePos);
    if (!blk || !TILLABLE_SOIL_BLOCKS.has(blk.name) || !above || !isAirBlock(above.name)) continue;
    if (requireHydrated && !isSoilHydrated(bot, spot)) {
      skippedDry++;
      continue;
    }

    const reached = await approachBlockWithinReach(bot, spot, {
      walkThreshold: 3.4,
      standDistance: 2.2,
      maxReach: 4.4,
      timeoutMs: 5_000,
      isCancelled,
    });
    if (!reached || isCancelled() || !bot.entity) continue;
    if (isEntityOverlappingPlantCell(bot.entity.position, spot, abovePos)) {
      await stepAsideFromPlantCell(bot, abovePos, isCancelled);
      if (isCancelled() || !bot.entity) break;
    }
    const live = bot.blockAt(spot);
    if (!live || !TILLABLE_SOIL_BLOCKS.has(live.name)) continue;
    const curHoe = bot.inventory.items().find((i) => i.name.endsWith("_hoe"));
    if (!curHoe) break;
    await bot.equip(curHoe, "hand").catch(() => {});
    await aimImmediate(bot, spot.offset(0.5, getBlockTopSurfaceY(live), 0.5));
    await waitOnePhysicsTick(bot);
    options.onSubmitted?.();
    await bot.activateBlock(live, new Vec3(0, 1, 0)).catch(() => {});
    await delay(120);
    const after = bot.blockAt(spot);
    if (after?.name === "farmland" || after?.name === "dirt") {
      tilled++;
      options.markProgress?.();
    }
  }

  return {
    ok: tilled > 0,
    summary:
      tilled > 0
        ? `Tilled ${tilled} hydrated farmland block(s)${skippedDry > 0 ? ` (skipped ${skippedDry} dry unhydrated spot(s))` : ""}.`
        : skippedDry > 0
          ? `Refused to till ${skippedDry} dry soil block(s) outside 4-block water hydration range (add water nearby or pass mode='till_dry').`
          : "No suitable soil blocks found nearby to till.",
    data: { tilled, skipped_dry: skippedDry },
  };
}

/** Ensures a clean air check for callers inspecting `isFluidBlock`. */
export function isBlockOpenForPlanting(bot: Bot, pos: Vec3): boolean {
  const b = bot.blockAt(pos);
  return Boolean(b && isAirBlock(b.name) && !isFluidBlock(b.name));
}
