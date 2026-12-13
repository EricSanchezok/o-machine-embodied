/**
 * Action Skill (`action/skills/combat.ts`) — Weapon-speed-accurate melee & ranged combat bursts
 * with off-hand shield blocking, LOS + creeper safety checks, and honest success reporting.
 *
 * Responsibility: Execute short, cancellable melee/ranged combat bursts against a selected hostile.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or choose when
 * to fight vs flee (`policy/*`).
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";

import { RANGED_HOSTILE_NAMES } from "../../knowledge/entities.js";
import { findBestWeaponName } from "../../observation/read/sensors.js";
import { readSight } from "../../observation/read/sight.js";
import { delay } from "../../shared/timing.js";
import { smoothLookAt } from "../kinematics.js";
import { equipBestArmorAndShield } from "./inventory_ops.js";
import { buildDoorAwareMovements } from "./navigation.js";

const { goals } = pathfinderPkg;

const ARROW_ITEM_NAMES = new Set(["arrow", "spectral_arrow", "tipped_arrow"]);

export interface CombatEffectCallbacks {
  markProgress?: () => void;
  onCombatSwing?: (targetPos: { x: number; y: number; z: number }) => void;
  onArrowShot?: (
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
  ) => void;
}

/**
 * Returns realistic Minecraft 1.21.4 weapon attack cooldowns (ms) with a small server-tick margin
 * so axes/tridents deal full charged damage instead of spam-clicking at 20% strength.
 */
export function getWeaponAttackCooldownMs(weaponName: string | null | undefined): number {
  if (!weaponName) return 320;
  if (weaponName.endsWith("_sword")) return 650;
  if (weaponName === "trident") return 940;
  if (weaponName === "mace") return 1_680;
  if (weaponName.endsWith("_axe")) {
    if (weaponName.startsWith("wooden_") || weaponName.startsWith("stone_")) return 1_280;
    if (weaponName.startsWith("iron_")) return 1_140;
    return 1_030;
  }
  if (weaponName.endsWith("_pickaxe")) return 860;
  if (weaponName.endsWith("_shovel")) return 1_020;
  return 450;
}

function hasAnyArrow(bot: Bot): boolean {
  return bot.inventory.items().some((item) => ARROW_ITEM_NAMES.has(item.name));
}

function hasNearbyCreeper(bot: Bot, radius = 4.8): boolean {
  if (!bot.entity) return false;
  const origin = bot.entity.position;
  return Object.values(bot.entities ?? {}).some(
    (e) =>
      Boolean(e) &&
      e.isValid &&
      e.name === "creeper" &&
      e.position.distanceTo(origin) <= radius,
  );
}

/**
 * Executes a short, interruptible combat burst against `entityId`.
 * Returns `true` if a combat action (bow shot, creeper kite, or melee strike / target defeat)
 * actually executed, and `false` if aborted or target could not be engaged.
 */
export async function engageHostileBurst(
  bot: Bot,
  options: {
    entityId: number;
    mobName: string;
    isCancelled: () => boolean;
    callbacks?: CombatEffectCallbacks;
  },
): Promise<boolean> {
  const { entityId, mobName, isCancelled, callbacks } = options;
  const pathfinder = (
    bot as unknown as {
      pathfinder?: {
        setMovements?: (movements: unknown) => void;
        setGoal: (goal: unknown, dynamic?: boolean) => void;
      };
    }
  ).pathfinder;

  await equipBestArmorAndShield(bot, isCancelled);
  if (isCancelled() || !bot.entity) return false;

  const bestWeaponName = findBestWeaponName(bot);
  if (bestWeaponName) {
    const weaponItem = bot.inventory.items().find((item) => item.name === bestWeaponName);
    if (weaponItem) await bot.equip(weaponItem, "hand").catch(() => {});
  }
  if (isCancelled() || !bot.entity) return false;

  const targetEntity = bot.entities[entityId];
  if (!targetEntity || !targetEntity.isValid) return false;

  const isRangedEnemy = RANGED_HOSTILE_NAMES.has(mobName);
  const bowItem = bot.inventory.items().find((item) => item.name === "bow");
  const initialDistance = targetEntity.position.distanceTo(bot.entity.position);
  const initialAimPoint = targetEntity.position.offset(
    0,
    (targetEntity.height ?? 1.8) * 0.72 +
      Math.min(1.6, 0.015 * initialDistance * initialDistance),
    0,
  );

  // Only draw a bow when arrows exist, sightline is unobstructed, and no creeper is in blast range.
  const canDrawBowSafely =
    Boolean(bowItem) &&
    hasAnyArrow(bot) &&
    !hasNearbyCreeper(bot, 4.5) &&
    readSight(bot, targetEntity.position.offset(0, (targetEntity.height ?? 1.8) * 0.65, 0), false)
      .collision_blocked !== true;

  const shouldUseRangedBow =
    canDrawBowSafely &&
    ((mobName === "creeper" && initialDistance >= 4.5 && initialDistance <= 20) ||
      (isRangedEnemy && initialDistance >= 6.0 && initialDistance <= 20));

  if (shouldUseRangedBow && bowItem) {
    await bot.equip(bowItem, "hand").catch(() => {});
    if (isCancelled() || !bot.entity) return false;
    await smoothLookAt(bot, initialAimPoint, { speed: "snappy", isCancelled }).catch(() => {});
    if (isCancelled() || !bot.entity) return false;

    let released = false;
    bot.activateItem();
    try {
      const drawDeadline = Date.now() + 920;
      while (!isCancelled() && Date.now() < drawDeadline) {
        if (hasNearbyCreeper(bot, 4.2)) {
          return false;
        }
        await delay(60);
      }
      if (isCancelled() || !bot.entity) return false;

      const updatedEntity = bot.entities[entityId];
      let releaseAimPoint = initialAimPoint;
      if (updatedEntity && updatedEntity.isValid) {
        const currentDistance = updatedEntity.position.distanceTo(bot.entity.position);
        releaseAimPoint = updatedEntity.position.offset(
          0,
          (updatedEntity.height ?? 1.8) * 0.72 +
            Math.min(1.6, 0.015 * currentDistance * currentDistance),
          0,
        );
        await smoothLookAt(bot, releaseAimPoint, { speed: "snappy", isCancelled }).catch(() => {});
        if (isCancelled() || !bot.entity) return false;
      }
      bot.deactivateItem();
      released = true;
      callbacks?.markProgress?.();
      callbacks?.onArrowShot?.(
        {
          x: bot.entity.position.x,
          y: bot.entity.position.y + 1.48,
          z: bot.entity.position.z,
        },
        { x: releaseAimPoint.x, y: releaseAimPoint.y, z: releaseAimPoint.z },
      );
      return true;
    } finally {
      if (!released) {
        try {
          bot.deactivateItem();
        } catch {
          // Ignore bow cancel errors.
        }
      }
    }
  }

  // Creeper without bow: kite out of blast radius cleanly.
  if (mobName === "creeper") {
    if (!pathfinder) return false;
    pathfinder.setMovements?.(
      buildDoorAwareMovements(bot, "urgent", { allowOpenClosedDoors: false, allowDig: false }),
    );
    bot.setControlState("sprint", true);
    pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(targetEntity, 11)), true);
    try {
      const kiteDeadline = Date.now() + 1_500;
      while (!isCancelled() && Date.now() < kiteDeadline) {
        callbacks?.markProgress?.();
        await delay(120);
      }
      return !isCancelled();
    } finally {
      if (!isCancelled()) {
        pathfinder.setGoal(null);
        bot.setControlState("sprint", false);
      }
    }
  }

  const hasShieldEquipped = bot.inventory.slots[45]?.name === "shield";
  const attackCooldownMs = getWeaponAttackCooldownMs(bot.heldItem?.name ?? bestWeaponName);
  let shieldRaised = false;
  let engagedAnyAction = false;

  const setShield = (raise: boolean) => {
    if (!hasShieldEquipped || shieldRaised === raise) return;
    try {
      if (raise) bot.activateItem(true);
      else bot.deactivateItem();
      shieldRaised = raise;
    } catch {
      // Ignore shield state errors.
    }
  };

  pathfinder?.setMovements?.(
    buildDoorAwareMovements(bot, "urgent", { allowOpenClosedDoors: true, allowDig: false }),
  );
  pathfinder?.setGoal(new goals.GoalFollow(targetEntity, 2.2), true);
  if (isRangedEnemy && hasShieldEquipped && initialDistance > 3.6) {
    setShield(true);
  }

  const burstDeadlineMs = Date.now() + 2_600;
  try {
    while (!isCancelled() && Date.now() < burstDeadlineMs && bot.entity) {
      const liveEntity = bot.entities[entityId];
      if (!liveEntity || !liveEntity.isValid) {
        engagedAnyAction = true;
        break;
      }
      const distance = liveEntity.position.distanceTo(bot.entity.position);
      if (distance <= 3.4) {
        setShield(false);
        await smoothLookAt(
          bot,
          liveEntity.position.offset(0, (liveEntity.height ?? 1.8) * 0.75, 0),
          { speed: "snappy", isCancelled },
        ).catch(() => {});
        if (isCancelled() || !bot.entity) break;
        bot.attack(liveEntity);
        engagedAnyAction = true;
        callbacks?.markProgress?.();
        callbacks?.onCombatSwing?.({
          x: liveEntity.position.x,
          y: liveEntity.position.y + (liveEntity.height ?? 1.8) * 0.55,
          z: liveEntity.position.z,
        });
        if (isRangedEnemy && hasShieldEquipped) {
          setShield(true);
        }
        const waitUntil = Date.now() + attackCooldownMs;
        while (!isCancelled() && Date.now() < waitUntil) {
          await delay(80);
        }
      } else {
        if (isRangedEnemy && hasShieldEquipped) {
          setShield(true);
        }
        await delay(140);
      }
    }
  } finally {
    if (!isCancelled()) {
      setShield(false);
      pathfinder?.setGoal(null);
    }
  }

  return engagedAnyAction;
}
