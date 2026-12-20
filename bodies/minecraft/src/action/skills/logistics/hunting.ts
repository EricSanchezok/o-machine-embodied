/**
 * Tier-1 Logistics Skill (`action/skills/logistics/hunting.ts`) — Combat & renewable mob-drop
 * resource acquisition (`hunt` verb).
 *
 * Responsibility:
 * - Resolve drop item names (`bone`, `string`, `leather`, `wool`, `milk_bucket`, etc.) or mob
 *   names into valid non-protected wild targets via `scanHuntablePrey`,
 * - Prefer renewable non-lethal extraction (`shears` on `sheep`, `bucket` on `cow`) when possible,
 * - Delegate hostile combat 100% to Substrate A (`meleeHostileBurst` / `shootHostileBurst`) + sweep loot drops cleanly.
 *
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";

import { resolveMobTargetsForItemOrEntity } from "../../../knowledge/resources.js";
import { countInventoryItem, readCarriedItems } from "../../../observation/read/inventory.js";
import { scanHuntablePrey } from "../../../observation/read/resources.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import { aimImmediate } from "../../kinematics.js";
import { meleeHostileBurst, type CombatEffectCallbacks } from "../combat/combat.js";
import { shootHostileBurst } from "../combat/ranged.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { equipBestMeleeWeapon, syncCombatEquipment } from "../primitives/loadout.js";
import { collectNearbyDrops, navigateToGoal } from "../primitives/navigation.js";

const { goals } = pathfinderPkg;

const HOSTILE_HUNT_MOBS = new Set([
  "skeleton",
  "stray",
  "bogged",
  "spider",
  "cave_spider",
  "creeper",
  "zombie",
  "husk",
  "drowned",
  "enderman",
  "blaze",
  "ghast",
  "magma_cube",
  "slime",
  "phantom",
  "guardian",
  "elder_guardian",
  "witch",
  "pillager",
  "vindicator",
  "hoglin",
  "piglin_brute",
  "wither_skeleton",
  "breeze",
]);

/**
 * Acquires mob-drop resources (`bone`, `string`, `leather`, `wool`, `milk_bucket`, `ender_pearl`,
 * etc.) or hunts a named mob species while strictly protecting named pets, tamed/leashed/baby
 * animals, villagers, golems, and fenced farm pens.
 */
export async function huntForResource(
  bot: Bot,
  options: {
    target?: string;
    entityId?: number;
    store?: ObservationStore;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    callbacks?: CombatEffectCallbacks;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled, store } = options;
  const rawTarget = options.target?.trim();
  if (!rawTarget && options.entityId === undefined) {
    return {
      ok: false,
      summary:
        "hunt requires 'target' (mob name like 'skeleton'/'cow' or drop item like 'bone'/'leather') or 'entity_id'.",
    };
  }

  let entity: Bot["entities"][number] | undefined;
  let extractItem: string | undefined;

  if (options.entityId !== undefined) {
    entity = bot.entities[options.entityId];
    if (!entity || !entity.isValid) {
      return { ok: false, summary: `Entity id=${options.entityId} is no longer nearby.` };
    }
  } else {
    const resolved = resolveMobTargetsForItemOrEntity(rawTarget!);
    extractItem = resolved.extractItem;
    const canExtractRenewable = Boolean(extractItem && countInventoryItem(bot, extractItem) > 0);
    const candidates = scanHuntablePrey(bot, resolved.entityNames, {
      maxDistance: 48,
      maxResults: 6,
      extractItem: canExtractRenewable ? extractItem : undefined,
      allowNonLethalProtected: canExtractRenewable,
    });
    if (candidates.length === 0) {
      return {
        ok: false,
        summary: `No valid wild prey matching '${rawTarget}' (${resolved.entityNames.join("/")}) found within 48m (named pets, babies, and fenced pens are protected).`,
      };
    }
    entity = bot.entities[candidates[0]!.entity_id];
  }

  if (!entity || !entity.isValid) {
    return { ok: false, summary: `Target '${rawTarget ?? options.entityId}' disappeared.` };
  }

  const mobName = (entity.name ?? "mob").toLowerCase();

  // 1. Renewable non-lethal extraction (milk cow / shear sheep) when holding required tool.
  if (extractItem && countInventoryItem(bot, extractItem) > 0) {
    if (bot.entity.position.distanceTo(entity.position) > 3.0) {
      await navigateToGoal(
        bot,
        new goals.GoalNear(entity.position.x, entity.position.y, entity.position.z, 2.2),
        { timeoutMs: 9_000, isCancelled },
      );
    }
    if (isCancelled() || !bot.entity || !entity.isValid) {
      return { ok: false, summary: "Renewable resource extraction cancelled." };
    }
    const tool = readCarriedItems(bot).find((i) => i.name === extractItem);
    if (tool) {
      await bot.equip(tool, "hand");
      await aimImmediate(bot, entity.position.offset(0, (entity.height ?? 1.2) * 0.6, 0));
      options.onSubmitted?.();
      await bot.activateEntity(entity);
      await delay(260);
      options.callbacks?.markProgress?.();
      await syncInventoryWithServer(bot, 220);
      await collectNearbyDrops(bot, entity.position, {
        store,
        maxRadius: 6,
        timeoutMs: 5_000,
        isCancelled,
        markProgress: options.callbacks?.markProgress,
      });
      return {
        ok: true,
        summary: `Renewably harvested from ${mobName} using ${extractItem} (non-lethal).`,
        data: { entity_id: entity.id, mob: mobName, mode: "renewable_extract", tool: extractItem },
      };
    }
  }

  // 2. Hostile mob hunting: reuse Substrate A (`shootHostileBurst` for aerial/ranged prey, `meleeHostileBurst` for CQC) + drop sweep!
  const lastKnownPos = entity.position.clone();
  if (HOSTILE_HUNT_MOBS.has(mobName)) {
    let killed = false;
    let engagedBursts = 0;
    const preferRangedHunt = mobName === "ghast" || mobName === "phantom" || mobName === "blaze";
    for (let burst = 0; burst < 6 && !isCancelled() && entity.isValid; burst++) {
      if (bot.health <= 8) {
        return {
          ok: false,
          summary: `Aborted hunting ${mobName} at low health (${Math.round(bot.health)}/20) to recover safely.`,
          data: { mob: mobName, hp: Math.round(bot.health), aborted_low_hp: true },
        };
      }
      if (!preferRangedHunt && bot.entity.position.distanceTo(entity.position) > 8) {
        await navigateToGoal(
          bot,
          new goals.GoalNear(entity.position.x, entity.position.y, entity.position.z, 4.5),
          { timeoutMs: 8_000, isCancelled },
        );
      }
      if (isCancelled() || !entity.isValid) break;
      lastKnownPos.set(entity.position.x, entity.position.y, entity.position.z);
      options.onSubmitted?.();
      let engaged = false;
      if (preferRangedHunt && bot.entity.position.distanceTo(entity.position) > 5) {
        const ranged = await shootHostileBurst(bot, {
          entityId: entity.id,
          mobName,
          store,
          isCancelled,
          callbacks: options.callbacks,
        });
        engaged = ranged.ok;
      }
      if (!engaged && entity.isValid && !isCancelled()) {
        const contact = await meleeHostileBurst(bot, {
          entityId: entity.id,
          mobName,
          store,
          isCancelled,
          callbacks: options.callbacks,
        });
        engaged = contact.damage_observed || contact.swings > 0;
      }
      if (engaged) engagedBursts++;
      if (!entity.isValid) {
        killed = true;
        break;
      }
      if (!engaged) break;
    }

    await delay(280);
    await collectNearbyDrops(bot, lastKnownPos, {
      store,
      maxRadius: 9,
      timeoutMs: 8_000,
      isCancelled,
      markProgress: options.callbacks?.markProgress,
    });
    await syncInventoryWithServer(bot, 220);

    return {
      ok: killed || engagedBursts > 0,
      summary: killed
        ? `Hunted ${mobName} and swept drops at (${Math.floor(lastKnownPos.x)},${Math.floor(lastKnownPos.y)},${Math.floor(lastKnownPos.z)}).`
        : `Engaged ${mobName} (${engagedBursts} burst(s)); target still alive.`,
      data: { mob: mobName, killed, bursts: engagedBursts, pos: lastKnownPos },
    };
  }

  // 3. Wild passive animal hunt (cow/pig/chicken/sheep/squid — already filtered for pets/babies/pens!).
  await syncCombatEquipment(bot, isCancelled, { preserveElytra: true });
  await equipBestMeleeWeapon(bot, isCancelled, mobName);

  let swings = 0;
  const deadline = Date.now() + 14_000;
  while (!isCancelled() && bot.entity && entity.isValid && Date.now() < deadline) {
    lastKnownPos.set(entity.position.x, entity.position.y, entity.position.z);
    const dist = bot.entity.position.distanceTo(entity.position);
    if (dist > 2.9) {
      await navigateToGoal(
        bot,
        new goals.GoalNear(entity.position.x, entity.position.y, entity.position.z, 2.0),
        { timeoutMs: 3_500, isCancelled },
      );
      if (isCancelled() || !entity.isValid) break;
    }
    if (bot.entity.position.distanceTo(entity.position) <= 3.4) {
      await aimImmediate(bot, entity.position.offset(0, (entity.height ?? 1.0) * 0.55, 0));
      options.onSubmitted?.();
      bot.attack(entity);
      swings++;
      options.callbacks?.markProgress?.();
      await delay(620);
    } else {
      await delay(150);
    }
  }

  const killed = !entity.isValid;
  await delay(280);
  await collectNearbyDrops(bot, lastKnownPos, {
    store,
    maxRadius: 9,
    timeoutMs: 8_000,
    isCancelled,
    markProgress: options.callbacks?.markProgress,
  });
  await syncInventoryWithServer(bot, 220);

  return {
    ok: killed || swings > 0,
    summary: killed
      ? `Hunted wild ${mobName} and collected drops.`
      : `Attacked wild ${mobName} (${swings} strike(s)); target escaped.`,
    data: { mob: mobName, killed, swings },
  };
}
