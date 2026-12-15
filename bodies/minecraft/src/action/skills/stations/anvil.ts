/**
 * Action Skill (`action/skills/stations/anvil.ts`) — Protocol-native Java 1.21.4 Anvil driver
 * bypassing all 3 upstream `mineflayer/anvil.js` 1.21.4 regressions:
 *  - Never calls `Item.anvil()` (which always throws on 1.21.4 components).
 *  - Reads authoritative server `craft_progress_bar(property: 0)` (`levelCost`) & output slot `2`
 *    directly via `decodeItemStack` + `serverRegistries`.
 *  - Sends rename strings in a single `name_item` packet (capped at 50 chars).
 *  - Supports `preview`, `combine` (with `repair_cost` ordering & enchantment conflict reporting),
 *    `repair` (auto-matching `ITEM_REPAIR_MATERIALS` like `phantom_membrane` for `elytra`), and
 *    `rename`, with guaranteed safe withdrawal on `Too Expensive (>= 40)` or insufficient XP!
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { isWalkableStandingFootBlock } from "../../../knowledge/blocks.js";
import {
  findEnchantmentConflicts,
  getRepairMaterialsForItem,
} from "../../../knowledge/economy.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import type { ItemRichInfo } from "../../../observation/decode/items.js";
import { readSight } from "../../../observation/read/sight.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import type { BlockActionOutcome } from "../primitives/blocks.js";
import { approachBlockWithinReach, nudgeTowardPointSafely } from "../primitives/navigation.js";
import {
  ensureWorkstationInventoryHeadroom,
  openStationWindow,
  placeItemsIntoStationSlot,
  quickMoveStationSlot,
  safeCloseStationWindow,
  STATION_WINDOW_TYPE_IDS,
} from "./window_protocol.js";

const ANVIL_BLOCK_NAMES = new Set(["anvil", "chipped_anvil", "damaged_anvil"]);

/**
 * Selects an empty or non-block hotbar slot when currently holding a placeable block so right-clicking
 * a workstation can never be intercepted by block placement on edge/latency hiccups.
 */
function selectNonPlaceableHotbarSlot(bot: Bot): void {
  const held = bot.heldItem;
  const registry = getMinecraftRegistry(bot);
  if (!held || !registry.blocksByName[held.name]) return;
  const slots = bot.inventory?.slots;
  if (!Array.isArray(slots) || typeof bot.setQuickBarSlot !== "function") return;
  let emptyIdx = -1;
  let nonBlockIdx = -1;
  for (let i = 0; i < 9; i++) {
    const it = slots[36 + i];
    if (!it) {
      emptyIdx = i;
      break;
    }
    if (nonBlockIdx < 0 && !registry.blocksByName[it.name]) {
      nonBlockIdx = i;
    }
  }
  const pick = emptyIdx >= 0 ? emptyIdx : nonBlockIdx;
  if (pick >= 0) {
    try {
      bot.setQuickBarSlot(pick);
    } catch {
      // ignore on minimal test stubs
    }
  }
}

/**
 * If an adjacent workstation or corner blocks line-of-sight to the anvil center, steps onto the
 * nearest walkable adjacent cell within 2.4m so `activateBlock` hits the anvil cleanly.
 */
async function ensureClearAnvilSight(
  bot: Bot,
  anvilPos: Vec3,
  isCancelled: () => boolean,
): Promise<void> {
  if (!bot.entity || isCancelled()) return;
  const targetCenter = anvilPos.offset(0.5, 0.5, 0.5);
  try {
    if (readSight(bot, targetCenter, true).collision_blocked !== true) return;
  } catch {
    return;
  }
  const currentCell = bot.entity.position.floored();
  const candidates: Array<{ pos: Vec3; dist: number }> = [];
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      if (dx === 0 && dz === 0) continue;
      if (Math.hypot(dx, dz) > 2.4) continue;
      for (const dy of [0, 1, -1]) {
        const cell = anvilPos.offset(dx, dy, dz);
        if (cell.equals(currentCell)) continue;
        const floor = bot.blockAt(cell.offset(0, -1, 0));
        const feet = bot.blockAt(cell);
        const head = bot.blockAt(cell.offset(0, 1, 0));
        if (!floor || floor.boundingBox !== "block") continue;
        const feetClear = !feet || feet.boundingBox === "empty" || isWalkableStandingFootBlock(feet.name);
        const headClear = !head || head.boundingBox === "empty";
        if (!feetClear || !headClear) continue;
        candidates.push({
          pos: cell.offset(0.5, 0, 0.5),
          dist: cell.offset(0.5, 0, 0.5).distanceTo(bot.entity.position),
        });
      }
    }
  }
  candidates.sort((a, b) => a.dist - b.dist);
  const best = candidates[0];
  if (best) {
    await nudgeTowardPointSafely(bot, best.pos, { stopDist: 0.4, maxMs: 1_200, isCancelled });
  }
}

function matchesItemFilter(
  info: ItemRichInfo,
  nameFilter: string | undefined,
  enchantFilter: string | undefined,
): boolean {
  if (nameFilter && info.name !== nameFilter.toLowerCase()) return false;
  if (enchantFilter) {
    const clean = enchantFilter.toLowerCase();
    if (!info.enchants?.some((e) => e.name.toLowerCase().includes(clean))) return false;
  }
  return true;
}

export async function useAnvil(
  bot: Bot,
  options: {
    mode?: "preview" | "combine" | "repair" | "rename";
    pos?: { x: number; y: number; z: number };
    leftItem?: string;
    rightItem?: string;
    enchant?: string;
    newName?: string;
    store?: ObservationStore;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled, store } = options;
  const registry = getMinecraftRegistry(bot);
  const anvilIds = [...ANVIL_BLOCK_NAMES]
    .map((n) => registry.blocksByName[n]?.id)
    .filter((id): id is number => typeof id === "number");

  const anvilPos = options.pos
    ? new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z))
    : bot.findBlock({ matching: anvilIds, maxDistance: 20 })?.position ?? null;
  if (!anvilPos) return { ok: false, summary: "No anvil found within 20m." };
  const anvilBlk = bot.blockAt(anvilPos);
  if (!anvilBlk || !ANVIL_BLOCK_NAMES.has(anvilBlk.name)) {
    return {
      ok: false,
      summary: `Block at (${anvilPos.x},${anvilPos.y},${anvilPos.z}) is '${anvilBlk?.name ?? "air"}', not an anvil.`,
    };
  }

  const headroom = ensureWorkstationInventoryHeadroom(bot, 2);
  if (!headroom.ok) return { ok: false, summary: headroom.reason! };

  const reached = await approachBlockWithinReach(bot, anvilPos, {
    walkThreshold: 3.0,
    standDistance: 1.8,
    maxReach: 4.2,
    timeoutMs: 6_500,
    isCancelled,
  });
  if (!reached || isCancelled()) {
    return { ok: false, summary: `Could not reach anvil at (${anvilPos.x},${anvilPos.y},${anvilPos.z}).` };
  }

  const opMode = options.mode ?? (options.newName && !options.rightItem ? "rename" : "combine");
  const serverRegistries = store?.getServerItemRegistries();

  if (typeof bot.setControlState === "function") {
    try {
      bot.setControlState("sneak", false);
    } catch {
      // ignore
    }
  }
  selectNonPlaceableHotbarSlot(bot);
  await ensureClearAnvilSight(bot, anvilPos, isCancelled);

  const aimOffsets = [
    new Vec3(0.5, 0.5, 0.5),
    new Vec3(0.5, 0.85, 0.5),
  ];
  let session: Awaited<ReturnType<typeof openStationWindow>> = null;
  for (let attempt = 0; attempt < aimOffsets.length && !session && !isCancelled(); attempt++) {
    if (attempt > 0) {
      await delay(180);
      selectNonPlaceableHotbarSlot(bot);
    }
    const aimOffset = aimOffsets[attempt]!;
    session = await openStationWindow(
      bot,
      async () => {
        const fresh = bot.blockAt(anvilPos);
        if (!fresh) return;
        await aimImmediate(bot, anvilPos.plus(aimOffset));
        await waitOnePhysicsTick(bot);
        options.onSubmitted?.();
        await bot.activateBlock(fresh);
      },
      {
        expectedTypes: [STATION_WINDOW_TYPE_IDS.anvil],
        containerSlotCountOverride: 3,
        serverRegistries,
        timeoutMs: attempt === 0 ? 4_000 : 3_200,
        isCancelled,
      },
    );
  }
  if (!session) return { ok: false, summary: "Failed to open anvil window." };

  try {
    const leftName = options.leftItem?.trim().toLowerCase() || undefined;
    const rightName = options.rightItem?.trim().toLowerCase() || undefined;
    const enchantHint = options.enchant?.trim().toLowerCase() || undefined;

    // 1. Locate left (target) item in player inventory.
    let leftMatch = session.findInventorySlot((info) => {
      if (leftName) return info.name === leftName;
      if (opMode === "repair") {
        return typeof info.durability_pct === "number" && info.durability_pct < 100;
      }
      return true;
    });
    if (!leftMatch) {
      return {
        ok: false,
        summary: `No matching left item '${leftName ?? (opMode === "repair" ? "damaged gear" : "item")}' found in inventory.`,
      };
    }

    // 2. Locate right (sacrifice/book/repair material) item if needed.
    let rightMatch: { slot: number; info: ItemRichInfo } | null = null;
    if (opMode !== "rename") {
      if (opMode === "repair" && !rightName) {
        const repairMats = getRepairMaterialsForItem(leftMatch.info.name);
        rightMatch =
          session.findInventorySlot(
            (info, slot) => slot !== leftMatch!.slot && repairMats.includes(info.name),
          ) ??
          session.findInventorySlot(
            (info, slot) => slot !== leftMatch!.slot && info.name === leftMatch!.info.name,
          );
      } else if (rightName || enchantHint) {
        rightMatch = session.findInventorySlot(
          (info, slot) =>
            slot !== leftMatch!.slot &&
            matchesItemFilter(info, rightName, enchantHint),
        );
      } else {
        // Default combine: look for an enchanted_book or second identical item.
        rightMatch =
          session.findInventorySlot(
            (info, slot) => slot !== leftMatch!.slot && info.name === "enchanted_book",
          ) ??
          session.findInventorySlot(
            (info, slot) => slot !== leftMatch!.slot && info.name === leftMatch!.info.name,
          );
      }

      if (!rightMatch && opMode !== "preview") {
        return {
          ok: false,
          summary: `No matching right item '${rightName ?? enchantHint ?? "repair material / enchanted_book"}' found in inventory for ${leftMatch.info.name}.`,
        };
      }
    }

    // Optimize `repair_cost` ordering when combining two identical item types (cheaper prior work penalty!).
    if (
      opMode === "combine" &&
      rightMatch &&
      leftMatch.info.name === rightMatch.info.name &&
      (leftMatch.info.repair_cost ?? 0) > (rightMatch.info.repair_cost ?? 0) &&
      !options.newName
    ) {
      const tmp = leftMatch;
      leftMatch = rightMatch;
      rightMatch = tmp;
    }

    const conflicts =
      rightMatch && leftMatch.info.enchants && rightMatch.info.enchants
        ? findEnchantmentConflicts(leftMatch.info.enchants, rightMatch.info.enchants, registry)
        : [];

    // Place left item into slot 0, right item into slot 1.
    const okLeft = await placeItemsIntoStationSlot(session, leftMatch.slot, 0, 1);
    if (!okLeft) return { ok: false, summary: `Could not place ${leftMatch.info.name} into anvil slot 0.` };

    if (rightMatch) {
      const putQty =
        opMode === "repair" && getRepairMaterialsForItem(leftMatch.info.name).includes(rightMatch.info.name)
          ? Math.min(4, rightMatch.info.count)
          : 1;
      const okRight = await placeItemsIntoStationSlot(session, rightMatch.slot, 1, putQty);
      if (!okRight) {
        return { ok: false, summary: `Could not place ${rightMatch.info.name} into anvil slot 1.` };
      }
    }

    // Optional 1-packet rename (Java 1.21.4 max 50 chars).
    if (options.newName !== undefined) {
      const trimmedName = options.newName.slice(0, 50);
      bot._client.write("name_item", { name: trimmedName });
      await delay(140);
    }

    // Wait for authoritative server `craft_progress_bar(property: 0)` (`levelCost`) & output slot 2!
    await session.waitFor(
      () => session.decodeSlot(2) !== null || (session.properties.get(0) ?? 0) > 0,
      1_400,
    );
    await delay(100);

    const levelCost = session.properties.get(0) ?? 0;
    const outputPreview = session.decodeSlot(2);
    const currentXp = bot.experience?.level ?? 0;

    if (levelCost >= 40 || (!outputPreview && levelCost > 0)) {
      return {
        ok: false,
        summary: `Anvil operation is Too Expensive (cost=${levelCost >= 40 ? levelCost : "40+"} levels >= 40 limit) — items safely withdrawn.`,
        data: {
          too_expensive: true,
          level_cost: levelCost,
          current_levels: currentXp,
          conflicts,
        },
      };
    }

    if (!outputPreview) {
      return {
        ok: false,
        summary: `Anvil produced no valid output for ${leftMatch.info.name}${rightMatch ? ` + ${rightMatch.info.name}` : ""}${conflicts.length > 0 ? ` (incompatible enchantments: ${conflicts.map((c) => `${c.left}/${c.right}`).join(", ")})` : ""}.`,
        data: { incompatible: true, conflicts },
      };
    }

    if (opMode === "preview") {
      return {
        ok: true,
        summary: `Anvil preview: ${outputPreview.name}${outputPreview.custom_name ? ` ("${outputPreview.custom_name}")` : ""} costs ${levelCost} XP level(s) (have ${currentXp}).`,
        data: {
          level_cost: levelCost,
          current_levels: currentXp,
          affordable: currentXp >= levelCost,
          preview: outputPreview,
          conflicts,
        },
      };
    }

    if (currentXp < levelCost) {
      return {
        ok: false,
        summary: `Need ${levelCost} XP level(s) for anvil operation (currently level ${currentXp}) — items safely withdrawn.`,
        data: {
          required_levels: levelCost,
          current_levels: currentXp,
          preview: outputPreview,
        },
      };
    }

    // Execute by shift-clicking output slot 2 cleanly into inventory!
    const took = await quickMoveStationSlot(session, 2, 480);
    if (!took) {
      return {
        ok: false,
        summary: `Failed to withdraw anvil output ${outputPreview.name} (cost=${levelCost} XP).`,
      };
    }
    options.markProgress?.();
    const enchStr = outputPreview.enchants?.length
      ? ` [${outputPreview.enchants.map((e) => `${e.name} ${e.level}`).join(", ")}]`
      : "";
    return {
      ok: true,
      summary: `Anvil ${opMode} succeeded: ${outputPreview.name}${outputPreview.custom_name ? ` ("${outputPreview.custom_name}")` : ""}${enchStr} (spent ${levelCost} XP level(s)).`,
      data: {
        mode: opMode,
        level_cost: levelCost,
        output: outputPreview,
        ...(conflicts.length > 0 ? { conflicts_dropped: conflicts } : {}),
      },
    };
  } finally {
    // Always safely withdraw any unconsumed input slots (`0`, `1`) back into inventory!
    await safeCloseStationWindow(session, [0, 1]);
  }
}
