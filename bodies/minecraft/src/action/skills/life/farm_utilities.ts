/**
 * Action Skill (`action/skills/life/farm_utilities.ts`) — Farm station utilities:
 * bone-meal fertilization, composter cycling, safe smoked campfire beekeeping, and zero-fuel
 * campfire food cooking.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  BEEHIVE_BLOCK_NAMES,
  CAMPFIRE_BLOCK_NAMES,
  CAMPFIRE_COOKABLE_MAP,
  getCropSpec,
  isBoneMealableBlock,
  isCropStateMature,
  SAFE_COMPOSTABLE_ITEMS,
} from "../../../knowledge/agriculture.js";
import { isAirBlock } from "../../../knowledge/blocks.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { countInventoryItem } from "../../../observation/read/inventory.js";
import { formatBlockKey } from "../../../shared/coords.js";
import { getBlockProperties } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import { placeBlockAtPosition, type BlockActionOutcome } from "../primitives/blocks.js";
import { approachBlockWithinReach, navigateToGoal } from "../primitives/navigation.js";

const { goals } = pathfinderPkg;

function isHazardousFloorBlock(name: string | undefined): boolean {
  if (!name) return false;
  return (
    CAMPFIRE_BLOCK_NAMES.has(name) ||
    name === "cactus" ||
    name === "sweet_berry_bush" ||
    name === "magma_block" ||
    name === "lava" ||
    name === "fire" ||
    name === "soul_fire"
  );
}

function findSafeAdjacentStandCells(bot: Bot, targetCell: Vec3, preferNear?: Vec3): Vec3[] {
  const candidates: Vec3[] = [];
  for (const [dx, dz] of [
    [0, 1],
    [0, -1],
    [1, 0],
    [-1, 0],
  ] as const) {
    const cell = targetCell.offset(dx, 0, dz);
    const feet = bot.blockAt(cell);
    const head = bot.blockAt(cell.offset(0, 1, 0));
    const below = bot.blockAt(cell.offset(0, -1, 0));
    if (
      feet &&
      isAirBlock(feet.name) &&
      head &&
      isAirBlock(head.name) &&
      below &&
      below.boundingBox === "block" &&
      !isHazardousFloorBlock(below.name)
    ) {
      candidates.push(cell);
    }
  }
  const ref = preferNear ?? bot.entity?.position;
  if (ref) {
    candidates.sort(
      (a, b) =>
        a.offset(0.5, 0, 0.5).distanceTo(ref) -
        b.offset(0.5, 0, 0.5).distanceTo(ref),
    );
  }
  return candidates;
}

async function nudgeTowardPointSafely(
  bot: Bot,
  target: Vec3,
  stopDist: number,
  isCancelled: () => boolean,
): Promise<void> {
  if (!bot.entity || isCancelled()) return;
  const deadline = Date.now() + 700;
  try {
    while (!isCancelled() && bot.entity && Date.now() < deadline) {
      const dx = target.x - bot.entity.position.x;
      const dz = target.z - bot.entity.position.z;
      const horiz = Math.hypot(dx, dz);
      if (horiz <= stopDist) break;
      // Never step onto a hazardous block (campfire / cactus / lava).
      const probe = bot.entity.position.offset((dx / horiz) * 0.55, 0, (dz / horiz) * 0.55).floored();
      const probeBlk = bot.blockAt(probe);
      if (isHazardousFloorBlock(probeBlk?.name)) break;
      await aimImmediate(bot, new Vec3(target.x, bot.entity.position.y + 1.2, target.z));
      bot.setControlState("forward", true);
      await delay(80);
    }
  } finally {
    bot.setControlState("forward", false);
  }
}

async function sweepAroundSafePerimeter(
  bot: Bot,
  baseCell: Vec3,
  isCancelled: () => boolean,
  maxSides = 3,
): Promise<void> {
  const sides = findSafeAdjacentStandCells(bot, baseCell).slice(0, maxSides);
  const centerPoint = baseCell.offset(0.5, 0, 0.5);
  for (const side of sides) {
    if (isCancelled() || !bot.entity) break;
    await navigateToGoal(bot, new goals.GoalNear(side.x + 0.5, side.y, side.z + 0.5, 0.35), {
      timeoutMs: 2_200,
      isCancelled,
    });
    // GoalNear uses floored integer grid; sub-block nudge brings us to ~0.9m of the rim safely!
    await nudgeTowardPointSafely(bot, centerPoint, 0.92, isCancelled);
    await delay(140);
  }
}

async function sweepNearbyUtilityDrops(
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
    .slice(0, 8);

  for (const drop of drops) {
    if (isCancelled() || !bot.entity || !drop.isValid) break;
    const dropCell = drop.position.floored();
    const dropBlk = bot.blockAt(dropCell);
    const belowBlk = bot.blockAt(dropCell.offset(0, -1, 0));
    if (isHazardousFloorBlock(dropBlk?.name) || isHazardousFloorBlock(belowBlk?.name)) {
      const safeAdj = findSafeAdjacentStandCells(bot, dropCell, drop.position)[0];
      if (safeAdj) {
        await navigateToGoal(bot, new goals.GoalNear(safeAdj.x + 0.5, safeAdj.y, safeAdj.z + 0.5, 0.35), {
          timeoutMs: 2_400,
          isCancelled,
        });
        await nudgeTowardPointSafely(bot, drop.position, 0.88, isCancelled);
        await delay(160);
      }
      continue;
    }
    if (bot.entity.position.distanceTo(drop.position) <= 0.65) continue;
    await navigateToGoal(
      bot,
      new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.35),
      { timeoutMs: 2_800, isCancelled },
    );
    if (drop.isValid && bot.entity.position.distanceTo(drop.position) > 0.65) {
      await nudgeTowardPointSafely(bot, drop.position, 0.55, isCancelled);
    }
    await delay(140);
  }
}

/** Checks whether a beehive/bee_nest has a lit, unobstructed campfire within 1..5 blocks below. */
export function hasSafeCampfireUnderBeehive(bot: Bot, hivePos: Vec3): {
  safe: boolean;
  campfirePos?: Vec3;
  obstructedBy?: string;
} {
  for (let dy = 1; dy <= 5; dy++) {
    const p = hivePos.offset(0, -dy, 0);
    const blk = bot.blockAt(p);
    if (!blk) break;
    if (CAMPFIRE_BLOCK_NAMES.has(blk.name)) {
      const props = getBlockProperties(blk);
      if (props["lit"] === true) {
        return { safe: true, campfirePos: p };
      }
      return { safe: false, obstructedBy: `${blk.name}(unlit)` };
    }
    if (
      !isAirBlock(blk.name) &&
      !blk.name.endsWith("_carpet") &&
      !blk.name.endsWith("_trapdoor")
    ) {
      return { safe: false, obstructedBy: blk.name };
    }
  }
  return { safe: false };
}

/** Applies carried `bone_meal` to nearby immature crops, saplings, or moss blocks. */
export async function bonemealTargets(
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
  if (countInventoryItem(bot, "bone_meal") === 0) {
    return { ok: false, summary: "No bone_meal in inventory." };
  }
  const registry = getMinecraftRegistry(bot);
  const center = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : bot.entity.position.floored();
  const maxUses = Math.max(1, Math.min(64, options.count ?? 8));
  const filter = options.target?.trim().toLowerCase() || null;

  const targets: Vec3[] = [];
  if (options.pos) {
    targets.push(center);
  } else {
    const found = bot.findBlocks({
      point: center,
      matching: (b) =>
        isBoneMealableBlock(b.name) &&
        (!filter || b.name.includes(filter)) &&
        !isCropStateMature(b.name, getBlockProperties(b), registry),
      maxDistance: options.radius ?? 14,
      count: 32,
    });
    targets.push(...found);
  }
  if (targets.length === 0) {
    return { ok: false, summary: "No immature crops or saplings found nearby for bone_meal." };
  }

  let applied = 0;
  for (const pos of targets) {
    if (isCancelled() || !bot.entity || applied >= maxUses) break;
    const reached = await approachBlockWithinReach(bot, pos, {
      walkThreshold: 3.4,
      standDistance: 2.2,
      maxReach: 4.5,
      timeoutMs: 5_000,
      isCancelled,
    });
    if (!reached || isCancelled()) continue;

    while (!isCancelled() && applied < maxUses) {
      const bm = bot.inventory.items().find((i) => i.name === "bone_meal");
      const live = bot.blockAt(pos);
      if (!bm || !live || !isBoneMealableBlock(live.name)) break;
      if (getCropSpec(live.name) && isCropStateMature(live.name, getBlockProperties(live), registry)) {
        break;
      }
      const before = countInventoryItem(bot, "bone_meal");
      const ageBefore = Number(getBlockProperties(live)["age"] ?? -1);
      await bot.equip(bm, "hand").catch(() => {});
      await aimImmediate(bot, pos.offset(0.5, 0.25, 0.5));
      await waitOnePhysicsTick(bot);
      options.onSubmitted?.();
      await bot.activateBlock(live, new Vec3(0, 1, 0)).catch(() => {});
      // Wait up to 480ms on WAN for either bone_meal stack decrement or crop growth confirmation.
      let confirmed = false;
      const confirmDeadline = Date.now() + 480;
      while (!isCancelled() && Date.now() < confirmDeadline) {
        await delay(60);
        const nowBlk = bot.blockAt(pos);
        const ageAfter = Number(getBlockProperties(nowBlk)["age"] ?? -1);
        if (
          countInventoryItem(bot, "bone_meal") < before ||
          !nowBlk ||
          nowBlk.name !== live.name ||
          (ageBefore >= 0 && ageAfter > ageBefore)
        ) {
          confirmed = true;
          break;
        }
      }
      if (confirmed) {
        applied++;
        options.markProgress?.();
      } else {
        break;
      }
    }
  }

  await syncInventoryWithServer(bot, 220);
  return {
    ok: applied > 0,
    summary:
      applied > 0
        ? `Applied ${applied} bone_meal to nearby crops/plants.`
        : "Could not apply bone_meal (target may already be mature).",
    data: { applied },
  };
}

/** Feeds surplus safe compostable items into a nearby composter until `bone_meal` is harvested. */
export async function useComposter(
  bot: Bot,
  options: {
    target?: string;
    pos?: { x: number; y: number; z: number };
    count?: number;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled } = options;
  const registry = getMinecraftRegistry(bot);
  const composterId = registry.blocksByName["composter"]?.id;
  const compPos = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : composterId !== undefined
      ? bot.findBlock({ matching: composterId, maxDistance: 16 })?.position ?? null
      : null;
  if (!compPos) return { ok: false, summary: "No composter found within 16m." };

  const reached = await approachBlockWithinReach(bot, compPos, {
    walkThreshold: 1.6,
    standDistance: 1.1,
    maxReach: 3.5,
    timeoutMs: 6_500,
    isCancelled,
  });
  if (!reached || isCancelled()) return { ok: false, summary: "Could not reach composter." };

  const targetBoneMeal = Math.max(1, Math.min(16, options.count ?? 1));
  const preferredItem = options.target?.trim() || null;
  const initialBm = countInventoryItem(bot, "bone_meal");
  let produced = 0;
  let itemsFed = 0;

  for (let iter = 0; iter < 64 && produced < targetBoneMeal && !isCancelled(); iter++) {
    const live = bot.blockAt(compPos);
    if (!live || live.name !== "composter") break;
    const level = Number(getBlockProperties(live)["level"] ?? 0);

    if (level >= 8) {
      await aimImmediate(bot, compPos.offset(0.5, 0.9, 0.5));
      await waitOnePhysicsTick(bot);
      options.onSubmitted?.();
      await bot.activateBlock(live, new Vec3(0, 1, 0)).catch(() => {});
      await delay(420);
      await sweepNearbyUtilityDrops(bot, compPos, 4.5, isCancelled);
      if (countInventoryItem(bot, "bone_meal") <= initialBm + produced) {
        await sweepAroundSafePerimeter(bot, compPos, isCancelled, 4);
        await sweepNearbyUtilityDrops(bot, compPos, 4.5, isCancelled);
      }
      await syncInventoryWithServer(bot, 220);
      const afterComp = bot.blockAt(compPos);
      const levelAfter = Number(getBlockProperties(afterComp)["level"] ?? 8);
      if (levelAfter === 0 || countInventoryItem(bot, "bone_meal") > initialBm + produced) {
        produced++;
        options.markProgress?.();
      }
      continue;
    }
    if (level === 7) {
      await delay(1_250);
      continue;
    }

    const feedName = preferredItem
      ? countInventoryItem(bot, preferredItem) > 0
        ? preferredItem
        : null
      : SAFE_COMPOSTABLE_ITEMS.find((n) => {
          const qty = countInventoryItem(bot, n);
          const minReserve = n.endsWith("_seeds") ? 8 : 0;
          return qty > minReserve;
        }) ?? null;
    if (!feedName) break;

    const item = bot.inventory.items().find((i) => i.name === feedName);
    if (!item) break;
    await bot.equip(item, "hand").catch(() => {});
    await aimImmediate(bot, compPos.offset(0.5, 0.9, 0.5));
    await waitOnePhysicsTick(bot);
    options.onSubmitted?.();
    await bot.activateBlock(live).catch(() => {});
    itemsFed++;
    await delay(140);
  }

  await syncInventoryWithServer(bot, 220);
  const gainedBm = Math.max(0, countInventoryItem(bot, "bone_meal") - initialBm);
  return {
    ok: gainedBm > 0 || produced > 0 || itemsFed > 0,
    summary:
      gainedBm > 0
        ? `Composted ${itemsFed} surplus item(s) and harvested +${gainedBm} bone_meal.`
        : itemsFed > 0
          ? `Fed ${itemsFed} item(s) into composter (not yet full for bone_meal).`
          : "No surplus compostable items available (keeping seed reserve).",
    data: { items_fed: itemsFed, bone_meal_gained: gainedBm },
  };
}

/**
 * Safely harvests honey (`glass_bottle` -> `honey_bottle`) or honeycomb (`shears`) from a full
 * `beehive` / `bee_nest` (`honey_level === 5`), strictly enforcing lit campfire smoke below so bees
 * are NEVER angered!
 */
export async function harvestBeehiveSafely(
  bot: Bot,
  options: {
    target?: string;
    pos?: { x: number; y: number; z: number };
    autoCampfire?: boolean;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled } = options;
  const registry = getMinecraftRegistry(bot);
  const hiveIds = [...BEEHIVE_BLOCK_NAMES]
    .map((n) => registry.blocksByName[n]?.id)
    .filter((id): id is number => typeof id === "number");

  const hivePositions = options.pos
    ? [new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))]
    : bot.findBlocks({ matching: hiveIds, maxDistance: 16, count: 16 });

  const fullHives = hivePositions.filter((p) => {
    const blk = bot.blockAt(p);
    if (!blk || !BEEHIVE_BLOCK_NAMES.has(blk.name)) return false;
    return Number(getBlockProperties(blk)["honey_level"] ?? 0) >= 5;
  });
  if (fullHives.length === 0) {
    return { ok: false, summary: "No beehive or bee_nest at honey_level=5 found nearby." };
  }

  const wantComb =
    options.target === "honeycomb" ||
    options.target === "shears" ||
    (countInventoryItem(bot, "glass_bottle") === 0 && countInventoryItem(bot, "shears") > 0);
  const toolName = wantComb ? "shears" : "glass_bottle";
  if (countInventoryItem(bot, toolName) === 0) {
    return {
      ok: false,
      summary: `Carry '${toolName}' to harvest ${wantComb ? "honeycomb" : "honey_bottle"} from beehives.`,
    };
  }

  let harvested = 0;
  let placedCampfires = 0;
  const unsafeHives: string[] = [];

  for (const hivePos of fullHives) {
    if (isCancelled() || !bot.entity) break;
    let smoke = hasSafeCampfireUnderBeehive(bot, hivePos);

    if (!smoke.safe && options.autoCampfire !== false) {
      const campfireItem = bot.inventory
        .items()
        .find((i) => i.name === "campfire" || i.name === "soul_campfire");
      if (campfireItem) {
        for (let dy = 1; dy <= 3; dy++) {
          const candidate = hivePos.offset(0, -dy, 0);
          const cur = bot.blockAt(candidate);
          const support = bot.blockAt(candidate.offset(0, -1, 0));
          if (cur && isAirBlock(cur.name) && support && support.boundingBox === "block") {
            const placed = await placeBlockAtPosition(
              bot,
              candidate,
              campfireItem.name,
              isCancelled,
              options.onSubmitted,
              undefined,
              options.markProgress,
            );
            if (placed) {
              placedCampfires++;
              await delay(150);
              smoke = hasSafeCampfireUnderBeehive(bot, hivePos);
            }
            break;
          }
        }
      }
    }

    if (!smoke.safe) {
      unsafeHives.push(
        `${formatBlockKey(hivePos)}${smoke.obstructedBy ? ` (blocked by ${smoke.obstructedBy})` : " (no lit campfire below)"}`,
      );
      continue;
    }

    const reached = await approachBlockWithinReach(bot, hivePos, {
      walkThreshold: 2.2,
      standDistance: 1.35,
      maxReach: 3.8,
      timeoutMs: 6_000,
      isCancelled,
    });
    if (!reached || isCancelled()) continue;

    const live = bot.blockAt(hivePos);
    const tool = bot.inventory.items().find((i) => i.name === toolName);
    if (!live || !BEEHIVE_BLOCK_NAMES.has(live.name) || !tool) continue;

    await bot.equip(tool, "hand").catch(() => {});
    await aimImmediate(bot, hivePos.offset(0.5, 0.5, 0.5));
    await waitOnePhysicsTick(bot);
    options.onSubmitted?.();
    await bot.activateBlock(live).catch(() => {});
    await delay(220);
    const after = bot.blockAt(hivePos);
    if (after && Number(getBlockProperties(after)["honey_level"] ?? 5) === 0) {
      harvested++;
      options.markProgress?.();
    }
  }

  if (harvested > 0) {
    await delay(450);
    const firstHive = fullHives[0]!;
    const groundBase = new Vec3(firstHive.x, Math.floor(bot.entity.position.y), firstHive.z);
    await sweepNearbyUtilityDrops(bot, groundBase, 6.5, isCancelled);
    if (wantComb && countInventoryItem(bot, "honeycomb") === 0) {
      // Sheared honeycomb often pops onto the TOP of an elevated beehive (`y = hivePos.y + 1`)
      // or beside the campfire; walk around safe adjacent sides and hop beside the hive to vacuum it!
      const sides = findSafeAdjacentStandCells(bot, groundBase).slice(0, 4);
      for (const side of sides) {
        if (isCancelled() || !bot.entity || countInventoryItem(bot, "honeycomb") > 0) break;
        await navigateToGoal(bot, new goals.GoalNear(side.x + 0.5, side.y, side.z + 0.5, 0.3), {
          timeoutMs: 2_200,
          isCancelled,
        });
        if (firstHive.y >= groundBase.y + 1) {
          bot.setControlState("jump", true);
          await delay(260);
          bot.setControlState("jump", false);
          await delay(220);
        }
        await syncInventoryWithServer(bot, 140);
      }
      await sweepNearbyUtilityDrops(bot, groundBase, 6.5, isCancelled);
    }
    await syncInventoryWithServer(bot, 220);
  }

  if (harvested === 0 && unsafeHives.length > 0) {
    return {
      ok: false,
      summary: `Refused to harvest unsmoked beehive(s) at ${unsafeHives.join(", ")} — place a lit campfire within 5 blocks directly below first to avoid angering bees.`,
      data: { harvested: 0, unsafe_hives: unsafeHives, placed_campfires: placedCampfires },
    };
  }

  return {
    ok: harvested > 0,
    summary: `Safely harvested ${harvested} smoked beehive(s) using ${toolName}${placedCampfires > 0 ? ` (placed ${placedCampfires} campfire first)` : ""}.`,
    data: {
      harvested,
      product: wantComb ? "honeycomb" : "honey_bottle",
      placed_campfires: placedCampfires,
      ...(unsafeHives.length > 0 ? { skipped_unsafe_hives: unsafeHives } : {}),
    },
  };
}

/** Loads up to 4 raw foods onto a lit `campfire`/`soul_campfire` (0 fuel, 30s cook). */
export async function cookOnCampfire(
  bot: Bot,
  options: {
    target?: string;
    pos?: { x: number; y: number; z: number };
    count?: number;
    wait?: boolean;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled } = options;
  const registry = getMinecraftRegistry(bot);
  const campIds = [...CAMPFIRE_BLOCK_NAMES]
    .map((n) => registry.blocksByName[n]?.id)
    .filter((id): id is number => typeof id === "number");

  const campPos = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : bot.findBlocks({ matching: campIds, maxDistance: 16, count: 8 }).find((p) => {
        const b = bot.blockAt(p);
        return b && getBlockProperties(b)["lit"] === true;
      }) ?? null;

  if (!campPos) return { ok: false, summary: "No lit campfire found within 16m." };
  const campBlk = bot.blockAt(campPos);
  if (!campBlk || !CAMPFIRE_BLOCK_NAMES.has(campBlk.name) || getBlockProperties(campBlk)["lit"] !== true) {
    return { ok: false, summary: "Target campfire is missing or unlit." };
  }

  const rawFoodName =
    options.target?.trim() && Object.hasOwn(CAMPFIRE_COOKABLE_MAP, options.target.trim())
      ? options.target.trim()
      : Object.keys(CAMPFIRE_COOKABLE_MAP).find((k) => countInventoryItem(bot, k) > 0) ?? null;
  if (!rawFoodName || countInventoryItem(bot, rawFoodName) === 0) {
    return { ok: false, summary: "No campfire-cookable raw food in inventory." };
  }

  const reached = await approachBlockWithinReach(bot, campPos, {
    walkThreshold: 1.8,
    standDistance: 1.3,
    maxReach: 3.5,
    timeoutMs: 6_000,
    isCancelled,
  });
  if (!reached || isCancelled()) return { ok: false, summary: "Could not reach campfire." };

  const maxLoad = Math.max(1, Math.min(4, options.count ?? 4));
  let loaded = 0;
  let consecutiveMisses = 0;
  for (let i = 0; i < maxLoad + 2 && loaded < maxLoad && !isCancelled(); i++) {
    const food = bot.inventory.items().find((it) => it.name === rawFoodName);
    const live = bot.blockAt(campPos);
    if (!food || !live) break;
    const before = countInventoryItem(bot, rawFoodName);
    await bot.equip(food, "hand").catch(() => {});
    await aimImmediate(bot, campPos.offset(0.5, 0.4, 0.5));
    await waitOnePhysicsTick(bot);
    options.onSubmitted?.();
    await bot.activateBlock(live, new Vec3(0, 1, 0)).catch(() => {});
    // Poll up to 520ms on WAN for the campfire slot consumption `set_slot` packet!
    let accepted = false;
    const loadDeadline = Date.now() + 520;
    while (!isCancelled() && Date.now() < loadDeadline) {
      await delay(60);
      if (countInventoryItem(bot, rawFoodName) < before) {
        accepted = true;
        break;
      }
    }
    if (accepted) {
      loaded++;
      consecutiveMisses = 0;
      options.markProgress?.();
    } else {
      consecutiveMisses++;
      if (consecutiveMisses >= 2) break;
    }
  }

  const outputName = CAMPFIRE_COOKABLE_MAP[rawFoodName]!;
  if (loaded > 0 && options.wait === true && !isCancelled()) {
    const startCooked = countInventoryItem(bot, outputName);
    const startMs = Date.now();
    // 600 campfire ticks = 30s at 20 TPS, up to ~55-60s on busy 11-14 TPS servers; exits immediately once collected!
    const deadline = startMs + 65_000;
    let lastPerimeterSweepAt = 0;
    while (!isCancelled() && Date.now() < deadline) {
      await delay(900);
      await sweepNearbyUtilityDrops(bot, campPos, 6.5, isCancelled);
      const nowMs = Date.now();
      if (
        nowMs - startMs >= 28_500 &&
        nowMs - lastPerimeterSweepAt >= 3_500 &&
        countInventoryItem(bot, outputName) < startCooked + loaded
      ) {
        lastPerimeterSweepAt = nowMs;
        await sweepAroundSafePerimeter(bot, campPos, isCancelled, 4);
      }
      await syncInventoryWithServer(bot, 150);
      if (countInventoryItem(bot, outputName) >= startCooked + loaded) break;
    }
    await sweepNearbyUtilityDrops(bot, campPos, 6.5, isCancelled);
    if (countInventoryItem(bot, outputName) < startCooked + loaded) {
      await sweepAroundSafePerimeter(bot, campPos, isCancelled, 4);
    }
    await syncInventoryWithServer(bot, 220);
    const gained = Math.max(0, countInventoryItem(bot, outputName) - startCooked);
    return {
      ok: true,
      summary: `Cooked ${loaded} ${rawFoodName} on campfire (+${gained} ${outputName} collected, 0 fuel used).`,
      data: { loaded, raw: rawFoodName, output: outputName, collected: gained },
    };
  }

  return {
    ok: loaded > 0,
    summary:
      loaded > 0
        ? `Loaded ${loaded} ${rawFoodName} onto lit campfire at (${campPos.x},${campPos.y},${campPos.z}) — cooks into ${outputName} in ~30s with 0 fuel.`
        : "Campfire already has 4 items cooking.",
    data: { loaded, raw: rawFoodName, output: outputName, pos: campPos },
  };
}
