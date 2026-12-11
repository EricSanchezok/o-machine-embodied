/**
 * Local 4 Hz (250 ms) System-0 spinal reflexes for `@omachine/body-minecraft`.
 *
 * Strictly scoped to undeniable life-saving emergencies (lava/fire escape, true drowning rescue,
 * point-blank creeper / vulnerable melee evasion) and equipment muscle memory (auto-equipping
 * strictly superior picked-up armor/shield). NEVER opens closed doors or overrides tactical
 * decisions — door state belongs to intentional movement, Jev, and Brain.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";

import { isHostileMob, NEUTRAL_MOB_NAMES, RANGED_HOSTILE_NAMES } from "./catalog.js";
import { buildDoorAwareMovements } from "./navigation.js";
import { armorRank, computeEffectiveOxygen, findBestWeaponName } from "./perception.js";

const { goals } = pathfinderPkg;

export interface ReflexCallbacks {
  isPreempting(): boolean;
  preempt(label: string, fn: () => Promise<void>): void;
  onCue(text: string): void;
}

const ARMOR_SLOTS: Array<{ slotIdx: number; suffix: string; dest: "head" | "torso" | "legs" | "feet" }> = [
  { slotIdx: 5, suffix: "_helmet", dest: "head" },
  { slotIdx: 6, suffix: "_chestplate", dest: "torso" },
  { slotIdx: 7, suffix: "_leggings", dest: "legs" },
  { slotIdx: 8, suffix: "_boots", dest: "feet" },
];

/**
 * Equips the best available armor pieces and off-hand shield from inventory.
 * Returns the list of newly equipped item names.
 */
export async function equipBestArmorAndShield(bot: Bot): Promise<string[]> {
  const equippedNow: string[] = [];
  const items = bot.inventory.items();

  for (const { slotIdx, suffix, dest } of ARMOR_SLOTS) {
    const current = bot.inventory.slots[slotIdx];
    const currentRank = current ? armorRank(current.name) : 0;
    const bestCandidate = items
      .filter((i) => i.name.endsWith(suffix) && armorRank(i.name) > currentRank)
      .sort((a, b) => armorRank(b.name) - armorRank(a.name))[0];
    if (bestCandidate) {
      await bot.equip(bestCandidate, dest).catch(() => {});
      equippedNow.push(bestCandidate.name);
    }
  }

  const offhand = bot.inventory.slots[45];
  if (!offhand || offhand.name !== "shield") {
    const shield = items.find((i) => i.name === "shield");
    if (shield) {
      await bot.equip(shield, "off-hand").catch(() => {});
      equippedNow.push("shield");
    }
  }

  return equippedNow;
}

/**
 * Starts the 4 Hz local survival reflex monitor for an active Mineflayer `bot`.
 * Automatically cleans up when `bot` disconnects or the returned stop handle is called.
 */
export function attachLocalReflexes(bot: Bot, cb: ReflexCallbacks): () => void {
  const pf = (
    bot as unknown as {
      pathfinder?: {
        setMovements?: (m: unknown) => void;
        setGoal: (goal: unknown, dynamic?: boolean) => void;
        stop: () => void;
      };
    }
  ).pathfinder;

  const setSafeReflexMovements = () => {
    // Strictly never dig walls and never push open closed doors during a spinal reflex!
    pf?.setMovements?.(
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
      void equipBestArmorAndShield(bot).then((names) => {
        if (names.length > 0) {
          cb.onCue(`Auto-equipped picked-up gear: ${names.join(", ")}`);
        }
      });
    }, 260);
  };
  bot.on("playerCollect", onPlayerCollect as (...args: unknown[]) => void);

  const timer = setInterval(() => {
    if (!bot.entity || bot.health <= 0 || cb.isPreempting()) return;
    const me = bot.entity.position;

    // 1. Lava / fire escape
    const inLava =
      Boolean((bot.entity as unknown as { isInLava?: boolean }).isInLava) ||
      bot.blockAt(me.floored())?.name === "lava";
    if (inLava) {
      cb.preempt("reflex:escape_lava", async () => {
        setSafeReflexMovements();
        bot.setControlState("jump", true);
        const safe = bot.findBlock({
          maxDistance: 8,
          matching: (b) => b.boundingBox === "block" && b.name !== "lava" && b.name !== "magma_block",
          useExtraInfo: (b) => {
            const a1 = bot.blockAt(b.position.offset(0, 1, 0))?.name ?? "";
            const a2 = bot.blockAt(b.position.offset(0, 2, 0))?.name ?? "";
            return (a1 === "air" || a1 === "cave_air") && (a2 === "air" || a2 === "cave_air");
          },
        });
        if (safe && pf) {
          pf.setGoal(new goals.GoalBlock(safe.position.x, safe.position.y + 1, safe.position.z));
        }
        await sleep(2_200);
        pf?.setGoal(null);
        bot.setControlState("jump", false);
      });
      return;
    }

    // 2. True drowning rescue (head submerged + oxygen < 10)
    const { oxygen, isSubmerged } = computeEffectiveOxygen(bot, me);
    if (isSubmerged && oxygen < 10) {
      cb.preempt("reflex:surface_air", async () => {
        bot.setControlState("jump", true);
        const deadline = Date.now() + 4_000;
        while (
          Date.now() < deadline &&
          bot.entity &&
          computeEffectiveOxygen(bot, bot.entity.position).isSubmerged
        ) {
          await sleep(200);
        }
        bot.setControlState("jump", false);
      });
      return;
    }

    // 3. Point-blank Creeper evasion (< 5.5m)
    const creeper = bot.nearestEntity(
      (e) => e.name === "creeper" && e.position.distanceTo(me) < 5.5 && Math.abs(e.position.y - me.y) < 4,
    );
    if (creeper && pf) {
      cb.preempt("reflex:evade_creeper", async () => {
        setSafeReflexMovements();
        cb.onCue(`Point-blank creeper (${creeper.position.distanceTo(me).toFixed(1)}m): sprinting away!`);
        bot.setControlState("sprint", true);
        pf.setGoal(new goals.GoalInvert(new goals.GoalFollow(creeper, 12)), true);
        await sleep(2_000);
        pf.setGoal(null);
        bot.setControlState("sprint", false);
      });
      return;
    }

    // 4. Point-blank melee hostile evasion (< 3.5m) when unarmed or low HP
    const vulnerable = (bot.health ?? 20) <= 10 || !findBestWeaponName(bot);
    if (vulnerable && pf) {
      const meleeMob = bot.nearestEntity(
        (e) =>
          Boolean(e.name) &&
          e.name !== "creeper" &&
          !NEUTRAL_MOB_NAMES.has(e.name!) &&
          isHostileMob(bot, e.name!) &&
          !RANGED_HOSTILE_NAMES.has(e.name!) &&
          e.position.distanceTo(me) < 3.5 &&
          Math.abs(e.position.y - me.y) < 3,
      );
      if (meleeMob) {
        cb.preempt("reflex:evade_melee", async () => {
          setSafeReflexMovements();
          cb.onCue(
            `Point-blank ${meleeMob.name} (${meleeMob.position.distanceTo(me).toFixed(1)}m) while vulnerable: sprinting away!`,
          );
          bot.setControlState("sprint", true);
          pf.setGoal(new goals.GoalInvert(new goals.GoalFollow(meleeMob, 14)), true);
          await sleep(2_000);
          pf.setGoal(null);
          bot.setControlState("sprint", false);
        });
      }
    }
  }, 250);

  const cleanup = () => {
    clearInterval(timer);
    bot.off("playerCollect", onPlayerCollect as (...args: unknown[]) => void);
  };
  bot.once("end", cleanup);
  return cleanup;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
