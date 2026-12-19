/**
 * Action Skill (`action/skills/containers.ts`) — Container transfer (`chest` / `barrel` /
 * `shulker_box` / `hopper` / `dispenser` / `dropper`) and generic server/plugin GUI window clicks.
 *
 * Responsibility: Read live player slots from the open window (`readCarriedItems`), confirm
 * transfers via server `set_slot`/`window_items` events, protect private `ender_chest` contents
 * from entering shared `WorldRecord`, and validate window slot indices strictly.
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or rank S1 menus.
 */

import { prepareStationHand } from "../primitives/loadout.js";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { isContainerBlock } from "../../../knowledge/blocks.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { extractItemRichInfo } from "../../../observation/decode/items.js";
import { extractComponentPlainText } from "../../../observation/decode/text.js";
import { countInventoryItem, readCarriedItems } from "../../../observation/read/inventory.js";
import {
  attachServerFeedback,
  collectRecentServerFeedback,
  summarizeOpenWindow,
} from "../../../observation/read/scans.js";
import {
  extractCustomContainerTitle,
  findAttachedContainerLabels,
  isChestLidBlocked,
  resolveDoubleChestPair,
} from "../../../observation/read/warehouse.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import type { WorldRecord } from "../../../observation/record/world_record.js";
import { delay } from "../../../shared/timing.js";
import {
  parkWindowCursorSafe,
  syncInventoryWithServer,
  waitForGuiClickOutcome,
  waitForWindowSlotSync,
} from "../../inventory_resync.js";
import type { UnreachableBlocks } from "../../reachability.js";
import { type BlockActionOutcome, findReachableBlocks } from "../primitives/blocks.js";
import { approachBlockWithinReach } from "../primitives/navigation.js";

const READ_ONLY_LOOT_REFUSAL_PATTERN =
  /can'?t put items in loot|loot container|cannot (?:place|put|store) items/i;

const DEFAULT_LOOT_TITLE_SET = new Set([
  "chest",
  "large chest",
  "barrel",
  "minecart with chest",
]);

/**
 * Detects styled/colored default container titles (e.g. `§6Chest` or `{ color: "gold", text: "Chest" }`)
 * used by per-player instanced dungeon loot plugins without matching vanilla plain translatable titles
 * (`container.chest`) or player anvil renames.
 */
export function isStyledDefaultContainerTitle(rawTitle: unknown): boolean {
  if (rawTitle === null || rawTitle === undefined) return false;
  const plain = extractComponentPlainText(rawTitle).trim().toLowerCase();
  if (!DEFAULT_LOOT_TITLE_SET.has(plain)) return false;
  if (typeof rawTitle === "string") {
    if (rawTitle.includes("§")) return true;
    const trimmed = rawTitle.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        return isStyledDefaultContainerTitle(parsed);
      } catch {
        return false;
      }
    }
    return false;
  }
  if (typeof rawTitle === "object") {
    const rec = rawTitle as Record<string, unknown>;
    if (typeof rec.color === "string" && rec.color.trim().length > 0) return true;
    if (typeof rec.text === "string" && rec.text.includes("§")) return true;
    if (Array.isArray(rec.extra)) {
      return rec.extra.some(
        (child) =>
          child &&
          typeof child === "object" &&
          (typeof (child as Record<string, unknown>).color === "string" ||
            (typeof (child as Record<string, unknown>).text === "string" &&
              ((child as Record<string, unknown>).text as string).includes("§"))),
      );
    }
  }
  return false;
}

function checkContainerActive(isCancelled: () => boolean): void {
  if (isCancelled()) throw new Error("Action interrupted. Check the container before retrying.");
}

/**
 * Java 1.21.4 DataComponent-safe container slot transfer shared by `containers.ts` and
 * `warehouse.ts`.
 *
 * Mineflayer's legacy `window.deposit(type, null, count)` ignores 1.21.4 item `components`
 * (e.g. `ominous_bottle_amplifier`, potions, enchanted books, renamed gear) and tries to merge
 * incompatible stacks onto existing container slots, faking local success before Paper bounces
 * the items back. Here:
 *  - Whole stacks (`count <= remaining`) use server-authoritative Shift-Click (`mode=1`), letting
 *    Paper 1.21.4 match DataComponents or route cleanly into empty slots.
 *  - Partial stacks (`remaining < count`) pick up the source stack and place into a truly empty
 *    destination slot (`mode=0`), returning the remainder cleanly to the source slot.
 *  - Waits for authoritative server slot sync + a brief rollback settle window so bounced stacks
 *    never report false-positive success.
 */
export async function transferContainerSlotsSafe(
  bot: Bot,
  openContainer: Awaited<ReturnType<Bot["openContainer"]>>,
  direction: "deposit" | "withdraw",
  itemName: string,
  itemType: number,
  requestedAmount: number,
  isCancelled: () => boolean,
): Promise<void> {
  const slots = openContainer.slots as Array<{ name?: string; type?: number; count: number } | null> | undefined;
  const invStart =
    typeof openContainer.inventoryStart === "number" ? openContainer.inventoryStart : -1;
  const invEnd =
    typeof openContainer.inventoryEnd === "number"
      ? openContainer.inventoryEnd
      : Array.isArray(slots)
        ? slots.length
        : -1;

  const srcLo = direction === "deposit" ? invStart : 0;
  const srcHi = direction === "deposit" ? invEnd : invStart;
  const dstLo = direction === "deposit" ? 0 : invStart;
  const dstHi = direction === "deposit" ? invStart : invEnd;

  const findSourceSlots = (): number[] => {
    if (!Array.isArray(slots) || srcLo < 0 || srcHi <= srcLo) return [];
    const found: number[] = [];
    for (let i = srcLo; i < srcHi; i++) {
      const it = slots[i];
      if (it && it.name === itemName && it.count > 0) found.push(i);
    }
    return found;
  };

  const canUseDirectClicks =
    typeof bot.clickWindow === "function" &&
    invStart > 0 &&
    invEnd > invStart &&
    findSourceSlots().length > 0;

  if (!canUseDirectClicks) {
    if (direction === "deposit") {
      await openContainer.deposit(itemType, null, requestedAmount);
    } else {
      await openContainer.withdraw(itemType, null, requestedAmount);
    }
    return;
  }

  const clickWithServerSync = async (slot: number, mouseButton: 0 | 1, mode: 0 | 1) => {
    const sync = waitForWindowSlotSync(bot, openContainer.id, 260);
    await bot.clickWindow(slot, mouseButton, mode);
    await sync;
  };

  const findEmptyDestSlot = (): number => {
    if (!Array.isArray(slots)) return -1;
    for (let i = dstLo; i < dstHi; i++) {
      if (!slots[i]) return i;
    }
    return -1;
  };

  let remaining = requestedAmount;
  for (let guard = 0; guard < 64 && remaining > 0 && !isCancelled(); guard++) {
    if (bot.currentWindow !== openContainer) break;
    const candidates = findSourceSlots();
    if (candidates.length === 0) break;

    // Prefer whole stacks (`count <= remaining`) first so Paper Shift-Click handles full stacks in 1 click.
    const wholeSlot = candidates.find((idx) => (slots![idx]?.count ?? 0) <= remaining);
    if (wholeSlot !== undefined) {
      const beforeCount = slots![wholeSlot]!.count;
      await clickWithServerSync(wholeSlot, 0, 1);
      const afterItem = slots![wholeSlot];
      const afterCount = afterItem && afterItem.name === itemName ? afterItem.count : 0;
      const moved = beforeCount - afterCount;
      if (moved <= 0) break;
      remaining -= moved;
      continue;
    }

    // Partial stack (`srcCount > remaining`): place strictly into an empty destination slot so
    // 1.21.4 DataComponents never collide with an existing occupied slot.
    const partialSlot = candidates[0]!;
    const srcCount = slots![partialSlot]!.count;
    const emptyDest = findEmptyDestSlot();
    if (emptyDest < 0) {
      // Destination has zero empty slots; fall back to Mineflayer stack-merge attempt as last resort.
      if (direction === "deposit") {
        await openContainer.deposit(itemType, null, remaining);
      } else {
        await openContainer.withdraw(itemType, null, remaining);
      }
      break;
    }

    const keepCount = srcCount - remaining;
    await clickWithServerSync(partialSlot, 0, 0);
    if (remaining <= keepCount) {
      for (let k = 0; k < remaining && !isCancelled() && bot.currentWindow === openContainer; k++) {
        await clickWithServerSync(emptyDest, 1, 0);
      }
      if (!isCancelled() && bot.currentWindow === openContainer) {
        await clickWithServerSync(partialSlot, 0, 0);
      }
    } else {
      for (let k = 0; k < keepCount && !isCancelled() && bot.currentWindow === openContainer; k++) {
        await clickWithServerSync(partialSlot, 1, 0);
      }
      if (!isCancelled() && bot.currentWindow === openContainer) {
        await clickWithServerSync(emptyDest, 0, 0);
      }
    }
    remaining = 0;
  }

  // Brief authoritative settle window on live sockets so any delayed Paper rollback packet arrives
  // before callers assert final inventory/container deltas.
  if (bot._client && !isCancelled() && bot.currentWindow === openContainer) {
    await waitForWindowSlotSync(bot, openContainer.id, 140);
    await delay(80);
  }
}

/**
 * Inspects, deposits into, or withdraws from any reachable container and updates `WorldRecord`
 * for shared physical containers (never writing private `ender_chest` contents to shared memory).
 */
export async function transferContainerItems(
  bot: Bot,
  options: {
    mode?: string;
    target?: string;
    count?: number;
    items?: Record<string, number>;
    pos?: { x: number; y: number; z: number };
    worldRecord: WorldRecord;
    store?: ObservationStore;
    targetChanged?: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
    unreachable: UnreachableBlocks;
    isCancelled: () => boolean;
  },
): Promise<BlockActionOutcome> {
  const { isCancelled, worldRecord, unreachable, store } = options;
  const registry = getMinecraftRegistry(bot);
  const serverRegistries = store?.getServerItemRegistries();
  const mode = (options.mode ?? "inspect").toLowerCase();
  const itemName = options.target?.trim();
  const batchEntries = options.items
    ? Object.entries(options.items)
        .map(([k, v]) => [k.trim(), Math.floor(v)] as const)
        .filter(([k, v]) => k.length > 0 && Number.isInteger(v) && v > 0)
    : [];
  const isBatchMode = batchEntries.length > 0;
  const lookupItem = itemName || batchEntries[0]?.[0];

  let containerBlock: ReturnType<Bot["blockAt"]> = null;
  if (options.pos) {
    containerBlock = bot.blockAt(
      new Vec3(Math.floor(options.pos.x), Math.floor(options.pos.y), Math.floor(options.pos.z)),
    );
  } else if (mode === "take" && lookupItem) {
    const remembered = worldRecord.findContainerWithItem(lookupItem, bot.entity.position, 28);
    if (remembered) containerBlock = bot.blockAt(remembered.pos);
  }
  if (!options.pos && (!containerBlock || !isContainerBlock(containerBlock.name))) {
    const candidates = findReachableBlocks(
      bot,
      unreachable,
      (block) => isContainerBlock(block.name) && block.name !== "ender_chest",
      24,
      4,
    );
    if (candidates.length > 0) containerBlock = bot.blockAt(candidates[0]!);
  }
  if (!containerBlock || !isContainerBlock(containerBlock.name)) {
    return { ok: false, summary: "No reachable container found within 24m." };
  }

  // Resolve double-chest canonical pair & pre-check lid occlusion before walking/opening (prevents 10s hang!).
  const pair = resolveDoubleChestPair(bot, containerBlock.position);
  if (isChestLidBlocked(bot, pair.canonicalPos, pair.otherHalfPos)) {
    return {
      ok: false,
      summary: `Cannot open ${containerBlock.name} at (${pair.canonicalPos.x},${pair.canonicalPos.y},${pair.canonicalPos.z}): an opaque block directly above blocks its lid.`,
      data: {
        lid_blocked: true,
        block: containerBlock.name,
        canonical_pos: { x: pair.canonicalPos.x, y: pair.canonicalPos.y, z: pair.canonicalPos.z },
        ...(pair.otherHalfPos
          ? { other_half: { x: pair.otherHalfPos.x, y: pair.otherHalfPos.y, z: pair.otherHalfPos.z } }
          : {}),
      },
    };
  }

  const reached = await approachBlockWithinReach(bot, containerBlock.position, {
    walkThreshold: 3.2,
    standDistance: 2.3,
    timeoutMs: 8_000,
    isCancelled,
  });
  if (!reached) {
    if (!isCancelled()) unreachable.mark(containerBlock.position);
    return {
      ok: false,
      summary: `Could not reach ${containerBlock.name} at (${containerBlock.position.x},${containerBlock.position.y},${containerBlock.position.z}).`,
    };
  }
  if (isCancelled() || !bot.entity) return { ok: false, summary: "chest action cancelled." };

  checkContainerActive(isCancelled);
  if (bot.blockAt(containerBlock.position)?.name !== containerBlock.name) {
    return { ok: false, summary: "The selected container changed. Inspect that location again." };
  }
  if (mode !== "inspect" && mode !== "store" && mode !== "take") {
    return { ok: false, summary: "Choose inspect, store or take for a container." };
  }
  if (options.targetChanged?.()) return { ok: false, summary: "The selected container changed." };

  if (bot.currentWindow) {
    try {
      bot.closeWindow(bot.currentWindow);
    } catch {
      // ignore stale window close error
    }
    await delay(100);
  }

  const startedAtMs = Date.now();
  const prevActionBar = store?.getLastActionBar()?.text ?? null;
  prepareStationHand(bot);
  const openContainer = await bot.openContainer(containerBlock);
  try {
    await waitForWindowSlotSync(bot, openContainer.id, 220);
    checkContainerActive(isCancelled);
    if (
      bot.currentWindow !== openContainer ||
      bot.blockAt(containerBlock.position)?.name !== containerBlock.name
    ) {
      return { ok: false, summary: "The container closed or changed before the transfer." };
    }
    const rawWindowTitle = (openContainer as { title?: unknown }).title;
    const instancedLoot = isStyledDefaultContainerTitle(rawWindowTitle);

    const hasHopperMinecartBelow = (pos: Vec3): boolean =>
      Object.values(bot.entities ?? {}).some((ent) => {
        if (!ent?.position || ent.name !== "hopper_minecart") return false;
        return (
          Math.hypot(ent.position.x - (pos.x + 0.5), ent.position.z - (pos.z + 0.5)) <= 1.25 &&
          ent.position.y >= pos.y - 1.5 &&
          ent.position.y <= pos.y + 0.25
        );
      });
    const hasHopperDrain =
      containerBlock.name === "hopper" ||
      bot.blockAt(pair.canonicalPos.offset(0, -1, 0))?.name === "hopper" ||
      hasHopperMinecartBelow(pair.canonicalPos) ||
      Boolean(
        pair.otherHalfPos &&
          (bot.blockAt(pair.otherHalfPos.offset(0, -1, 0))?.name === "hopper" ||
            hasHopperMinecartBelow(pair.otherHalfPos)),
      );
    let movedCount = 0;
    let drainedByHopperTotal = 0;
    const transferred: Record<string, number> = {};
    const shortages: Record<string, number> = {};
    const transferOneItem = async (
      targetItem: string,
      requestedCount: number | undefined,
      strict: boolean,
    ): Promise<BlockActionOutcome | null> => {
      const inventoryBefore = countInventoryItem(bot, targetItem);
      const containerBefore = openContainer
        .containerItems()
        .filter((it) => it.name === targetItem)
        .reduce((sum, it) => sum + it.count, 0);
      const depositing = mode === "store";
      const source = depositing ? readCarriedItems(bot) : openContainer.containerItems();
      const stack = source.find((it) => it.name === targetItem);
      const available = depositing ? inventoryBefore : containerBefore;
      const desired = requestedCount ?? (depositing ? available : Math.min(16, available));
      const amount = strict ? desired : Math.min(desired, available);

      if (!stack || !Number.isInteger(amount) || amount < 1 || available < amount) {
        if (strict) {
          throw new Error(
            `Need ${desired} ${targetItem}, only ${available} available. Nothing transferred.`,
          );
        }
        if (desired > 0) shortages[targetItem] = desired;
        return null;
      }
      if (amount < desired) {
        shortages[targetItem] = desired - amount;
      }

      const nearbyDropIdsBefore = new Set<number>(
        Object.values(bot.entities ?? {})
          .filter(
            (ent) =>
              ent?.name === "item" &&
              ent.position &&
              bot.entity?.position &&
              ent.position.distanceTo(bot.entity.position) <= 3.0,
          )
          .map((ent) => ent.id),
      );
      options.onSubmitted?.();
      await transferContainerSlotsSafe(
        bot,
        openContainer,
        depositing ? "deposit" : "withdraw",
        targetItem,
        stack.type,
        amount,
        isCancelled,
      );
      const expected = depositing ? amount : -amount;
      const readDeltas = () => ({
        inventoryChange: countInventoryItem(bot, targetItem) - inventoryBefore,
        containerChange:
          openContainer
            .containerItems()
            .filter((it) => it.name === targetItem)
            .reduce((sum, it) => sum + it.count, 0) - containerBefore,
      });
      // Wait for BOTH chest and player-slot `set_slot` updates to arrive (especially over WAN latency).
      // For hopper-fed or plugin auto-sorter containers, items deposited into the chest may drain out
      // immediately (`inventoryChange === -amount`, `0 <= containerChange <= amount`).
      const isTransferSettled = (invDelta: number, contDelta: number) =>
        invDelta === -expected &&
        (contDelta === expected ||
          (depositing && hasHopperDrain && contDelta >= 0 && contDelta <= amount));
      let sawServerWindowSync = false;
      const syncDeadline = Date.now() + 750;
      let { inventoryChange, containerChange } = readDeltas();
      if (depositing && hasHopperDrain && inventoryChange === -expected && containerChange < expected) {
        // Brief settle tick so any server refusal or partial hopper drain resolves cleanly.
        if (await waitForWindowSlotSync(bot, openContainer.id, 160)) sawServerWindowSync = true;
        ({ inventoryChange, containerChange } = readDeltas());
      }
      while (
        !isCancelled() &&
        bot.currentWindow === openContainer &&
        !isTransferSettled(inventoryChange, containerChange) &&
        Date.now() < syncDeadline
      ) {
        if (
          await waitForWindowSlotSync(bot, openContainer.id, Math.min(200, syncDeadline - Date.now()))
        ) {
          sawServerWindowSync = true;
        }
        ({ inventoryChange, containerChange } = readDeltas());
      }
      options.markProgress?.();
      let settled = isTransferSettled(inventoryChange, containerChange);
      let drainedByAutoSorter = false;
      if (
        !settled &&
        depositing &&
        !isCancelled() &&
        bot.currentWindow === openContainer &&
        inventoryChange === -expected &&
        containerChange >= 0 &&
        containerChange < expected &&
        !openContainer.selectedItem
      ) {
        // General server-confirmed auto-sorter verification (covers redstone pipes and server-side
        // sorting plugins without hardcoding plugin names): requires genuine server window sync
        // (preserving unconfirmed-desync safety when a client delta has zero server confirmation),
        // no loot-chest refusal, and no fresh ground drop near feet.
        if (await waitForWindowSlotSync(bot, openContainer.id, 180)) sawServerWindowSync = true;
        ({ inventoryChange, containerChange } = readDeltas());
        const feedbackCheck = collectRecentServerFeedback(store, startedAtMs, prevActionBar);
        const refusedByServer =
          (feedbackCheck.server_messages ?? []).some((m) => READ_ONLY_LOOT_REFUSAL_PATTERN.test(m)) ||
          (feedbackCheck.action_bar ? READ_ONLY_LOOT_REFUSAL_PATTERN.test(feedbackCheck.action_bar) : false);
        const freshGroundDrop = Object.values(bot.entities ?? {}).some(
          (ent) =>
            ent?.name === "item" &&
            !nearbyDropIdsBefore.has(ent.id) &&
            ent.position &&
            bot.entity?.position &&
            ent.position.distanceTo(bot.entity.position) <= 3.0,
        );
        if (
          sawServerWindowSync &&
          !refusedByServer &&
          !freshGroundDrop &&
          !openContainer.selectedItem &&
          inventoryChange === -expected &&
          containerChange >= 0 &&
          containerChange < expected
        ) {
          settled = true;
          drainedByAutoSorter = true;
        }
      }
      if (isCancelled() || bot.currentWindow !== openContainer || !settled) {
        const feedback = collectRecentServerFeedback(store, startedAtMs, prevActionBar);
        const lootRefused =
          depositing &&
          ((feedback.server_messages ?? []).some((m) => READ_ONLY_LOOT_REFUSAL_PATTERN.test(m)) ||
            (feedback.action_bar ? READ_ONLY_LOOT_REFUSAL_PATTERN.test(feedback.action_bar) : false));
        if (lootRefused) {
          worldRecord.forgetContainer(pair.canonicalPos);
          return attachServerFeedback(
            {
              ok: false,
              summary:
                "Container refused deposit (per-player or read-only loot container). Take items instead of storing.",
              data: {
                read_only_loot_container: true,
                instanced_loot: true,
                ...feedback,
              },
            },
            store,
            startedAtMs,
            prevActionBar,
            { includeActionBar: true },
          );
        }
        return attachServerFeedback(
          {
            ok: false,
            summary: `Transfer unconfirmed. ${targetItem} changed by ${inventoryChange} in inventory and ${containerChange} in the container. Inspect both before retrying.`,
            data: {
              unconfirmed: true,
              inventory_change: inventoryChange,
              container_change: containerChange,
              ...feedback,
            },
          },
          store,
          startedAtMs,
          prevActionBar,
          { includeActionBar: true },
        );
      }
      if (depositing && (hasHopperDrain || drainedByAutoSorter) && containerChange < expected) {
        drainedByHopperTotal += expected - Math.max(0, containerChange);
      }
      movedCount += amount;
      transferred[targetItem] = (transferred[targetItem] ?? 0) + amount;
      return null;
    };

    if (mode !== "inspect") {
      if (isBatchMode) {
        for (const [mat, qty] of batchEntries) {
          checkContainerActive(isCancelled);
          const errOutcome = await transferOneItem(mat, qty, false);
          if (errOutcome) return errOutcome;
        }
        if (movedCount === 0) {
          const shortStr = Object.entries(shortages)
            .map(([k, v]) => `${k}×${v}`)
            .join(", ");
          throw new Error(
            `None of the requested items were available to ${mode} (${shortStr}). Nothing transferred.`,
          );
        }
      } else {
        if (!itemName) throw new Error("Choose an item (or items map) to store or take.");
        const errOutcome = await transferOneItem(itemName, options.count, true);
        if (errOutcome) return errOutcome;
      }
    }

    const snapshotTotals: Record<string, number> = {};
    const richItems: Array<ReturnType<typeof extractItemRichInfo>> = [];
    for (const containerItem of openContainer.containerItems()) {
      snapshotTotals[containerItem.name] =
        (snapshotTotals[containerItem.name] ?? 0) + containerItem.count;
      const richInfo = extractItemRichInfo(containerItem, registry, 4, serverRegistries);
      if (richInfo) richItems.push(richInfo);
    }
    const customName = extractCustomContainerTitle(rawWindowTitle);
    // Never write private per-player ender_chest or instanced dungeon loot contents into shared spatial WorldRecord.
    if (containerBlock.name !== "ender_chest" && !instancedLoot) {
      const labels = findAttachedContainerLabels(bot, pair.canonicalPos, pair.otherHalfPos);
      worldRecord.recordContainerContents(pair.canonicalPos, snapshotTotals, {
        otherHalfPos: pair.otherHalfPos,
        signLines: labels.signLines.length > 0 ? labels.signLines : undefined,
        label: labels.label || customName || undefined,
        customName,
      });
    } else if (instancedLoot) {
      worldRecord.forgetContainer(pair.canonicalPos);
    }
    const totalSlots = openContainer.inventoryStart ?? 27;
    const emptySlots = Math.max(0, totalSlots - openContainer.containerItems().length);

    const positionPayload = {
      x: pair.canonicalPos.x,
      y: pair.canonicalPos.y,
      z: pair.canonicalPos.z,
    };
    const contentsSummary =
      Object.entries(snapshotTotals)
        .map(([name, qty]) => `${name}=${qty}`)
        .join(", ") || "empty";
    const batchSummary = Object.entries(transferred)
      .map(([name, qty]) => `${name}×${qty}`)
      .join(", ");
    const shortageNote =
      Object.keys(shortages).length > 0
        ? ` (short: ${Object.entries(shortages)
            .map(([k, v]) => `${k}×${v}`)
            .join(", ")})`
        : "";

    const hopperNote =
      drainedByHopperTotal > 0
        ? ` (${drainedByHopperTotal} immediately drained by hopper below)`
        : "";
    const summary =
      mode === "store"
        ? `Deposited ${isBatchMode ? batchSummary : `${movedCount}x ${itemName ?? "items"}`} into ${containerBlock.name} at (${positionPayload.x},${positionPayload.y},${positionPayload.z})${hopperNote}${shortageNote}. Container now holds: ${contentsSummary}.`
        : mode === "take"
          ? `Withdrew ${isBatchMode ? batchSummary : `${movedCount}x ${itemName}`} from ${containerBlock.name} at (${positionPayload.x},${positionPayload.y},${positionPayload.z})${shortageNote}. Container now holds: ${contentsSummary}.`
          : `Inspected ${containerBlock.name} at (${positionPayload.x},${positionPayload.y},${positionPayload.z}) (${emptySlots} empty slot(s)): ${contentsSummary}.`;

    const feedback = collectRecentServerFeedback(store, startedAtMs, prevActionBar);
    return {
      ok: true,
      summary,
      data: {
        mode,
        block: containerBlock.name,
        pos: positionPayload,
        ...(customName ? { custom_name: customName } : {}),
        ...(instancedLoot ? { instanced_loot: true } : {}),
        moved: movedCount,
        ...(drainedByHopperTotal > 0 ? { drained_by_hopper: drainedByHopperTotal } : {}),
        ...(isBatchMode ? { transferred, shortages } : {}),
        empty_slots: emptySlots,
        totals: snapshotTotals,
        items: richItems,
        ...feedback,
      },
    };
  } finally {
    if (bot.currentWindow === openContainer) {
      await parkWindowCursorSafe(bot, openContainer, isCancelled);
      try {
        openContainer.close();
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
 * Inspects, clicks, right-clicks, shift-clicks, or closes any currently open server/plugin GUI
 * window while strictly validating slot numbers and reporting leftover cursor items.
 */
export async function interactWithOpenWindow(
  bot: Bot,
  options: {
    mode?: string;
    slot?: string | number;
    store?: ObservationStore;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  const registry = getMinecraftRegistry(bot);
  const serverRegistries = options.store?.getServerItemRegistries();
  const mode = (options.mode ?? "inspect").toLowerCase();
  const activeWindow = bot.currentWindow;

  if (mode === "close") {
    if (!activeWindow) return { ok: true, summary: "No open window to close." };
    checkContainerActive(options.isCancelled);
    bot.closeWindow(activeWindow);
    await syncInventoryWithServer(bot, 180);
    return { ok: true, summary: "Closed active GUI window." };
  }
  if (!activeWindow) {
    return { ok: false, summary: "No server GUI / container window is currently open." };
  }
  if (mode === "inspect") {
    const windowSummary = summarizeOpenWindow(bot, { store: options.store })!;
    return {
      ok: true,
      summary: `Open window '${windowSummary.title}' (${windowSummary.slots.length} non-empty slot(s)).`,
      data: { ...windowSummary },
    };
  }
  if (["click", "right_click", "quick_move"].includes(mode)) {
    const rawSlot = options.slot;
    let slotIndex = NaN;
    if (typeof rawSlot === "number") {
      slotIndex = rawSlot;
    } else if (typeof rawSlot === "string" && rawSlot.trim() !== "") {
      slotIndex = Number(rawSlot.trim());
    }
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= activeWindow.slots.length) {
      return {
        ok: false,
        summary: `Invalid window slot '${String(options.slot)}' (valid range 0..${activeWindow.slots.length - 1}).`,
      };
    }
    const clickedItem = extractItemRichInfo(
      activeWindow.slots[slotIndex],
      registry,
      4,
      serverRegistries,
    );
    checkContainerActive(options.isCancelled);
    if (bot.currentWindow !== activeWindow) throw new Error("Window changed.");
    const startedAtMs = Date.now();
    const prevActionBar = options.store?.getLastActionBar()?.text ?? null;
    options.onSubmitted?.();
    const clickOutcome = await waitForGuiClickOutcome(
      bot,
      activeWindow.id,
      slotIndex,
      () =>
        bot.clickWindow(
          slotIndex,
          mode === "right_click" ? 1 : 0,
          mode === "quick_move" ? 1 : 0,
        ),
    );
    checkContainerActive(options.isCancelled);
    options.markProgress?.();

    const updatedWindow = summarizeOpenWindow(bot, { store: options.store });
    const leftoverCursor = bot.currentWindow?.selectedItem
      ? extractItemRichInfo(bot.currentWindow.selectedItem, registry, 2, serverRegistries)
      : null;
    const itemLabel = clickedItem?.custom_name ?? clickedItem?.name ?? "empty";
    const baseSummary =
      clickOutcome.transition === "opened" && updatedWindow
        ? `Clicked slot ${slotIndex} (${itemLabel}); opened '${updatedWindow.title}' (${updatedWindow.slots.length} non-empty slot(s)).`
        : clickOutcome.transition === "closed" || !updatedWindow
          ? `Clicked slot ${slotIndex} (${itemLabel}); window closed.`
          : leftoverCursor
            ? `Clicked slot ${slotIndex} (${itemLabel}); cursor now holds ${leftoverCursor.name} x${leftoverCursor.count}.`
            : `Clicked slot ${slotIndex} (${itemLabel}).`;

    return attachServerFeedback(
      {
        ok: true,
        summary: baseSummary,
        data: {
          clicked_slot: slotIndex,
          clicked_item: clickedItem,
          window_transition: clickOutcome.transition,
          window_still_open: Boolean(updatedWindow),
          ...(leftoverCursor ? { cursor_item: leftoverCursor } : {}),
          ...(updatedWindow ? { open_window: updatedWindow } : {}),
        },
      },
      options.store,
      startedAtMs,
      prevActionBar,
      { includeActionBar: true },
    );
  }
  return {
    ok: false,
    summary: `Unknown window mode '${mode}' (use inspect | click | right_click | quick_move | close).`,
  };
}
