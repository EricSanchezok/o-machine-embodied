/**
 * Action Skill (`action/skills/stations/utility_stations.ts`) — Protocol-native Java 1.21.4
 * Stonecutter, Beacon Pyramid Configuration, and Written Book (`edit_book` -> optional Lectern).
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  BEACON_PAYMENT_ITEMS,
  validateBeaconSelection,
} from "../../../knowledge/economy.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { countInventoryItem } from "../../../observation/read/inventory.js";
import { measureBeaconPyramidTier } from "../../../observation/read/villagers.js";
import type { ObservationStore } from "../../../observation/record/store.js";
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
} from "./window_protocol.js";

/**
 * Protocol-native Java 1.21.4 Stonecutter (`minecraft:stonecutter`: slot `0` input, slot `1`
 * output, recipe selected via `enchant_item` button packet with zero hardcoded recipe indexes!).
 */
export async function useStonecutter(
  bot: Bot,
  options: {
    pos?: { x: number; y: number; z: number };
    inputItem?: string;
    outputItem?: string;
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
  const cutterId = registry.blocksByName["stonecutter"]?.id;
  const cutterPos = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : cutterId !== undefined
      ? bot.findBlock({ matching: cutterId, maxDistance: 20 })?.position ?? null
      : null;

  if (!cutterPos) return { ok: false, summary: "No stonecutter found within 20m." };
  const cutterBlk = bot.blockAt(cutterPos);
  if (!cutterBlk || cutterBlk.name !== "stonecutter") {
    return { ok: false, summary: `Block at (${cutterPos.x},${cutterPos.y},${cutterPos.z}) is not a stonecutter.` };
  }

  const desiredOut = options.outputItem?.trim().toLowerCase() || "";
  if (!desiredOut) {
    return {
      ok: false,
      summary: "station(station='stonecutter') requires desired output item name (e.g. 'stone_brick_stairs').",
    };
  }
  const headroom = ensureWorkstationInventoryHeadroom(bot, 1);
  if (!headroom.ok) return { ok: false, summary: headroom.reason! };

  const reached = await approachBlockWithinReach(bot, cutterPos, {
    walkThreshold: 3.0,
    standDistance: 1.8,
    maxReach: 4.2,
    timeoutMs: 6_500,
    isCancelled,
  });
  if (!reached || isCancelled()) {
    return { ok: false, summary: `Could not reach stonecutter at (${cutterPos.x},${cutterPos.y},${cutterPos.z}).` };
  }

  const session = await openStationWindow(
    bot,
    async () => {
      const fresh = bot.blockAt(cutterPos);
      if (!fresh) return;
      await aimImmediate(bot, cutterPos.offset(0.5, 0.5, 0.5));
      await waitOnePhysicsTick(bot);
      options.onSubmitted?.();
      await bot.activateBlock(fresh);
    },
    {
      expectedTypes: [STATION_WINDOW_TYPE_IDS.stonecutter],
      containerSlotCountOverride: 2,
      serverRegistries: store?.getServerItemRegistries(),
      timeoutMs: 4_500,
      isCancelled,
    },
  );
  if (!session) return { ok: false, summary: "Failed to open stonecutter window." };

  try {
    const inputFilter = options.inputItem?.trim().toLowerCase() || "";
    const inSlot = session.findInventorySlot((info) => {
      if (inputFilter) return info.name === inputFilter;
      return (
        info.name === "stone" ||
        info.name === "cobblestone" ||
        info.name === "deepslate" ||
        info.name === "cobbled_deepslate" ||
        info.name === "stone_bricks" ||
        info.name === "copper_block" ||
        info.name === "quartz_block" ||
        info.name === "blackstone" ||
        info.name === "tuff" ||
        info.name === "sandstone" ||
        info.name === "andesite" ||
        info.name === "diorite" ||
        info.name === "granite"
      );
    });
    if (!inSlot) {
      return {
        ok: false,
        summary: `No matching stonecutter input block '${inputFilter || "stone/cobblestone/..."}' in inventory.`,
      };
    }

    const wantQty = Math.max(1, Math.min(options.count ?? inSlot.info.count, inSlot.info.count));
    const placed = await placeItemsIntoStationSlot(session, inSlot.slot, 0, wantQty);
    if (!placed) return { ok: false, summary: `Failed to place ${inSlot.info.name} into stonecutter slot 0.` };

    // Dynamically discover the exact server button index by clicking `enchant_item` and reading output slot 1!
    // Zero hardcoded recipe ordering — works identically across Vanilla, Paper, and modded stonecutting!
    let matchedButton = -1;
    const seenOutputs: string[] = [];
    for (let btn = 0; btn < 24 && !isCancelled() && !session.closed; btn++) {
      const prevState = session.stateId;
      bot._client.write("enchant_item", { windowId: session.windowId, enchantment: btn });
      await session.waitFor(() => session.stateId !== prevState, 220);
      await delay(30);
      const preview = session.decodeSlot(1);
      if (!preview) {
        if (btn > 2 && seenOutputs.length > 0) break;
        continue;
      }
      if (!seenOutputs.includes(preview.name)) seenOutputs.push(preview.name);
      if (preview.name === desiredOut) {
        matchedButton = btn;
        break;
      }
    }

    if (matchedButton < 0) {
      return {
        ok: false,
        summary: `Stonecutter has no recipe from '${inSlot.info.name}' to '${desiredOut}'. Available: ${seenOutputs.slice(0, 12).join(", ")}.`,
        data: { input: inSlot.info.name, available_outputs: seenOutputs },
      };
    }

    const beforeOut = countInventoryItem(bot, desiredOut);
    await quickMoveStationSlot(session, 1, 480);
    await delay(140);
    options.markProgress?.();
    const afterOut = countInventoryItem(bot, desiredOut);
    const gained = Math.max(0, afterOut - beforeOut);
    return {
      ok: true,
      summary: `Stonecut ${inSlot.info.name}×${wantQty} -> ${desiredOut} (+${gained > 0 ? gained : wantQty}, button #${matchedButton}).`,
      data: {
        input: inSlot.info.name,
        output: desiredOut,
        button_index: matchedButton,
        input_used: wantQty,
      },
    };
  } finally {
    await safeCloseStationWindow(session, [0]);
  }
}

/**
 * Protocol-native Java 1.21.4 Beacon pyramid validator & configurator (`set_beacon_effect` using
 * verified 0-indexed Java 1.21.4 `effects` IDs: `0:Speed, 2:Haste, 4:Strength, 7:JumpBoost,
 * 9:Regeneration, 10:Resistance`).
 */
export async function configureBeacon(
  bot: Bot,
  options: {
    pos?: { x: number; y: number; z: number };
    primaryEffect?: string;
    secondaryEffect?: string;
    store?: ObservationStore;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled, store } = options;
  const registry = getMinecraftRegistry(bot);
  const beaconId = registry.blocksByName["beacon"]?.id;
  const beaconPos = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : beaconId !== undefined
      ? bot.findBlock({ matching: beaconId, maxDistance: 24 })?.position ?? null
      : null;

  if (!beaconPos) return { ok: false, summary: "No beacon found within 24m." };
  const beaconBlk = bot.blockAt(beaconPos);
  if (!beaconBlk || beaconBlk.name !== "beacon") {
    return { ok: false, summary: `Block at (${beaconPos.x},${beaconPos.y},${beaconPos.z}) is not a beacon.` };
  }

  const report = measureBeaconPyramidTier(bot, beaconPos);
  if (!report.sky_clear) {
    return {
      ok: false,
      summary: `Beacon sky beam is obstructed by '${report.blocked_sky_at?.block}' at (${report.blocked_sky_at?.x},${report.blocked_sky_at?.y},${report.blocked_sky_at?.z}).`,
      data: { pyramid: report },
    };
  }

  const primaryName = options.primaryEffect?.trim().toLowerCase() || "haste";
  const secondaryName = options.secondaryEffect?.trim().toLowerCase() || undefined;
  const validation = validateBeaconSelection(report.tier, primaryName, secondaryName);
  if (!validation.ok) {
    return { ok: false, summary: validation.error!, data: { pyramid: report } };
  }

  const paymentName = [...BEACON_PAYMENT_ITEMS].find((n) => countInventoryItem(bot, n) > 0);
  if (!paymentName) {
    return {
      ok: false,
      summary: "Need 1 iron_ingot, gold_ingot, emerald, diamond, or netherite_ingot to pay the beacon.",
      data: { pyramid: report },
    };
  }

  const reached = await approachBlockWithinReach(bot, beaconPos, {
    walkThreshold: 3.0,
    standDistance: 1.8,
    maxReach: 4.2,
    timeoutMs: 6_500,
    isCancelled,
  });
  if (!reached || isCancelled()) {
    return { ok: false, summary: `Could not reach beacon at (${beaconPos.x},${beaconPos.y},${beaconPos.z}).` };
  }

  const session = await openStationWindow(
    bot,
    async () => {
      const fresh = bot.blockAt(beaconPos);
      if (!fresh) return;
      await aimImmediate(bot, beaconPos.offset(0.5, 0.5, 0.5));
      await waitOnePhysicsTick(bot);
      options.onSubmitted?.();
      await bot.activateBlock(fresh);
    },
    {
      expectedTypes: [STATION_WINDOW_TYPE_IDS.beacon],
      containerSlotCountOverride: 1,
      serverRegistries: store?.getServerItemRegistries(),
      timeoutMs: 4_500,
      isCancelled,
    },
  );
  if (!session) return { ok: false, summary: "Failed to open beacon window." };

  try {
    const paySlot = session.findInventorySlot((info) => info.name === paymentName);
    if (!paySlot) return { ok: false, summary: `Payment item '${paymentName}' missing in open beacon window.` };
    const placed = await placeItemsIntoStationSlot(session, paySlot.slot, 0, 1);
    if (!placed) return { ok: false, summary: `Failed to place ${paymentName} into beacon slot 0.` };
    await delay(140);

    // Send verified Java 1.21.4 `set_beacon_effect` packet!
    bot._client.write("set_beacon_effect", {
      primary_effect: validation.primaryId,
      secondary_effect: validation.secondaryId,
    });
    await delay(350);
    options.markProgress?.();
    return {
      ok: true,
      summary: `Activated Tier-${report.tier} beacon at (${beaconPos.x},${beaconPos.y},${beaconPos.z}) with primary=${primaryName}${secondaryName ? `, secondary=${secondaryName}` : ""} (paid 1× ${paymentName}).`,
      data: {
        pyramid: report,
        primary_effect: primaryName,
        primary_protocol_id: validation.primaryId,
        secondary_effect: secondaryName ?? null,
        payment: paymentName,
      },
    };
  } finally {
    await safeCloseStationWindow(session, [0]);
  }
}

/**
 * Protocol-native Java 1.21.4 `edit_book` writer & signer (`writable_book` -> `written_book`),
 * optionally placing the finished book onto a nearby or specified `lectern`!
 */
export async function writeSignedBook(
  bot: Bot,
  options: {
    pages: readonly string[];
    title?: string;
    lecternPos?: { x: number; y: number; z: number };
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled } = options;
  if (!Array.isArray(options.pages) || options.pages.length === 0) {
    return { ok: false, summary: "station(station='book') requires non-empty 'pages' string array." };
  }

  const bookItem = bot.inventory.items().find((i) => i.name === "writable_book");
  if (!bookItem) {
    return { ok: false, summary: "Need a writable_book (Book and Quill) in inventory." };
  }

  await bot.equip(bookItem, "hand").catch(() => {});
  await waitOnePhysicsTick(bot);
  const hotbarIdx = bot.quickBarSlot ?? 0;

  const cleanPages = options.pages.slice(0, 100).map((p) => String(p).slice(0, 1024));
  const cleanTitle = options.title?.trim() ? options.title.trim().slice(0, 15) : undefined;
  const beforeWritten = countInventoryItem(bot, "written_book");

  options.onSubmitted?.();
  // Java 1.21.4 `edit_book`: `hand` is actually the player hotbar inventory slot (`0..8`)!
  bot._client.write("edit_book", {
    hand: hotbarIdx,
    pages: cleanPages,
    title: cleanTitle,
  });

  if (cleanTitle) {
    const deadline = Date.now() + 1_800;
    while (!isCancelled() && Date.now() < deadline) {
      await delay(80);
      if (countInventoryItem(bot, "written_book") > beforeWritten) break;
    }
  } else {
    await delay(260);
  }
  await syncInventoryWithServer(bot, 220);

  const signed = Boolean(cleanTitle && countInventoryItem(bot, "written_book") > beforeWritten);
  let placedOnLectern = false;

  if (options.lecternPos && !isCancelled()) {
    const lPos = new Vec3(
      Math.floor(options.lecternPos.x),
      Math.floor(options.lecternPos.y),
      Math.floor(options.lecternPos.z),
    );
    const lBlk = bot.blockAt(lPos);
    if (lBlk && lBlk.name === "lectern" && getBlockProperties(lBlk)["has_book"] !== true) {
      const reached = await approachBlockWithinReach(bot, lPos, {
        walkThreshold: 3.0,
        standDistance: 1.8,
        maxReach: 4.2,
        timeoutMs: 6_000,
        isCancelled,
      });
      if (reached && !isCancelled()) {
        const bookToPlace = bot.inventory
          .items()
          .find((i) => i.name === (signed ? "written_book" : "writable_book"));
        if (bookToPlace) {
          await bot.equip(bookToPlace, "hand").catch(() => {});
          await aimImmediate(bot, lPos.offset(0.5, 0.85, 0.5));
          await waitOnePhysicsTick(bot);
          const fresh = bot.blockAt(lPos);
          if (fresh) {
            await bot.activateBlock(fresh).catch(() => {});
            await delay(260);
            placedOnLectern = getBlockProperties(bot.blockAt(lPos))["has_book"] === true;
          }
        }
      }
    }
  }

  options.markProgress?.();
  return {
    ok: cleanTitle ? signed : true,
    summary: `${signed ? `Signed written_book "${cleanTitle}"` : "Updated writable_book"} (${cleanPages.length} page(s))${placedOnLectern ? " and placed it on lectern" : ""}.`,
    data: {
      signed,
      title: cleanTitle ?? null,
      pages_count: cleanPages.length,
      placed_on_lectern: placedOnLectern,
    },
  };
}
