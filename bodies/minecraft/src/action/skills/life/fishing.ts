/**
 * Action Skill (`action/skills/life/fishing.ts`) — Reliable Java 1.21.4 fishing using native
 * server-authoritative `fishing_bobber` metadata (`biting` boolean), splash sound events, and
 * downward velocity plunge detection (replacing Mineflayer's fragile `fishing.js` particle counter),
 * with 5x4x5 open-water treasure spot selection and enchanted-rod durability guard.
 */

import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";

import { isAirBlock } from "../../../knowledge/blocks.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { decodeFishingBobberMetadata } from "../../../observation/decode/entities.js";
import { extractItemEnchantments } from "../../../observation/decode/items.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { getRawClient } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import {
  isValuableProtectedTool,
  VALUABLE_TOOL_DURABILITY_FLOOR,
} from "../../../knowledge/durability.js";
import { approachBlockWithinReach } from "../primitives/navigation.js";

/** Evaluates Java 1.21.4 5x4x5 open-water treasure rule around a water surface block. */
export function isOpenWaterTreasureSpot(bot: Bot, surfacePos: Vec3): boolean {
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      // 2 layers of open air above surface
      for (let dy = 1; dy <= 2; dy++) {
        const up = bot.blockAt(surfacePos.offset(dx, dy, dz));
        if (!up || !isAirBlock(up.name)) return false;
      }
      // 2 layers of water at and below surface
      for (let dy = 0; dy >= -1; dy--) {
        const w = bot.blockAt(surfacePos.offset(dx, dy, dz));
        if (!w || w.name !== "water") return false;
      }
    }
  }
  return true;
}

/** Finds the best nearby water surface to cast into (preferring valid 5x4x5 open-water spots). */
export function findFishingWaterTarget(
  bot: Bot,
  preferredPos?: Vec3,
): { waterPos: Vec3; openWater: boolean } | null {
  if (!bot.entity) return null;
  if (preferredPos) {
    const b = bot.blockAt(preferredPos);
    if (b?.name === "water") {
      return { waterPos: preferredPos.floored(), openWater: isOpenWaterTreasureSpot(bot, preferredPos) };
    }
  }
  const registry = getMinecraftRegistry(bot);
  const waterId = registry.blocksByName["water"]?.id;
  if (typeof waterId !== "number") return null;

  const waters = bot.findBlocks({
    point: bot.entity.position.floored(),
    matching: waterId,
    maxDistance: 16,
    count: 160,
  });

  let bestOpen: Vec3 | null = null;
  let bestOpenDist = Infinity;
  let bestFallback: Vec3 | null = null;
  let bestFallbackDist = Infinity;

  for (const wPos of waters) {
    const above = bot.blockAt(wPos.offset(0, 1, 0));
    if (!above || !isAirBlock(above.name)) continue;
    const dist = wPos.distanceTo(bot.entity.position);
    if (dist < 1.8) continue;
    if (isOpenWaterTreasureSpot(bot, wPos)) {
      if (dist < bestOpenDist) {
        bestOpenDist = dist;
        bestOpen = wPos;
      }
    } else if (dist < bestFallbackDist) {
      bestFallbackDist = dist;
      bestFallback = wPos;
    }
  }

  if (bestOpen) return { waterPos: bestOpen, openWater: true };
  if (bestFallback) return { waterPos: bestFallback, openWater: false };
  return null;
}

function selectSafeFishingRod(bot: Bot, store?: ObservationStore) {
  const registry = getMinecraftRegistry(bot);
  const serverRegistries = store?.getServerItemRegistries();
  const rods = bot.inventory.items().filter((i) => i.name === "fishing_rod");
  let best: (typeof rods)[number] | null = null;
  let bestScore = -Infinity;

  for (const rod of rods) {
    const enchants = extractItemEnchantments(rod, registry, serverRegistries);
    const maxDur = (rod as { maxDurability?: number }).maxDurability ?? 64;
    const used = (rod as { durabilityUsed?: number }).durabilityUsed ?? 0;
    const rem = Math.max(0, maxDur - used);
    if (isValuableProtectedTool(rod.name, enchants) && rem <= VALUABLE_TOOL_DURABILITY_FLOOR) {
      continue;
    }
    const lure = enchants.find((e) => e.name === "lure")?.level ?? 0;
    const luck = enchants.find((e) => e.name === "luck_of_the_sea")?.level ?? 0;
    const unbreaking = enchants.find((e) => e.name === "unbreaking")?.level ?? 0;
    const score = lure * 40 + luck * 30 + unbreaking * 10 + rem * 0.1;
    if (score > bestScore) {
      bestScore = score;
      best = rod;
    }
  }
  return best;
}

function snapshotInventoryTotals(bot: Bot): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const item of bot.inventory.items()) {
    totals[item.name] = (totals[item.name] ?? 0) + item.count;
  }
  return totals;
}

/**
 * Fishes up to `count` catches (default 1, max 16) using Java 1.21.4 native `fishing_bobber.biting`
 * metadata + splash audio + downward plunge signals.
 */
export async function fishAtWater(
  bot: Bot,
  options: {
    pos?: { x: number; y: number; z: number };
    count?: number;
    store?: ObservationStore;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled, store } = options;
  const registry = getMinecraftRegistry(bot);
  const targetCatches = Math.max(1, Math.min(16, options.count ?? 1));

  const rod = selectSafeFishingRod(bot, store);
  if (!rod) {
    return {
      ok: false,
      summary: "No safe fishing_rod in inventory (or carried enchanted rod is at durability guard floor).",
    };
  }

  const preferredPos = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : undefined;
  const waterSpot = findFishingWaterTarget(bot, preferredPos);
  if (!waterSpot) {
    return { ok: false, summary: "No open water surface found within 16m to fish." };
  }

  // Stand safely on dry shore within 6m of the water target.
  if (bot.entity.position.distanceTo(waterSpot.waterPos) > 7.0) {
    await approachBlockWithinReach(bot, waterSpot.waterPos, {
      walkThreshold: 6.0,
      standDistance: 3.5,
      maxReach: 7.5,
      timeoutMs: 8_000,
      isCancelled,
    });
  }
  if (isCancelled() || !bot.entity) return { ok: false, summary: "Fishing cancelled." };

  const beforeTotals = snapshotInventoryTotals(bot);
  let catches = 0;
  let bobberActive = false;

  const client = getRawClient(bot);
  let splashNearBobber = false;
  let activeBobber: Entity | null = null;
  const onSound = (...args: unknown[]) => {
    const packet = (args[0] ?? {}) as Record<string, unknown>;
    if (!activeBobber?.isValid) return;
    const soundName = String(packet.soundName ?? packet.soundId ?? "");
    const sx = typeof packet.x === "number" ? packet.x / 8 : NaN;
    const sy = typeof packet.y === "number" ? packet.y / 8 : NaN;
    const sz = typeof packet.z === "number" ? packet.z / 8 : NaN;
    const looksSplash =
      soundName.includes("fishing_bobber.splash") || soundName.includes("bobber");
    if (
      looksSplash &&
      Number.isFinite(sx) &&
      activeBobber.position.distanceTo(new Vec3(sx, sy, sz)) <= 3.5
    ) {
      splashNearBobber = true;
    }
  };
  client?.on?.("named_sound_effect", onSound);
  client?.on?.("sound_effect", onSound);

  try {
    for (let c = 0; c < targetCatches && !isCancelled() && bot.entity; c++) {
      const curRod = selectSafeFishingRod(bot, store);
      if (!curRod) break;
      await bot.equip(curRod, "hand").catch(() => {});
      await aimImmediate(bot, waterSpot.waterPos.offset(0.5, 0.85, 0.5));
      await waitOnePhysicsTick(bot);

      const preExistingBobbers = new Set(
        Object.values(bot.entities ?? {})
          .filter((e) => e?.name === "fishing_bobber")
          .map((e) => e.id),
      );
      splashNearBobber = false;
      activeBobber = null;
      options.onSubmitted?.();
      bot.activateItem();
      bobberActive = true;

      // Wait up to 2.5s for our fishing_bobber entity to spawn.
      const spawnDeadline = Date.now() + 2_500;
      while (!isCancelled() && Date.now() < spawnDeadline && !activeBobber) {
        await delay(60);
        const found = Object.values(bot.entities ?? {})
          .filter((e) => e?.isValid && e.name === "fishing_bobber" && !preExistingBobbers.has(e.id))
          .sort(
            (a, b) =>
              a.position.distanceTo(waterSpot.waterPos) - b.position.distanceTo(waterSpot.waterPos),
          )[0];
        if (found) activeBobber = found;
      }
      if (!activeBobber) {
        bobberActive = false;
        break;
      }

      // Wait up to 42s for a bite (vanilla average is 5..30s without Lure, 5..15s with Lure III).
      const castAtMs = Date.now();
      const biteDeadline = castAtMs + 42_000;
      let bit = false;
      while (!isCancelled() && bot.entity && activeBobber.isValid && Date.now() < biteDeadline) {
        const meta = decodeFishingBobberMetadata(activeBobber, registry);
        const settled = Date.now() - castAtMs > 1_800;
        const plunge = settled && activeBobber.velocity && activeBobber.velocity.y < -0.14;
        if (meta.biting || splashNearBobber || plunge) {
          bit = true;
          break;
        }
        await delay(50);
      }

      // Reel in immediately!
      bot.activateItem();
      bobberActive = false;
      activeBobber = null;

      if (bit) {
        await delay(750);
        await syncInventoryWithServer(bot, 220);
        catches++;
        options.markProgress?.();
      } else {
        await delay(200);
        break;
      }
    }
  } finally {
    client?.off?.("named_sound_effect", onSound);
    client?.off?.("sound_effect", onSound);
    if (bobberActive && bot.entity) {
      try {
        bot.activateItem();
      } catch {
        // Ignore cleanup errors on disconnect.
      }
    }
  }

  const afterTotals = snapshotInventoryTotals(bot);
  const gained: Record<string, number> = {};
  for (const [name, qty] of Object.entries(afterTotals)) {
    const diff = qty - (beforeTotals[name] ?? 0);
    if (diff > 0) gained[name] = diff;
  }
  const gainedDesc = Object.entries(gained)
    .map(([k, v]) => `${k}×${v}`)
    .join(", ");

  return {
    ok: catches > 0,
    summary:
      catches > 0
        ? `Fished ${catches}/${targetCatches} catch(es)${waterSpot.openWater ? " in open treasure water" : ""}${gainedDesc ? ` (+${gainedDesc})` : ""}.`
        : "No fish bit before timeout or fishing was interrupted.",
    data: {
      catches,
      requested: targetCatches,
      open_water: waterSpot.openWater,
      gained,
    },
  };
}
