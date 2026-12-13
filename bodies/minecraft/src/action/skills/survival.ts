/**
 * Tier-1 Substrate A Skill (`action/skills/survival.ts`) — Critical self-preservation,
 * S0/S1 physical rescue primitives (`startAscent`, `escapeLava`, `executeMlgFallSave`,
 * `executeShieldBrace`), fire/hazard extinguishing, always-edible consumables, multi-threat
 * group evade, companion healing aid, and full batch death corpse recovery.
 *
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { HAZARD_BLOCK_NAMES, isAirBlock, REPLACEABLE_BLOCK_NAMES } from "../../knowledge/blocks.js";
import { ALWAYS_CONSUMABLE_ITEMS } from "../../knowledge/combat.js";
import { findBestSafeFood, isEdibleItem } from "../../knowledge/items.js";
import { readCarriedItems, readInventory } from "../../observation/read/inventory.js";
import { findNearbyDrops, findNearestHostiles } from "../../observation/read/sensors.js";
import type { ObservationStore } from "../../observation/record/store.js";
import { delay } from "../../shared/timing.js";
import { aimAnglesImmediate, aimImmediate, waitOnePhysicsTick } from "../kinematics.js";
import type { BlockActionOutcome } from "./blocks.js";
import { giveItemToPlayer } from "./inventory_ops.js";
import { equipFallCushionItem, syncCombatEquipment } from "./loadout.js";
import {
  buildDoorAwareMovements,
  computeChunkSafeTravelRelay,
  navigateToGoal,
} from "./navigation.js";
import { hostilesToRetreatThreats, planRetreatWaypoint, safeDescend } from "./traversal.js";

const { goals } = pathfinderPkg;

/** Continuous vertical buoyancy hold used by S0 `BreathingReflex`. */
export function startAscent(bot: Bot): () => void {
  bot.setControlState("jump", true);
  return () => bot.setControlState("jump", false);
}

/**
 * S0 millisecond shield brace (Decision 1A): snaps 1-tick toward an imminent swelling creeper
 * or inbound airborne projectile and holds offhand shield up to `holdMs` (<=650ms), releasing
 * automatically via the returned disposer with zero movement or tactical hijacking.
 */
export function startImminentShieldBrace(
  bot: Bot,
  facePos: Vec3,
): () => void {
  void aimImmediate(bot, facePos);
  let active = false;
  try {
    bot.activateItem(true);
    active = true;
  } catch {
    active = false;
  }
  return () => {
    if (!active) return;
    active = false;
    try {
      bot.deactivateItem();
    } catch {
      // Ignore disconnect errors.
    }
  };
}

/**
 * High-precision MLG fall-cushion rescue (Decision 1A): aims straight down in 1 tick, deploys
 * `water_bucket` (Overworld) or `powder_snow_bucket`/`slime_block`/`hay_block` (Nether-safe)
 * onto `landingGroundPos`, and scoops placed water back within ~160ms of touchdown so zero
 * water floods builds or crops.
 */
export async function executeMlgFallSave(
  bot: Bot,
  options: {
    landingGroundPos: Vec3;
    isCancelled: () => boolean;
    onTemporaryBlockPlaced?: (pos: Vec3) => void;
  },
): Promise<boolean> {
  if (!bot.entity || options.isCancelled()) return false;
  // Stage 1 (pre-impact while >4.3m up): equip cushion & pre-aim straight down so WAN RTT is absorbed!
  const itemName = await equipFallCushionItem(bot, bot.game?.dimension);
  if (!itemName || options.isCancelled() || !bot.entity) return false;

  const isBucket = itemName === "water_bucket" || itemName === "powder_snow_bucket";
  await aimAnglesImmediate(bot, bot.entity.yaw, -Math.PI / 2);
  if (options.isCancelled() || !bot.entity) return false;

  const findLiveGroundBelow = (): Vec3 => {
    if (!bot.entity) return options.landingGroundPos;
    const fx = Math.floor(bot.entity.position.x);
    const fz = Math.floor(bot.entity.position.z);
    const startY = Math.floor(bot.entity.position.y);
    for (let dy = 0; dy <= 10; dy++) {
      const candidate = new Vec3(fx, startY - dy, fz);
      const blk = bot.blockAt(candidate);
      if (blk && blk.boundingBox === "block") return candidate;
    }
    return options.landingGroundPos;
  };

  // Wait until inside vanilla 4.4-block placement reach before clicking!
  const approachDeadline = Date.now() + 750;
  while (!options.isCancelled() && Date.now() < approachDeadline && bot.entity) {
    if (bot.entity.onGround || (bot.entity as { isInWater?: boolean }).isInWater) break;
    const liveGround = findLiveGroundBelow();
    const dist = bot.entity.position.y - (liveGround.y + 1);
    if (dist <= 4.35) break;
    await delay(25);
  }
  if (options.isCancelled() || !bot.entity) return false;

  const finalGroundPos = findLiveGroundBelow();
  const groundBlock = bot.blockAt(finalGroundPos);
  if (!groundBlock) return false;

  let deployed = false;
  try {
    await aimAnglesImmediate(bot, bot.entity.yaw, -Math.PI / 2);
    if (isBucket) {
      bot.activateItem();
      deployed = true;
      await waitOnePhysicsTick(bot);
      bot.deactivateItem();
      // Insurance 2nd click if still airborne with water_bucket (handles WAN packet race).
      if (
        !options.isCancelled() &&
        bot.entity &&
        !bot.entity.onGround &&
        bot.heldItem?.name === itemName
      ) {
        await aimAnglesImmediate(bot, bot.entity.yaw, -Math.PI / 2);
        bot.activateItem();
        await waitOnePhysicsTick(bot);
        bot.deactivateItem();
      }
    } else {
      await bot.placeBlock(groundBlock, new Vec3(0, 1, 0));
      deployed = true;
      options.onTemporaryBlockPlaced?.(finalGroundPos.offset(0, 1, 0));
    }
  } catch {
    // Best-effort MLG click; verify touchdown below.
  }

  // Wait up to 550ms for touchdown, then immediately scoop water back to leave zero residue!
  if (isBucket && deployed) {
    const waitDeadline = Date.now() + 550;
    while (!options.isCancelled() && Date.now() < waitDeadline && bot.entity) {
      if (
        bot.entity.onGround ||
        (bot.entity as { isInWater?: boolean }).isInWater ||
        bot.blockAt(bot.entity.position.floored())?.name === "water"
      ) {
        break;
      }
      await delay(30);
    }
    if (!options.isCancelled() && bot.entity) {
      await delay(90);
      // Wait up to 300ms for server `set_slot` turning `water_bucket` -> `bucket` over WAN.
      let emptyBucket = readCarriedItems(bot).find((i) => i.name === "bucket");
      const bucketDeadline = Date.now() + 300;
      while (!emptyBucket && !options.isCancelled() && Date.now() < bucketDeadline) {
        await delay(40);
        emptyBucket = readCarriedItems(bot).find((i) => i.name === "bucket");
      }
      const waterCell =
        bot.blockAt(bot.entity.position.floored())?.name === "water"
          ? bot.blockAt(bot.entity.position.floored())
          : bot.blockAt(finalGroundPos.offset(0, 1, 0));
      if (emptyBucket && waterCell && (waterCell.name === "water" || waterCell.name === "powder_snow")) {
        await bot.equip(emptyBucket, "hand").catch(() => {});
        await aimImmediate(bot, waterCell.position.offset(0.5, 0.25, 0.5));
        bot.activateItem();
        await delay(90);
        bot.deactivateItem();
      }
    }
  }
  return deployed;
}

const LAVA_ESCAPE_CARDINALS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

function isPassableLandingCell(bot: Bot, point: Vec3): boolean {
  const block = bot.blockAt(point);
  if (!block) return false;
  if (HAZARD_BLOCK_NAMES.has(block.name)) return false;
  return (
    isAirBlock(block.name) ||
    block.name === "water" ||
    (REPLACEABLE_BLOCK_NAMES.has(block.name) && block.boundingBox === "empty") ||
    block.boundingBox === "empty"
  );
}

function isSafeLavaEscapeLanding(bot: Bot, feet: Vec3): boolean {
  const feetBlock = bot.blockAt(feet);
  if (!feetBlock || HAZARD_BLOCK_NAMES.has(feetBlock.name)) return false;
  if (feetBlock.name === "water") {
    return isPassableLandingCell(bot, feet.offset(0, 1, 0));
  }
  const support = bot.blockAt(feet.offset(0, -1, 0));
  return (
    support?.boundingBox === "block" &&
    !HAZARD_BLOCK_NAMES.has(support.name) &&
    isPassableLandingCell(bot, feet) &&
    isPassableLandingCell(bot, feet.offset(0, 1, 0))
  );
}

function findNearestLavaEscapeTarget(bot: Bot, origin: Vec3, maxRadius = 7): Vec3 | null {
  const key = (p: Vec3) => `${p.x},${p.y},${p.z}`;
  const visited = new Set<string>([key(origin)]);
  const queue: Array<{ pos: Vec3; dist: number }> = [{ pos: origin, dist: 0 }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.dist > 0 && isSafeLavaEscapeLanding(bot, current.pos)) {
      return current.pos;
    }
    if (current.dist >= maxRadius) continue;

    for (const [dx, dz] of LAVA_ESCAPE_CARDINALS) {
      for (const dy of [0, 1, -1]) {
        const next = current.pos.offset(dx, dy, dz);
        const k = key(next);
        if (visited.has(k)) continue;
        visited.add(k);

        if (isSafeLavaEscapeLanding(bot, next)) {
          return next;
        }
        const nextBlock = bot.blockAt(next);
        const headBlock = bot.blockAt(next.offset(0, 1, 0));
        if (!nextBlock || !headBlock) continue;
        const canSwimThrough =
          (nextBlock.name === "lava" ||
            nextBlock.name === "water" ||
            isAirBlock(nextBlock.name) ||
            nextBlock.boundingBox === "empty") &&
          (headBlock.name === "lava" ||
            headBlock.name === "water" ||
            isAirBlock(headBlock.name) ||
            headBlock.boundingBox === "empty");
        if (canSwimThrough && dy <= 0) {
          queue.push({ pos: next, dist: current.dist + 1 });
        }
      }
    }
  }
  return null;
}

/** Escapes lava pools via 7-block BFS to nearest dry bank or water shore using 1-tick re-aim. */
export async function escapeLava(bot: Bot, isCancelled: () => boolean): Promise<boolean> {
  if (isCancelled() || !bot.entity) return false;
  const immersed = () =>
    Boolean((bot.entity as Bot["entity"] & { isInLava?: boolean }).isInLava) ||
    bot.blockAt(bot.entity.position.floored())?.name === "lava";
  if (!immersed()) return false;

  const origin = bot.entity.position.floored();
  let landing = findNearestLavaEscapeTarget(bot, origin, 7);
  if (!landing) return false;

  const deadline = Date.now() + 4_500;
  let lastReaimMs = 0;
  let controlsActive = false;
  try {
    while (!isCancelled() && Date.now() < deadline && bot.entity) {
      if (!isSafeLavaEscapeLanding(bot, landing)) {
        landing = findNearestLavaEscapeTarget(bot, bot.entity.position.floored(), 7);
        if (!landing) return false;
      }

      const now = Date.now();
      if (now - lastReaimMs >= 100) {
        lastReaimMs = now;
        await aimImmediate(bot, landing.offset(0.5, 0.9, 0.5));
        if (isCancelled() || !bot.entity) return false;
      }

      const { position, onGround } = bot.entity;
      const inWaterNow = bot.blockAt(position.floored())?.name === "water";
      if (inWaterNow && !immersed()) return true;
      if (position.floored().equals(landing)) {
        if (controlsActive) bot.setControlState("jump", false);
        if (
          position.x >= landing.x + 0.25 &&
          position.x <= landing.x + 0.75 &&
          position.z >= landing.z + 0.25 &&
          position.z <= landing.z + 0.75
        ) {
          if (controlsActive) bot.setControlState("forward", false);
        }
        if ((onGround || inWaterNow) && !immersed()) return true;
      } else {
        controlsActive = true;
        bot.setControlState("jump", true);
        bot.setControlState("forward", true);
      }
      await delay(30);
    }
    return !immersed();
  } finally {
    if (controlsActive) {
      try {
        bot.setControlState("jump", false);
        bot.setControlState("forward", false);
      } catch {
        // Ignore disconnect errors.
      }
    }
  }
}

/**
 * Extinguishes fire or steps off hazardous contact blocks (`fire`, `campfire`, `magma_block`,
 * `cactus`, `sweet_berry_bush`, `powder_snow`). In Overworld, uses nearby water OR quick
 * `water_bucket` douse + immediate scoop-back; strictly skips water bucket in the Nether.
 */
export async function extinguishSelf(
  bot: Bot,
  options: { isCancelled: () => boolean; markProgress?: () => void },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Extinguish cancelled." };
  }
  const feet = bot.entity.position.floored();
  const feetBlk = bot.blockAt(feet);
  const belowBlk = bot.blockAt(feet.offset(0, -1, 0));

  // 1. Step off hazardous contact block first.
  if (
    (feetBlk && HAZARD_BLOCK_NAMES.has(feetBlk.name)) ||
    (belowBlk && HAZARD_BLOCK_NAMES.has(belowBlk.name))
  ) {
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
      [1, 1],
      [-1, -1],
    ] as const) {
      const safe = feet.offset(dx, 0, dz);
      const f = bot.blockAt(safe);
      const h = bot.blockAt(safe.offset(0, 1, 0));
      const g = bot.blockAt(safe.offset(0, -1, 0));
      if (
        f?.boundingBox === "empty" &&
        !HAZARD_BLOCK_NAMES.has(f.name) &&
        h?.boundingBox === "empty" &&
        g?.boundingBox === "block" &&
        !HAZARD_BLOCK_NAMES.has(g.name)
      ) {
        const moved = await navigateToGoal(bot, new goals.GoalBlock(safe.x, safe.y, safe.z), {
          pace: "urgent",
          timeoutMs: 2_000,
          isCancelled: options.isCancelled,
        });
        if (moved) {
          options.markProgress?.();
          break;
        }
      }
    }
  }

  // 2. If still burning, use Overworld water_bucket douse-and-scoop or sprint to nearby water.
  const isNether = String(bot.game?.dimension ?? "").includes("nether");
  if (!isNether && !options.isCancelled() && bot.entity) {
    const waterBucket = readCarriedItems(bot).find((i) => i.name === "water_bucket");
    if (waterBucket) {
      const ground = bot.entity.position.floored().offset(0, -1, 0);
      if (bot.blockAt(ground)?.boundingBox === "block") {
        await bot.equip(waterBucket, "hand").catch(() => {});
        await aimAnglesImmediate(bot, bot.entity.yaw, -Math.PI / 2);
        bot.activateItem();
        await delay(140);
        bot.deactivateItem();
        // Wait up to 300ms for WAN `set_slot` (`water_bucket` -> `bucket`), then scoop water back!
        let emptyBucket = readCarriedItems(bot).find((i) => i.name === "bucket");
        const bucketDeadline = Date.now() + 300;
        while (!emptyBucket && !options.isCancelled() && Date.now() < bucketDeadline) {
          await delay(40);
          emptyBucket = readCarriedItems(bot).find((i) => i.name === "bucket");
        }
        if (emptyBucket && !options.isCancelled() && bot.entity) {
          await bot.equip(emptyBucket, "hand").catch(() => {});
          for (let attempt = 0; attempt < 2; attempt++) {
            const waterCell =
              bot.blockAt(bot.entity.position.floored())?.name === "water"
                ? bot.blockAt(bot.entity.position.floored())
                : bot.findBlock({ matching: (b) => b?.name === "water", maxDistance: 3 });
            if (waterCell) {
              await aimImmediate(bot, waterCell.position.offset(0.5, 0.25, 0.5));
            } else {
              await aimAnglesImmediate(bot, bot.entity.yaw, -Math.PI / 2);
            }
            bot.activateItem();
            await delay(100);
            bot.deactivateItem();
            await delay(80);
            if (readCarriedItems(bot).some((i) => i.name === "water_bucket")) break;
          }
        }
        options.markProgress?.();
        return { ok: true, summary: "Extinguished fire with water bucket and scooped water back." };
      }
    }

    const nearbyWater = bot.findBlock({
      matching: (b) => b?.name === "water",
      maxDistance: 8,
    });
    if (nearbyWater) {
      const reached = await navigateToGoal(
        bot,
        new goals.GoalBlock(nearbyWater.position.x, nearbyWater.position.y, nearbyWater.position.z),
        { pace: "urgent", timeoutMs: 3_500, isCancelled: options.isCancelled },
      );
      if (reached) {
        options.markProgress?.();
        return { ok: true, summary: "Extinguished fire in nearby water." };
      }
    }
  }

  return { ok: true, summary: "Stepped away from hazard block." };
}

/**
 * Consumes combat/survival items including always-edible items (`golden_apple`,
 * `enchanted_golden_apple`, `potion`, `milk_bucket`, `honey_bottle`) even when hunger is 20/20.
 */
export async function consumeSurvivalItem(
  bot: Bot,
  itemName: string,
  options: { isCancelled: () => boolean; markProgress?: () => void; onSubmitted?: () => void },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Consume cancelled." };
  }
  const carried = readCarriedItems(bot);
  const item = carried.find((i) => i.name === itemName);
  if (!item) {
    return { ok: false, summary: `${itemName} is not in inventory.` };
  }
  const canAlwaysConsume = ALWAYS_CONSUMABLE_ITEMS.has(itemName);
  if (!canAlwaysConsume && isEdibleItem(bot, itemName) && (bot.food ?? 20) >= 20) {
    return { ok: false, summary: `Hunger is full; cannot eat ${itemName}.` };
  }

  const countBefore = carried.filter((i) => i.name === itemName).reduce((s, i) => s + i.count, 0);
  await bot.equip(item, "hand").catch(() => {});
  if (options.isCancelled()) return { ok: false, summary: "Consume interrupted." };
  options.onSubmitted?.();
  const countNow = () =>
    readCarriedItems(bot)
      .filter((i) => i.name === itemName)
      .reduce((s, i) => s + i.count, 0);
  const manualHoldConsume = async () => {
    // Java 1.21.4 eating/drinking takes 32 ticks (1600ms) + WAN RTT; allow 2450ms hold.
    bot.activateItem();
    try {
      const deadline = Date.now() + 2_450;
      while (!options.isCancelled() && Date.now() < deadline) {
        if (countNow() < countBefore) break;
        await delay(50);
      }
    } finally {
      try {
        bot.deactivateItem();
      } catch {
        // Ignore release errors.
      }
    }
  };

  // Mineflayer's `bot.consume()` rejects always-edible items like `golden_apple` when food == 20.
  if (canAlwaysConsume && (bot.food ?? 20) >= 20) {
    await manualHoldConsume();
    options.markProgress?.();
  } else {
    try {
      await bot.consume();
      options.markProgress?.();
    } catch {
      await manualHoldConsume();
    }
  }
  // Allow up to 250ms for the server's `set_slot` packet to settle over WAN before verifying count.
  let countAfter = countNow();
  if (countAfter >= countBefore && !options.isCancelled()) {
    const settleDeadline = Date.now() + 250;
    while (Date.now() < settleDeadline && countAfter >= countBefore) {
      await delay(50);
      countAfter = countNow();
    }
  }
  if (countAfter < countBefore) {
    return { ok: true, summary: `Consumed ${itemName}.`, data: { item: itemName, remaining: countAfter } };
  }
  return { ok: false, summary: `Could not confirm consumption of ${itemName}.` };
}

/**
 * Multi-threat tactical retreat (`evade` S1 option): descends safely if trapped on an elevated
 * scaffold/pillar, then sprints to the highest-clearance waypoint away from all active threats.
 */
export async function executeGroupEvade(
  bot: Bot,
  options: {
    store?: ObservationStore;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<boolean> {
  if (!bot.entity || options.isCancelled()) return false;
  const hostiles = findNearestHostiles(bot, 22, options.store);
  const threats = hostilesToRetreatThreats(hostiles);
  if (threats.length === 0) return false;

  const nearest = hostiles[0]!;
  // If trapped >3 blocks up on a scaffold pillar while ranged mobs shoot us, descend first!
  if (bot.entity.position.y - nearest.pos.y > 3.2 && nearest.distance <= 14) {
    await safeDescend(bot, {
      targetY: Math.floor(nearest.pos.y),
      isCancelled: options.isCancelled,
      markProgress: options.markProgress,
    });
    if (options.isCancelled() || !bot.entity) return false;
  }

  const shelterPos = options.store?.worldRecord.getLandmark("respawn")?.pos ?? null;
  const companionEntity = Object.values(bot.players ?? {}).find(
    (p) => p.username !== bot.username && p.entity,
  )?.entity;
  const movements = buildDoorAwareMovements(bot, "urgent", {
    allowOpenClosedDoors: true,
    allowDig: false,
  });
  const waypoint = planRetreatWaypoint(bot, bot.entity.position, threats, {
    movements,
    desiredDistance: 12,
    shelterPos,
    companionPos: companionEntity?.position ?? null,
  });
  if (!waypoint) return false;

  const reached = await navigateToGoal(
    bot,
    new goals.GoalNear(waypoint.x, waypoint.y, waypoint.z, 1.8),
    { pace: "urgent", timeoutMs: 2_600, isCancelled: options.isCancelled },
  );
  options.markProgress?.();
  return reached || !options.isCancelled();
}

/**
 * Batch death corpse recovery (`recover_corpse`): navigates safely toward `lastDeath.pos`
 * (using chunk-safe relays if distant), sweeps all nearby dropped items in one clean pass,
 * auto-equips recovered armor/weapon/shield/totem via `loadout.ts`, and reconciles `lastDeath`.
 */
export async function recoverCorpse(
  bot: Bot,
  options: {
    store?: ObservationStore;
    targetPos?: { x: number; y: number; z: number };
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Corpse recovery cancelled." };
  }
  const death = options.store?.lastDeath;
  const dest = options.targetPos
    ? new Vec3(Math.floor(options.targetPos.x), Math.floor(options.targetPos.y), Math.floor(options.targetPos.z))
    : death?.pos?.clone() ?? null;
  if (!dest) {
    return { ok: false, summary: "No active death location recorded." };
  }

  const dist = bot.entity.position.distanceTo(dest);
  if (dist > 4.5) {
    const relay = computeChunkSafeTravelRelay(bot.entity.position, dest, 48);
    await navigateToGoal(
      bot,
      relay.isFinal
        ? new goals.GoalNear(dest.x, dest.y, dest.z, 2.5)
        : new goals.GoalNear(relay.x, relay.y, relay.z, 3.0),
      { pace: "urgent", timeoutMs: 7_000, isCancelled: options.isCancelled },
    );
    options.markProgress?.();
    if (options.isCancelled() || !bot.entity) {
      return { ok: false, summary: "Corpse recovery interrupted en route." };
    }
    if (bot.entity.position.distanceTo(dest) > 10) {
      return {
        ok: true,
        summary: `Advanced toward corpse at (${dest.x},${dest.y},${dest.z}); ${bot.entity.position.distanceTo(dest).toFixed(1)}m remaining.`,
        data: { arrived: false, remaining_m: Number(bot.entity.position.distanceTo(dest).toFixed(1)) },
      };
    }
  }

  const GRAVE_ENTITY_NAMES = new Set([
    "armor_stand",
    "interaction",
    "item_display",
    "text_display",
  ]);
  const GRAVE_BLOCK_NAMES = new Set([
    "player_head",
    "player_wall_head",
    "chest",
    "trapped_chest",
    "barrel",
    "shulker_box",
  ]);

  const countTotalItems = () => {
    const inv = readInventory(bot, options.store?.inventory);
    let total = 0;
    for (const c of Object.values(inv.totals)) total += c;
    total += inv.armor.length;
    if (inv.offhand) total += inv.offhand.count;
    return total;
  };

  const lootOpenGraveWindow = async (): Promise<number> => {
    const win = bot.currentWindow;
    if (!win || typeof win.inventoryStart !== "number" || win.inventoryStart <= 0) return 0;
    let looted = 0;
    for (let slot = 0; slot < win.inventoryStart; slot++) {
      if (options.isCancelled() || !bot.currentWindow) break;
      if (!win.slots[slot]) continue;
      try {
        await bot.clickWindow(slot, 0, 1);
        looted++;
        await delay(50);
      } catch {
        // Ignore locked/filler GUI decoration slots.
      }
    }
    if (bot.currentWindow) {
      try {
        bot.closeWindow(bot.currentWindow);
      } catch {
        // Ignore close errors.
      }
      await delay(100);
    }
    return looted;
  };

  // Step 1: Universal grave/corpse interaction (supports AxGraves, Graves, AngelChest, death chests
  // and vanilla skulls/containers without hardcoding any plugin name).
  let graveLootedCount = 0;
  const itemsBeforeGrave = countTotalItems();
  const findNearbyGraveEntities = () =>
    Object.values(bot.entities ?? {})
      .filter(
        (e) =>
          Boolean(e) &&
          e.isValid &&
          e.id !== bot.entity.id &&
          e.name &&
          GRAVE_ENTITY_NAMES.has(e.name) &&
          e.position.distanceTo(dest) <= 4.0,
      )
      .sort((a, b) => a.position.distanceTo(dest) - b.position.distanceTo(dest));

  const graveEntities = findNearbyGraveEntities();
  for (const graveEntity of graveEntities.slice(0, 3)) {
    if (options.isCancelled() || !bot.entity) break;
    if (graveEntity.position.distanceTo(bot.entity.position) > 2.8) {
      await navigateToGoal(
        bot,
        new goals.GoalNear(graveEntity.position.x, graveEntity.position.y, graveEntity.position.z, 2.0),
        { pace: "urgent", timeoutMs: 2_500, isCancelled: options.isCancelled },
      );
    }
    if (options.isCancelled() || !bot.entity) break;
    await aimImmediate(bot, graveEntity.position.offset(0, 1.4, 0));
    const sendInteractAt = async (sneaking: boolean) => {
      const client = (bot as unknown as { _client?: { write?: (name: string, payload: unknown) => void } })._client;
      if (client?.write) {
        // Armor stands / packet graves (AxGraves, Graves, etc.) require `mouse: 2` (INTERACT_AT)
        // and explicit `sneaking` bit (`bot.activateEntity` hardcodes `mouse: 0, sneaking: false`).
        client.write("use_entity", {
          target: graveEntity.id,
          mouse: 2,
          x: 0,
          y: 1.4,
          z: 0,
          hand: 0,
          sneaking,
        });
        client.write("use_entity", {
          target: graveEntity.id,
          mouse: 0,
          hand: 0,
          sneaking,
        });
      } else {
        await bot.activateEntity(graveEntity);
      }
    };
    // Try Sneak + Right-Click first (instant-pickup convention in AxGraves / Graves).
    try {
      bot.setControlState("sneak", true);
      await delay(80);
      await sendInteractAt(true);
      await delay(350);
    } catch {
      // Ignore interact rejections on display-only sub-entities.
    } finally {
      try {
        bot.setControlState("sneak", false);
      } catch {
        // Ignore disconnect errors.
      }
    }
    if (bot.currentWindow) {
      graveLootedCount += await lootOpenGraveWindow();
    }
    if (countTotalItems() > itemsBeforeGrave || graveLootedCount > 0) {
      options.markProgress?.();
      break;
    }
    // Fallback: normal Right-Click (opens grave inventory GUI on servers without shift-pickup).
    if (!options.isCancelled() && bot.entities[graveEntity.id]) {
      try {
        await sendInteractAt(false);
        await delay(350);
      } catch {
        // Ignore interact rejections.
      }
      if (bot.currentWindow) {
        graveLootedCount += await lootOpenGraveWindow();
      }
      if (countTotalItems() > itemsBeforeGrave || graveLootedCount > 0) {
        options.markProgress?.();
        break;
      }
    }
  }

  // Step 1b: Also check for physical death-chest / skull block at death site if nothing recovered yet.
  if (countTotalItems() <= itemsBeforeGrave && !options.isCancelled() && bot.entity) {
    const graveBlock = bot.findBlock({
      point: dest,
      maxDistance: 3,
      matching: (b) => Boolean(b) && GRAVE_BLOCK_NAMES.has(b.name),
    });
    if (graveBlock) {
      if (graveBlock.position.distanceTo(bot.entity.position) > 3.2) {
        await navigateToGoal(
          bot,
          new goals.GoalNear(graveBlock.position.x, graveBlock.position.y, graveBlock.position.z, 2.2),
          { pace: "urgent", timeoutMs: 2_500, isCancelled: options.isCancelled },
        );
      }
      if (!options.isCancelled() && bot.entity) {
        try {
          bot.setControlState("sneak", true);
          await delay(80);
          await bot.activateBlock(graveBlock);
          await delay(320);
        } catch {
          // Ignore activateBlock errors.
        } finally {
          try {
            bot.setControlState("sneak", false);
          } catch {
            // Ignore disconnect errors.
          }
        }
        if (bot.currentWindow) {
          graveLootedCount += await lootOpenGraveWindow();
        }
        if (countTotalItems() <= itemsBeforeGrave && !options.isCancelled()) {
          try {
            await bot.activateBlock(graveBlock);
            await delay(320);
          } catch {
            // Ignore activateBlock errors.
          }
          if (bot.currentWindow) {
            graveLootedCount += await lootOpenGraveWindow();
          }
        }
        if (countTotalItems() > itemsBeforeGrave || graveLootedCount > 0) {
          options.markProgress?.();
        }
      }
    }
  }

  // Step 2: Batch-sweep all vanilla ground dropped items within 9.5m of the death site in one loop!
  let collectedPasses = 0;
  for (let pass = 0; pass < 16; pass++) {
    if (options.isCancelled() || !bot.entity) break;
    const nearbyDrops = findNearbyDrops(bot, options.store ?? ({ entityRef: () => null } as unknown as ObservationStore), 10)
      .filter((d) => d.pos.distanceTo(dest) <= 9.5);
    if (nearbyDrops.length === 0) break;
    const nextDrop = nearbyDrops[0]!;
    await navigateToGoal(
      bot,
      new goals.GoalNear(nextDrop.pos.x, nextDrop.pos.y, nextDrop.pos.z, 0.9),
      { pace: "urgent", timeoutMs: 2_200, isCancelled: options.isCancelled },
    );
    await delay(140);
    collectedPasses++;
    options.markProgress?.();
  }

  // Step 3: Reconcile recovery BEFORE equipping so an interruption during armor equip never leaves
  // `lastDeath.recovered === false` after the grave/drops were already collected!
  const itemsGained = Math.max(0, countTotalItems() - itemsBeforeGrave);
  const remainingDropsNearDeath = findNearbyDrops(
    bot,
    options.store ?? ({ entityRef: () => null } as unknown as ObservationStore),
    10,
  ).filter((d) => d.pos.distanceTo(dest) <= 9.5).length;

  if (death && remainingDropsNearDeath === 0) {
    death.recovered = true;
    options.store?.worldRecord.removeLandmark("last_death");
  }

  // Step 4: Auto re-equip all recovered armor, shield, and totem immediately!
  const equipped = await syncCombatEquipment(bot, options.isCancelled);

  return {
    ok: true,
    summary:
      remainingDropsNearDeath === 0
        ? `Recovered corpse gear at (${dest.x},${dest.y},${dest.z}) (gained=${itemsGained} item(s), grave_slots=${graveLootedCount}, sweeps=${collectedPasses}; equipped: ${equipped.join(", ") || "unchanged"}).`
        : `Swept corpse drops (${remainingDropsNearDeath} drop(s) still nearby; gained=${itemsGained}; equipped: ${equipped.join(", ") || "unchanged"}).`,
    data: {
      arrived: true,
      items_gained: itemsGained,
      grave_slots_looted: graveLootedCount,
      sweeps: collectedPasses,
      equipped,
      remaining_drops: remainingDropsNearDeath,
      recovered: remainingDropsNearDeath === 0,
    },
  };
}

/**
 * Companion emergency aid (`aid_heal:<player>`): splashes a healing/regeneration potion near an
 * injured teammate OR tosses surplus golden apple / high-saturation food directly to them.
 */
export async function aidTeammate(
  bot: Bot,
  playerName: string,
  options: {
    store?: ObservationStore;
    isCancelled: () => boolean;
    markProgress?: () => void;
    onGiftTossed?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Companion aid cancelled." };
  }
  const player = bot.players[playerName]?.entity;
  if (!player) {
    return { ok: false, summary: `Teammate ${playerName} is not visible nearby.` };
  }

  const carried = readCarriedItems(bot);
  // 1. Prefer splash healing/regeneration potion if available and within 6m.
  const splashPotion = carried.find((i) => i.name === "splash_potion");
  if (splashPotion) {
    if (player.position.distanceTo(bot.entity.position) > 4.5) {
      await navigateToGoal(
        bot,
        new goals.GoalNear(player.position.x, player.position.y, player.position.z, 3.2),
        { pace: "urgent", timeoutMs: 4_000, isCancelled: options.isCancelled },
      );
    }
    if (options.isCancelled() || !bot.entity) return { ok: false, summary: "Companion aid interrupted." };
    await bot.equip(splashPotion, "hand").catch(() => {});
    await aimImmediate(bot, player.position.offset(0, 0.3, 0));
    bot.activateItem();
    await delay(100);
    bot.deactivateItem();
    options.markProgress?.();
    return { ok: true, summary: `Threw splash potion to aid ${playerName}.`, data: { player: playerName, item: "splash_potion" } };
  }

  // 2. Otherwise toss surplus golden apple or best safe food directly to the teammate.
  const foodToGive =
    carried.some((i) => i.name === "golden_apple")
      ? "golden_apple"
      : findBestSafeFood(bot, carried);
  if (!foodToGive) {
    return { ok: false, summary: "No healing potion or safe food available to share." };
  }
  return giveItemToPlayer(bot, {
    player: playerName,
    target: foodToGive,
    count: 1,
    store: options.store,
    isCancelled: options.isCancelled,
    markProgress: options.markProgress,
    onGiftTossed: options.onGiftTossed,
  });
}
