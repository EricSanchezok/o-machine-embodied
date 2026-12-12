/**
 * Observation Read (`observation/read/scans.ts`) — On-demand radius scanners and HUD/GUI readers
 * shared by `observation/read/query.ts`, `observation/read/snapshot.ts`, and `action/skills/*`.
 *
 * Responsibility: Scan blocks, entities, and containers within a radius; read HUD overlays
 * (action bar, boss bars, scoreboard sidebar) and open GUI/container windows.
 * Non-responsibility: Does NOT mutate world state, score S1 salience, or format tool responses.
 */

import type { Bot } from "mineflayer";

import {
  classifyInteractableBlock,
  type InteractableCategory,
  isContainerBlock,
  isFurnaceBlock,
} from "../../knowledge/blocks.js";
import { isHostileMob, isVehicleOrMount } from "../../knowledge/entities.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { extractEntityDisplayName } from "../decode/entities.js";
import { extractItemRichInfo, type ItemRichInfo } from "../decode/items.js";
import { extractComponentPlainText } from "../decode/text.js";
import type { ActionBarRecord } from "../record/store.js";
import type { WorldRecord } from "../record/world_record.js";

export interface HudSnapshot {
  action_bar: string | null;
  action_bar_age_ms: number | null;
  boss_bars: Array<{ title: string; health: number }>;
  scoreboard: { title: string; lines: string[] } | null;
}

export interface OpenWindowSummary {
  window_id: number;
  type: string;
  title: string;
  total_slots: number;
  slots: Array<{ slot: number; item: ItemRichInfo }>;
}

export interface ScannedBlockRecord {
  name: string;
  pos: { x: number; y: number; z: number };
  distance_m: number;
  category: InteractableCategory | null;
  properties?: Record<string, unknown>;
}

export interface ScannedEntityRecord {
  id: number;
  name: string;
  type: string;
  display_name?: string;
  category: string;
  pos: { x: number; y: number; z: number };
  distance_m: number;
  dropped_item?: Record<string, unknown>;
}

export interface ScannedContainerRecord {
  name: string;
  pos: { x: number; y: number; z: number };
  distance_m: number;
  inspected: boolean;
  known_items: Record<string, number> | null;
}

/**
 * Builds a clean, non-spammy live HUD snapshot (ActionBar + BossBars + Scoreboard sidebar)
 * so plugins like AuraSkills, LevelledMobs, Jobs, or custom event timers are visible to
 * both Brain and Cerebellum.
 */
export function captureHudSnapshot(
  bot: Bot | null,
  lastActionBar: ActionBarRecord | null,
  nowMs: number,
): HudSnapshot {
  const activeActionBar =
    lastActionBar && nowMs - lastActionBar.timestampMs <= 15_000
      ? { text: lastActionBar.text, ageMs: Math.max(0, nowMs - lastActionBar.timestampMs) }
      : null;

  const bossBars: Array<{ title: string; health: number }> = [];
  if (bot) {
    const rawBossBars = (
      bot as unknown as { bossBars?: Record<string, { title?: unknown; health?: number }> }
    ).bossBars;
    if (rawBossBars && typeof rawBossBars === "object") {
      for (const bar of Object.values(rawBossBars)) {
        if (!bar) continue;
        const title = extractComponentPlainText(bar.title);
        if (title) {
          bossBars.push({
            title: title.slice(0, 100),
            health: typeof bar.health === "number" ? Number(bar.health.toFixed(2)) : 1,
          });
        }
        if (bossBars.length >= 4) break;
      }
    }
  }

  let scoreboard: { title: string; lines: string[] } | null = null;
  if (bot) {
    const rawScoreboard = (
      bot as unknown as {
        scoreboard?: {
          sidebar?: {
            title?: string;
            items?: Array<{ displayName?: unknown; name?: string; value?: number }>;
          };
        };
      }
    ).scoreboard;
    const sidebar = rawScoreboard?.sidebar;
    if (sidebar) {
      const title = extractComponentPlainText(sidebar.title) || "Sidebar";
      const lines: string[] = [];
      if (Array.isArray(sidebar.items)) {
        const sortedItems = [...sidebar.items].sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
        for (const item of sortedItems.slice(0, 12)) {
          const lineText = extractComponentPlainText(item.displayName ?? item.name);
          if (lineText) lines.push(lineText.slice(0, 100));
        }
      }
      if (lines.length > 0 || title !== "Sidebar") {
        scoreboard = { title: title.slice(0, 80), lines };
      }
    }
  }

  return {
    action_bar: activeActionBar?.text ?? null,
    action_bar_age_ms: activeActionBar?.ageMs ?? null,
    boss_bars: bossBars,
    scoreboard,
  };
}

/**
 * Single-source reader for the currently open Minecraft server/plugin/container GUI window.
 */
export function summarizeOpenWindow(
  bot: Bot,
  options: { query?: string; maxLoreLines?: number; limit?: number } = {},
): OpenWindowSummary | null {
  const openWindow = bot.currentWindow;
  if (!openWindow) return null;
  const registry = getMinecraftRegistry(bot);
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";
  const maxLoreLines = options.maxLoreLines ?? 6;
  const limit = options.limit ?? 54;
  const title =
    extractComponentPlainText((openWindow as unknown as { title?: unknown }).title) ||
    String(openWindow.type ?? "window");
  const containerSlotCount = openWindow.inventoryStart ?? openWindow.slots.length;
  const slots: Array<{ slot: number; item: ItemRichInfo }> = [];

  for (let slotIndex = 0; slotIndex < containerSlotCount; slotIndex++) {
    const richInfo = extractItemRichInfo(openWindow.slots[slotIndex], registry, maxLoreLines);
    if (!richInfo) continue;
    if (normalizedQuery) {
      const searchable =
        `${richInfo.name} ${richInfo.custom_name ?? ""} ${(richInfo.lore ?? []).join(" ")}`.toLowerCase();
      if (!searchable.includes(normalizedQuery)) continue;
    }
    slots.push({ slot: slotIndex, item: richInfo });
  }

  return {
    window_id: openWindow.id,
    type: String(openWindow.type),
    title,
    total_slots: containerSlotCount,
    slots: slots.slice(0, limit),
  };
}

/**
 * Single-source radius block scanner shared by System-2 `query(kind="blocks")` and diagnostics.
 */
export function scanBlocksInRadius(
  bot: Bot,
  options: { radius: number; query?: string; interactableOnly?: boolean; maxScan?: number },
): { blocks: ScannedBlockRecord[]; countsByType: Record<string, number> } {
  if (!bot.entity) return { blocks: [], countsByType: {} };
  const origin = bot.entity.position;
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";
  const interactableOnly = Boolean(options.interactableOnly);
  const maxScan = options.maxScan ?? 128;

  const positions = bot.findBlocks({
    matching: (block) => {
      if (
        !block?.name ||
        block.name === "air" ||
        block.name === "cave_air" ||
        block.name === "void_air"
      ) {
        return false;
      }
      if (interactableOnly && classifyInteractableBlock(block.name) === null) {
        return false;
      }
      if (normalizedQuery && !block.name.toLowerCase().includes(normalizedQuery)) {
        return false;
      }
      return true;
    },
    maxDistance: options.radius,
    count: maxScan,
  });

  const blocks: ScannedBlockRecord[] = [];
  const countsByType: Record<string, number> = {};
  const trackedPropertyKeys = [
    "open",
    "half",
    "facing",
    "age",
    "lit",
    "powered",
    "type",
    "part",
    "level",
    "occupied",
  ];

  for (const position of positions) {
    const block = bot.blockAt(position);
    if (!block) continue;
    countsByType[block.name] = (countsByType[block.name] ?? 0) + 1;
    const rawProperties = (
      block as unknown as { getProperties?: () => Record<string, unknown> }
    ).getProperties?.();
    const compactProperties: Record<string, unknown> = {};
    if (rawProperties) {
      for (const propertyKey of trackedPropertyKeys) {
        if (rawProperties[propertyKey] !== undefined) {
          compactProperties[propertyKey] = rawProperties[propertyKey];
        }
      }
    }
    blocks.push({
      name: block.name,
      pos: { x: position.x, y: position.y, z: position.z },
      distance_m: Number(position.distanceTo(origin).toFixed(1)),
      category: classifyInteractableBlock(block.name),
      ...(Object.keys(compactProperties).length > 0 ? { properties: compactProperties } : {}),
    });
  }

  blocks.sort((a, b) => a.distance_m - b.distance_m);
  return { blocks, countsByType };
}

/**
 * Single-source radius entity scanner (including custom names, dropped items, and plugin holograms).
 */
export function scanEntitiesInRadius(
  bot: Bot,
  options: { radius: number; query?: string },
): ScannedEntityRecord[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const registry = getMinecraftRegistry(bot);
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";
  const entities: ScannedEntityRecord[] = [];

  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity === bot.entity) continue;
    const entityName = entity.name ?? entity.username ?? "unknown";
    const displayName = extractEntityDisplayName(entity);
    const distance = entity.position.distanceTo(origin);
    if (distance > options.radius) continue;

    let droppedItem: Record<string, unknown> | undefined;
    if (entityName === "item") {
      try {
        const rawDrop = (entity as unknown as { getDroppedItem?: () => unknown }).getDroppedItem?.();
        const richInfo = extractItemRichInfo(rawDrop, registry, 3);
        if (richInfo) droppedItem = richInfo as unknown as Record<string, unknown>;
      } catch {
        // Ignore incompatible dropped-item metadata.
      }
    }

    if (normalizedQuery) {
      const searchable = `${entityName} ${entity.username ?? ""} ${displayName ?? ""} ${String(droppedItem?.["name"] ?? "")} ${String(droppedItem?.["custom_name"] ?? "")}`.toLowerCase();
      if (!searchable.includes(normalizedQuery)) continue;
    }

    const category =
      entity.type === "player"
        ? "player"
        : entityName === "item"
          ? "dropped_item"
          : entityName === "armor_stand" || entityName === "text_display"
            ? "label_or_display"
            : isHostileMob(bot, entityName)
              ? "hostile"
              : isVehicleOrMount(bot, entityName)
                ? "vehicle_or_mount"
                : (entity.type ?? "entity");

    entities.push({
      id: entity.id,
      name: entity.type === "player" && entity.username ? entity.username : entityName,
      type: String(entity.type ?? "unknown"),
      ...(displayName ? { display_name: displayName } : {}),
      category,
      pos: {
        x: Number(entity.position.x.toFixed(1)),
        y: Number(entity.position.y.toFixed(1)),
        z: Number(entity.position.z.toFixed(1)),
      },
      distance_m: Number(distance.toFixed(1)),
      ...(droppedItem ? { dropped_item: droppedItem } : {}),
    });
  }

  entities.sort((a, b) => a.distance_m - b.distance_m);
  return entities;
}

/**
 * Single-source container scanner combining live nearby blocks with remembered `WorldRecord` contents.
 */
export function scanNearbyContainers(
  bot: Bot,
  worldRecord: WorldRecord,
  options: { radius: number; query?: string },
): ScannedContainerRecord[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";

  const positions = bot.findBlocks({
    matching: (block) =>
      Boolean(block?.name) &&
      (isContainerBlock(block.name) ||
        isFurnaceBlock(block.name) ||
        block.name === "hopper" ||
        block.name === "dispenser" ||
        block.name === "dropper" ||
        block.name === "brewing_stand"),
    maxDistance: options.radius,
    count: 64,
  });

  return positions
    .map((position) => {
      const block = bot.blockAt(position);
      const blockName = block?.name ?? "container";
      const remembered = worldRecord.getContainerAt(position);
      return {
        name: blockName,
        pos: { x: position.x, y: position.y, z: position.z },
        distance_m: Number(position.distanceTo(origin).toFixed(1)),
        inspected: Boolean(remembered),
        known_items: remembered ? remembered.items : null,
      };
    })
    .filter((container) => {
      if (!normalizedQuery) return true;
      const itemKeys = container.known_items ? Object.keys(container.known_items).join(" ") : "";
      return `${container.name} ${itemKeys}`.toLowerCase().includes(normalizedQuery);
    })
    .sort((a, b) => a.distance_m - b.distance_m);
}
