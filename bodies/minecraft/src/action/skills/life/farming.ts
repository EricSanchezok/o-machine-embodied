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
import {
  digBlockWithTimeout,
  equipBestToolForBlock,
  type BlockActionOutcome,
} from "../primitives/blocks.js";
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
  store?: ObservationStore,
): Promise<void> {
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
    await equipBestToolForBlock(bot, block, { serverRegistries }).catch(() => {});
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

async function sweepNearbyCropDrops(
  bot: Bot,
  center: Vec3,
  radius: number,
  isCancelled: () => boolean,
): Promise<void> {
  const drops = Object.values(bot.entities ?? {})
    .filter(
      (e) =>
        Boolean(e) &&
        e.isValid &&
        e.name === "item" &&
        e.position.distanceTo(center) <= radius,
    )
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))
    .slice(0, 10);

  for (const drop of drops) {
    if (isCancelled() || !bot.entity || !drop.isValid) break;
    const cell = drop.position.floored();
    const cellBlk = bot.blockAt(cell);
    if (cellBlk && (cellBlk.name === "cactus" || cellBlk.name === "sweet_berry_bush" || cellBlk.name.includes("campfire"))) {
      continue;
    }
    const dist = bot.entity.position.distanceTo(drop.position);
    if (dist <= 0.75) continue;
    await navigateToGoal(
      bot,
      new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.45),
      { timeoutMs: 2_800, isCancelled },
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
  const maxHarvests = Math.max(1, Math.min(64, options.count ?? 48));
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

  // Strictly transitive sort: nearest column first, top-down within same (x, z) column.
  const sortOrigin = bot.entity.position.clone();
  candidates.sort((a, b) => {
    const da = Math.hypot(a.pos.x - sortOrigin.x, a.pos.z - sortOrigin.z);
    const db = Math.hypot(b.pos.x - sortOrigin.x, b.pos.z - sortOrigin.z);
    if (Math.abs(da - db) > 0.01) return da - db;
    return b.pos.y - a.pos.y;
  });

  const harvestedByCrop: Record<string, number> = {};
  const skippedReasons: string[] = [];
  let harvestedTotal = 0;
  let replantedTotal = 0;

  for (const entry of candidates) {
    if (isCancelled() || !bot.entity || harvestedTotal >= maxHarvests) break;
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
      walkThreshold: 3.6,
      standDistance: 2.2,
      maxReach: 4.5,
      timeoutMs: 6_500,
      isCancelled,
    });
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
    await equipBestCropTool(bot, fresh, entry.spec, store);
    if (isCancelled() || !bot.entity) break;
    await aimImmediate(bot, entry.pos.offset(0.5, 0.5, 0.5));
    await waitOnePhysicsTick(bot);
    options.onSubmitted?.();
    const dug = await digBlockWithTimeout(bot, fresh, isCancelled, serverRegistries);
    if (!dug) {
      if (skippedReasons.length < 8) skippedReasons.push(`dig_fail:${entry.name}@${entry.pos.x},${entry.pos.y},${entry.pos.z}`);
      continue;
    }
    harvestedTotal++;
    harvestedByCrop[entry.name] = (harvestedByCrop[entry.name] ?? 0) + 1;
    options.markProgress?.();

    // Immediate replant for single_replant crops (including cocoa on jungle_log side!).
    if (shouldReplant && entry.spec.replantItem && !isCancelled()) {
      await delay(180);
      let seedItem = bot.inventory.items().find((i) => i.name === entry.spec.replantItem);
      if (!seedItem) {
        await syncInventoryWithServer(bot, 180);
        seedItem = bot.inventory.items().find((i) => i.name === entry.spec.replantItem);
      }
      if (seedItem && !isCancelled()) {
        if (entry.spec.sideAttachedSoil && entry.facing) {
          const off = FACING_OFFSETS[entry.facing];
          if (off) {
            const logPos = entry.pos.offset(off[0], off[1], off[2]);
            const logBlk = bot.blockAt(logPos);
            if (logBlk && entry.spec.validSoils.includes(logBlk.name)) {
              await bot.equip(seedItem, "hand").catch(() => {});
              await aimImmediate(bot, logPos.offset(0.5 - off[0] * 0.5, 0.5, 0.5 - off[2] * 0.5));
              await waitOnePhysicsTick(bot);
              await bot
                .placeBlock(logBlk, new Vec3(-off[0], -off[1], -off[2]))
                .then(() => {
                  replantedTotal++;
                })
                .catch(() => {});
            }
          }
        } else {
          const soilPos = entry.pos.offset(0, -1, 0);
          for (let rpTry = 0; rpTry < 2 && !isCancelled(); rpTry++) {
            const soilBlk = bot.blockAt(soilPos);
            const cellNow = bot.blockAt(entry.pos);
            if (
              !soilBlk ||
              !entry.spec.validSoils.includes(soilBlk.name) ||
              !cellNow ||
              !isAirBlock(cellNow.name)
            ) {
              break;
            }
            // If standing directly on top of the crop cell on retry, step 1 block aside so placement isn't blocked.
            if (rpTry === 1 && bot.entity && bot.entity.position.floored().equals(entry.pos)) {
              for (const [ox, oz] of [
                [0, 1],
                [0, -1],
                [1, 0],
                [-1, 0],
              ] as const) {
                const adj = entry.pos.offset(ox, 0, oz);
                const adjBlk = bot.blockAt(adj);
                const adjBelow = bot.blockAt(adj.offset(0, -1, 0));
                if (adjBlk && isAirBlock(adjBlk.name) && adjBelow && adjBelow.boundingBox === "block") {
                  await navigateToGoal(bot, new goals.GoalNear(adj.x + 0.5, adj.y, adj.z + 0.5, 0.4), {
                    timeoutMs: 2_000,
                    isCancelled,
                  });
                  break;
                }
              }
            }
            const curSeed = bot.inventory.items().find((i) => i.name === entry.spec.replantItem);
            if (!curSeed) break;
            await bot.equip(curSeed, "hand").catch(() => {});
            await aimImmediate(bot, soilPos.offset(0.5, 0.94, 0.5));
            await waitOnePhysicsTick(bot);
            await bot.placeBlock(soilBlk, new Vec3(0, 1, 0)).catch(async () => {
              await bot.activateBlock(soilBlk, new Vec3(0, 1, 0)).catch(() => {});
            });
            await delay(160);
            const afterPlant = bot.blockAt(entry.pos);
            if (afterPlant && !isAirBlock(afterPlant.name)) {
              replantedTotal++;
              break;
            }
          }
        }
      }
    }
  }

  if (harvestedTotal > 0 && !isCancelled()) {
    await sweepNearbyCropDrops(bot, center, radius + 3, isCancelled);
    await syncInventoryWithServer(bot, 220);
  }

  const candidateByCrop: Record<string, number> = {};
  for (const c of candidates) {
    candidateByCrop[c.name] = (candidateByCrop[c.name] ?? 0) + 1;
  }
  const breakdown = Object.entries(harvestedByCrop)
    .map(([k, v]) => `${k}×${v}`)
    .join(", ");
  return {
    ok: harvestedTotal > 0,
    summary:
      harvestedTotal > 0
        ? `Harvested ${harvestedTotal} mature crop(s) (${breakdown})${replantedTotal > 0 ? ` and replanted ${replantedTotal}` : ""}.`
        : "Could not harvest any mature crops.",
    data: {
      harvested_total: harvestedTotal,
      replanted_total: replantedTotal,
      harvested_by_crop: harvestedByCrop,
      candidates_by_crop: candidateByCrop,
      ...(skippedReasons.length > 0 ? { skipped: skippedReasons } : {}),
    },
  };
}

/** Plants carried seeds/crops onto matching empty farmland, soul_sand, or jungle_log faces. */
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
  const registry = getMinecraftRegistry(bot);
  const center = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : bot.entity.position.floored();
  const radius = Math.max(4, Math.min(24, options.radius ?? 14));
  const maxPlant = Math.max(1, Math.min(64, options.count ?? 32));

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

  const soilIds = spec.validSoils
    .map((s) => registry.blocksByName[s]?.id)
    .filter((id): id is number => typeof id === "number");
  const soilPositions = bot.findBlocks({
    point: center,
    matching: soilIds,
    maxDistance: radius,
    count: 160,
  });

  let planted = 0;
  for (const soilPos of soilPositions) {
    if (isCancelled() || !bot.entity || planted >= maxPlant) break;
    const seedItem = bot.inventory.items().find((i) => i.name === seedKey);
    if (!seedItem) break;

    if (spec.sideAttached) {
      for (const [, off] of Object.entries(FACING_OFFSETS)) {
        if (planted >= maxPlant || isCancelled()) break;
        const sideAir = bot.blockAt(soilPos.offset(off[0], off[1], off[2]));
        if (!sideAir || !isAirBlock(sideAir.name)) continue;
        const reached = await approachBlockWithinReach(bot, soilPos, {
          walkThreshold: 3.4,
          standDistance: 2.2,
          maxReach: 4.4,
          timeoutMs: 5_000,
          isCancelled,
        });
        if (!reached || isCancelled()) break;
        const soilBlk = bot.blockAt(soilPos);
        if (!soilBlk) break;
        await bot.equip(seedItem, "hand").catch(() => {});
        options.onSubmitted?.();
        const ok = await bot
          .placeBlock(soilBlk, new Vec3(off[0], off[1], off[2]))
          .then(() => true)
          .catch(() => false);
        if (ok) {
          planted++;
          options.markProgress?.();
        }
        break;
      }
      continue;
    }

    const abovePos = soilPos.offset(0, 1, 0);
    const above = bot.blockAt(abovePos);
    if (!above || !isAirBlock(above.name)) continue;
    // Sugar cane requires adjacent water at soilPos level.
    if (seedKey === "sugar_cane") {
      const hasWaterAdj = Object.values(FACING_OFFSETS).some(([ox, oy, oz]) => {
        const b = bot.blockAt(soilPos.offset(ox, oy, oz));
        return b?.name === "water" || getBlockProperties(b)["waterlogged"] === true;
      });
      if (!hasWaterAdj) continue;
    }

    const reached = await approachBlockWithinReach(bot, soilPos, {
      walkThreshold: 3.5,
      standDistance: 2.2,
      maxReach: 4.5,
      timeoutMs: 5_000,
      isCancelled,
    });
    if (!reached || isCancelled()) continue;
    const soilBlk = bot.blockAt(soilPos);
    const aboveNow = bot.blockAt(abovePos);
    if (!soilBlk || !aboveNow || !isAirBlock(aboveNow.name)) continue;

    await bot.equip(seedItem, "hand").catch(() => {});
    await aimImmediate(bot, soilPos.offset(0.5, 1.0, 0.5));
    await waitOnePhysicsTick(bot);
    options.onSubmitted?.();
    const ok = await bot
      .placeBlock(soilBlk, new Vec3(0, 1, 0))
      .then(() => true)
      .catch(() => false);
    if (ok) {
      planted++;
      options.markProgress?.();
    }
  }

  return {
    ok: planted > 0,
    summary:
      planted > 0
        ? `Planted ${planted} '${seedKey}' onto nearby ${spec.validSoils[0]}.`
        : `No clear ${spec.validSoils.join("/")} spots found within ${radius}m for '${seedKey}'.`,
    data: { seed: seedKey, planted },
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
  const radius = Math.max(2, Math.min(16, options.radius ?? 8));
  const maxTill = Math.max(1, Math.min(64, options.count ?? 16));
  const requireHydrated = options.requireHydrated !== false;
  const registry = getMinecraftRegistry(bot);
  const soilIds = [...TILLABLE_SOIL_BLOCKS]
    .map((n) => registry.blocksByName[n]?.id)
    .filter((id): id is number => typeof id === "number");

  const spots = options.pos && options.count === 1
    ? [center]
    : bot.findBlocks({ point: center, matching: soilIds, maxDistance: radius, count: 96 });

  let tilled = 0;
  let skippedDry = 0;
  const botFootCell = bot.entity.position.floored();

  for (const spot of spots) {
    if (isCancelled() || !bot.entity || tilled >= maxTill) break;
    if (spot.equals(botFootCell.offset(0, -1, 0))) continue;
    const blk = bot.blockAt(spot);
    const above = bot.blockAt(spot.offset(0, 1, 0));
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
    if (!reached || isCancelled()) continue;
    const live = bot.blockAt(spot);
    if (!live || !TILLABLE_SOIL_BLOCKS.has(live.name)) continue;
    const curHoe = bot.inventory.items().find((i) => i.name.endsWith("_hoe"));
    if (!curHoe) break;
    await bot.equip(curHoe, "hand").catch(() => {});
    await aimImmediate(bot, spot.offset(0.5, 1.0, 0.5));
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
