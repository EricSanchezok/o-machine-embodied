/**
 * Action Skill (`action/skills/combat.ts`) — Combat burst (bow ranged aiming, melee weapon +
 * off-hand shield blocking, creeper standoff) and tactical threat-evasion primitives.
 *
 * Responsibility: Execute short, cancellable melee/ranged combat bursts and threat evasion.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or choose when
 * to fight vs flee (`policy/*`).
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import type { Vec3 } from "vec3";

import {
  countInventoryItem,
  findBestWeaponName,
  findNearestHostiles,
  type HostileInfo,
} from "../../observation/read/sensors.js";
import { delay } from "../../shared/timing.js";
import { equipBestArmorAndShield } from "./items.js";
import { buildDoorAwareMovements } from "./navigation.js";

const { goals } = pathfinderPkg;

export interface CombatEffectCallbacks {
  onCombatSwing?: (targetPos: { x: number; y: number; z: number }) => void;
  onArrowShot?: (
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
  ) => void;
}

/**
 * Executes a short, interruptible combat burst against `entityId` (ranged bow for creepers &
 * distant skeletons, melee weapon + off-hand shield for close threats, safe kiting for creepers
 * when unarmed with a bow).
 */
export async function engageHostileBurst(
  bot: Bot,
  options: {
    entityId: number;
    mobName: string;
    isCancelled: () => boolean;
    callbacks?: CombatEffectCallbacks;
  },
): Promise<void> {
  const { entityId, mobName, isCancelled, callbacks } = options;
  const pathfinder = (
    bot as unknown as {
      pathfinder?: { setGoal: (goal: unknown, dynamic?: boolean) => void };
    }
  ).pathfinder;

  await equipBestArmorAndShield(bot, isCancelled);
  if (isCancelled()) return;
  const bestWeaponName = findBestWeaponName(bot);
  if (bestWeaponName) {
    const weaponItem = bot.inventory.items().find((item) => item.name === bestWeaponName);
    if (weaponItem) await bot.equip(weaponItem, "hand").catch(() => {});
  }
  if (isCancelled()) return;

  const targetEntity = bot.entities[entityId];
  if (!targetEntity) return;

  const bowItem = bot.inventory.items().find((item) => item.name === "bow");
  const hasArrows = countInventoryItem(bot, "arrow") > 0;
  const initialDistance = targetEntity.position.distanceTo(bot.entity.position);
  const shouldUseRangedBow =
    Boolean(bowItem && hasArrows) &&
    ((mobName === "creeper" && initialDistance >= 4.0 && initialDistance <= 18) ||
      ((mobName === "skeleton" || mobName === "stray" || mobName === "bogged") &&
        initialDistance >= 6.0 &&
        initialDistance <= 18));

  if (shouldUseRangedBow && bowItem) {
    await bot.equip(bowItem, "hand").catch(() => {});
    if (isCancelled()) return;
    const initialAimPoint = targetEntity.position.offset(
      0,
      (targetEntity.height ?? 1.8) * 0.72 +
        Math.min(1.6, 0.015 * initialDistance * initialDistance),
      0,
    );
    await bot.lookAt(initialAimPoint, true).catch(() => {});
    if (isCancelled()) return;
    bot.activateItem();
    await delay(920);
    if (!isCancelled()) {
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
        await bot.lookAt(releaseAimPoint, true).catch(() => {});
        if (isCancelled()) return;
      }
      bot.deactivateItem();
      callbacks?.onArrowShot?.(
        {
          x: bot.entity.position.x,
          y: bot.entity.position.y + 1.48,
          z: bot.entity.position.z,
        },
        { x: releaseAimPoint.x, y: releaseAimPoint.y, z: releaseAimPoint.z },
      );
    }
    return;
  }

  if (mobName === "creeper") {
    if (pathfinder) {
      bot.setControlState("sprint", true);
      pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(targetEntity, 11)), true);
      await delay(1_500);
      if (isCancelled()) return;
      pathfinder.setGoal(null);
      bot.setControlState("sprint", false);
    }
    return;
  }

  const hasShieldEquipped = bot.inventory.slots[45]?.name === "shield";
  pathfinder?.setGoal(new goals.GoalFollow(targetEntity, 2.2), true);

  const burstDeadlineMs = Date.now() + 2_400;
  while (!isCancelled() && Date.now() < burstDeadlineMs) {
    const liveEntity = bot.entities[entityId];
    if (!liveEntity || !liveEntity.isValid) break;
    const distance = liveEntity.position.distanceTo(bot.entity.position);
    if (distance <= 3.4) {
      if (hasShieldEquipped) {
        try {
          bot.deactivateItem();
        } catch {
          // Ignore shield drop errors.
        }
      }
      await bot.lookAt(liveEntity.position.offset(0, (liveEntity.height ?? 1.8) * 0.75, 0), true);
      if (isCancelled()) return;
      bot.attack(liveEntity);
      callbacks?.onCombatSwing?.({
        x: liveEntity.position.x,
        y: liveEntity.position.y + (liveEntity.height ?? 1.8) * 0.55,
        z: liveEntity.position.z,
      });
      if (
        hasShieldEquipped &&
        (mobName === "skeleton" || mobName === "stray" || mobName === "bogged")
      ) {
        try {
          bot.activateItem(true);
        } catch {
          // Ignore shield raise errors.
        }
      }
      await delay(620);
    } else {
      await delay(200);
    }
  }

  if (isCancelled()) return;
  if (hasShieldEquipped) {
    try {
      bot.deactivateItem();
    } catch {
      // Ignore shield drop errors.
    }
  }
  pathfinder?.setGoal(null);
}

/**
 * Sprints away from nearby hostile threats (or toward a nearby shelter) without opening closed
 * doors autonomously.
 */
export async function retreatFromThreats(
  bot: Bot,
  options: {
    hostiles: readonly HostileInfo[];
    shelterPosition: Vec3 | null;
    isCancelled: () => boolean;
  },
): Promise<string> {
  const { hostiles, shelterPosition, isCancelled } = options;
  const pathfinder = (
    bot as unknown as {
      pathfinder?: {
        setMovements: (movements: unknown) => void;
        setGoal: (goal: unknown, dynamic?: boolean) => void;
      };
    }
  ).pathfinder;
  if (!pathfinder || hostiles.length === 0) return "Area is clear";

  const botPosition = bot.entity.position;
  const closestThreat = hostiles[0]!;
  const closestEntity = bot.entities[closestThreat.id];

  pathfinder.setMovements(
    buildDoorAwareMovements(bot, "urgent", { allowOpenClosedDoors: false, allowDig: false }),
  );
  bot.setControlState("sprint", true);
  if (
    shelterPosition &&
    botPosition.distanceTo(shelterPosition) < 32 &&
    botPosition.distanceTo(shelterPosition) > 2.5
  ) {
    pathfinder.setGoal(
      new goals.GoalNear(shelterPosition.x, shelterPosition.y, shelterPosition.z, 1),
      true,
    );
  } else if (closestEntity) {
    pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(closestEntity, 18)), true);
  } else {
    const awayX = botPosition.x - closestThreat.pos.x;
    const awayZ = botPosition.z - closestThreat.pos.z;
    const awayLength = Math.hypot(awayX, awayZ) || 1;
    pathfinder.setGoal(
      new goals.GoalXZ(
        Math.round(botPosition.x + (awayX / awayLength) * 18),
        Math.round(botPosition.z + (awayZ / awayLength) * 18),
      ),
      true,
    );
  }

  const startedAtMs = unixNowMs();
  while (!isCancelled() && unixNowMs() - startedAtMs < 4_500) {
    await delay(250);
    if (unixNowMs() - startedAtMs < 1_500) continue;
    const liveHostiles = findNearestHostiles(bot, 20);
    if (liveHostiles.length === 0 || liveHostiles[0]!.distance > 16) break;
    if (shelterPosition && bot.entity.position.distanceTo(shelterPosition) <= 2.5) break;
  }

  if (!isCancelled()) {
    bot.setControlState("sprint", false);
    pathfinder.setGoal(null);
  }
  const remainingHostiles = findNearestHostiles(bot, 20);
  const nearestRemaining = remainingHostiles[0];
  return nearestRemaining && nearestRemaining.distance <= 10
    ? `Still evading ${nearestRemaining.name} (${nearestRemaining.distance.toFixed(1)}m)`
    : `Evaded ${closestThreat.name}`;
}
