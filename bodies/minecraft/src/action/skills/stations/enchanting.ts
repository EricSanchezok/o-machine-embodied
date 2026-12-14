/**
 * Action Skill (`action/skills/stations/enchanting.ts`) — Protocol-native Java 1.21.4
 * Enchanting Table driver:
 *  - Diagnoses the 5x5x2 bookshelf ring & exact inner air-ring obstructions (torch/carpet/slab).
 *  - Maps Paper 1.21.4 `craft_progress_bar` properties (`0..2` required XP levels, `4..6` dynamic
 *    `serverRegistries.enchantments` clue IDs, `7..9` preview clue levels) cleanly!
 *  - Auto-loads target item (`slot 0`) & `lapis_lazuli` (`slot 1`), supports `inspect`, `enchant`,
 *    and cheap tier-1 `reroll`, and safely returns leftover item + lapis on close.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { countInventoryItem } from "../../../observation/read/inventory.js";
import { inspectBookshelfRing } from "../../../observation/read/villagers.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { approachBlockWithinReach } from "../primitives/navigation.js";
import {
  ensureWorkstationInventoryHeadroom,
  openStationWindow,
  placeItemsIntoStationSlot,
  safeCloseStationWindow,
  STATION_WINDOW_TYPE_IDS,
} from "./window_protocol.js";

export interface EnchantmentSlotOffer {
  tier: 1 | 2 | 3;
  slot_index: 0 | 1 | 2;
  required_level: number;
  lapis_cost: 1 | 2 | 3;
  clue_enchant: string | null;
  clue_level: number | null;
}

function resolveEnchantClueName(
  clueId: number | undefined,
  bot: Bot,
  store?: ObservationStore,
): string | null {
  if (clueId === undefined || clueId < 0) return null;
  const serverList = store?.getServerItemRegistries()?.enchantments;
  if (serverList && clueId < serverList.length) {
    return serverList[clueId]!.replace(/^minecraft:/, "");
  }
  const registry = getMinecraftRegistry(bot);
  const byId = registry.enchantments?.[clueId]?.name;
  return byId ?? `enchant_${clueId}`;
}

export async function useEnchantingTable(
  bot: Bot,
  options: {
    mode?: "inspect" | "enchant" | "reroll";
    pos?: { x: number; y: number; z: number };
    target?: string;
    tier?: number;
    preferEnchant?: string;
    store?: ObservationStore;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled, store } = options;
  const registry = getMinecraftRegistry(bot);
  const tableId = registry.blocksByName["enchanting_table"]?.id;
  const tablePos = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : tableId !== undefined
      ? bot.findBlock({ matching: tableId, maxDistance: 20 })?.position ?? null
      : null;

  if (!tablePos) {
    return { ok: false, summary: "No enchanting_table found within 20m." };
  }
  const tableBlk = bot.blockAt(tablePos);
  if (!tableBlk || tableBlk.name !== "enchanting_table") {
    return {
      ok: false,
      summary: `Block at (${tablePos.x},${tablePos.y},${tablePos.z}) is '${tableBlk?.name ?? "air"}', not enchanting_table.`,
    };
  }

  const ring = inspectBookshelfRing(bot, tablePos);
  const opMode = options.mode ?? "enchant";
  const targetName = options.target?.trim().toLowerCase() || "";

  // Pure physical bookshelf diagnostic when inspect is requested without an item to preview.
  if (opMode === "inspect" && !targetName) {
    const obsNote =
      ring.obstructions.length > 0
        ? ` Obstructions blocking shelves: ${ring.obstructions
            .map((o) => `${o.block}@(${o.pos.x},${o.pos.y},${o.pos.z})`)
            .join(", ")}.`
        : "";
    return {
      ok: true,
      summary: `Enchanting table at (${tablePos.x},${tablePos.y},${tablePos.z}): ${ring.valid_bookshelves}/15 valid bookshelves (max level ${ring.max_enchant_level}).${obsNote}`,
      data: { bookshelf_ring: ring, xp_level: bot.experience?.level ?? 0 },
    };
  }

  const headroom = ensureWorkstationInventoryHeadroom(bot, 2);
  if (!headroom.ok) return { ok: false, summary: headroom.reason! };

  if (opMode !== "inspect" && countInventoryItem(bot, "lapis_lazuli") === 0) {
    return {
      ok: false,
      summary: "Need lapis_lazuli in inventory to enchant at enchanting_table.",
      data: { bookshelf_ring: ring },
    };
  }

  const reached = await approachBlockWithinReach(bot, tablePos, {
    walkThreshold: 3.0,
    standDistance: 1.8,
    maxReach: 4.2,
    timeoutMs: 6_500,
    isCancelled,
  });
  if (!reached || isCancelled()) {
    return { ok: false, summary: `Could not reach enchanting_table at (${tablePos.x},${tablePos.y},${tablePos.z}).` };
  }

  const serverRegistries = store?.getServerItemRegistries();
  const session = await openStationWindow(
    bot,
    async () => {
      const fresh = bot.blockAt(tablePos);
      if (!fresh) return;
      await aimImmediate(bot, tablePos.offset(0.5, 0.75, 0.5));
      await waitOnePhysicsTick(bot);
      options.onSubmitted?.();
      await bot.activateBlock(fresh);
    },
    {
      expectedTypes: [STATION_WINDOW_TYPE_IDS.enchantment],
      containerSlotCountOverride: 2,
      serverRegistries,
      timeoutMs: 4_500,
      isCancelled,
    },
  );
  if (!session) {
    return { ok: false, summary: "Failed to open enchanting_table window." };
  }

  try {
    // Pick unenchanted target item matching `target` (or book/tool for reroll).
    const itemSlot = session.findInventorySlot((info) => {
      if (info.enchants && info.enchants.length > 0) return false;
      if (targetName) return info.name === targetName;
      if (opMode === "reroll") {
        return info.name === "book" || info.name.endsWith("_shovel") || info.name.endsWith("_hoe");
      }
      return (
        info.name === "book" ||
        info.name.endsWith("_pickaxe") ||
        info.name.endsWith("_sword") ||
        info.name.endsWith("_axe") ||
        info.name.endsWith("_helmet") ||
        info.name.endsWith("_chestplate") ||
        info.name.endsWith("_leggings") ||
        info.name.endsWith("_boots") ||
        info.name === "bow" ||
        info.name === "fishing_rod"
      );
    });
    if (!itemSlot) {
      return {
        ok: false,
        summary: `No unenchanted '${targetName || "enchantable item"}' found in inventory.`,
        data: { bookshelf_ring: ring },
      };
    }

    const placedItem = await placeItemsIntoStationSlot(session, itemSlot.slot, 0, 1);
    if (!placedItem) {
      return { ok: false, summary: `Failed to place '${itemSlot.info.name}' into enchanting slot 0.` };
    }

    const lapisSlot = session.findInventorySlot((info) => info.name === "lapis_lazuli");
    if (lapisSlot) {
      await placeItemsIntoStationSlot(session, lapisSlot.slot, 1, Math.min(3, lapisSlot.info.count));
    }

    // Wait for non-zero server `craft_progress_bar` properties (0..2 = level requirements).
    await session.waitFor(
      () =>
        (session.properties.get(0) ?? 0) > 0 ||
        (session.properties.get(1) ?? 0) > 0 ||
        (session.properties.get(2) ?? 0) > 0,
      1_600,
    );
    await delay(100);

    const offers: EnchantmentSlotOffer[] = ([0, 1, 2] as const).map((slotIdx) => ({
      tier: (slotIdx + 1) as 1 | 2 | 3,
      slot_index: slotIdx,
      required_level: session.properties.get(slotIdx) ?? 0,
      lapis_cost: (slotIdx + 1) as 1 | 2 | 3,
      clue_enchant: resolveEnchantClueName(session.properties.get(4 + slotIdx), bot, store),
      clue_level:
        (session.properties.get(7 + slotIdx) ?? -1) > 0
          ? session.properties.get(7 + slotIdx)!
          : null,
    }));

    if (opMode === "inspect") {
      const offerText = offers
        .map(
          (o) =>
            `T${o.tier}(lvl=${o.required_level}, lapis=${o.lapis_cost}, clue=${o.clue_enchant ?? "?"} ${o.clue_level ?? ""})`,
        )
        .join(", ");
      return {
        ok: true,
        summary: `Enchanting preview for ${itemSlot.info.name} (${ring.valid_bookshelves}/15 bookshelves, xp=${bot.experience?.level ?? 0}): ${offerText}.`,
        data: { bookshelf_ring: ring, item: itemSlot.info.name, xp_level: bot.experience?.level ?? 0, offers },
      };
    }

    const xpLevel = bot.experience?.level ?? 0;
    const lapisCount = session.decodeSlot(1)?.count ?? 0;
    const preferEnch = options.preferEnchant?.trim().toLowerCase() || "";

    let chosen: EnchantmentSlotOffer | undefined;
    if (opMode === "reroll") {
      chosen = offers[0];
    } else if (options.tier !== undefined && options.tier >= 1 && options.tier <= 3) {
      chosen = offers[options.tier - 1];
    } else if (preferEnch) {
      chosen = [...offers]
        .reverse()
        .find(
          (o) =>
            o.required_level > 0 &&
            xpLevel >= o.required_level &&
            lapisCount >= o.lapis_cost &&
            o.clue_enchant?.toLowerCase().includes(preferEnch),
        );
    }
    if (!chosen) {
      // Pick highest affordable tier!
      chosen = [...offers]
        .reverse()
        .find((o) => o.required_level > 0 && xpLevel >= o.required_level && lapisCount >= o.lapis_cost);
    }

    if (!chosen || chosen.required_level <= 0) {
      return {
        ok: false,
        summary: `No affordable enchantment tier for ${itemSlot.info.name} (xp=${xpLevel}, lapis=${lapisCount}, offers=${offers.map((o) => o.required_level).join("/")}).`,
        data: { bookshelf_ring: ring, xp_level: xpLevel, offers },
      };
    }
    if (xpLevel < chosen.required_level || lapisCount < chosen.lapis_cost) {
      return {
        ok: false,
        summary: `Tier ${chosen.tier} requires XP level ${chosen.required_level} and ${chosen.lapis_cost} lapis (have XP=${xpLevel}, lapis=${lapisCount}).`,
        data: { bookshelf_ring: ring, xp_level: xpLevel, required_level: chosen.required_level, offers },
      };
    }

    const prevState = session.stateId;
    bot._client.write("enchant_item", {
      windowId: session.windowId,
      enchantment: chosen.slot_index,
    });
    await session.waitFor(() => {
      const updated = session.decodeSlot(0);
      return Boolean(updated && updated.enchants && updated.enchants.length > 0 && session.stateId !== prevState);
    }, 1_600);
    await delay(120);

    const enchanted = session.decodeSlot(0);
    const gotEnchants = enchanted?.enchants ?? [];
    if (!enchanted || gotEnchants.length === 0) {
      return {
        ok: false,
        summary: `Enchanting click did not produce enchantments on ${itemSlot.info.name}.`,
        data: { bookshelf_ring: ring, chosen, offers },
      };
    }

    options.markProgress?.();
    const enchStr = gotEnchants.map((e) => `${e.name} ${e.level}`).join(", ");
    return {
      ok: true,
      summary: `Enchanted ${enchanted.name} at tier ${chosen.tier} (lvl ${chosen.required_level}, ${ring.valid_bookshelves}/15 shelves): [${enchStr}].`,
      data: {
        item: enchanted.name,
        tier: chosen.tier,
        required_level: chosen.required_level,
        enchants: gotEnchants,
        bookshelf_ring: ring,
      },
    };
  } finally {
    // Always safely withdraw enchanted item + leftover lapis back into inventory!
    await safeCloseStationWindow(session, [0, 1]);
  }
}
