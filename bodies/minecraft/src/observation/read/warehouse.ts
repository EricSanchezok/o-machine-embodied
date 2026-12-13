/**
 * Observation Read (`observation/read/warehouse.ts`) — Physical self-describing warehouse scanner,
 * double-chest canonical pair resolver, chest-lid occlusion pre-checker, and Decision 1A
 * sign/item-frame/content-majority category resolver.
 *
 * Solves Mineflayer Bug #6 (split double-chest keys + 10s `openContainer` hang on blocked lids)
 * and turns any physical chest layout (labeled with signs/item frames OR unlabeled player chests)
 * into a unified categorized warehouse ledger.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  getDoubleChestPartnerOffset,
  isChestLidOccludingBlock,
  isContainerBlock,
  isSignBlock,
} from "../../knowledge/blocks.js";
import {
  classifyItemCategory,
  inferCategoryFromItems,
  parseSignWarehouseCategory,
  type WarehouseCategoryId,
} from "../../knowledge/categories.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { formatBlockKey } from "../../shared/coords.js";
import { readBlockSignText } from "../decode/signs.js";
import type { ObservationStore } from "../record/store.js";

export interface DoubleChestPair {
  canonicalPos: Vec3;
  otherHalfPos?: Vec3;
  isDouble: boolean;
}

export interface AttachedContainerLabels {
  signLines: string[];
  framedItems: string[];
  label: string;
  explicitCategory: WarehouseCategoryId | null;
  explicitItems: string[];
}

export interface WarehouseContainerEntry {
  key: string;
  pos: Vec3;
  otherHalfPos?: Vec3;
  blockName: string;
  isDouble: boolean;
  lidBlocked: boolean;
  distance_m: number;
  signLines: string[];
  framedItems: string[];
  label: string;
  explicitCategory: WarehouseCategoryId | null;
  explicitItems: string[];
  inferredCategory: WarehouseCategoryId | null;
  effectiveCategory: WarehouseCategoryId | null;
  inspected: boolean;
  knownItems: Record<string, number>;
  totalItems: number;
  occupiedStacksEst: number;
  capacitySlots: number;
}

function compareVec3Lex(a: Vec3, b: Vec3): number {
  return a.x - b.x || a.y - b.y || a.z - b.z;
}

/**
 * Resolves a chest block at `pos` to its canonical double-chest coordinates (always picking the
 * lexicographically smaller half as `canonicalPos`). Single chests and non-chest containers
 * return `{ canonicalPos: pos.floored(), isDouble: false }`.
 */
export function resolveDoubleChestPair(bot: Bot, pos: Vec3): DoubleChestPair {
  const floored = pos.floored();
  const block = bot.blockAt(floored);
  if (!block || (block.name !== "chest" && block.name !== "trapped_chest")) {
    return { canonicalPos: floored, isDouble: false };
  }
  const props = block.getProperties?.();
  const chestType = typeof props?.type === "string" ? props.type : undefined;
  const facing = typeof props?.facing === "string" ? props.facing : undefined;
  const partnerOffset = getDoubleChestPartnerOffset(facing, chestType);
  if (!partnerOffset) {
    return { canonicalPos: floored, isDouble: false };
  }
  const partnerPos = floored.offset(partnerOffset.dx, 0, partnerOffset.dz);
  const partner = bot.blockAt(partnerPos);
  if (!partner || partner.name !== block.name) {
    return { canonicalPos: floored, isDouble: false };
  }
  if (compareVec3Lex(floored, partnerPos) <= 0) {
    return { canonicalPos: floored, otherHalfPos: partnerPos, isDouble: true };
  }
  return { canonicalPos: partnerPos, otherHalfPos: floored, isDouble: true };
}

/**
 * Pre-checks whether a chest (or either half of a double chest) has an opaque lid-occluding block
 * directly above it so container actions fail fast instead of hanging `openContainer` until timeout.
 */
export function isChestLidBlocked(bot: Bot, canonicalPos: Vec3, otherHalfPos?: Vec3): boolean {
  const baseBlock = bot.blockAt(canonicalPos);
  if (
    !baseBlock ||
    (baseBlock.name !== "chest" &&
      baseBlock.name !== "trapped_chest" &&
      baseBlock.name !== "ender_chest")
  ) {
    return false;
  }
  const halves = otherHalfPos ? [canonicalPos, otherHalfPos] : [canonicalPos];
  for (const half of halves) {
    const above = bot.blockAt(half.offset(0, 1, 0));
    if (!above) continue;
    const transparent = (above as { transparent?: boolean }).transparent;
    if (isChestLidOccludingBlock(above.name, above.boundingBox, transparent)) {
      return true;
    }
  }
  return false;
}

const CARDINAL_SIGN_BACKING: Readonly<Record<string, readonly [number, number]>> = {
  north: [0, 1],
  south: [0, -1],
  east: [-1, 0],
  west: [1, 0],
};

function extractItemFrameItemName(bot: Bot, entity: Record<string, unknown>): string | null {
  const meta = entity.metadata as unknown[] | undefined;
  if (!Array.isArray(meta)) return null;
  const registry = getMinecraftRegistry(bot);
  // Java 1.21.4 item_frame / glow_item_frame stores the displayed slot at metadata index 8.
  const candidates = [meta[8], ...meta];
  for (const slot of candidates) {
    if (!slot || typeof slot !== "object") continue;
    const rec = slot as Record<string, unknown>;
    if (typeof rec.name === "string" && rec.name && rec.name !== "air") {
      return rec.name.replace(/^minecraft:/, "");
    }
    const itemId = typeof rec.itemId === "number" ? rec.itemId : undefined;
    const itemCount = typeof rec.itemCount === "number" ? rec.itemCount : 1;
    if (itemId !== undefined && itemCount > 0) {
      const def = (registry.items as Record<number, { name?: string }>)[itemId];
      if (def?.name && def.name !== "air") return def.name;
    }
  }
  return null;
}

/**
 * Discovers physical signs (directly mounted on the container's front/sides or standing/mounted
 * directly above it) and adjacent item frames attached to a single or double container.
 * Verifies wall-sign attachment backing so neighboring warehouse bays never bleed labels.
 */
export function findAttachedContainerLabels(
  bot: Bot,
  canonicalPos: Vec3,
  otherHalfPos?: Vec3,
): AttachedContainerLabels {
  const halves = otherHalfPos ? [canonicalPos.floored(), otherHalfPos.floored()] : [canonicalPos.floored()];
  const halfKeys = new Set(halves.map((h) => formatBlockKey(h)));

  const directFrontSigns: string[][] = [];
  const aboveSigns: string[][] = [];
  const seenSignKeys = new Set<string>();

  const inspectSignAt = (pos: Vec3, priority: "direct" | "above", expectedBackingRequired: boolean) => {
    const k = formatBlockKey(pos);
    if (seenSignKeys.has(k)) return;
    const blk = bot.blockAt(pos);
    if (!blk || !isSignBlock(blk.name)) return;
    if (expectedBackingRequired && blk.name.includes("_wall_")) {
      const props = blk.getProperties?.();
      const facing = typeof props?.facing === "string" ? props.facing : undefined;
      const backDelta = facing ? CARDINAL_SIGN_BACKING[facing] : undefined;
      if (backDelta) {
        const backingKey = formatBlockKey(pos.offset(backDelta[0], 0, backDelta[1]));
        if (!halfKeys.has(backingKey)) return;
      }
    }
    const decoded = readBlockSignText(blk);
    if (!decoded.hasText) return;
    seenSignKeys.add(k);
    const lines = decoded.front.length > 0 ? decoded.front : decoded.back;
    if (priority === "direct") directFrontSigns.push(lines);
    else aboveSigns.push(lines);
  };

  for (const half of halves) {
    // 1. Wall signs mounted directly onto this chest's front/sides.
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      inspectSignAt(half.offset(dx, 0, dz), "direct", true);
    }
    // 2. Standing sign on top of chest, or wall sign mounted on the back wall directly above it.
    inspectSignAt(half.offset(0, 1, 0), "above", false);
  }

  const chosenSigns = directFrontSigns.length > 0 ? directFrontSigns : aboveSigns;
  const signLines = chosenSigns.flat();

  // 3. Item frames / glow item frames mounted on either half (or at y+1 above it).
  const framedItems: string[] = [];
  const seenFramed = new Set<string>();
  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity?.position) continue;
    if (entity.name !== "item_frame" && entity.name !== "glow_item_frame") continue;
    const closeToHalf = halves.some((h) => {
      const center = h.offset(0.5, 0.5, 0.5);
      const dy = entity.position.y - center.y;
      return dy >= -0.6 && dy <= 1.35 && entity.position.distanceTo(center) <= 1.45;
    });
    if (!closeToHalf) continue;
    const itemName = extractItemFrameItemName(bot, entity as unknown as Record<string, unknown>);
    if (itemName && !seenFramed.has(itemName)) {
      seenFramed.add(itemName);
      framedItems.push(itemName);
    }
  }

  const registry = getMinecraftRegistry(bot);
  const knownItems = new Set<string>(Object.keys(registry.itemsByName ?? {}));
  const parsed = parseSignWarehouseCategory(signLines, knownItems);

  const explicitItems = [...new Set([...parsed.explicitItems, ...framedItems])];
  let explicitCategory = parsed.category;
  if (!explicitCategory && framedItems.length > 0) {
    explicitCategory = classifyItemCategory(framedItems[0]!);
  }

  const label =
    parsed.label ||
    (framedItems.length > 0 ? `[FRAME: ${framedItems.join(", ")}]` : "");

  return {
    signLines,
    framedItems,
    label,
    explicitCategory,
    explicitItems,
  };
}

const WAREHOUSE_CONTAINER_NAMES = new Set([
  "chest",
  "trapped_chest",
  "barrel",
  "shulker_box",
]);

function isWarehouseStorageBlock(name: string): boolean {
  return WAREHOUSE_CONTAINER_NAMES.has(name) || name.endsWith("_shulker_box");
}

/**
 * Scans all physical warehouse storage containers within `radius` (default 32m), merges double
 * chests into canonical pairs, attaches physical sign & item-frame labels, computes lid-blocked
 * status, and applies Decision 1A content-majority category inference for unlabeled chests.
 */
export function scanWarehouseContainers(
  bot: Bot,
  store: ObservationStore,
  options: { center?: Vec3; radius?: number } = {},
): WarehouseContainerEntry[] {
  if (!bot.entity) return [];
  const center = (options.center ?? bot.entity.position).floored();
  const radius = Math.max(4, Math.min(64, Math.round(options.radius ?? 32)));
  const registry = getMinecraftRegistry(bot);

  const storageIds: number[] = [];
  for (const [name, def] of Object.entries(registry.blocksByName ?? {})) {
    if (isWarehouseStorageBlock(name) && typeof (def as { id?: number })?.id === "number") {
      storageIds.push((def as { id: number }).id);
    }
  }
  if (storageIds.length === 0) return [];

  const found = bot.findBlocks({
    point: center,
    matching: storageIds,
    maxDistance: radius,
    count: 256,
  });

  const seenCanonical = new Set<string>();
  const entries: WarehouseContainerEntry[] = [];

  for (const rawPos of found) {
    const blk = bot.blockAt(rawPos);
    if (!blk || !isContainerBlock(blk.name) || !isWarehouseStorageBlock(blk.name)) continue;

    const pair = resolveDoubleChestPair(bot, rawPos);
    const key = formatBlockKey(pair.canonicalPos);
    if (seenCanonical.has(key)) continue;
    seenCanonical.add(key);

    const lidBlocked = isChestLidBlocked(bot, pair.canonicalPos, pair.otherHalfPos);
    const labels = findAttachedContainerLabels(bot, pair.canonicalPos, pair.otherHalfPos);
    const rec =
      store.worldRecord.getContainerAt(pair.canonicalPos) ??
      (pair.otherHalfPos ? store.worldRecord.getContainerAt(pair.otherHalfPos) : undefined);

    const knownItems = rec ? { ...rec.items } : {};
    const totalItems = Object.values(knownItems).reduce((sum, n) => sum + Math.max(0, n), 0);
    const occupiedStacksEst = Object.values(knownItems).reduce(
      (sum, n) => sum + (n > 0 ? Math.ceil(n / 64) : 0),
      0,
    );
    const inferredCategory =
      !labels.explicitCategory && rec ? inferCategoryFromItems(knownItems) : null;
    const effectiveCategory = labels.explicitCategory ?? inferredCategory;

    // Keep WorldRecord metadata synced with observed physical labels & canonical pair.
    if (rec && (labels.signLines.length > 0 || labels.label || effectiveCategory || pair.otherHalfPos)) {
      store.worldRecord.recordContainerContents(pair.canonicalPos, rec.items, {
        otherHalfPos: pair.otherHalfPos,
        signLines: labels.signLines.length > 0 ? labels.signLines : rec.signLines,
        label: labels.label || rec.label,
        category: effectiveCategory ?? rec.category,
      });
    }

    entries.push({
      key,
      pos: pair.canonicalPos,
      otherHalfPos: pair.otherHalfPos,
      blockName: blk.name,
      isDouble: pair.isDouble,
      lidBlocked,
      distance_m: Number(pair.canonicalPos.distanceTo(bot.entity.position).toFixed(1)),
      signLines: labels.signLines,
      framedItems: labels.framedItems,
      label: labels.label,
      explicitCategory: labels.explicitCategory,
      explicitItems: labels.explicitItems,
      inferredCategory,
      effectiveCategory,
      inspected: Boolean(rec),
      knownItems,
      totalItems,
      occupiedStacksEst,
      capacitySlots: pair.isDouble ? 54 : 27,
    });
  }

  entries.sort((a, b) => a.distance_m - b.distance_m);
  return entries;
}
