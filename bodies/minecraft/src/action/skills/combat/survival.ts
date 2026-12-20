/**
 * Tier-1 Substrate A Skill (`action/skills/survival.ts`) — Critical self-preservation,
 * S0/S1 physical rescue primitives (`startAscent`, `escapeLava`,
 * `executeShieldBrace`), fire/hazard extinguishing, always-edible consumables, tactical
 * reposition/retreat and companion healing aid.
 *
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { HAZARD_BLOCK_NAMES, isAirBlock } from "../../../knowledge/blocks.js";
import { findBestSafeFood } from "../../../knowledge/items.js";
import { beneficialSplash, extractItemRichInfo } from "../../../observation/decode/items.js";
import { hasLineOfSightBetween } from "../../../observation/read/tactical_terrain.js";
import { readCarriedItems } from "../../../observation/read/inventory.js";
import { findNearestHostiles } from "../../../observation/read/threats.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
import { aimAnglesImmediate, aimImmediate } from "../../kinematics.js";
import { giveItemToPlayer } from "../logistics/inventory_ops.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { applyBucket } from "./cushion.js";
import { withTerrainRole } from "../../terrain.js";
import { readSelfCombatVitals } from "../../../observation/read/self.js";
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

const ESCAPE_DIRECTIONS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [-1, -1],
  [1, -1],
  [-1, 1],
] as const;

function isPassableLandingCell(bot: Bot, point: Vec3): boolean {
  const block = bot.blockAt(point);
  if (!block) return false;
  if (HAZARD_BLOCK_NAMES.has(block.name)) return false;
  return isAirBlock(block.name) || block.name === "water" || block.boundingBox === "empty";
}

function isSafeEscapeLanding(bot: Bot, feet: Vec3): boolean {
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
    if (current.dist > 0 && isSafeEscapeLanding(bot, current.pos)) {
      return current.pos;
    }
    if (current.dist >= maxRadius) continue;

    for (const [dx, dz] of ESCAPE_DIRECTIONS) {
      for (const dy of [0, 1, -1]) {
        const next = current.pos.offset(dx, dy, dz);
        const k = key(next);
        if (visited.has(k)) continue;
        visited.add(k);

        if (isSafeEscapeLanding(bot, next)) {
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
      if (!isSafeEscapeLanding(bot, landing)) {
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

/** Physical escape, extinguishing and recovering a bucket each need their own evidence. */
export async function extinguishSelf(
  bot: Bot,
  options: { isCancelled: () => boolean; markProgress?: () => void },
): Promise<BlockActionOutcome> {
  const stopped = () => options.isCancelled() || !bot.entity;
  const cancelled = { ok: false, summary: "Extinguish cancelled." };
  if (stopped()) return cancelled;
  const contact = () => {
    const feet = bot.entity.position.floored();
    return [feet, feet.offset(0, -1, 0)].some((pos) =>
      HAZARD_BLOCK_NAMES.has(bot.blockAt(pos)?.name ?? ""),
    );
  };
  const burning = () => readSelfCombatVitals(bot).on_fire;
  const startedInContact = contact();
  const startedOnFire = burning();
  if (!startedInContact && !startedOnFire)
    return { ok: true, summary: "No active fire or hazardous contact observed." };

  if (startedInContact) {
    const feet = bot.entity.position.floored();
    const exits = ESCAPE_DIRECTIONS.map(([dx, dz]) => feet.offset(dx, 0, dz))
      .filter((pos) => isSafeEscapeLanding(bot, pos))
      .map((pos) => new goals.GoalBlock(pos.x, pos.y, pos.z));
    if (exits.length)
      await navigateToGoal(bot, new goals.GoalCompositeAny(exits), {
        pace: "urgent",
        timeoutMs: 2_000,
        isCancelled: stopped,
      });
    if (stopped()) return cancelled;
  }

  let water: { placed: boolean; recovered: boolean } | undefined;
  if (burning() && !String(bot.game?.dimension).includes("nether")) {
    const bucket = readCarriedItems(bot).find((i) => i.name === "water_bucket");
    if (bucket && bot.entity.onGround) {
      await bot.equip(bucket, "hand").catch(() => {});
      if (stopped()) return cancelled;
      await aimAnglesImmediate(bot, bot.entity.yaw, -Math.PI / 2);
      if (stopped()) return cancelled;
      const feet = bot.entity.position.floored();
      if (
        burning() &&
        bot.heldItem?.name === bucket.name &&
        isAirBlock(bot.blockAt(feet)?.name) &&
        bot.blockAt(feet.offset(0, -1, 0))?.boundingBox === "block"
      ) {
        water = await withTerrainRole("cushion", () => applyBucket(bot, feet, bucket.name, stopped));
      }
    }
    if (stopped()) return cancelled;
    if (!water && burning()) {
      const nearby = bot.findBlock({ matching: (b) => b?.name === "water", maxDistance: 8 });
      if (nearby) {
        const { x, y, z } = nearby.position;
        await navigateToGoal(bot, new goals.GoalBlock(x, y, z), {
          pace: "urgent",
          timeoutMs: 3_500,
          isCancelled: stopped,
        });
      }
    }
  }
  if (stopped()) return cancelled;
  const onFire = burning();
  const exposed = contact();
  if ((startedOnFire && !onFire) || (startedInContact && !exposed)) options.markProgress?.();
  const outcome = onFire
    ? "Still burning."
    : exposed
      ? "Still touching a hazard."
      : "Clear of fire and contact hazards.";
  const bucket = !water
    ? ""
    : water.recovered
      ? " Recovered the water."
      : water.placed
        ? " Water placed. Recovery unconfirmed."
        : " Water placement unconfirmed.";
  return { ok: !onFire && !exposed, summary: outcome + bucket };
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
    desiredDistance: goalMode === "retreat" ? 18 : 8,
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
