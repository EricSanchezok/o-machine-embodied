/**
 * Action Skill (`action/skills/stations/smithing_grindstone.ts`) — Protocol-native Java 1.21.4
 * Grindstone (disenchant + repair merge with curse awareness) AND 4-slot Smithing Table
 * (Netherite gear upgrade + all 11 Java 1.21.4 Armor Trims) bypassing `prismarine-windows`'s
 * outdated 1.19 3-slot `minecraft:smithing` definition!
 *
 * Verified Java 1.21.4 `minecraft:smithing` container slot layout:
 *   - Slot 0: Smithing Template (`netherite_upgrade_smithing_template` or `*_armor_trim_smithing_template`)
 *   - Slot 1: Base Equipment (`diamond_*` or any armor piece)
 *   - Slot 2: Addition Material (`netherite_ingot` or armor trim ingot/crystal/resin_brick)
 *   - Slot 3: Output (`netherite_*` or trimmed armor — ALL enchantments preserved!)
 *   - Slots 4..39: Player inventory (36 slots, total 40 slots!)
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  ARMOR_TRIM_MATERIALS,
  CURSE_ENCHANTMENTS,
  SMITHING_NETHERITE_UPGRADES,
} from "../../../knowledge/economy.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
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

/** Grindstone (`minecraft:grindstone`, 3 container slots: `0`, `1` -> `2` output). */
export async function useGrindstone(
  bot: Bot,
  options: {
    mode?: "disenchant" | "repair_merge";
    pos?: { x: number; y: number; z: number };
    target?: string;
    store?: ObservationStore;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled, store } = options;
  const registry = getMinecraftRegistry(bot);
  const grindId = registry.blocksByName["grindstone"]?.id;
  const grindPos = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : grindId !== undefined
      ? bot.findBlock({ matching: grindId, maxDistance: 20 })?.position ?? null
      : null;

  if (!grindPos) return { ok: false, summary: "No grindstone found within 20m." };
  const grindBlk = bot.blockAt(grindPos);
  if (!grindBlk || grindBlk.name !== "grindstone") {
    return { ok: false, summary: `Block at (${grindPos.x},${grindPos.y},${grindPos.z}) is not a grindstone.` };
  }

  const headroom = ensureWorkstationInventoryHeadroom(bot, 2);
  if (!headroom.ok) return { ok: false, summary: headroom.reason! };

  const reached = await approachBlockWithinReach(bot, grindPos, {
    walkThreshold: 3.0,
    standDistance: 1.8,
    maxReach: 4.2,
    timeoutMs: 6_500,
    isCancelled,
  });
  if (!reached || isCancelled()) {
    return { ok: false, summary: `Could not reach grindstone at (${grindPos.x},${grindPos.y},${grindPos.z}).` };
  }

  const opMode = options.mode ?? "disenchant";
  const targetName = options.target?.trim().toLowerCase() || "";
  const serverRegistries = store?.getServerItemRegistries();

  const session = await openStationWindow(
    bot,
    async () => {
      const fresh = bot.blockAt(grindPos);
      if (!fresh) return;
      await aimImmediate(bot, grindPos.offset(0.5, 0.5, 0.5));
      await waitOnePhysicsTick(bot);
      options.onSubmitted?.();
      await bot.activateBlock(fresh);
    },
    {
      expectedTypes: [STATION_WINDOW_TYPE_IDS.grindstone],
      containerSlotCountOverride: 3,
      serverRegistries,
      timeoutMs: 4_500,
      isCancelled,
    },
  );
  if (!session) return { ok: false, summary: "Failed to open grindstone window." };

  try {
    const first = session.findInventorySlot((info) => {
      if (targetName && info.name !== targetName) return false;
      if (opMode === "disenchant") {
        return Boolean(info.enchants && info.enchants.length > 0);
      }
      return typeof info.durability_pct === "number" && info.durability_pct < 100;
    });
    if (!first) {
      return {
        ok: false,
        summary: `No matching ${opMode === "disenchant" ? "enchanted" : "damaged"} '${targetName || "item"}' found for grindstone.`,
      };
    }

    const curses = (first.info.enchants ?? [])
      .filter((e) => CURSE_ENCHANTMENTS.has(e.name))
      .map((e) => e.name);
    const nonCurses = (first.info.enchants ?? []).filter((e) => !CURSE_ENCHANTMENTS.has(e.name));
    if (opMode === "disenchant" && nonCurses.length === 0 && curses.length > 0) {
      return {
        ok: false,
        summary: `Cannot strip curse enchantment(s) (${curses.join(", ")}) from ${first.info.name} on a grindstone.`,
        data: { curses },
      };
    }

    await placeItemsIntoStationSlot(session, first.slot, 0, 1);

    if (opMode === "repair_merge") {
      const second = session.findInventorySlot(
        (info, slot) => slot !== first.slot && info.name === first.info.name,
      );
      if (!second) {
        return {
          ok: false,
          summary: `Grindstone repair_merge requires a second '${first.info.name}' in inventory.`,
        };
      }
      await placeItemsIntoStationSlot(session, second.slot, 1, 1);
    }

    const ready = await session.waitFor(() => session.decodeSlot(2) !== null, 1_200);
    const out = session.decodeSlot(2);
    if (!ready || !out) {
      return { ok: false, summary: `Grindstone produced no valid output for ${first.info.name}.` };
    }

    const took = await quickMoveStationSlot(session, 2, 420);
    if (!took) return { ok: false, summary: `Failed to take grindstone output ${out.name}.` };
    options.markProgress?.();
    return {
      ok: true,
      summary: `Grindstone ${opMode} produced ${out.name}${curses.length > 0 ? ` (kept unremovable curse: ${curses.join(", ")})` : " (non-curse enchantments stripped & XP returned)"}.`,
      data: {
        mode: opMode,
        output: out,
        stripped_enchantments: nonCurses.map((e) => e.name),
        retained_curses: curses,
      },
    };
  } finally {
    await safeCloseStationWindow(session, [0, 1]);
  }
}

/**
 * Protocol-native Java 1.21.4 4-slot Smithing Table (`0=template, 1=base, 2=addition, 3=output,
 * 4..39=inventory`). Supports both Netherite gear upgrades AND Armor Trims cleanly!
 */
export async function useSmithingTable(
  bot: Bot,
  options: {
    pos?: { x: number; y: number; z: number };
    target?: string;
    template?: string;
    addition?: string;
    store?: ObservationStore;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled, store } = options;
  const registry = getMinecraftRegistry(bot);
  const smithId = registry.blocksByName["smithing_table"]?.id;
  const smithPos = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : smithId !== undefined
      ? bot.findBlock({ matching: smithId, maxDistance: 20 })?.position ?? null
      : null;

  if (!smithPos) return { ok: false, summary: "No smithing_table found within 20m." };
  const smithBlk = bot.blockAt(smithPos);
  if (!smithBlk || smithBlk.name !== "smithing_table") {
    return { ok: false, summary: `Block at (${smithPos.x},${smithPos.y},${smithPos.z}) is not a smithing_table.` };
  }

  const headroom = ensureWorkstationInventoryHeadroom(bot, 2);
  if (!headroom.ok) return { ok: false, summary: headroom.reason! };

  const reached = await approachBlockWithinReach(bot, smithPos, {
    walkThreshold: 3.0,
    standDistance: 1.8,
    maxReach: 4.2,
    timeoutMs: 6_500,
    isCancelled,
  });
  if (!reached || isCancelled()) {
    return { ok: false, summary: `Could not reach smithing_table at (${smithPos.x},${smithPos.y},${smithPos.z}).` };
  }

  const serverRegistries = store?.getServerItemRegistries();
  const session = await openStationWindow(
    bot,
    async () => {
      const fresh = bot.blockAt(smithPos);
      if (!fresh) return;
      await aimImmediate(bot, smithPos.offset(0.5, 0.5, 0.5));
      await waitOnePhysicsTick(bot);
      options.onSubmitted?.();
      await bot.activateBlock(fresh);
    },
    {
      expectedTypes: [STATION_WINDOW_TYPE_IDS.smithing],
      // CRITICAL: Java 1.21.4 Smithing Table has 4 container slots (`0..3`), NOT 3!
      containerSlotCountOverride: 4,
      serverRegistries,
      timeoutMs: 4_500,
      isCancelled,
    },
  );
  if (!session) return { ok: false, summary: "Failed to open smithing_table window." };

  try {
    const templateFilter = options.template?.trim().toLowerCase() || "";
    const baseFilter = options.target?.trim().toLowerCase() || "";
    const addFilter = options.addition?.trim().toLowerCase() || "";

    // 1. Find template (`netherite_upgrade_smithing_template` or `*_armor_trim_smithing_template`).
    const templateMatch = session.findInventorySlot((info) => {
      if (templateFilter) return info.name === templateFilter || info.name.includes(templateFilter);
      return info.name.endsWith("_smithing_template");
    });
    if (!templateMatch) {
      return {
        ok: false,
        summary: `No matching smithing template '${templateFilter || "*_smithing_template"}' found in inventory.`,
      };
    }

    const isNetheriteUpgrade = templateMatch.info.name === "netherite_upgrade_smithing_template";

    // 2. Find base equipment (`diamond_*` for netherite upgrade, or any armor piece for armor trim).
    const baseMatch = session.findInventorySlot((info, slot) => {
      if (slot === templateMatch.slot) return false;
      if (baseFilter) return info.name === baseFilter;
      if (isNetheriteUpgrade) return Object.hasOwn(SMITHING_NETHERITE_UPGRADES, info.name);
      return (
        info.name.endsWith("_helmet") ||
        info.name.endsWith("_chestplate") ||
        info.name.endsWith("_leggings") ||
        info.name.endsWith("_boots")
      );
    });
    if (!baseMatch) {
      return {
        ok: false,
        summary: `No matching base gear '${baseFilter || (isNetheriteUpgrade ? "diamond_*" : "armor")}' found in inventory.`,
      };
    }

    // 3. Find addition material (`netherite_ingot` for upgrade, or any valid trim material).
    const addMatch = session.findInventorySlot((info, slot) => {
      if (slot === templateMatch.slot || slot === baseMatch.slot) return false;
      if (addFilter) return info.name === addFilter;
      if (isNetheriteUpgrade) return info.name === "netherite_ingot";
      return ARMOR_TRIM_MATERIALS.has(info.name);
    });
    if (!addMatch) {
      return {
        ok: false,
        summary: `No matching addition material '${addFilter || (isNetheriteUpgrade ? "netherite_ingot" : "trim ingot/crystal")}' found in inventory.`,
      };
    }

    // Place all 3 inputs into verified Java 1.21.4 slots: 0=template, 1=base, 2=addition!
    const ok0 = await placeItemsIntoStationSlot(session, templateMatch.slot, 0, 1);
    const ok1 = ok0 && (await placeItemsIntoStationSlot(session, baseMatch.slot, 1, 1));
    const ok2 = ok1 && (await placeItemsIntoStationSlot(session, addMatch.slot, 2, 1));
    if (!ok2) {
      return {
        ok: false,
        summary: "Failed to load all 3 smithing inputs (template, base, addition) into slots 0..2.",
      };
    }

    // Wait for server authoritative output in slot 3!
    const ready = await session.waitFor(() => session.decodeSlot(3) !== null, 1_400);
    await delay(80);
    const out = session.decodeSlot(3);
    if (!ready || !out) {
      return {
        ok: false,
        summary: `Smithing Table produced no output for ${templateMatch.info.name} + ${baseMatch.info.name} + ${addMatch.info.name}.`,
      };
    }

    const took = await quickMoveStationSlot(session, 3, 480);
    if (!took) {
      return { ok: false, summary: `Failed to take smithing output ${out.name} from slot 3.` };
    }
    options.markProgress?.();
    const enchStr = out.enchants?.length
      ? ` (preserved [${out.enchants.map((e) => `${e.name} ${e.level}`).join(", ")}])`
      : "";
    return {
      ok: true,
      summary: `Smithed ${baseMatch.info.name} -> ${out.name} using ${templateMatch.info.name} + ${addMatch.info.name}${enchStr}.`,
      data: {
        template: templateMatch.info.name,
        base: baseMatch.info.name,
        addition: addMatch.info.name,
        output: out,
      },
    };
  } finally {
    await safeCloseStationWindow(session, [0, 1, 2]);
  }
}
