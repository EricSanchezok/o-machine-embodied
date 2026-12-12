/**
 * Layer 3 (`control/reflex.ts`) — Local 4 Hz (250 ms) System-0 spinal reflexes.
 *
 * Strictly scoped to undeniable life-saving emergencies (lava/fire escape, true drowning rescue,
 * point-blank creeper / vulnerable melee evasion) and equipment muscle memory (auto-equipping
 * strictly superior picked-up armor/shield). NEVER opens closed doors or overrides tactical
 * decisions — door state belongs to intentional movement, Jev, and Brain.
 *
 * Imports ONLY Layer 1 (`perception/*`) and Layer 2 (`motor/*`). Never imports `runtime/` or
 * peer L3 control modules.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";

import { equipBestArmorAndShield } from "../action/skills/items.js";
import { buildDoorAwareMovements } from "../action/skills/navigation.js";
import { isHostileMob, NEUTRAL_MOB_NAMES, RANGED_HOSTILE_NAMES } from "../knowledge/entities.js";
import { computeEffectiveOxygen, findBestWeaponName } from "../observation/read/sensors.js";

const { goals } = pathfinderPkg;

export interface ReflexCallbacks {
  isPreempting(): boolean;
  preempt(label: string, action: () => Promise<void>): void;
  onCue(text: string): void;
}

/**
 * Starts the 4 Hz local survival reflex monitor for an active Mineflayer `bot`.
 * Automatically cleans up when `bot` disconnects or the returned detach handle is called.
 */
export function attachLocalReflexes(bot: Bot, callbacks: ReflexCallbacks): () => void {
  const pathfinder = (
    bot as unknown as {
      pathfinder?: {
        setMovements?: (movements: unknown) => void;
        setGoal: (goal: unknown, dynamic?: boolean) => void;
        stop: () => void;
      };
    }
  ).pathfinder;

  const applySafeReflexMovements = () => {
    // Strictly never dig walls and never push open closed doors during a spinal reflex.
    pathfinder?.setMovements?.(
      buildDoorAwareMovements(bot, "urgent", {
        allowOpenClosedDoors: false,
        allowDig: false,
      }),
    );
  };

  // Muscle memory: auto-equip strictly superior armor/shield shortly after collecting any drop.
  const onPlayerCollect = (collector: { id?: number }) => {
    if (!bot.entity || collector.id !== bot.entity.id) return;
    setTimeout(() => {
      if (!bot.entity) return;
      void equipBestArmorAndShield(bot).then((equippedNames) => {
        if (equippedNames.length > 0) {
          callbacks.onCue(`Auto-equipped picked-up gear: ${equippedNames.join(", ")}`);
        }
      });
    }, 260);
  };
  bot.on("playerCollect", onPlayerCollect as (...args: unknown[]) => void);

  const reflexTimer = setInterval(() => {
    if (!bot.entity || bot.health <= 0 || callbacks.isPreempting()) return;
    const botPosition = bot.entity.position;

    // 1. Lava / fire escape
    const inLava =
      Boolean((bot.entity as unknown as { isInLava?: boolean }).isInLava) ||
      bot.blockAt(botPosition.floored())?.name === "lava";
    if (inLava) {
      callbacks.preempt("reflex:escape_lava", async () => {
        applySafeReflexMovements();
        bot.setControlState("jump", true);
        const safeLanding = bot.findBlock({
          maxDistance: 8,
          matching: (block) =>
            block.boundingBox === "block" && block.name !== "lava" && block.name !== "magma_block",
          useExtraInfo: (block) => {
            const air1 = bot.blockAt(block.position.offset(0, 1, 0))?.name ?? "";
            const air2 = bot.blockAt(block.position.offset(0, 2, 0))?.name ?? "";
            return (air1 === "air" || air1 === "cave_air") && (air2 === "air" || air2 === "cave_air");
          },
        });
        if (safeLanding && pathfinder) {
          pathfinder.setGoal(
            new goals.GoalBlock(
              safeLanding.position.x,
              safeLanding.position.y + 1,
              safeLanding.position.z,
            ),
          );
        }
        await delay(2_200);
        pathfinder?.setGoal(null);
        bot.setControlState("jump", false);
      });
      return;
    }

    // 2. True drowning rescue (head submerged + oxygen < 10)
    const { oxygen, isSubmerged } = computeEffectiveOxygen(bot, botPosition);
    if (isSubmerged && oxygen < 10) {
      callbacks.preempt("reflex:surface_air", async () => {
        bot.setControlState("jump", true);
        const deadlineMs = Date.now() + 4_000;
        while (
          Date.now() < deadlineMs &&
          bot.entity &&
          computeEffectiveOxygen(bot, bot.entity.position).isSubmerged
        ) {
          await delay(200);
        }
        bot.setControlState("jump", false);
      });
      return;
    }

    // 3. Point-blank Creeper evasion (< 5.5 m)
    const closeCreeper = bot.nearestEntity(
      (entity) =>
        entity.name === "creeper" &&
        entity.position.distanceTo(botPosition) < 5.5 &&
        Math.abs(entity.position.y - botPosition.y) < 4,
    );
    if (closeCreeper && pathfinder) {
      callbacks.preempt("reflex:evade_creeper", async () => {
        applySafeReflexMovements();
        callbacks.onCue(
          `Point-blank creeper (${closeCreeper.position.distanceTo(botPosition).toFixed(1)}m): sprinting away!`,
        );
        bot.setControlState("sprint", true);
        pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(closeCreeper, 12)), true);
        await delay(2_000);
        pathfinder.setGoal(null);
        bot.setControlState("sprint", false);
      });
      return;
    }

    // 4. Point-blank melee hostile evasion (< 3.5 m) when unarmed or low HP
    const isVulnerable = (bot.health ?? 20) <= 10 || !findBestWeaponName(bot);
    if (isVulnerable && pathfinder) {
      const closeMeleeMob = bot.nearestEntity(
        (entity) =>
          Boolean(entity.name) &&
          entity.name !== "creeper" &&
          !NEUTRAL_MOB_NAMES.has(entity.name!) &&
          isHostileMob(bot, entity.name!) &&
          !RANGED_HOSTILE_NAMES.has(entity.name!) &&
          entity.position.distanceTo(botPosition) < 3.5 &&
          Math.abs(entity.position.y - botPosition.y) < 3,
      );
      if (closeMeleeMob) {
        callbacks.preempt("reflex:evade_melee", async () => {
          applySafeReflexMovements();
          callbacks.onCue(
            `Point-blank ${closeMeleeMob.name} (${closeMeleeMob.position.distanceTo(botPosition).toFixed(1)}m) while vulnerable: sprinting away!`,
          );
          bot.setControlState("sprint", true);
          pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(closeMeleeMob, 14)), true);
          await delay(2_000);
          pathfinder.setGoal(null);
          bot.setControlState("sprint", false);
        });
      }
    }
  }, 250);

  const detach = () => {
    clearInterval(reflexTimer);
    bot.off("playerCollect", onPlayerCollect as (...args: unknown[]) => void);
  };
  bot.once("end", detach);
  return detach;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
