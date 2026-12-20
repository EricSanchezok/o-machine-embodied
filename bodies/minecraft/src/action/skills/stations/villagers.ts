/**
 * Action Skill (`action/skills/stations/villagers.ts`) — Protocol-native Java 1.21.4 villager &
 * wandering trader engine:
 *  - Covers ALL 15 Java 1.21.4 villager professions + `wandering_trader`.
 *  - `0ms` fast-refusal on `none`, `nitwit`, or `is_baby` (never hangs 20s waiting for `open_window`).
 *  - Captures raw 1.21.4 `trade_list` packets (`ItemCost` + `Slot` with `stored_enchantments` /
 *    `enchantments` / `potion`), computes exact net prices (`specialPrice` + `demand`), and
 *    archives into `WorldRecord.villagers` (keyed by UUID).
 *  - Exact-count trading (never shift-click overspends!).
 *  - Decision 2A controlled `roll_profession` with 3 hard guardrails (`experience === 0` novice
 *    only, explicit verified single job-site block only, bounded `max_attempts <= 24`).
 */

import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  computeNetVillagerInputCount,
  NON_TRADEABLE_VILLAGER_PROFESSIONS,
  PROFESSION_TO_WORKSTATION,
  WORKSTATION_TO_PROFESSION,
} from "../../../knowledge/economy.js";
import { getMinecraftRegistry } from "../../../knowledge/registry.js";
import { decodeVillagerMetadata } from "../../../observation/decode/entities.js";
import { decodeItemStack, type ServerItemRegistries } from "../../../observation/decode/items.js";
import { countInventoryItem } from "../../../observation/read/inventory.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import type { VillagerTradeOffer, WorldRecord } from "../../../observation/record/world_record.js";
import { delay } from "../../../shared/timing.js";
import { syncInventoryWithServer } from "../../inventory_resync.js";
import { aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import {
  digBlockWithTimeout,
  placeBlockAtPosition,
  type BlockActionOutcome,
} from "../primitives/blocks.js";
import { equipBestToolForBlock } from "../primitives/loadout.js";
import { approachBlockWithinReach, navigateToGoal } from "../primitives/navigation.js";
import {
  ensureWorkstationInventoryHeadroom,
  findTargetMerchantEntity,
  openStationWindow,
  placeItemsIntoStationSlot,
  quickMoveStationSlot,
  safeCloseStationWindow,
  STATION_WINDOW_TYPE_IDS,
  takeSingleOutputToInventory,
  type RawTradeOfferPacket,
  type StationWindowSession,
} from "./window_protocol.js";

const { goals } = pathfinderPkg;

/** Decodes raw Java 1.21.4 `trade_list` offers into structured `VillagerTradeOffer[]`. */
export function decodeRawTradeOffers(
  rawOffers: readonly RawTradeOfferPacket[],
  bot: Bot,
  serverRegistries?: ServerItemRegistries,
): VillagerTradeOffer[] {
  const registry = getMinecraftRegistry(bot);
  const decoded: VillagerTradeOffer[] = [];

  for (let idx = 0; idx < rawOffers.length; idx++) {
    const raw = rawOffers[idx]!;
    const in1Id = raw.inputItem1?.itemId;
    const in1Name =
      typeof in1Id === "number" ? registry.items?.[in1Id]?.name ?? `item_${in1Id}` : "unknown";
    const baseCount = Math.max(1, raw.inputItem1?.itemCount ?? 1);
    const specialPrice = raw.specialPrice ?? 0;
    const demand = raw.demand ?? 0;
    const priceMultiplier = raw.priceMultiplier ?? 0;
    const netCount = computeNetVillagerInputCount({
      baseCount,
      specialPrice,
      demand,
      priceMultiplier,
    });

    let input2: { name: string; count: number } | undefined;
    if (raw.inputItem2 && typeof raw.inputItem2.itemId === "number" && (raw.inputItem2.itemCount ?? 0) > 0) {
      input2 = {
        name: registry.items?.[raw.inputItem2.itemId]?.name ?? `item_${raw.inputItem2.itemId}`,
        count: raw.inputItem2.itemCount ?? 1,
      };
    }

    const outDecoded = raw.outputItem
      ? decodeItemStack(raw.outputItem, registry, undefined, serverRegistries)
      : null;

    const uses = raw.nbTradeUses ?? 0;
    const maxUses = raw.maximumNbTradeUses ?? 12;
    decoded.push({
      index: idx,
      input1: { name: in1Name, baseCount, netCount },
      ...(input2 ? { input2 } : {}),
      output: {
        name: outDecoded?.name ?? "unknown",
        count: outDecoded?.count ?? 1,
        ...(outDecoded?.custom_name ? { custom_name: outDecoded.custom_name } : {}),
        ...(outDecoded?.enchants && outDecoded.enchants.length > 0
          ? { enchants: outDecoded.enchants }
          : {}),
        ...(outDecoded?.potion ? { potion: outDecoded.potion } : {}),
      },
      uses,
      maxUses,
      disabled: Boolean(raw.tradeDisabled) || uses >= maxUses,
      xp: raw.xp ?? 0,
      specialPrice,
      demand,
      priceMultiplier,
    });
  }
  return decoded;
}

function formatOfferBrief(offer: VillagerTradeOffer): string {
  const cost = offer.input2
    ? `${offer.input1.name}×${offer.input1.netCount}+${offer.input2.name}×${offer.input2.count}`
    : `${offer.input1.name}×${offer.input1.netCount}`;
  const ench = offer.output.enchants?.length
    ? `[${offer.output.enchants.map((e) => `${e.name} ${e.level}`).join(",")}]`
    : "";
  const pot = offer.output.potion ? `(${offer.output.potion})` : "";
  const stock = offer.disabled ? " [OUT_OF_STOCK]" : ` (${offer.uses}/${offer.maxUses})`;
  return `#${offer.index}: ${cost} -> ${offer.output.name}${ench}${pot}×${offer.output.count}${stock}`;
}

async function approachMerchant(
  bot: Bot,
  merchant: Entity,
  isCancelled: () => boolean,
): Promise<boolean> {
  if (!bot.entity || !merchant.isValid) return false;
  if (bot.entity.position.distanceTo(merchant.position) > 3.0) {
    await navigateToGoal(
      bot,
      new goals.GoalNear(merchant.position.x, merchant.position.y, merchant.position.z, 2.2),
      { timeoutMs: 7_500, isCancelled },
    );
  }
  return Boolean(bot.entity && merchant.isValid && bot.entity.position.distanceTo(merchant.position) <= 4.3);
}

/** Validates whether a villager/wandering_trader can open a trade UI (0ms fast-reject for none/nitwit/baby). */
function checkMerchantTradeable(
  bot: Bot,
  entity: Entity,
): { ok: true; isWandering: boolean; profession: string; biome: string; level: number } | { ok: false; reason: string } {
  const registry = getMinecraftRegistry(bot);
  const meta = decodeVillagerMetadata(entity, registry);
  if (!meta) {
    return { ok: false, reason: `Entity (id=${entity.id}) is not a villager or wandering_trader.` };
  }
  if (meta.is_baby) {
    return { ok: false, reason: `Villager (id=${entity.id}) is a baby and cannot trade.` };
  }
  if (meta.is_wandering_trader || entity.name === "wandering_trader") {
    return { ok: true, isWandering: true, profession: "wandering_trader", biome: "plains", level: 1 };
  }
  if (NON_TRADEABLE_VILLAGER_PROFESSIONS.has(meta.profession_name)) {
    return {
      ok: false,
      reason: `Villager (id=${entity.id}) has profession '${meta.profession_name}' and cannot trade.`,
    };
  }
  return {
    ok: true,
    isWandering: false,
    profession: meta.profession_name,
    biome: meta.type_name,
    level: meta.level,
  };
}

async function openMerchantSession(
  bot: Bot,
  merchant: Entity,
  store: ObservationStore | undefined,
  isCancelled: () => boolean,
  onSubmitted?: () => void,
): Promise<{
  session: StationWindowSession;
  offers: VillagerTradeOffer[];
  villagerLevel: number;
  experience: number;
  canRestock: boolean;
} | null> {
  const serverRegistries = store?.getServerItemRegistries();
  const session = await openStationWindow(
    bot,
    async () => {
      await aimImmediate(bot, merchant.position.offset(0, (merchant.height ?? 1.95) * 0.72, 0));
      await waitOnePhysicsTick(bot);
      onSubmitted?.();
      await bot.activateEntity(merchant);
    },
    {
      target: "entity",
      expectedTypes: [STATION_WINDOW_TYPE_IDS.merchant],
      containerSlotCountOverride: 3,
      serverRegistries,
      timeoutMs: 4_500,
      isCancelled,
    },
  );
  if (!session) return null;

  const gotList = await session.waitFor(() => session.tradeList !== null, 2_200);
  if (!gotList || !session.tradeList) {
    await safeCloseStationWindow(session, [0, 1]);
    return null;
  }

  const offers = decodeRawTradeOffers(session.tradeList.trades ?? [], bot, serverRegistries);
  return {
    session,
    offers,
    villagerLevel: session.tradeList.villagerLevel ?? 1,
    experience: session.tradeList.experience ?? 0,
    canRestock: Boolean(session.tradeList.canRestock),
  };
}

function findMatchingOffer(
  offers: readonly VillagerTradeOffer[],
  filter: {
    tradeIndex?: number;
    buyItem?: string;
    sellItem?: string;
    enchant?: string;
    maxPrice?: number;
    allowDisabled?: boolean;
  },
): VillagerTradeOffer | null {
  if (filter.tradeIndex !== undefined) {
    const exact = offers.find((o) => o.index === filter.tradeIndex);
    if (!exact || (!filter.allowDisabled && exact.disabled)) return null;
    return exact;
  }
  const wantBuy = filter.buyItem?.trim().toLowerCase() || "";
  const wantSell = filter.sellItem?.trim().toLowerCase() || "";
  const wantEnchant = filter.enchant?.trim().toLowerCase() || "";

  const matches = offers.filter((o) => {
    if (!filter.allowDisabled && o.disabled) return false;
    if (filter.maxPrice !== undefined && o.input1.netCount > filter.maxPrice) return false;
    if (wantSell && o.input1.name.toLowerCase() !== wantSell && o.input2?.name.toLowerCase() !== wantSell) {
      return false;
    }
    if (wantBuy) {
      const outName = o.output.name.toLowerCase();
      const enchMatch = o.output.enchants?.some((e) => e.name.toLowerCase().includes(wantBuy));
      if (outName !== wantBuy && !outName.includes(wantBuy) && !enchMatch) {
        return false;
      }
    }
    if (wantEnchant) {
      const hasEnch = o.output.enchants?.some((e) => e.name.toLowerCase().includes(wantEnchant));
      if (!hasEnch) return false;
    }
    return true;
  });

  if (matches.length === 0) return null;
  // Prefer highest enchantment level, then lowest emerald/input1 net price!
  matches.sort((a, b) => {
    const maxEnchA = a.output.enchants?.reduce((m, e) => Math.max(m, e.level), 0) ?? 0;
    const maxEnchB = b.output.enchants?.reduce((m, e) => Math.max(m, e.level), 0) ?? 0;
    if (wantEnchant && maxEnchA !== maxEnchB) return maxEnchB - maxEnchA;
    return a.input1.netCount - b.input1.netCount;
  });
  return matches[0]!;
}

/**
 * Inspects a `villager` (any of the 13 tradeable professions) or `wandering_trader`, archiving
 * decoded 1.21.4 offers (including `stored_enchantments` & net discounted prices) into `WorldRecord`.
 */
export async function inspectVillagerTrades(
  bot: Bot,
  options: {
    entityId?: number;
    profession?: string;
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
  const profFilter = options.profession?.trim().toLowerCase() || "";

  const merchant = findTargetMerchantEntity(
    bot,
    { entityId: options.entityId, radius: 24 },
    (e) => {
      if (e.name !== "villager" && e.name !== "wandering_trader") return false;
      if (options.entityId !== undefined) return true;
      const meta = decodeVillagerMetadata(e, registry);
      if (!meta) return false;
      if (profFilter) {
        const effProf = e.name === "wandering_trader" ? "wandering_trader" : meta.profession_name;
        return effProf === profFilter;
      }
      if (e.name === "wandering_trader") return true;
      return !meta.is_baby && !NON_TRADEABLE_VILLAGER_PROFESSIONS.has(meta.profession_name);
    },
  );
  if (!merchant) {
    return {
      ok: false,
      summary: `No matching ${profFilter || "tradeable villager or wandering_trader"} found nearby.`,
    };
  }

  // Fast 0ms rejection for none/nitwit/baby!
  const check = checkMerchantTradeable(bot, merchant);
  if (!check.ok) {
    return { ok: false, summary: check.reason, data: { entity_id: merchant.id, fast_rejected: true } };
  }

  const near = await approachMerchant(bot, merchant, isCancelled);
  if (!near || isCancelled()) {
    return { ok: false, summary: `Could not reach ${check.profession} (id=${merchant.id}).` };
  }

  const opened = await openMerchantSession(bot, merchant, store, isCancelled, options.onSubmitted);
  if (!opened) {
    return {
      ok: false,
      summary: `Could not open trade menu for ${check.profession} (id=${merchant.id}).`,
    };
  }

  const uuid = merchant.uuid ?? `entity-${merchant.id}`;
  const archived = worldRecord.recordVillagerTrades({
    uuid,
    entityId: merchant.id,
    isWanderingTrader: check.isWandering,
    profession: check.profession,
    biome: check.biome,
    level: opened.villagerLevel,
    experience: opened.experience,
    canRestock: opened.canRestock,
    lastPos: merchant.position,
    offers: opened.offers,
  });

  await safeCloseStationWindow(opened.session, [0, 1]);
  options.markProgress?.();

  const summaryList = opened.offers.slice(0, 8).map(formatOfferBrief).join("; ");
  return {
    ok: true,
    summary: `Inspected ${check.profession} (id=${merchant.id}, lvl=${opened.villagerLevel}, xp=${opened.experience}): ${opened.offers.length} offer(s) — ${summaryList}.`,
    data: {
      entity_id: merchant.id,
      uuid: archived.uuid,
      profession: check.profession,
      level: opened.villagerLevel,
      experience: opened.experience,
      can_restock: opened.canRestock,
      offers: opened.offers,
    },
  };
}

/**
 * Executes an exact-count trade with a villager or wandering trader (matching by `trade_index`,
 * `target` buy item, `enchant` name, or `sell` input item), never overspending via shift-click!
 */
export async function executeVillagerTrade(
  bot: Bot,
  options: {
    entityId?: number;
    profession?: string;
    tradeIndex?: number;
    buyItem?: string;
    sellItem?: string;
    enchant?: string;
    count?: number;
    maxPrice?: number;
    store?: ObservationStore;
    worldRecord: WorldRecord;
    isCancelled: () => boolean;
    onSubmitted?: () => void;
    markProgress?: () => void;
  },
): Promise<BlockActionOutcome> {
  if (!bot.entity) return { ok: false, summary: "Not connected." };
  const { isCancelled, store, worldRecord } = options;
  const headroom = ensureWorkstationInventoryHeadroom(bot, 1);
  if (!headroom.ok) return { ok: false, summary: headroom.reason! };

  const registry = getMinecraftRegistry(bot);
  const profFilter = options.profession?.trim().toLowerCase() || "";
  const wantEnchant = options.enchant?.trim().toLowerCase() || "";
  const wantBuy = options.buyItem?.trim().toLowerCase() || "";
  const wantSell = options.sellItem?.trim().toLowerCase() || "";

  // If entityId omitted, prefer an already-archived villager whose offers match our target!
  let resolvedEntityId = options.entityId;
  if (resolvedEntityId === undefined && (wantBuy || wantSell || wantEnchant)) {
    for (const rec of worldRecord.listVillagerRecords()) {
      const live = Object.values(bot.entities ?? {}).find(
        (e) => e?.isValid && (e.uuid === rec.uuid || e.id === rec.entityId),
      );
      if (!live) continue;
      if (profFilter && rec.profession !== profFilter) continue;
      const hit = findMatchingOffer(rec.offers, {
        buyItem: wantBuy,
        sellItem: wantSell,
        enchant: wantEnchant,
        maxPrice: options.maxPrice,
      });
      if (hit) {
        resolvedEntityId = live.id;
        break;
      }
    }
  }

  const merchant = findTargetMerchantEntity(
    bot,
    { entityId: resolvedEntityId, radius: 24 },
    (e) => {
      if (e.name !== "villager" && e.name !== "wandering_trader") return false;
      if (resolvedEntityId !== undefined) return true;
      const meta = decodeVillagerMetadata(e, registry);
      if (!meta) return false;
      if (profFilter) {
        const effProf = e.name === "wandering_trader" ? "wandering_trader" : meta.profession_name;
        return effProf === profFilter;
      }
      return e.name === "wandering_trader" || (!meta.is_baby && !NON_TRADEABLE_VILLAGER_PROFESSIONS.has(meta.profession_name));
    },
  );
  if (!merchant) {
    return { ok: false, summary: "No matching villager or wandering_trader found nearby." };
  }

  const check = checkMerchantTradeable(bot, merchant);
  if (!check.ok) {
    return { ok: false, summary: check.reason, data: { entity_id: merchant.id, fast_rejected: true } };
  }

  const near = await approachMerchant(bot, merchant, isCancelled);
  if (!near || isCancelled()) {
    return { ok: false, summary: `Could not reach ${check.profession} (id=${merchant.id}).` };
  }

  const opened = await openMerchantSession(bot, merchant, store, isCancelled, options.onSubmitted);
  if (!opened) {
    return { ok: false, summary: `Could not open trade menu for ${check.profession} (id=${merchant.id}).` };
  }

  const { session, offers } = opened;
  const uuid = merchant.uuid ?? `entity-${merchant.id}`;
  worldRecord.recordVillagerTrades({
    uuid,
    entityId: merchant.id,
    isWanderingTrader: check.isWandering,
    profession: check.profession,
    biome: check.biome,
    level: opened.villagerLevel,
    experience: opened.experience,
    canRestock: opened.canRestock,
    lastPos: merchant.position,
    offers,
  });

  const matched = findMatchingOffer(offers, {
    tradeIndex: options.tradeIndex,
    buyItem: wantBuy,
    sellItem: wantSell,
    enchant: wantEnchant,
    maxPrice: options.maxPrice,
  });
  if (!matched) {
    await safeCloseStationWindow(session, [0, 1]);
    return {
      ok: false,
      summary: `No active matching offer on ${check.profession} (id=${merchant.id}). Available: ${offers.slice(0, 6).map(formatOfferBrief).join("; ")}`,
      data: { entity_id: merchant.id, offers },
    };
  }

  const remainingStock = Math.max(0, matched.maxUses - matched.uses);
  const desiredTrades = Math.max(1, Math.min(options.count ?? 1, remainingStock));
  const haveIn1 = countInventoryItem(bot, matched.input1.name);
  const haveIn2 = matched.input2 ? countInventoryItem(bot, matched.input2.name) : Infinity;
  const maxAffordable = Math.min(
    Math.floor(haveIn1 / matched.input1.netCount),
    matched.input2 ? Math.floor(haveIn2 / matched.input2.count) : Infinity,
  );
  if (maxAffordable < 1) {
    await safeCloseStationWindow(session, [0, 1]);
    return {
      ok: false,
      summary: `Not enough payment for ${formatOfferBrief(matched)} (have ${matched.input1.name}=${haveIn1}${matched.input2 ? `, ${matched.input2.name}=${haveIn2}` : ""}).`,
      data: { offer: matched, have_input1: haveIn1 },
    };
  }

  const tradesToExecute = Math.min(desiredTrades, maxAffordable);
  let completedTrades = 0;

  try {
    // Select trade recipe index via official `select_trade` packet (Java 1.21.4 auto-fills slots 0/1!).
    bot._client.write("select_trade", { slot: matched.index });
    await session.waitFor(() => Boolean(session.decodeSlot(2)), 450);

    for (let t = 0; t < tradesToExecute && !isCancelled() && !session.closed; t++) {
      // Ensure inputs are loaded if `select_trade` did not auto-refill them yet.
      let outReady = Boolean(session.decodeSlot(2));
      if (!outReady) {
        let need1 = matched.input1.netCount;
        const cur0 = session.decodeSlot(0);
        if (cur0 && cur0.name === matched.input1.name) need1 = Math.max(0, need1 - cur0.count);
        while (need1 > 0 && !session.closed) {
          const src = session.findInventorySlot((info) => info.name === matched.input1.name);
          if (!src) break;
          const put = Math.min(need1, src.info.count);
          await placeItemsIntoStationSlot(session, src.slot, 0, put);
          need1 -= put;
        }
        if (matched.input2) {
          let need2 = matched.input2.count;
          const cur1 = session.decodeSlot(1);
          if (cur1 && cur1.name === matched.input2.name) need2 = Math.max(0, need2 - cur1.count);
          while (need2 > 0 && !session.closed) {
            const src = session.findInventorySlot((info) => info.name === matched.input2!.name);
            if (!src) break;
            const put = Math.min(need2, src.info.count);
            await placeItemsIntoStationSlot(session, src.slot, 1, put);
            need2 -= put;
          }
        }
        outReady = await session.waitFor(() => Boolean(session.decodeSlot(2)), 900);
      }
      if (!outReady) break;

      // Normal left-click (`mode=0`) executes EXACTLY ONE trade per iteration — NEVER shift-click overspending!
      const took = await takeSingleOutputToInventory(session, 2, 420);
      if (!took) break;
      completedTrades++;
      options.markProgress?.();
      await delay(90);
    }
  } finally {
    await safeCloseStationWindow(session, [0, 1]);
  }

  if (completedTrades > 0) {
    worldRecord.updateVillagerOfferUses(uuid, matched.index, completedTrades);
  }
  const totalOut = completedTrades * matched.output.count;
  return {
    ok: completedTrades > 0,
    summary:
      completedTrades > 0
        ? `Completed ${completedTrades} trade(s) with ${check.profession}: received ${matched.output.name}×${totalOut} (spent ${matched.input1.name}×${completedTrades * matched.input1.netCount}${matched.input2 ? ` + ${matched.input2.name}×${completedTrades * matched.input2.count}` : ""}).`
        : `Trade failed to execute for ${formatOfferBrief(matched)}.`,
    data: {
      entity_id: merchant.id,
      profession: check.profession,
      trades_completed: completedTrades,
      output_item: matched.output,
      spent_input1: { name: matched.input1.name, count: completedTrades * matched.input1.netCount },
      ...(matched.input2
        ? { spent_input2: { name: matched.input2.name, count: completedTrades * matched.input2.count } }
        : {}),
    },
  };
}

/**
 * Decision 2A controlled `roll_profession`: breaks & replaces ONLY a verified single job-site
 * workstation block to cycle an UNLOCKED (`experience === 0`, novice) villager's trade list until
 * a desired offer/enchantment appears, strictly refusing to touch any locked (`xp > 0`) villager!
 */
export async function rollVillagerProfession(
  bot: Bot,
  options: {
    entityId?: number;
    workstationPos?: { x: number; y: number; z: number };
    target?: string;
    enchant?: string;
    maxPrice?: number;
    maxAttempts?: number;
    lockTrade?: boolean;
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
  const serverRegistries = store?.getServerItemRegistries();

  const villager = findTargetMerchantEntity(
    bot,
    { entityId: options.entityId, radius: 16 },
    (e) => e.name === "villager",
  );
  if (!villager) {
    return { ok: false, summary: "No villager found nearby for roll_profession." };
  }
  const initMeta = decodeVillagerMetadata(villager, registry);
  if (!initMeta) {
    return { ok: false, summary: `Entity (id=${villager.id}) has no villager metadata.` };
  }
  if (initMeta.is_baby || initMeta.profession_name === "nitwit") {
    return {
      ok: false,
      summary: `Refused roll_profession: villager (id=${villager.id}) is '${initMeta.is_baby ? "baby" : "nitwit"}'.`,
    };
  }
  // Guardrail #1: Refuse immediately if villager career level > 1 (already traded/locked!).
  if (initMeta.level > 1) {
    return {
      ok: false,
      summary: `Refused roll_profession: villager (id=${villager.id}, ${initMeta.profession_name} lvl=${initMeta.level}) is already locked with trading XP!`,
      data: { entity_id: villager.id, locked: true, level: initMeta.level },
    };
  }

  // Guardrail #2: Resolve & strictly verify a single explicit job-site block!
  const jobSitePos = options.workstationPos
    ? new Vec3(
        Math.floor(options.workstationPos.x),
        Math.floor(options.workstationPos.y),
        Math.floor(options.workstationPos.z),
      )
    : (() => {
        const expectedBlock = PROFESSION_TO_WORKSTATION[initMeta.profession_name];
        const found = bot.findBlocks({
          point: villager.position.floored(),
          matching: (b) =>
            expectedBlock
              ? b.name === expectedBlock
              : Object.hasOwn(WORKSTATION_TO_PROFESSION, b.name),
          maxDistance: 6,
          count: 4,
        });
        return found[0] ?? null;
      })();

  if (!jobSitePos) {
    return {
      ok: false,
      summary: "roll_profession requires a verified job-site block (pass pos or place a workstation like lectern within 6m of the novice villager).",
    };
  }
  const jobBlk = bot.blockAt(jobSitePos);
  if (!jobBlk || !Object.hasOwn(WORKSTATION_TO_PROFESSION, jobBlk.name)) {
    return {
      ok: false,
      summary: `Refused roll_profession: block at (${jobSitePos.x},${jobSitePos.y},${jobSitePos.z}) is '${jobBlk?.name ?? "air"}', not a valid villager job-site workstation.`,
    };
  }
  const jobBlockName = jobBlk.name;
  const maxAttempts = Math.max(1, Math.min(24, options.maxAttempts ?? 12));
  const wantEnchant = options.enchant?.trim().toLowerCase() || "";
  const wantTarget = options.target?.trim().toLowerCase() || "";

  let matchedOffer: VillagerTradeOffer | null = null;
  let attemptsDone = 0;
  let claimCount = 0;
  let lastOffersBrief: string[] = [];

  for (let attempt = 1; attempt <= maxAttempts && !isCancelled(); attempt++) {
    attemptsDone = attempt;
    // Wait for villager to claim the workstation profession (up to 6s during work hours).
    const expectedProf = WORKSTATION_TO_PROFESSION[jobBlockName];
    const claimDeadline = Date.now() + 6_000;
    while (!isCancelled() && Date.now() < claimDeadline) {
      const m = decodeVillagerMetadata(villager, registry);
      if (m && m.profession_name === expectedProf) break;
      await delay(250);
    }

    const curCheck = checkMerchantTradeable(bot, villager);
    if (curCheck.ok) {
      claimCount++;
      const near = await approachMerchant(bot, villager, isCancelled);
      if (near) {
        const opened = await openMerchantSession(bot, villager, store, isCancelled, options.onSubmitted);
        if (opened) {
          // Guardrail #1 (authoritative packet XP check): NEVER break workstation if villager has XP > 0!
          if (opened.experience > 0 || opened.villagerLevel > 1) {
            await safeCloseStationWindow(opened.session, [0, 1]);
            return {
              ok: false,
              summary: `Refused roll_profession: villager (id=${villager.id}) has experience=${opened.experience} (already locked!).`,
              data: { entity_id: villager.id, locked: true, experience: opened.experience },
            };
          }
          const uuid = villager.uuid ?? `entity-${villager.id}`;
          worldRecord.recordVillagerTrades({
            uuid,
            entityId: villager.id,
            isWanderingTrader: false,
            profession: curCheck.profession,
            biome: curCheck.biome,
            level: opened.villagerLevel,
            experience: opened.experience,
            canRestock: opened.canRestock,
            lastPos: villager.position,
            offers: opened.offers,
          });
          lastOffersBrief = opened.offers.map(formatOfferBrief);

          const hit = findMatchingOffer(opened.offers, {
            buyItem: wantTarget,
            enchant: wantEnchant,
            maxPrice: options.maxPrice,
          });
          await safeCloseStationWindow(opened.session, [0, 1]);
          if (hit) {
            matchedOffer = hit;
            break;
          }
        }
      }
    }

    if (attempt >= maxAttempts) break;

    // Cycle ONLY the verified single job-site block: break -> pick up -> wait for profession drop -> replace!
    const reachedSite = await approachBlockWithinReach(bot, jobSitePos, {
      walkThreshold: 3.0,
      standDistance: 1.8,
      maxReach: 4.2,
      timeoutMs: 5_000,
      isCancelled,
    });
    if (!reachedSite || isCancelled()) break;
    const liveSite = bot.blockAt(jobSitePos);
    if (liveSite && liveSite.name === jobBlockName) {
      await equipBestToolForBlock(bot, liveSite, isCancelled, { serverRegistries }).catch(() => {});
      if (isCancelled()) break;
      await aimImmediate(bot, jobSitePos.offset(0.5, 0.5, 0.5));
      await waitOnePhysicsTick(bot);
      const dug = await digBlockWithTimeout(bot, liveSite, isCancelled, serverRegistries);
      if (!dug) break;
      await delay(420);
      // Sweep popped workstation drop cleanly right up to pickup radius.
      for (let sw = 0; sw < 3 && countInventoryItem(bot, jobBlockName) === 0 && !isCancelled(); sw++) {
        const drop = Object.values(bot.entities ?? {}).find(
          (e) => e?.isValid && e.name === "item" && e.position.distanceTo(jobSitePos) <= 5.5,
        );
        if (drop && bot.entity.position.distanceTo(drop.position) > 0.55) {
          await navigateToGoal(bot, new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.35), {
            timeoutMs: 2_200,
            isCancelled,
          });
        }
        await delay(240);
        await syncInventoryWithServer(bot, 200);
      }
    }

    // Wait for villager Brain's ValidatePoi sensor to drop profession back to `none` before replacing!
    const dropDeadline = Date.now() + 4_500;
    while (!isCancelled() && Date.now() < dropDeadline) {
      const m = decodeVillagerMetadata(villager, registry);
      if (!m || m.profession_name === "none") break;
      await delay(200);
    }
    if (countInventoryItem(bot, jobBlockName) === 0) break;
    const placed = await placeBlockAtPosition(
      bot,
      jobSitePos,
      jobBlockName,
      isCancelled,
      options.onSubmitted,
      {},
      options.markProgress,
    );
    if (!placed) break;
    await delay(350);
  }

  if (!matchedOffer) {
    return {
      ok: false,
      summary: `Rolled ${jobBlockName} ${attemptsDone}/${maxAttempts} time(s) (claims=${claimCount}) for villager (id=${villager.id}) without finding '${wantEnchant || wantTarget}'. Last offers: [${lastOffersBrief.join("; ")}].`,
      data: {
        entity_id: villager.id,
        attempts: attemptsDone,
        claims: claimCount,
        workstation: jobBlockName,
        last_offers: lastOffersBrief,
      },
    };
  }

  let locked = false;
  if (options.lockTrade === true) {
    const lockRes = await executeVillagerTrade(bot, {
      entityId: villager.id,
      tradeIndex: matchedOffer.index,
      count: 1,
      store,
      worldRecord,
      isCancelled,
      onSubmitted: options.onSubmitted,
      markProgress: options.markProgress,
    });
    locked = lockRes.ok;
  }

  return {
    ok: true,
    summary: `Found matching offer after ${attemptsDone} roll(s): ${formatOfferBrief(matchedOffer)}${locked ? " (locked via 1 trade)" : ""}.`,
    data: {
      entity_id: villager.id,
      attempts: attemptsDone,
      offer: matchedOffer,
      locked,
    },
  };
}
