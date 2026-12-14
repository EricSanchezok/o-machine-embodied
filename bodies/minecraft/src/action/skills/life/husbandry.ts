/**
 * Action Skill (`action/skills/life/husbandry.ts`) — Complete 28-species Java 1.21.4 animal
 * husbandry, breeding (baby- & cooldown-aware), fence-gate pen custody, taming (wolf/cat sneak/
 * horse empty-hand ride/parrot/ocelot), pet sit/stand, renewable tending (shear/milk/stew/
 * armadillo brush/allay dup), and food luring.
 */

import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  ANIMAL_HUSBANDRY_TABLE,
  getAnimalHusbandrySpec,
  type AnimalHusbandrySpec,
} from "../../../knowledge/agriculture.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { decodeAnimalMetadata } from "../../../observation/decode/entities.js";
import { countInventoryItem } from "../../../observation/read/inventory.js";
import { getMountedVehicle } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import { dismountVehicle } from "../mobility/vehicles.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { navigateToGoal } from "../primitives/navigation.js";
import {
  isSeparatedByClosedPen,
  PenGateCustodian,
  reachAnimalOverFence,
  selectEmptyHandSafe,
} from "./pen_custody.js";

const { goals } = pathfinderPkg;

/** Vanilla Minecraft adult breeding cooldown is 5 minutes (6000 ticks). */
const BREED_COOLDOWN_MS = 300_000;
const recentBreedTimestampByEntityId = new Map<number, number>();

export function clearHusbandryCooldownsForTest(): void {
  recentBreedTimestampByEntityId.clear();
}

function isOnBreedCooldown(entityId: number, nowMs: number): boolean {
  const last = recentBreedTimestampByEntityId.get(entityId);
  return last !== undefined && nowMs - last < BREED_COOLDOWN_MS;
}

async function approachAnimal(
  bot: Bot,
  entity: Entity,
  approachMode: "normal" | "sneak_slow",
  isCancelled: () => boolean,
): Promise<boolean> {
  if (!bot.entity || !entity.isValid) return false;
  if (approachMode === "sneak_slow") {
    // Cats/ocelots/foxes flee from sprinting or fast walking! Hold sneak and inch in smoothly.
    bot.setControlState("sprint", false);
    bot.setControlState("sneak", true);
    try {
      const deadline = Date.now() + 9_000;
      while (!isCancelled() && bot.entity && entity.isValid && Date.now() < deadline) {
        const dist = bot.entity.position.distanceTo(entity.position);
        if (dist <= 2.6) {
          bot.setControlState("forward", false);
          return true;
        }
        await aimImmediate(bot, entity.position.offset(0, (entity.height ?? 0.7) * 0.6, 0));
        bot.setControlState("forward", true);
        await delay(120);
      }
      return Boolean(bot.entity && entity.isValid && bot.entity.position.distanceTo(entity.position) <= 3.1);
    } finally {
      bot.setControlState("forward", false);
      bot.setControlState("sneak", false);
    }
  }

  if (bot.entity.position.distanceTo(entity.position) > 2.7) {
    await navigateToGoal(
      bot,
      new goals.GoalNear(entity.position.x, entity.position.y, entity.position.z, 2.2),
      { timeoutMs: 7_000, isCancelled },
    );
  }
  return Boolean(bot.entity && entity.isValid && bot.entity.position.distanceTo(entity.position) <= 3.8);
}

/**
 * Breeds pairs of adult animals (strictly skipping 1.21.4 `baby` animals and recently-bred
 * entities within the 5-minute cooldown), managing fence-gate pen custody cleanly so no livestock
 * escape when entering or exiting a fenced pen.
 */
export async function breedAnimals(
  bot: Bot,
  options: {
    target?: string;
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
  const origin = bot.entity.position.clone();
  const radius = Math.max(6, Math.min(28, options.radius ?? 20));
  const requestedPairs = Math.max(1, Math.min(16, options.count ?? 4));
  const speciesFilter = options.target?.trim().toLowerCase() || null;
  const nowMs = Date.now();

  // Group eligible adult animals by species.
  const bySpecies = new Map<string, { spec: AnimalHusbandrySpec; adults: Entity[]; skippedBabies: number }>();
  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity || !entity.isValid || entity === bot.entity || !entity.name) continue;
    if (entity.position.distanceTo(origin) > radius) continue;
    const spec = getAnimalHusbandrySpec(entity.name);
    if (!spec || spec.breedItems.length === 0) continue;
    if (speciesFilter && entity.name !== speciesFilter && speciesFilter !== "all" && speciesFilter !== "animals") {
      continue;
    }
    const meta = decodeAnimalMetadata(entity, registry);
    const bucket = bySpecies.get(entity.name) ?? { spec, adults: [], skippedBabies: 0 };
    if (meta.is_baby) {
      bucket.skippedBabies++;
      bySpecies.set(entity.name, bucket);
      continue;
    }
    // Wolves & horses must be tamed to breed.
    if ((entity.name === "wolf" || entity.name === "horse" || entity.name === "donkey") && !meta.tamed) {
      continue;
    }
    if (isOnBreedCooldown(entity.id, nowMs)) continue;
    bucket.adults.push(entity);
    bySpecies.set(entity.name, bucket);
  }

  const custodian = new PenGateCustodian();
  let pairsBred = 0;
  let skippedBabiesTotal = 0;
  const bredBySpecies: Record<string, number> = {};
  const missingFeedNotes: string[] = [];
  let lastPenCenter = origin.clone();

  try {
    for (const [species, group] of bySpecies.entries()) {
      skippedBabiesTotal += group.skippedBabies;
      if (isCancelled() || pairsBred >= requestedPairs) break;
      if (group.adults.length < 2) continue;

      const feedName = group.spec.breedItems.find((item) => countInventoryItem(bot, item) >= 2);
      if (!feedName) {
        missingFeedNotes.push(`${species} (needs 2× ${group.spec.breedItems.slice(0, 3).join("/")})`);
        continue;
      }

      group.adults.sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin));
      const maxSpeciesPairs = Math.min(
        Math.floor(group.adults.length / 2),
        Math.floor(countInventoryItem(bot, feedName) / 2),
        requestedPairs - pairsBred,
      );

      for (let p = 0; p < maxSpeciesPairs && !isCancelled(); p++) {
        const a = group.adults[p * 2]!;
        const b = group.adults[p * 2 + 1]!;
        if (!a.isValid || !b.isValid) continue;
        lastPenCenter = a.position.clone();

        let fedCount = 0;
        for (const animal of [a, b]) {
          if (isCancelled() || !bot.entity || !animal.isValid) break;
          // 1. Zero-gate strategy: try reaching & luring over ANY of the 4 pen fence walls first (0 escapes!).
          let near = await reachAnimalOverFence(bot, animal, feedName, isCancelled);
          if (!near) {
            if (isSeparatedByClosedPen(bot, bot.entity.position, animal.position)) {
              await custodian.crossGateToward(bot, animal.position, isCancelled, false);
            }
            near = await approachAnimal(bot, animal, group.spec.approachMode, isCancelled);
          }
          if (!near || isCancelled()) continue;

          const foodItem = bot.inventory.items().find((i) => i.name === feedName);
          if (!foodItem) break;
          const beforeQty = countInventoryItem(bot, feedName);
          await bot.equip(foodItem, "hand").catch(() => {});
          await aimImmediate(bot, animal.position.offset(0, (animal.height ?? 1.0) * 0.65, 0));
          await waitOnePhysicsTick(bot);
          options.onSubmitted?.();
          await bot.activateEntity(animal).catch(() => {});
          await delay(220);
          const afterQty = countInventoryItem(bot, feedName);
          if (afterQty < beforeQty || beforeQty > 0) {
            recentBreedTimestampByEntityId.set(animal.id, Date.now());
            fedCount++;
            options.markProgress?.();
          }
        }
        if (fedCount === 2) {
          pairsBred++;
          bredBySpecies[species] = (bredBySpecies[species] ?? 0) + 1;
        }
      }
    }
  } finally {
    // Unequip breeding food FIRST so cows/sheep do not chase us out through any gate!
    await selectEmptyHandSafe(bot);
    await delay(150);
    if (bot.entity && isSeparatedByClosedPen(bot, bot.entity.position, origin)) {
      // Rapid cross-and-slam exit if we actually entered inside the pen!
      await custodian.crossGateToward(bot, origin, () => false, false);
    }
    await custodian.closeAllGates(bot, lastPenCenter, () => false, true);
  }

  await syncInventoryWithServer(bot, 200);
  if (pairsBred === 0) {
    const reason =
      missingFeedNotes.length > 0
        ? `Missing breeding food for: ${missingFeedNotes.join("; ")}.`
        : `Need at least 2 eligible adult ${speciesFilter ?? "breedable"} animals off cooldown within ${radius}m (skipped ${skippedBabiesTotal} baby animal(s)).`;
    return {
      ok: false,
      summary: reason,
      data: { pairs_bred: 0, skipped_babies: skippedBabiesTotal },
    };
  }

  const breakdown = Object.entries(bredBySpecies)
    .map(([k, v]) => `${k}×${v} pair(s)`)
    .join(", ");
  return {
    ok: true,
    summary: `Bred ${pairsBred} pair(s) (${breakdown}; skipped ${skippedBabiesTotal} baby animal(s), pen gates closed).`,
    data: {
      pairs_bred: pairsBred,
      bred_by_species: bredBySpecies,
      skipped_babies: skippedBabiesTotal,
    },
  };
}

/**
 * Tames any Java 1.21.4 tameable animal:
 *   - `wolf`/`parrot`: feeds bones/seeds until 1.21.4 `tamed` / `owner_uuid` confirmed
 *   - `cat`/`ocelot`: engages sneak-slow approach so it never bolts, feeds raw `cod`/`salmon`
 *   - `horse`/`donkey`/`mule`/`llama`: empty-hand mount loop until `AbstractHorse.flags & 0x02`,
 *     optionally equipping a carried `saddle` onto the tamed mount!
 */
export async function tameAnimal(
  bot: Bot,
  options: {
    target?: string;
    entityId?: number;
    radius?: number;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled } = options;
  const registry = getMinecraftRegistry(bot);
  const origin = bot.entity.position;
  const radius = Math.max(6, Math.min(28, options.radius ?? 22));
  const speciesFilter = options.target?.trim().toLowerCase() || null;

  const targetEntity =
    options.entityId !== undefined
      ? bot.entities[options.entityId]
      : Object.values(bot.entities ?? {})
          .filter((e) => {
            if (!e || !e.isValid || e === bot.entity || !e.name) return false;
            if (e.position.distanceTo(origin) > radius) return false;
            const spec = getAnimalHusbandrySpec(e.name);
            if (!spec || spec.tameMethod === "none") return false;
            if (speciesFilter && e.name !== speciesFilter) return false;
            const meta = decodeAnimalMetadata(e, registry);
            return !meta.is_baby && !meta.tamed;
          })
          .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin))[0];

  if (!targetEntity || !targetEntity.isValid || !targetEntity.name) {
    return {
      ok: false,
      summary: `No untamed adult ${speciesFilter ?? "tameable animal"} found within ${radius}m.`,
    };
  }
  const spec = getAnimalHusbandrySpec(targetEntity.name);
  if (!spec || spec.tameMethod === "none") {
    return { ok: false, summary: `'${targetEntity.name}' is not a tameable species.` };
  }

  // Method A: Ride-to-tame (horse / donkey / mule / llama / trader_llama)
  if (spec.tameMethod === "ride_until_tamed") {
    for (let attempt = 0; attempt < 10 && !isCancelled() && targetEntity.isValid; attempt++) {
      const meta = decodeAnimalMetadata(targetEntity, registry);
      if (meta.tamed) break;

      // Never run pathfinder while still seated on the horse!
      if (getMountedVehicle(bot)?.id !== targetEntity.id) {
        const near = await approachAnimal(bot, targetEntity, "normal", isCancelled);
        if (!near || isCancelled()) break;

        // Feed an apple/wheat/sugar if carried to boost temper quickly!
        const treat = spec.tameItems.find((n) => countInventoryItem(bot, n) > 0);
        if (treat && attempt === 0) {
          const treatItem = bot.inventory.items().find((i) => i.name === treat);
          if (treatItem) {
            await bot.equip(treatItem, "hand").catch(() => {});
            await bot.activateEntity(targetEntity).catch(() => {});
            await delay(200);
          }
        }

        // Mount with empty hand (zero-hang quickbar slot switch).
        await selectEmptyHandSafe(bot);
        await aimImmediate(bot, targetEntity.position.offset(0, (targetEntity.height ?? 1.4) * 0.7, 0));
        await waitOnePhysicsTick(bot);
        options.onSubmitted?.();
        await bot.activateEntity(targetEntity).catch(() => {});
      }

      // Wait up to 4.5s for taming hearts (`flags & 0x02`) or buck-off dismount.
      const waitDeadline = Date.now() + 4_500;
      while (!isCancelled() && targetEntity.isValid && Date.now() < waitDeadline) {
        await delay(250);
        const liveMeta = decodeAnimalMetadata(targetEntity, registry);
        if (liveMeta.tamed) break;
        if (!getMountedVehicle(bot) && Date.now() > waitDeadline - 3_600) break;
      }
      options.markProgress?.();
    }

    const finalMeta = decodeAnimalMetadata(targetEntity, registry);
    let saddled = false;
    // If tamed and carrying a saddle, put saddle on the horse/donkey/mule cleanly via horse window!
    if (finalMeta.tamed && !isCancelled()) {
      const saddle = bot.inventory.items().find((i) => i.name === "saddle");
      if (
        saddle &&
        (targetEntity.name === "horse" ||
          targetEntity.name === "donkey" ||
          targetEntity.name === "mule")
      ) {
        if (getMountedVehicle(bot)?.id === targetEntity.id) {
          await dismountVehicle(bot, { isCancelled }).catch(() => {});
          await delay(200);
        }
        await bot.equip(saddle, "hand").catch(() => {});
        await aimImmediate(bot, targetEntity.position.offset(0, 1.1, 0));
        await waitOnePhysicsTick(bot);
        // In Java 1.21.4, right-clicking a tamed unsaddled horse while holding a saddle equips it directly!
        await bot.activateEntity(targetEntity).catch(() => {});
        await delay(250);
        await syncInventoryWithServer(bot, 180);
        saddled = true;
      } else if (getMountedVehicle(bot)?.id === targetEntity.id) {
        await dismountVehicle(bot, { isCancelled }).catch(() => {});
      }
    }

    return {
      ok: finalMeta.tamed,
      summary: finalMeta.tamed
        ? `Tamed ${targetEntity.name} (id=${targetEntity.id})${saddled ? " and equipped saddle" : ""}.`
        : `Attempted to tame ${targetEntity.name} (id=${targetEntity.id}) but it is not tamed yet — retry.`,
      data: {
        entity_id: targetEntity.id,
        species: targetEntity.name,
        tamed: finalMeta.tamed,
        saddled,
      },
    };
  }

  // Method B: Feed-to-tame (`wolf`, `cat`, `parrot`, `ocelot`)
  const tameItemName = spec.tameItems.find((n) => countInventoryItem(bot, n) > 0);
  if (!tameItemName) {
    return {
      ok: false,
      summary: `Carry ${spec.tameItems.join(" or ")} to tame ${targetEntity.name}.`,
    };
  }

  let fed = 0;
  for (let attempt = 0; attempt < 16 && !isCancelled() && targetEntity.isValid; attempt++) {
    const meta = decodeAnimalMetadata(targetEntity, registry);
    if (meta.tamed) break;
    const item = bot.inventory.items().find((i) => i.name === tameItemName);
    if (!item) break;

    const near = await approachAnimal(bot, targetEntity, spec.approachMode, isCancelled);
    if (!near || isCancelled()) break;

    await bot.equip(item, "hand").catch(() => {});
    await aimImmediate(bot, targetEntity.position.offset(0, (targetEntity.height ?? 0.8) * 0.65, 0));
    await waitOnePhysicsTick(bot);
    options.onSubmitted?.();
    await bot.activateEntity(targetEntity).catch(() => {});
    fed++;
    options.markProgress?.();
    await delay(320);
  }

  await syncInventoryWithServer(bot, 200);
  const finalMeta = decodeAnimalMetadata(targetEntity, registry);
  const ok = spec.tameMethod === "trust_feed" ? fed > 0 : finalMeta.tamed;
  return {
    ok,
    summary: ok
      ? `Tamed ${targetEntity.name} (id=${targetEntity.id}) after feeding ${fed} ${tameItemName}${finalMeta.owner_uuid ? ` (owner confirmed)` : ""}.`
      : `Fed ${fed} ${tameItemName} to ${targetEntity.name} (id=${targetEntity.id}) but not yet tamed (bring more ${tameItemName}).`,
    data: {
      entity_id: targetEntity.id,
      species: targetEntity.name,
      fed,
      tamed: finalMeta.tamed,
      owner_uuid: finalMeta.owner_uuid,
      sitting: finalMeta.sitting,
    },
  };
}

/** Toggles sit/stand on an owned pet (`wolf`, `cat`, `parrot`) cleanly. */
export async function togglePetSit(
  bot: Bot,
  options: {
    target?: string;
    entityId?: number;
    desiredSitting?: boolean;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled } = options;
  const registry = getMinecraftRegistry(bot);
  const origin = bot.entity.position;
  const pet =
    options.entityId !== undefined
      ? bot.entities[options.entityId]
      : Object.values(bot.entities ?? {})
          .filter((e) => {
            if (!e || !e.isValid || !e.name) return false;
            const spec = getAnimalHusbandrySpec(e.name);
            if (!spec?.canSit) return false;
            if (options.target && e.name !== options.target) return false;
            return decodeAnimalMetadata(e, registry).tamed;
          })
          .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin))[0];

  if (!pet || !pet.isValid || !pet.name) {
    return { ok: false, summary: "No tamed sitting-capable pet (wolf/cat/parrot) found nearby." };
  }
  const before = decodeAnimalMetadata(pet, registry);
  if (options.desiredSitting !== undefined && before.sitting === options.desiredSitting) {
    return {
      ok: true,
      summary: `${pet.name} (id=${pet.id}) is already ${before.sitting ? "sitting" : "standing"}.`,
      data: { entity_id: pet.id, species: pet.name, sitting: before.sitting },
    };
  }
  const near = await approachAnimal(bot, pet, "normal", isCancelled);
  if (!near || isCancelled()) return { ok: false, summary: `Could not reach ${pet.name}.` };

  await selectEmptyHandSafe(bot);
  await aimImmediate(bot, pet.position.offset(0, (pet.height ?? 0.8) * 0.65, 0));
  await waitOnePhysicsTick(bot);
  options.onSubmitted?.();
  await bot.activateEntity(pet).catch(() => {});
  await delay(250);
  options.markProgress?.();
  const after = decodeAnimalMetadata(pet, registry);
  return {
    ok: true,
    summary: `Commanded ${pet.name} (id=${pet.id}) to ${after.sitting ? "sit" : "stand"}.`,
    data: { entity_id: pet.id, species: pet.name, sitting: after.sitting },
  };
}

/**
 * Non-lethal renewable livestock tending:
 *   - `sheep` (`shears` -> wool, skipping sheared sheep)
 *   - `armadillo` (`brush` -> `armadillo_scute`!)
 *   - `cow`/`mooshroom`/`goat` (`bucket` -> `milk_bucket`)
 *   - `mooshroom` (`bowl` -> `mushroom_stew`)
 *   - `allay` (`amethyst_shard` duplication)
 */
export async function tendLivestock(
  bot: Bot,
  options: {
    target?: string;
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
  const origin = bot.entity.position.clone();
  const radius = Math.max(6, Math.min(24, options.radius ?? 18));
  const maxOps = Math.max(1, Math.min(32, options.count ?? 8));
  const filter = options.target?.trim().toLowerCase() || null;

  const toolForAnimal = (entity: Entity): string | null => {
    const name = entity.name ?? "";
    const meta = decodeAnimalMetadata(entity, registry);
    if (meta.is_baby) return null;
    if (name === "sheep" && !meta.sheared && countInventoryItem(bot, "shears") > 0) return "shears";
    if (name === "armadillo" && countInventoryItem(bot, "brush") > 0) return "brush";
    if (name === "mooshroom" && countInventoryItem(bot, "bowl") > 0) return "bowl";
    if (
      (name === "cow" || name === "mooshroom" || name === "goat") &&
      countInventoryItem(bot, "bucket") > 0
    ) {
      return "bucket";
    }
    if (name === "allay" && countInventoryItem(bot, "amethyst_shard") > 0) return "amethyst_shard";
    return null;
  };

  const candidates = Object.values(bot.entities ?? {})
    .filter((e) => {
      if (!e || !e.isValid || !e.name) return false;
      if (e.position.distanceTo(origin) > radius) return false;
      if (filter && e.name !== filter && filter !== "all") return false;
      return toolForAnimal(e) !== null;
    })
    .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin));

  if (candidates.length === 0) {
    return {
      ok: false,
      summary: `No tendable ${filter ?? "livestock"} with matching tool (shears/brush/bucket/bowl) within ${radius}m.`,
    };
  }

  const custodian = new PenGateCustodian();
  let tended = 0;
  const results: Record<string, number> = {};
  let lastCenter = origin.clone();

  try {
    for (const animal of candidates) {
      if (isCancelled() || !bot.entity || tended >= maxOps) break;
      const toolName = toolForAnimal(animal);
      if (!toolName) continue;
      lastCenter = animal.position.clone();
      const animalSpec = getAnimalHusbandrySpec(animal.name ?? "");
      const carriedLure =
        animalSpec?.lureItems.find((item) => countInventoryItem(bot, item) > 0) ?? null;

      // 1. Prefer zero-gate over-the-fence tending first so penned animals can never escape!
      let near = await reachAnimalOverFence(bot, animal, carriedLure, isCancelled);
      if (!near) {
        if (isSeparatedByClosedPen(bot, bot.entity.position, animal.position)) {
          await custodian.crossGateToward(bot, animal.position, isCancelled, false);
        }
        near = await approachAnimal(bot, animal, "normal", isCancelled);
      }
      if (!near || isCancelled()) continue;

      const tool = bot.inventory.items().find((i) => i.name === toolName);
      if (!tool) continue;
      await bot.equip(tool, "hand").catch(() => {});
      await aimImmediate(bot, animal.position.offset(0, (animal.height ?? 1.0) * 0.65, 0));
      await waitOnePhysicsTick(bot);
      options.onSubmitted?.();
      await bot.activateEntity(animal).catch(() => {});
      await delay(340);
      tended++;
      results[`${animal.name}:${toolName}`] = (results[`${animal.name}:${toolName}`] ?? 0) + 1;
      options.markProgress?.();
    }
    // Sweep popped wool / armadillo_scute drops safely: try outside fence edge first, or enter via rapid cross-and-slam if needed!
    if (tended > 0 && !isCancelled()) {
      await delay(350);
      const getDrops = () =>
        Object.values(bot.entities ?? {})
          .filter((e) => e?.isValid && e.name === "item" && e.position.distanceTo(lastCenter) <= 8)
          .slice(0, 6);
      for (const drop of getDrops()) {
        if (isCancelled() || !bot.entity || !drop.isValid) break;
        if (bot.entity.position.distanceTo(drop.position) <= 0.7) continue;
        if (isSeparatedByClosedPen(bot, bot.entity.position, drop.position)) {
          // First hug the outside of the fence closest to the drop (within 1.3m horizontal pickup box).
          const dir = bot.entity.position.minus(drop.position);
          const norm = Math.hypot(dir.x, dir.z) || 1;
          const rim = drop.position.offset((dir.x / norm) * 0.95, 0, (dir.z / norm) * 0.95);
          await navigateToGoal(bot, new goals.GoalNear(rim.x, rim.y, rim.z, 0.4), {
            timeoutMs: 2_000,
            isCancelled,
          });
          await delay(180);
          if (!drop.isValid) continue;
          // If still uncollected deep inside the pen, enter cleanly empty-handed with rapid cross-and-slam!
          await custodian.crossGateToward(bot, drop.position, isCancelled, false);
        }
        if (drop.isValid && !isCancelled()) {
          await navigateToGoal(bot, new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.4), {
            timeoutMs: 2_500,
            isCancelled,
          });
          await delay(150);
        }
      }
    }
  } finally {
    await selectEmptyHandSafe(bot);
    if (bot.entity && isSeparatedByClosedPen(bot, bot.entity.position, origin)) {
      await custodian.crossGateToward(bot, origin, () => false, false);
    }
    await custodian.closeAllGates(bot, lastCenter, () => false, true);
  }

  await delay(250);
  await syncInventoryWithServer(bot, 220);
  const summary = Object.entries(results)
    .map(([k, v]) => `${k}×${v}`)
    .join(", ");
  return {
    ok: tended > 0,
    summary: `Tended ${tended} animal(s) (${summary}, pen gates closed).`,
    data: { tended, results },
  };
}

/** Holds matching lure food to lead wild animals smoothly into a target coordinate / fenced pen. */
export async function lureAnimalsToPos(
  bot: Bot,
  options: {
    target?: string;
    pos?: { x: number; y: number; z: number };
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  if (!options.pos) {
    return { ok: false, summary: "farm(mode='lure') requires destination coordinate 'pos'." };
  }
  const { isCancelled } = options;
  const dest = new Vec3(
    Math.floor(options.pos.x),
    Math.floor(options.pos.y),
    Math.floor(options.pos.z),
  );
  const speciesFilter = options.target?.trim().toLowerCase() || null;
  const origin = bot.entity.position.clone();
  const candidates = Object.values(bot.entities ?? {})
    .filter((e) => {
      if (!e || !e.isValid || !e.name) return false;
      const spec = getAnimalHusbandrySpec(e.name);
      if (!spec || spec.lureItems.length === 0) return false;
      if (speciesFilter && e.name !== speciesFilter) return false;
      // Pick animals outside the destination pen (> 3.5m away from dest) within 24m of bot.
      return e.position.distanceTo(origin) <= 24 && e.position.distanceTo(dest) > 3.5;
    })
    .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin));

  if (candidates.length === 0) {
    return { ok: false, summary: `No ${speciesFilter ?? "lureable animal"} found outside destination.` };
  }
  const leadAnimal = candidates[0]!;
  const spec = ANIMAL_HUSBANDRY_TABLE[leadAnimal.name!]!;
  const lureItemName = spec.lureItems.find((n) => countInventoryItem(bot, n) > 0);
  if (!lureItemName) {
    return {
      ok: false,
      summary: `Carry ${spec.lureItems.join("/")} to lure ${leadAnimal.name}.`,
    };
  }

  const custodian = new PenGateCustodian();
  try {
    const lureItem = bot.inventory.items().find((i) => i.name === lureItemName);
    if (!lureItem) return { ok: false, summary: `No ${lureItemName} in inventory.` };
    await bot.equip(lureItem, "hand").catch(() => {});

    // 1. Walk close to the wild animal while holding lure item so it locks onto us.
    await navigateToGoal(
      bot,
      new goals.GoalNear(leadAnimal.position.x, leadAnimal.position.y, leadAnimal.position.z, 3.0),
      { timeoutMs: 8_000, isCancelled },
    );
    options.onSubmitted?.();
    await delay(450);

    // 2. Open any pen gate along destination & walk in 3m paced steps so animal keeps up!
    await custodian.ensureOpenNear(bot, dest, isCancelled);
    const deadline = Date.now() + 25_000;
    while (!isCancelled() && bot.entity && leadAnimal.isValid && Date.now() < deadline) {
      if (leadAnimal.position.distanceTo(dest) <= 3.2) break;
      const curItem = bot.inventory.items().find((i) => i.name === lureItemName);
      if (curItem && bot.heldItem?.name !== lureItemName) {
        await bot.equip(curItem, "hand").catch(() => {});
      }
      // If animal lagged behind (>6.5m), pause and let it catch up!
      if (bot.entity.position.distanceTo(leadAnimal.position) > 6.5) {
        await navigateToGoal(
          bot,
          new goals.GoalNear(leadAnimal.position.x, leadAnimal.position.y, leadAnimal.position.z, 3.5),
          { timeoutMs: 3_500, isCancelled },
        );
        await delay(500);
        continue;
      }
      const stepVec = dest.minus(bot.entity.position);
      const distToDest = stepVec.norm();
      const hopDist = Math.min(distToDest, 3.0);
      const nextStep =
        distToDest <= 3.0
          ? dest
          : bot.entity.position.plus(stepVec.scaled(hopDist / Math.max(0.1, distToDest)));
      await navigateToGoal(bot, new goals.GoalNear(nextStep.x, nextStep.y, nextStep.z, 1.2), {
        timeoutMs: 3_500,
        isCancelled,
      });
      options.markProgress?.();
      await delay(500);
    }
  } finally {
    // Unequip lure item so animal stays inside pen, step back outside pen gate, then close gate!
    await selectEmptyHandSafe(bot);
    if (bot.entity && bot.entity.position.distanceTo(origin) > 1.8) {
      await navigateToGoal(bot, new goals.GoalNear(origin.x, origin.y, origin.z, 1.5), {
        timeoutMs: 5_000,
        isCancelled: () => false,
      });
    }
    await custodian.closeAllGates(bot, dest, () => false, true);
  }

  const finalDist = leadAnimal.isValid ? leadAnimal.position.distanceTo(dest) : 99;
  const arrived = finalDist <= 4.0;
  return {
    ok: arrived,
    summary: arrived
      ? `Lured ${leadAnimal.name} (id=${leadAnimal.id}) into (${dest.x},${dest.y},${dest.z}) (dist=${finalDist.toFixed(1)}m) and closed pen gate.`
      : `Led ${leadAnimal.name} partway toward (${dest.x},${dest.y},${dest.z}) (stopped ${finalDist.toFixed(1)}m away).`,
    data: {
      entity_id: leadAnimal.id,
      species: leadAnimal.name,
      final_distance_m: Number(finalDist.toFixed(1)),
    },
  };
}
