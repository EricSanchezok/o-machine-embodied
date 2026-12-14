/**
 * Action Skill (`action/skills/stations/brewing.ts`) — Protocol-native Java 1.21.4 Brewing Stand
 * DAG engine & non-blocking parallel scheduler:
 *  - Auto-fills empty `glass_bottle`s into `potion(water)` from nearest water source or water cauldron.
 *  - Plans complete multi-stage 1.21.4 reagent chains via `planBrewingSteps` (including Trial
 *    Chambers potions, fermented spider eye reversals, redstone/glowstone modifiers, gunpowder
 *    splash & dragon_breath lingering).
 *  - Loads `blaze_powder` fuel (`slot 4`), up to 3 bottles (`slots 0..2`), and reagents (`slot 3`),
 *    reading server `craft_progress_bar` (`property 0 = brewTime 400..0`, `property 1 = fuel 0..20`).
 *  - Supports BOTH non-blocking staged operation (`wait: false` + `WorldRecord.activeBrewingStands`
 *    so multiple stands brew in parallel!) AND blocking end-to-end completion (`wait: true`), plus
 *    multi-stand `collect` across all ready stands within 48m!
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  planBrewingSteps,
  type PotionContainerKind,
} from "../../../knowledge/economy.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { countInventoryItem } from "../../../observation/read/inventory.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import type { WorldRecord } from "../../../observation/record/world_record.js";
import { getBlockProperties } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { approachBlockWithinReach } from "../primitives/navigation.js";
import {
  ensureWorkstationInventoryHeadroom,
  openStationWindow,
  placeItemsIntoStationSlot,
  quickMoveStationSlot,
  safeCloseStationWindow,
  STATION_WINDOW_TYPE_IDS,
  type StationWindowSession,
} from "./window_protocol.js";

/** Fills up to `desiredCount` empty `glass_bottle`s from nearest water source or water cauldron. */
export async function fillWaterBottles(
  bot: Bot,
  desiredCount: number,
  isCancelled: () => boolean,
  onSubmitted?: () => void,
): Promise<number> {
  if (!bot.entity || desiredCount <= 0) return 0;
  const registry = getMinecraftRegistry(bot);
  const waterId = registry.blocksByName["water"]?.id;
  const cauldronId = registry.blocksByName["water_cauldron"]?.id;
  const matchIds = [waterId, cauldronId].filter((id): id is number => typeof id === "number");
  if (matchIds.length === 0) return 0;

  const waterPos = bot.findBlock({
    matching: (b) => {
      if (!b || !matchIds.includes(b.type)) return false;
      if (b.name === "water_cauldron") return Number(getBlockProperties(b)["level"] ?? 0) > 0;
      return true;
    },
    maxDistance: 16,
  })?.position;
  if (!waterPos) return 0;

  const reached = await approachBlockWithinReach(bot, waterPos, {
    walkThreshold: 3.0,
    standDistance: 1.8,
    maxReach: 4.2,
    timeoutMs: 6_000,
    isCancelled,
  });
  if (!reached || isCancelled()) return 0;

  let filled = 0;
  for (let i = 0; i < desiredCount && !isCancelled(); i++) {
    const bottle = bot.inventory.items().find((it) => it.name === "glass_bottle");
    if (!bottle) break;
    const beforePotions = countInventoryItem(bot, "potion");
    await bot.equip(bottle, "hand").catch(() => {});
    // Aim near top fluid surface so raycast hits water cleanly even when flush with floor blocks.
    await aimImmediate(bot, waterPos.offset(0.5, 0.85, 0.5));
    await waitOnePhysicsTick(bot);
    onSubmitted?.();
    const blk = bot.blockAt(waterPos);
    if (blk?.name === "water_cauldron") {
      await bot.activateBlock(blk).catch(() => {});
    } else {
      bot.activateItem();
      await delay(140);
      bot.deactivateItem();
    }
    const deadline = Date.now() + 500;
    while (!isCancelled() && Date.now() < deadline) {
      await delay(60);
      if (countInventoryItem(bot, "potion") > beforePotions) {
        filled++;
        break;
      }
    }
  }
  await syncInventoryWithServer(bot, 180);
  return filled;
}

async function openBrewingStandSession(
  bot: Bot,
  standPos: Vec3,
  store: ObservationStore | undefined,
  isCancelled: () => boolean,
  onSubmitted?: () => void,
): Promise<StationWindowSession | null> {
  const reached = await approachBlockWithinReach(bot, standPos, {
    walkThreshold: 3.0,
    standDistance: 1.8,
    maxReach: 4.2,
    timeoutMs: 6_500,
    isCancelled,
  });
  if (!reached || isCancelled()) return null;

  return openStationWindow(
    bot,
    async () => {
      const fresh = bot.blockAt(standPos);
      if (!fresh) return;
      await aimImmediate(bot, standPos.offset(0.5, 0.5, 0.5));
      await waitOnePhysicsTick(bot);
      onSubmitted?.();
      await bot.activateBlock(fresh);
    },
    {
      expectedTypes: [STATION_WINDOW_TYPE_IDS.brewing_stand],
      containerSlotCountOverride: 5,
      serverRegistries: store?.getServerItemRegistries(),
      timeoutMs: 4_500,
      isCancelled,
    },
  );
}

function countLoadedBottles(session: StationWindowSession): number {
  let count = 0;
  for (const s of [0, 1, 2]) {
    if (session.decodeSlot(s)) count++;
  }
  return count;
}

function summarizeStandBottles(session: StationWindowSession): Array<{
  slot: number;
  name: string;
  potion?: string;
}> {
  const list: Array<{ slot: number; name: string; potion?: string }> = [];
  for (const s of [0, 1, 2]) {
    const info = session.decodeSlot(s);
    if (info) list.push({ slot: s, name: info.name, ...(info.potion ? { potion: info.potion } : {}) });
  }
  return list;
}

/**
 * Operates a Java 1.21.4 `brewing_stand` (`mode="brew" | "step" | "collect" | "status"`).
 * Automatically resolves multi-stage reagent sequences, fills empty glass bottles from nearby
 * water, loads blaze powder fuel, tracks stands in `WorldRecord`, and supports parallel
 * non-blocking brewing across multiple stands (`wait: false`) OR full blocking completion (`wait: true`)!
 */
export async function useBrewingStand(
  bot: Bot,
  options: {
    mode?: "brew" | "step" | "collect" | "status";
    pos?: { x: number; y: number; z: number };
    target?: string;
    containerKind?: PotionContainerKind;
    count?: number;
    wait?: boolean;
    store?: ObservationStore;
    worldRecord: WorldRecord;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled, store, worldRecord } = options;
  const registry = getMinecraftRegistry(bot);
  const standId = registry.blocksByName["brewing_stand"]?.id;
  const opMode = options.mode ?? "brew";

  // Multi-stand collect across all tracked ready stands when `pos` is omitted!
  if (opMode === "collect" && !options.pos) {
    const tracked = worldRecord.listActiveBrewingStands();
    const standPositions =
      tracked.length > 0
        ? tracked.map((r) => r.pos)
        : standId !== undefined
          ? bot.findBlocks({ matching: standId, maxDistance: 24, count: 6 })
          : [];
    if (standPositions.length === 0) {
      return { ok: false, summary: "No brewing_stand found to collect from." };
    }
    let collectedTotal = 0;
    const collectedPotions: string[] = [];
    for (const p of standPositions) {
      if (isCancelled()) break;
      const sub = await useBrewingStand(bot, {
        ...options,
        mode: "collect",
        pos: { x: p.x, y: p.y, z: p.z },
      });
      if (sub.ok) {
        collectedTotal += Number((sub.data as { collected?: number } | undefined)?.collected ?? 0);
        const items = (sub.data as { potions?: string[] } | undefined)?.potions ?? [];
        collectedPotions.push(...items);
      }
    }
    return {
      ok: collectedTotal > 0,
      summary:
        collectedTotal > 0
          ? `Collected ${collectedTotal} brewed potion(s) across ${standPositions.length} brewing stand(s): ${collectedPotions.join(", ")}.`
          : "No finished potions were ready to collect yet.",
      data: { collected: collectedTotal, potions: collectedPotions },
    };
  }

  const standPos = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : standId !== undefined
      ? bot.findBlock({ matching: standId, maxDistance: 20 })?.position ?? null
      : null;
  if (!standPos) return { ok: false, summary: "No brewing_stand found within 20m." };
  const standBlk = bot.blockAt(standPos);
  if (!standBlk || standBlk.name !== "brewing_stand") {
    return { ok: false, summary: `Block at (${standPos.x},${standPos.y},${standPos.z}) is not a brewing_stand.` };
  }

  if (opMode === "status") {
    const session = await openBrewingStandSession(bot, standPos, store, isCancelled, options.onSubmitted);
    if (!session) return { ok: false, summary: "Could not open brewing_stand." };
    try {
      await delay(120);
      const brewTime = session.properties.get(0) ?? 0;
      const fuel = session.properties.get(1) ?? 0;
      const bottles = summarizeStandBottles(session);
      const ingredient = session.decodeSlot(3)?.name ?? null;
      return {
        ok: true,
        summary: `Brewing stand at (${standPos.x},${standPos.y},${standPos.z}): brew_ticks=${brewTime}, fuel=${fuel}/20, ingredient=${ingredient ?? "empty"}, bottles=${bottles.length}.`,
        data: { brew_ticks: brewTime, fuel, ingredient, bottles },
      };
    } finally {
      await safeCloseStationWindow(session, []);
    }
  }

  if (opMode === "collect") {
    const headroom = ensureWorkstationInventoryHeadroom(bot, 1);
    if (!headroom.ok) return { ok: false, summary: headroom.reason! };
    const session = await openBrewingStandSession(bot, standPos, store, isCancelled, options.onSubmitted);
    if (!session) return { ok: false, summary: "Could not open brewing_stand for collection." };
    try {
      await delay(120);
      const brewTime = session.properties.get(0) ?? 0;
      if (brewTime > 0) {
        return {
          ok: false,
          summary: `Brewing stand at (${standPos.x},${standPos.y},${standPos.z}) is still brewing (${(brewTime / 20).toFixed(1)}s remaining).`,
          data: { brew_ticks: brewTime, still_brewing: true },
        };
      }
      const taken: string[] = [];
      for (const s of [0, 1, 2]) {
        const info = session.decodeSlot(s);
        if (!info) continue;
        const ok = await quickMoveStationSlot(session, s, 380);
        if (ok) taken.push(`${info.name}(${info.potion ?? "?"})`);
      }
      if (taken.length > 0) {
        worldRecord.clearActiveBrewingStand(standPos);
        options.markProgress?.();
      }
      return {
        ok: taken.length > 0,
        summary:
          taken.length > 0
            ? `Collected ${taken.length} potion(s) from brewing stand: ${taken.join(", ")}.`
            : "Brewing stand bottle slots are empty.",
        data: { collected: taken.length, potions: taken },
      };
    } finally {
      await safeCloseStationWindow(session, []);
    }
  }

  // `brew` or `step` mode: plan full Java 1.21.4 reagent DAG first!
  const targetStr = options.target?.trim() || "";
  if (!targetStr) {
    return {
      ok: false,
      summary: "station(target='brewing_stand', mode='brew') requires potion target (e.g. 'strong_healing', 'long_fire_resistance', 'splash_strong_healing').",
    };
  }
  const plan = planBrewingSteps(targetStr, options.containerKind);
  if (!plan.ok || plan.reagents.length === 0) {
    return { ok: false, summary: plan.error ?? `No brewing steps needed for '${targetStr}'.` };
  }

  const desiredBottles = Math.max(1, Math.min(3, options.count ?? 3));

  // Auto-fill water bottles only if starting a fresh brew (skip when stepping an already-loaded stand!).
  const alreadyTracked = worldRecord.listActiveBrewingStands().some((s) => s.pos.equals(standPos));
  const existingWaterCount = bot.inventory
    .items()
    .filter((i) => i.name === "potion")
    .length;
  if (opMode !== "step" && !alreadyTracked && existingWaterCount < desiredBottles && countInventoryItem(bot, "glass_bottle") > 0) {
    await fillWaterBottles(bot, desiredBottles - existingWaterCount, isCancelled, options.onSubmitted);
  }

  // Verify reagent availability for at least the next step (or full plan if wait=true).
  const missingReagents = plan.reagents.filter((r) => countInventoryItem(bot, r) === 0);

  const session = await openBrewingStandSession(bot, standPos, store, isCancelled, options.onSubmitted);
  if (!session) return { ok: false, summary: "Could not open brewing_stand." };

  try {
    await delay(140);
    // 1. Ensure blaze_powder fuel (`property 1 > 0` or load 1 blaze_powder into slot 4).
    let fuel = session.properties.get(1) ?? 0;
    if (fuel <= 0 && !session.decodeSlot(4)) {
      const blazeSlot = session.findInventorySlot((info) => info.name === "blaze_powder");
      if (!blazeSlot) {
        return {
          ok: false,
          summary: "Brewing stand has 0 fuel and no blaze_powder in inventory.",
          data: { plan },
        };
      }
      await placeItemsIntoStationSlot(session, blazeSlot.slot, 4, 1);
      await session.waitFor(() => (session.properties.get(1) ?? 0) > 0, 800);
      fuel = session.properties.get(1) ?? 20;
    }

    // 2. Load up to `desiredBottles` water/intermediate bottles into empty slots 0..2 if not already loaded.
    for (const bSlot of [0, 1, 2]) {
      if (countLoadedBottles(session) >= desiredBottles) break;
      if (session.decodeSlot(bSlot)) continue;
      const waterSlot = session.findInventorySlot(
        (info) =>
          (info.name === "potion" || info.name === "splash_potion") &&
          (!info.potion || info.potion === "water" || info.potion === "awkward"),
      );
      if (!waterSlot) break;
      await placeItemsIntoStationSlot(session, waterSlot.slot, bSlot, 1);
    }

    const loadedBottles = countLoadedBottles(session);
    if (loadedBottles === 0) {
      return {
        ok: false,
        summary: "No water bottles loaded in brewing stand or available to fill (bring water bottles or glass_bottle near water).",
        data: { plan },
      };
    }

    // Determine which reagents remain based on current bottle state in slots 0..2!
    const currentBottles = summarizeStandBottles(session);
    const firstBottle = currentBottles[0]!;
    let startIdx = 0;
    if (firstBottle.name === plan.containerKind && firstBottle.potion === plan.potionId) {
      startIdx = plan.reagents.length;
    } else if (
      firstBottle.potion === "awkward" &&
      plan.reagents[0] === "nether_wart"
    ) {
      startIdx = 1;
    } else if (
      firstBottle.potion &&
      firstBottle.potion !== "water" &&
      firstBottle.potion !== "awkward"
    ) {
      // Bottle already has an effect; advance past base reagents to remaining inversions/modifiers!
      const modIdx = plan.reagents.findIndex(
        (r) =>
          (r === "fermented_spider_eye" && firstBottle.potion !== plan.potionId && !plan.potionId.endsWith(firstBottle.potion!)) ||
          (r === "redstone" && !firstBottle.potion!.startsWith("long_")) ||
          (r === "glowstone_dust" && !firstBottle.potion!.startsWith("strong_")) ||
          (r === "gunpowder" && firstBottle.name === "potion") ||
          (r === "dragon_breath" && firstBottle.name === "splash_potion"),
      );
      startIdx = modIdx >= 0 ? modIdx : plan.reagents.length;
    }

    const stepsToRun = plan.reagents.slice(startIdx);
    if (stepsToRun.length === 0) {
      if (options.wait === true) {
        const finished: Array<{ name: string; potion?: string }> = [];
        for (const s of [0, 1, 2]) {
          const info = session.decodeSlot(s);
          if (!info) continue;
          const took = await quickMoveStationSlot(session, s, 420);
          if (took) finished.push({ name: info.name, ...(info.potion ? { potion: info.potion } : {}) });
        }
        worldRecord.clearActiveBrewingStand(standPos);
        options.markProgress?.();
        return {
          ok: finished.length > 0,
          summary: `Collected already-finished ${finished.length}× ${plan.containerKind}(${plan.potionId}) from brewing stand.`,
          data: { target_potion: plan.potionId, container_kind: plan.containerKind, stages: [], collected: finished.length, bottles: finished },
        };
      }
      return {
        ok: true,
        summary: `Brewing stand already holds finished ${plan.containerKind}(${plan.potionId}); call collect to take them.`,
        data: { pos: { x: standPos.x, y: standPos.y, z: standPos.z }, remaining_steps: [], ready_to_collect: true },
      };
    }
    const missingNow = stepsToRun.filter((r) => countInventoryItem(bot, r) === 0);
    if (missingNow.length > 0 && (options.wait === true || missingNow[0] === stepsToRun[0])) {
      return {
        ok: false,
        summary: `Missing brewing reagent(s) for ${plan.containerKind}(${plan.potionId}): ${missingNow.join(", ")}.`,
        data: { plan, missing_reagents: missingNow, missing_all: missingReagents },
      };
    }

    // Helper to load one reagent and start the 20s (400-tick) brew stage!
    const loadStageReagent = async (reagentName: string): Promise<boolean> => {
      // Clear any leftover incompatible ingredient in slot 3.
      const existingIng = session.decodeSlot(3);
      if (existingIng && existingIng.name !== reagentName) {
        await quickMoveStationSlot(session, 3, 300);
      }
      if (!session.decodeSlot(3)) {
        const ingSlot = session.findInventorySlot((info) => info.name === reagentName);
        if (!ingSlot) return false;
        const ok = await placeItemsIntoStationSlot(session, ingSlot.slot, 3, 1);
        if (!ok) return false;
      }
      await session.waitFor(() => (session.properties.get(0) ?? 0) > 0, 1_400);
      return true;
    };

    // Non-blocking start/step (`wait !== true` or `mode === "step"`): load next reagent, record in WorldRecord, and return!
    if (opMode === "step" || options.wait !== true) {
      const nextReagent = stepsToRun[0]!;
      const started = await loadStageReagent(nextReagent);
      if (!started) {
        return { ok: false, summary: `Could not load brewing reagent '${nextReagent}' into slot 3.` };
      }
      worldRecord.recordActiveBrewingStand({
        pos: standPos,
        targetPotion: plan.potionId,
        containerKind: plan.containerKind,
        remainingSteps: stepsToRun.slice(1),
        currentIngredient: nextReagent,
        bottleCount: loadedBottles,
        fuelRemaining: session.properties.get(1) ?? fuel,
        brewSecondsRemaining: 21,
      });
      options.markProgress?.();
      return {
        ok: true,
        summary: `Started brewing stage '${nextReagent}' (${loadedBottles} bottle(s)) toward ${plan.containerKind}(${plan.potionId}); ${stepsToRun.length - 1} stage(s) remaining after ~20s.`,
        data: {
          pos: { x: standPos.x, y: standPos.y, z: standPos.z },
          stage_started: nextReagent,
          remaining_steps: stepsToRun.slice(1),
          bottle_count: loadedBottles,
          target_potion: plan.potionId,
          container_kind: plan.containerKind,
        },
      };
    }

    // Blocking full multi-stage completion (`wait: true`): step cleanly through every DAG stage and collect!
    for (let sIdx = 0; sIdx < stepsToRun.length && !isCancelled() && !session.closed; sIdx++) {
      const reagent = stepsToRun[sIdx]!;
      const loadedOk = await loadStageReagent(reagent);
      if (!loadedOk) {
        return { ok: false, summary: `Could not load stage ${sIdx + 1} reagent '${reagent}'.` };
      }
      worldRecord.recordActiveBrewingStand({
        pos: standPos,
        targetPotion: plan.potionId,
        containerKind: plan.containerKind,
        remainingSteps: stepsToRun.slice(sIdx + 1),
        currentIngredient: reagent,
        bottleCount: loadedBottles,
        fuelRemaining: session.properties.get(1) ?? fuel,
        brewSecondsRemaining: 21,
      });
      options.markProgress?.();

      // Wait up to 34s per 400-tick stage (covers sub-20 TPS Paper servers safely; exits immediately at 0 ticks!).
      let sawActive = (session.properties.get(0) ?? 0) > 0;
      const stageDeadline = Date.now() + 34_000;
      while (!isCancelled() && !session.closed && Date.now() < stageDeadline) {
        await delay(400);
        const bt = session.properties.get(0) ?? 0;
        const ing = session.decodeSlot(3);
        if (bt > 0) sawActive = true;
        if (sawActive && bt === 0 && !ing) break;
        if (!sawActive && !ing && Date.now() > stageDeadline - 30_000) break;
      }
      await delay(250);
    }

    // Collect all finished bottles into inventory!
    const finished: Array<{ name: string; potion?: string }> = [];
    for (const s of [0, 1, 2]) {
      const info = session.decodeSlot(s);
      if (!info) continue;
      const took = await quickMoveStationSlot(session, s, 420);
      if (took) finished.push({ name: info.name, ...(info.potion ? { potion: info.potion } : {}) });
    }
    worldRecord.clearActiveBrewingStand(standPos);
    options.markProgress?.();

    return {
      ok: finished.length > 0,
      summary: `Brewed & collected ${finished.length}× ${plan.containerKind}(${plan.potionId}) across ${stepsToRun.length} stage(s) [${stepsToRun.join(" -> ")}].`,
      data: {
        target_potion: plan.potionId,
        container_kind: plan.containerKind,
        stages: stepsToRun,
        collected: finished.length,
        bottles: finished,
      },
    };
  } finally {
    // Keep bottles inside stand on non-blocking mode; only return nothing (or close cleanly).
    await safeCloseStationWindow(session, []);
  }
}
