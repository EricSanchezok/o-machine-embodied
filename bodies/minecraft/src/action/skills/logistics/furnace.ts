/**
 * Action Skill (`action/skills/logistics/furnace.ts`) — Multi-furnace parallel scheduler and
 * single-furnace inspector/loader/collector (`furnace`, `blast_furnace`, `smoker`).
 *
 * Responsibility:
 * - Resolve Java 1.21.4 `craft_progress_bar` race on furnace open so active burning furnaces are
 *   never falsely treated as unlit and double-fed fuel (Mineflayer Bug #5),
 * - Route ores -> `blast_furnace` (2x speed) and food -> `smoker` (2x speed) automatically when
 *   dispatching batches (`batch_smelt` or `start` without `pos`), splitting evenly across N stations
 *   with zero-waste fuel calculation,
 * - Sweep all finished outputs across nearby furnaces in one pass (`collect_all`),
 * - Maintain `WorldRecord` active-furnace completion ETAs.
 *
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import { prepareStationHand } from "../primitives/loadout.js";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { isFurnaceBlock } from "../../../knowledge/blocks.js";
import {
  getFuelBurnItems,
  getSmeltOutput,
  isSmeltableInFurnaceType,
  pickBestFuelInInventory,
} from "../../../knowledge/items.js";
import type { ServerRecipeRecord } from "../../../knowledge/recipes.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { countInventoryItem, readCarriedItems } from "../../../observation/read/inventory.js";
import { attachServerFeedback } from "../../../observation/read/scans.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import type { WorldRecord } from "../../../observation/record/world_record.js";
import type { AtomicActionParams } from "../../../shared/actions.js";
import { delay } from "../../../shared/timing.js";
import {
  parkWindowCursorSafe,
  syncInventoryWithServer,
  waitForWindowSlotSync,
} from "../../inventory_resync.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { approachBlockWithinReach } from "../primitives/navigation.js";

function checkFurnaceActive(isCancelled: () => boolean): void {
  if (isCancelled()) throw new Error("Action interrupted. Check the furnace before retrying.");
}

/**
 * Opens a furnace and captures Paper 1.21.4 `craft_progress_bar` packets from the very moment
 * the window opens, working around Mineflayer 4.39.0's `furnace.js` bug where `property 0`
 * (current fuel) arrives before `property 1` (total fuel) and leaves `furnace.fuel === 0`.
 */
async function openFurnaceWithSync(
  bot: Bot,
  station: NonNullable<ReturnType<Bot["blockAt"]>>,
  timeoutMs = 280,
): Promise<{
  furnace: Awaited<ReturnType<Bot["openFurnace"]>>;
  rawFuelTicks: number;
  rawTotalFuel: number;
}> {
  let rawFuelTicks = 0;
  let rawTotalFuel = 0;
  let sawFuelProp = false;
  let targetWindowId: number | null = null;

  const onBar = (pkt: { windowId?: number; property?: number; value?: number }) => {
    if (targetWindowId !== null && pkt?.windowId !== targetWindowId) return;
    if (pkt?.property === 0 && typeof pkt.value === "number") {
      rawFuelTicks = pkt.value;
      sawFuelProp = true;
    } else if (pkt?.property === 1 && typeof pkt.value === "number") {
      rawTotalFuel = pkt.value;
    }
  };
  bot._client?.on?.("craft_progress_bar", onBar);

  let furnace: Awaited<ReturnType<Bot["openFurnace"]>>;
  try {
    prepareStationHand(bot);
    furnace = await bot.openFurnace(station);
    targetWindowId = furnace.id;
    await waitForWindowSlotSync(bot, furnace.id, Math.min(180, timeoutMs));
    if (!sawFuelProp) {
      const deadline = Date.now() + Math.max(80, timeoutMs - 100);
      while (!sawFuelProp && Date.now() < deadline) {
        await delay(25);
      }
    }
  } finally {
    bot._client?.off?.("craft_progress_bar", onBar);
  }
  return { furnace, rawFuelTicks, rawTotalFuel };
}

function stationTypeOf(name: string): "furnace" | "blast_furnace" | "smoker" {
  if (name === "blast_furnace" || name === "smoker") return name;
  return "furnace";
}

function findNearbyFurnaces(bot: Bot, maxDistance = 18): Array<NonNullable<ReturnType<Bot["blockAt"]>>> {
  if (!bot.entity) return [];
  const registry = getMinecraftRegistry(bot);
  const ids = ["blast_furnace", "smoker", "furnace"]
    .map((n) => (registry.blocksByName[n] as { id?: number } | undefined)?.id)
    .filter((id): id is number => typeof id === "number");
  if (ids.length === 0) return [];
  const origin = bot.entity.position;
  return bot
    .findBlocks({ matching: ids, maxDistance, count: 24 })
    .map((p) => bot.blockAt(p))
    .filter((b): b is NonNullable<ReturnType<Bot["blockAt"]>> => Boolean(b && isFurnaceBlock(b.name)))
    .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin));
}

/**
 * Ranks compatible furnaces so ores strictly prefer `blast_furnace` (2x) and food strictly prefers
 * `smoker` (2x), falling back to standard `furnace` only when specialized stations aren't available.
 */
function selectCompatibleFurnaces(
  stations: Array<NonNullable<ReturnType<Bot["blockAt"]>>>,
  inputName: string,
): Array<NonNullable<ReturnType<Bot["blockAt"]>>> {
  const compatible = stations.filter((s) => isSmeltableInFurnaceType(s.name, inputName));
  const specialized = compatible.filter((s) => s.name === "blast_furnace" || s.name === "smoker");
  return specialized.length > 0 ? specialized : compatible;
}

async function operateSingleFurnace(
  bot: Bot,
  blockPos: Vec3,
  mode: "start" | "check" | "collect",
  params: { target?: string; count?: number; fuel?: string },
  context: {
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
    serverRecipes?: readonly ServerRecipeRecord[];
    worldRecord?: WorldRecord;
    store?: ObservationStore;
  },
): Promise<BlockActionOutcome> {
  const { isCancelled, onSubmitted, markProgress, serverRecipes, worldRecord, store } = context;
  const { target, count = 1 } = params;

  const station = bot.blockAt(blockPos);
  if (!station || !isFurnaceBlock(station.name)) {
    return { ok: false, summary: "The selected furnace is absent." };
  }

  const reached = await approachBlockWithinReach(bot, blockPos, {
    walkThreshold: 3.5,
    standDistance: 2,
    timeoutMs: 8_000,
    isCancelled,
  });
  checkFurnaceActive(isCancelled);
  const freshStation = bot.blockAt(blockPos);
  if (!reached || !freshStation || freshStation.name !== station.name) {
    return { ok: false, summary: "The selected furnace is unreachable or changed." };
  }

  const startedAtMs = Date.now();
  const prevActionBar = store?.getLastActionBar()?.text ?? null;
  const { furnace, rawFuelTicks, rawTotalFuel } = await openFurnaceWithSync(bot, freshStation, 280);
  try {
    checkFurnaceActive(isCancelled);
    const output = furnace.outputItem();
    const input = furnace.inputItem();
    const fuelStack = furnace.fuelItem();
    const liveProps = bot.blockAt(blockPos)?.getProperties?.() ?? freshStation.getProperties?.();
    const blockLit = liveProps?.["lit"] === true || liveProps?.["lit"] === "true";
    const computedFraction =
      rawTotalFuel > 0 && rawFuelTicks > 0
        ? rawFuelTicks / rawTotalFuel
        : typeof furnace.fuel === "number" && furnace.fuel > 0
          ? furnace.fuel
          : blockLit
            ? 0.5
            : 0;
    const isBurning = rawFuelTicks > 0 || computedFraction > 0 || blockLit;
    const fuelBurnFraction = computedFraction;
    const snapshot = {
      station: freshStation.name,
      pos: { x: blockPos.x, y: blockPos.y, z: blockPos.z },
      input: input?.name,
      remaining: input?.count ?? 0,
      output: output?.name,
      available: output?.count ?? 0,
      fuel: fuelStack?.count ?? 0,
      fuel_item: fuelStack?.name,
      burning: isBurning,
    };

    if (mode === "check") {
      if (input && (isBurning || (fuelStack?.count ?? 0) > 0)) {
        const outName = getSmeltOutput(input.name, serverRecipes) ?? output?.name ?? input.name;
        worldRecord?.recordActiveFurnace(
          blockPos,
          stationTypeOf(freshStation.name),
          input.name,
          outName,
          input.count,
        );
      } else if (!input && !output) {
        worldRecord?.clearActiveFurnace(blockPos);
      }
      return { ok: true, summary: "Inspected the furnace.", data: snapshot };
    }

    if (mode === "collect") {
      if (!output) {
        return {
          ok: false,
          summary: "No smelted output ready in the furnace yet.",
          data: snapshot,
        };
      }
      if (target && output.name !== target) {
        return {
          ok: false,
          summary: `Furnace output holds ${output.name} (x${output.count}), not ${target}.`,
          data: snapshot,
        };
      }
      if (
        params.count !== undefined &&
        (output.count < count || output.count > count + (isBurning ? 1 : 0))
      ) {
        return {
          ok: false,
          summary: `Furnace output holds ${output.count} ${output.name}, which does not match requested ${count} (taking output collects the full stack).`,
          data: snapshot,
        };
      }
      const outputName = output.name;
      const countInOpenWindow = () =>
        readCarriedItems(bot)
          .filter((it) => it.name === outputName)
          .reduce((sum, it) => sum + it.count, 0);
      const before = countInOpenWindow();
      const expectedMin = output.count;
      onSubmitted?.();
      await furnace.takeOutput();
      await waitForWindowSlotSync(bot, furnace.id, 260);
      checkFurnaceActive(isCancelled);
      markProgress?.();
      const received = Math.max(
        countInOpenWindow() - before,
        countInventoryItem(bot, outputName) - before,
      );
      const ok = received >= expectedMin || !furnace.outputItem();
      if (!furnace.inputItem()) {
        worldRecord?.clearActiveFurnace(blockPos);
      }
      return attachServerFeedback(
        {
          ok,
          summary: ok
            ? `Inventory gained ${Math.max(received, expectedMin)} ${outputName} (expected at least ${expectedMin}).`
            : `Furnace at (${blockPos.x},${blockPos.y},${blockPos.z}) rejected or failed to yield ${outputName} (expected at least ${expectedMin}; furnace may be locked or server-managed).`,
          data: {
            item: outputName,
            received: Math.max(received, ok ? expectedMin : 0),
            expected_min: expectedMin,
            pos: snapshot.pos,
            ...(!ok ? { rejected: true } : {}),
          },
        },
        store,
        startedAtMs,
        prevActionBar,
        { includeActionBar: true },
      );
    }

    // mode === "start"
    const smeltOutput = target ? getSmeltOutput(target, serverRecipes) : null;
    if (!target || !smeltOutput || !isSmeltableInFurnaceType(freshStation.name, target)) {
      return {
        ok: false,
        summary: `${target ?? "input"} cannot be smelted in ${freshStation.name}.`,
        data: snapshot,
      };
    }
    if ((input && input.name !== target) || (output && output.name !== smeltOutput)) {
      return {
        ok: false,
        summary: "Furnace holds a different item/output. Collect or choose an empty furnace.",
        data: snapshot,
      };
    }

    const registry = getMinecraftRegistry(bot);
    const carried = readCarriedItems(bot);
    const fuel = pickBestFuelInInventory(bot, params.fuel, carried);
    const source = registry.itemsByName[target];
    if (!source || countInventoryItem(bot, target) < count) {
      throw new Error("Insufficient input.");
    }

    // Compute exact zero-waste additional fuel needed considering existing fuel stack + active burn!
    const totalInputAfter = (input?.count ?? 0) + count;
    const existingFuelItemsCapacity =
      (fuelStack ? fuelStack.count * getFuelBurnItems(fuelStack.name) : 0) +
      (isBurning ? Math.max(1, Math.floor(fuelBurnFraction * 8)) : 0);
    const deficitSmeltItems = Math.max(0, totalInputAfter - existingFuelItemsCapacity);

    if (deficitSmeltItems > 0) {
      if (!fuel || (params.fuel && fuel !== params.fuel)) {
        throw new Error("Fuel unavailable.");
      }
      const burnItemsPerFuel = getFuelBurnItems(fuel);
      if (burnItemsPerFuel <= 0) throw new Error(`'${fuel}' is not valid furnace fuel.`);
      // If furnace already has a different fuel item in slot 1, only add matching fuel.
      const chosenFuel = fuelStack && fuelStack.name !== fuel ? fuelStack.name : fuel;
      const chosenBurn = getFuelBurnItems(chosenFuel);
      const fuelNeeded = Math.ceil(deficitSmeltItems / Math.max(0.5, chosenBurn));
      if (countInventoryItem(bot, chosenFuel) < fuelNeeded + (chosenFuel === target ? count : 0)) {
        throw new Error("Insufficient fuel.");
      }
      if (fuelNeeded > 0) {
        const fuelSlotBefore = furnace.fuelItem()?.count ?? 0;
        const invFuelBefore = countInventoryItem(bot, chosenFuel);
        onSubmitted?.();
        await furnace.putFuel(registry.itemsByName[chosenFuel]!.id, null, fuelNeeded);
        await waitForWindowSlotSync(bot, furnace.id, 220);
        checkFurnaceActive(isCancelled);
        const fuelSlotAfter = furnace.fuelItem()?.count ?? 0;
        const invFuelAfter = countInventoryItem(bot, chosenFuel);
        const fuelAccepted =
          fuelSlotAfter > fuelSlotBefore ||
          invFuelAfter < invFuelBefore ||
          (!isBurning && (furnace.fuel ?? 0) > 0);
        if (!fuelAccepted) {
          return attachServerFeedback(
            {
              ok: false,
              summary: `Furnace at (${blockPos.x},${blockPos.y},${blockPos.z}) rejected fuel placement (slot unchanged; furnace may be locked or server-managed).`,
              data: {
                pos: snapshot.pos,
                station: freshStation.name,
                rejected: true,
              },
            },
            store,
            startedAtMs,
            prevActionBar,
            { includeActionBar: true },
          );
        }
      }
    }

    checkFurnaceActive(isCancelled);
    const inputBefore = furnace.inputItem()?.count ?? 0;
    const invInputBefore = countInventoryItem(bot, target);
    onSubmitted?.();
    await furnace.putInput(source.id, null, count);
    await waitForWindowSlotSync(bot, furnace.id, 220);
    await delay(60);
    markProgress?.();
    const placed = furnace.inputItem();
    const slotDelta = placed?.name === target ? placed.count - inputBefore : 0;
    const invDelta = invInputBefore - countInventoryItem(bot, target);
    const minProgress = count <= 1 ? 1 : Math.max(1, count - 1);
    const confirmed =
      (placed?.name === target && slotDelta >= minProgress) || invDelta >= minProgress;
    if (confirmed) {
      worldRecord?.recordActiveFurnace(
        blockPos,
        stationTypeOf(freshStation.name),
        target,
        smeltOutput,
        placed?.count ?? count,
      );
    }
    return attachServerFeedback(
      {
        ok: confirmed,
        summary: confirmed
          ? `Loaded ${count} ${target} into ${freshStation.name} @(${blockPos.x},${blockPos.y},${blockPos.z}).`
          : `Furnace at (${blockPos.x},${blockPos.y},${blockPos.z}) rejected input placement (slot unchanged; furnace may be locked or server-managed).`,
        data: {
          pos: snapshot.pos,
          station: freshStation.name,
          expected: smeltOutput,
          count,
          finished: false,
          ...(!confirmed ? { rejected: true } : {}),
        },
      },
      store,
      startedAtMs,
      prevActionBar,
      { includeActionBar: true },
    );
  } finally {
    if (bot.currentWindow) {
      await parkWindowCursorSafe(bot, furnace, isCancelled);
      try {
        furnace.close();
      } catch {
        // Ignore close errors.
      }
      if (!isCancelled()) {
        await syncInventoryWithServer(bot, 180);
      }
    }
  }
}

/**
 * Splits a smelting job evenly across all compatible nearby furnaces (routing ores -> blast_furnace,
 * food -> smoker) with zero-waste fuel ratios.
 */
async function executeParallelBatchSmelt(
  bot: Bot,
  params: AtomicActionParams,
  context: {
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
    serverRecipes?: readonly ServerRecipeRecord[];
    worldRecord?: WorldRecord;
    store?: ObservationStore;
  },
): Promise<BlockActionOutcome> {
  const batchStartMs = Date.now();
  const batchPrevBar = context.store?.getLastActionBar()?.text ?? null;
  const target = params.target?.trim();
  if (!target) {
    return { ok: false, summary: "batch_smelt requires 'target' (input item name to smelt)." };
  }
  const smeltOutput = getSmeltOutput(target, context.serverRecipes);
  if (!smeltOutput) {
    return { ok: false, summary: `'${target}' cannot be smelted.` };
  }
  const available = countInventoryItem(bot, target);
  const requested = Math.min(available, params.count ?? available);
  if (requested < 1) {
    return { ok: false, summary: `No '${target}' in inventory to smelt.` };
  }

  const allStations = findNearbyFurnaces(bot, 18);
  const stations = selectCompatibleFurnaces(allStations, target);
  if (stations.length === 0) {
    return {
      ok: false,
      summary: `No reachable compatible furnace/blast_furnace/smoker within 18m for '${target}'.`,
    };
  }

  // Split evenly across up to 6 compatible stations (min 1 item per station).
  const activeStations = stations.slice(0, Math.min(6, requested));
  let remaining = requested;
  let totalLoaded = 0;
  let stationsTried = 0;
  let consecutiveServerRejections = 0;
  const rejectionNotes: string[] = [];
  const dispatched: Array<{ station: string; pos: { x: number; y: number; z: number }; count: number }> = [];

  for (let i = 0; i < activeStations.length && remaining > 0; i++) {
    if (context.isCancelled()) break;
    const station = activeStations[i]!;
    const stationsLeft = activeStations.length - i;
    const share = Math.ceil(remaining / stationsLeft);
    stationsTried++;
    try {
      const res = await operateSingleFurnace(
        bot,
        station.position.floored(),
        "start",
        { target, count: share, fuel: params.fuel },
        context,
      );
      if (res.ok) {
        totalLoaded += share;
        remaining -= share;
        consecutiveServerRejections = 0;
        dispatched.push({
          station: station.name,
          pos: { x: station.position.x, y: station.position.y, z: station.position.z },
          count: share,
        });
      } else if (res.data?.rejected) {
        rejectionNotes.push(res.summary);
        const hasServerMsg =
          Array.isArray(res.data.server_messages) && res.data.server_messages.length > 0;
        if (hasServerMsg) {
          consecutiveServerRejections++;
          if (consecutiveServerRejections >= 2) break;
        }
      }
    } catch {
      // Skip occupied or fuel-short station and try remaining ones.
    }
  }

  if (totalLoaded === 0) {
    return attachServerFeedback(
      {
        ok: false,
        summary:
          rejectionNotes[0] ??
          `Could not load '${target}' into any nearby furnace (check fuel or occupied outputs).`,
        data: {
          stations_tried: stationsTried,
          ...(rejectionNotes.length > 0 ? { rejected: true } : {}),
        },
      },
      context.store,
      batchStartMs,
      batchPrevBar,
      { includeActionBar: true },
    );
  }

  return {
    ok: true,
    summary: `Parallel-loaded ${totalLoaded}x ${target} (-> ${smeltOutput}) across ${dispatched.length} station(s): ${dispatched.map((d) => `${d.station}×${d.count}`).join(", ")}.`,
    data: {
      input: target,
      expected_output: smeltOutput,
      requested: params.count ?? available,
      loaded: totalLoaded,
      stations: dispatched,
    },
  };
}

/** Collects ready smelted outputs from every reachable nearby or WorldRecord-tracked active furnace. */
async function collectAllNearbyFurnaces(
  bot: Bot,
  targetOutput: string | undefined,
  context: {
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
    serverRecipes?: readonly ServerRecipeRecord[];
    worldRecord?: WorldRecord;
    store?: ObservationStore;
  },
): Promise<BlockActionOutcome> {
  const sweepStartMs = Date.now();
  const sweepPrevBar = context.store?.getLastActionBar()?.text ?? null;
  const seenKeys = new Set<string>();
  const stations: Array<NonNullable<ReturnType<Bot["blockAt"]>>> = [];
  for (const st of findNearbyFurnaces(bot, 24)) {
    const k = `${st.position.x},${st.position.y},${st.position.z}`;
    if (!seenKeys.has(k)) {
      seenKeys.add(k);
      stations.push(st);
    }
  }
  if (context.worldRecord && bot.entity) {
    for (const active of context.worldRecord.listActiveFurnaces()) {
      if (active.pos.distanceTo(bot.entity.position) > 48) continue;
      const k = `${active.pos.x},${active.pos.y},${active.pos.z}`;
      if (seenKeys.has(k)) continue;
      const blk = bot.blockAt(active.pos);
      if (blk && isFurnaceBlock(blk.name)) {
        seenKeys.add(k);
        stations.push(blk);
      }
    }
  }
  if (stations.length === 0) {
    return { ok: false, summary: "No reachable or active tracked furnace found within 48m." };
  }

  const collectedTotals: Record<string, number> = {};
  let stationsSwept = 0;
  let consecutiveServerRejections = 0;
  const rejectionNotes: string[] = [];

  for (const station of stations) {
    if (context.isCancelled()) break;
    try {
      const res = await operateSingleFurnace(
        bot,
        station.position.floored(),
        "collect",
        { target: targetOutput },
        context,
      );
      if (res.ok && res.data && typeof res.data.item === "string") {
        const received = Number(res.data.received ?? 0);
        if (received > 0) {
          collectedTotals[res.data.item] = (collectedTotals[res.data.item] ?? 0) + received;
          stationsSwept++;
          consecutiveServerRejections = 0;
        }
      } else if (res.data?.rejected) {
        rejectionNotes.push(res.summary);
        const hasServerMsg =
          Array.isArray(res.data.server_messages) && res.data.server_messages.length > 0;
        if (hasServerMsg) {
          consecutiveServerRejections++;
          if (consecutiveServerRejections >= 2) break;
        }
      }
    } catch {
      // Ignore empty furnaces during sweep.
    }
  }

  const entries = Object.entries(collectedTotals);
  if (entries.length === 0) {
    return attachServerFeedback(
      {
        ok: false,
        summary:
          rejectionNotes[0] ??
          `Checked ${stations.length} furnace(s); no finished outputs ready yet.`,
        data: {
          checked: stations.length,
          collected: {},
          ...(rejectionNotes.length > 0 ? { rejected: true } : {}),
        },
      },
      context.store,
      sweepStartMs,
      sweepPrevBar,
      { includeActionBar: true },
    );
  }

  return {
    ok: true,
    summary: `Collected from ${stationsSwept} furnace(s): ${entries.map(([k, v]) => `${k}×${v}`).join(", ")}.`,
    data: { stations_swept: stationsSwept, collected: collectedTotals },
  };
}

/**
 * Operates single or multiple furnaces (`start`, `check`, `collect`, `batch_smelt`, `collect_all`)
 * without blocking the companion while smelting runs in the background.
 */
export async function operateFurnace(
  bot: Bot,
  params: AtomicActionParams,
  context: {
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
    serverRecipes?: readonly ServerRecipeRecord[];
    worldRecord?: WorldRecord;
    store?: ObservationStore;
  },
): Promise<BlockActionOutcome> {
  const mode = (params.mode ?? "start").toLowerCase();

  if (mode === "collect_all" || (mode === "collect" && !params.pos)) {
    return collectAllNearbyFurnaces(bot, params.target?.trim(), context);
  }
  if (mode === "batch_smelt" || (mode === "start" && !params.pos)) {
    return executeParallelBatchSmelt(bot, params, context);
  }
  if (!params.pos || !["start", "check", "collect"].includes(mode)) {
    return {
      ok: false,
      summary:
        "Choose mode='batch_smelt'|'collect_all' (auto multi-furnace) or specify pos with mode='start'|'check'|'collect'.",
    };
  }
  const blockPos = new Vec3(
    Math.floor(params.pos.x),
    Math.floor(params.pos.y),
    Math.floor(params.pos.z),
  );
  return operateSingleFurnace(
    bot,
    blockPos,
    mode as "start" | "check" | "collect",
    { target: params.target, count: params.count, fuel: params.fuel },
    context,
  );
}
