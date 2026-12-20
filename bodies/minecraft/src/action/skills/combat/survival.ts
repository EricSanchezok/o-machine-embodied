/**
 * Tier-1 Substrate A Skill (`action/skills/survival.ts`) — Critical self-preservation,
 * S0/S1 physical rescue primitives (`startAscent`, `escapeLava`, `executeMlgFallSave`,
 * `executeShieldBrace`), fire/hazard extinguishing, always-edible consumables, tactical
 * reposition/retreat and companion healing aid.
 *
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { HAZARD_BLOCK_NAMES, isAirBlock, REPLACEABLE_BLOCK_NAMES } from "../../../knowledge/blocks.js";
import { findBestSafeFood } from "../../../knowledge/items.js";
import { beneficialSplash, extractItemRichInfo } from "../../../observation/decode/items.js";
import { hasLineOfSightBetween } from "../../../observation/read/tactical_terrain.js";
import { readCarriedItems } from "../../../observation/read/inventory.js";
import { findNearestHostiles } from "../../../observation/read/threats.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
import { aimAnglesImmediate, aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import { giveItemToPlayer } from "../logistics/inventory_ops.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { equipFallCushionItem } from "../primitives/loadout.js";
import { navigateToGoal } from "../primitives/navigation.js";
import { findUnblockableHazardPoints } from "./combat.js";
import { repositionTactically } from "./tactical_reposition.js";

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

/** Reposition and retreat differ in objective and time budget, not success criteria. */
export async function changeCombatPosition(
  bot: Bot,
  goalMode: "retreat" | "reposition",
  options: {
    store?: ObservationStore;
    partner?: string;
    isCancelled: () => boolean;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  const result = await repositionTactically(bot, {
    ...options,
    goalMode,
    desiredDistance: goalMode === "retreat" ? 18 : 9,
    timeoutMs: goalMode === "retreat" ? 3400 : 2200,
    avoidImpactPoints: findUnblockableHazardPoints(bot, options.store),
  });
  return {
    ok: result.ok,
    summary: result.summary,
    disposition: result.ok ? "ok" : "transient",
    data: { moved_m: result.movedM, ...result.evidence },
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
    autonomous?: boolean;
    isCancelled: () => boolean;
    markProgress?: () => void;
    onGiftTossed?: () => void;
    onSubmitted?: () => void;
    reserve?: Record<string, number>;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity || options.isCancelled()) {
    return { ok: false, summary: "Companion aid cancelled." };
  }
  const player = bot.players[playerName]?.entity;
  if (!player) {
    return { ok: false, summary: `Teammate ${playerName} is not visible nearby.` };
  }

  // An observation can stay visible for many frames. Consume its supply
  // opportunity only at the first actual throw. Explicit gifts remain separate.
  const currentInjury = () => {
    const store = options.store;
    const injury = store?.combat.recentInjury(playerName);
    if (injury?.victimRef && store?.entityRef(player.id, player.uuid) !== injury.victimRef) return;
    return injury;
  };
  const initial = currentInjury();
  if (options.autonomous && (!initial || initial.aidSubmitted))
    return { ok: false, summary: "No new injury needs supplies." };
  let submitted = false;
  function submitAid() {
    if (submitted) return;
    const injury = currentInjury();
    if (options.autonomous && (!injury || injury.aidSubmitted))
      throw Error("Aid already sent or injury no longer current.");
    options.onSubmitted?.();
    submitted = true;
    if (injury) injury.aidSubmitted = true;
  }

  const carried = readCarriedItems(bot);
  // 1. Prefer splash healing/regeneration potion if available and within 6m.
  const safeSplash = (item: unknown) =>
    beneficialSplash(extractItemRichInfo(item, undefined, 0, options.store?.getServerItemRegistries()));
  const free = (name: string) =>
    carried.reduce((n, i) => n + (i.name === name ? i.count : 0), 0) - (options.reserve?.[name] ?? 0);
  const splashPotion = free("splash_potion") > 0 && carried.find(safeSplash);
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
    if (options.isCancelled() || bot.players[playerName]?.entity !== player || !safeSplash(bot.heldItem))
      return { ok: false, summary: "Could not verify a beneficial potion and recipient." };
    const impact = player.position.offset(0, 0.3, 0);
    await aimImmediate(bot, impact);
    if (
      options.isCancelled() ||
      !bot.entity ||
      bot.players[playerName]?.entity !== player ||
      player.position.distanceTo(impact) > 1 ||
      bot.entity.position.distanceTo(impact) > 4.5 ||
      !safeSplash(bot.heldItem) ||
      !hasLineOfSightBetween(bot, bot.entity.position.offset(0, 1.5, 0), impact) ||
      findNearestHostiles(bot, 10, options.store).some((h) => h.pos.distanceTo(impact) <= 4)
    )
      return { ok: false, summary: "No clear, isolated splash area around the intended recipient." };
    submitAid();
    bot.activateItem();
    options.markProgress?.();
    return {
      ok: true,
      summary: `Threw a beneficial splash toward ${playerName}. Healing unconfirmed.`,
      data: { player: playerName, item: "splash_potion", partial: true, healing_observed: false },
    };
  }

  // 2. Otherwise toss surplus golden apple or best safe food directly to the teammate.
  const foodToGive =
    free("golden_apple") > 0
      ? "golden_apple"
      : findBestSafeFood(
          bot,
          carried.filter((item) => free(item.name) >= 2),
        );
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
    onSubmitted: submitAid,
  });
}
