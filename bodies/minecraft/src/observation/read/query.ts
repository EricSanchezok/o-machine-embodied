/**
 * Observation Read (`observation/read/query.ts`) — Lossless on-demand world discovery interface
 * consumed by System-2 Brain's `query` tool.
 *
 * Responsibility: Answer structured read-only queries (`recipes`, `blocks`, `entities`,
 * `containers`, `inventory`, `commands`, `hud`, `window`) directly from Mineflayer live state,
 * `ObservationStore`, and `knowledge/recipes.ts` (triggering active inventory resync on
 * `inventory`/`recipes` queries).
 * Non-responsibility: Does NOT mutate Minecraft world state, emit protocol tool results, or
 * append action guidance (see Spec 0001).
 */

import type { Bot } from "mineflayer";

import { searchAllRecipes } from "../../knowledge/recipes.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { extractItemRichInfo } from "../decode/items.js";
import { syncInventoryWithServer } from "../ingest/inventory_resync.js";
import type { ObservationStore } from "../record/store.js";
import {
  captureHudSnapshot,
  scanBlocksInRadius,
  scanEntitiesInRadius,
  scanNearbyContainers,
  summarizeOpenWindow,
} from "./scans.js";

export type QueryKind =
  | "recipes"
  | "blocks"
  | "entities"
  | "containers"
  | "inventory"
  | "commands"
  | "hud"
  | "window";

export interface QueryParams {
  kind: QueryKind;
  query?: string;
  radius?: number;
  craftable_only?: boolean;
  interactable_only?: boolean;
  limit?: number;
}

export interface QueryContext {
  bot: Bot;
  store: ObservationStore;
}

export interface QueryResult {
  summary: string;
  data: Record<string, unknown>;
}

export async function executeWorldQuery(
  params: QueryParams,
  context: QueryContext,
): Promise<QueryResult> {
  const { bot, store } = context;
  const normalizedQuery = params.query?.trim().toLowerCase() ?? "";
  const radius = Math.max(1, Math.min(32, Math.round(params.radius ?? 16)));
  const limit = Math.max(1, Math.min(150, Math.round(params.limit ?? 40)));
  const registry = getMinecraftRegistry(bot);

  switch (params.kind) {
    case "recipes": {
      await syncInventoryWithServer(bot);
      const { results, totalMatched, truncated } = searchAllRecipes(
        bot,
        store.serverRecipes.list(),
        {
          query: params.query,
          craftableOnly: params.craftable_only,
          limit,
        },
      );
      const craftableCount = results.filter((entry) => entry.craftable_now).length;
      return {
        summary: `Found ${totalMatched} recipe(s)${params.query ? ` matching '${params.query}'` : ""}${params.craftable_only ? " (craftable now)" : ""}: returning ${results.length} (${craftableCount} craftable now${truncated ? ", truncated — refine 'query' or raise 'limit'" : ""}).`,
        data: {
          kind: "recipes",
          query: params.query ?? null,
          craftable_only: Boolean(params.craftable_only),
          server_recipe_count: store.serverRecipes.size(),
          total_matched: totalMatched,
          truncated,
          results,
        },
      };
    }

    case "blocks": {
      const origin = bot.entity.position;
      const interactableOnly = Boolean(params.interactable_only);
      const { blocks, countsByType } = scanBlocksInRadius(bot, {
        radius,
        query: params.query,
        interactableOnly,
        maxScan: Math.min(256, Math.max(limit * 3, 64)),
      });
      const topCounts = Object.entries(countsByType)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(([blockName, count]) => `${blockName}x${count}`)
        .join(", ");

      return {
        summary: `Scanned ${blocks.length} block(s) within ${radius}m${params.query ? ` matching '${params.query}'` : ""}${interactableOnly ? " (interactable only)" : ""}: ${topCounts || "none"}.`,
        data: {
          kind: "blocks",
          origin: { x: Math.round(origin.x), y: Math.round(origin.y), z: Math.round(origin.z) },
          radius,
          total_matched: blocks.length,
          truncated: blocks.length > limit,
          counts_by_type: countsByType,
          blocks: blocks.slice(0, limit),
        },
      };
    }

    case "entities": {
      const entities = scanEntitiesInRadius(bot, { radius, query: params.query });
      return {
        summary: `Found ${entities.length} entity/entities within ${radius}m${params.query ? ` matching '${params.query}'` : ""}.`,
        data: {
          kind: "entities",
          radius,
          total_matched: entities.length,
          truncated: entities.length > limit,
          entities: entities.slice(0, limit),
        },
      };
    }

    case "containers": {
      const containers = scanNearbyContainers(bot, store.worldRecord, {
        radius,
        query: params.query,
      });
      const inspectedCount = containers.filter((container) => container.inspected).length;
      return {
        summary: `Found ${containers.length} container(s) within ${radius}m (${inspectedCount} already inspected).`,
        data: {
          kind: "containers",
          radius,
          total_matched: containers.length,
          truncated: containers.length > limit,
          containers: containers.slice(0, limit),
        },
      };
    }

    case "inventory": {
      await syncInventoryWithServer(bot);
      const totals: Record<string, number> = {};
      const detailedItems = bot.inventory
        .items()
        .map((item) => {
          totals[item.name] = (totals[item.name] ?? 0) + item.count;
          return extractItemRichInfo(item, registry, 10);
        })
        .filter((rich): rich is NonNullable<typeof rich> => Boolean(rich))
        .filter((item) => {
          if (!normalizedQuery) return true;
          const searchable =
            `${item.name} ${item.custom_name ?? ""} ${(item.lore ?? []).join(" ")} ${(item.enchants ?? []).map((enchant) => enchant.name).join(" ")}`.toLowerCase();
          return searchable.includes(normalizedQuery);
        });

      const armor = bot.inventory.slots
        .slice(5, 9)
        .map((slot) => extractItemRichInfo(slot, registry, 6))
        .filter((rich): rich is NonNullable<typeof rich> => Boolean(rich));
      const offhandItem = extractItemRichInfo(bot.inventory.slots[45], registry, 6);
      const heldItem = extractItemRichInfo(bot.heldItem, registry, 6);
      const usedSlots = bot.inventory.items().length;
      const freeSlots = Math.max(0, 36 - usedSlots);

      return {
        summary: `Inventory (${usedSlots}/36 slots used, ${freeSlots} free): ${Object.entries(totals)
          .map(([itemName, count]) => `${itemName}=${count}`)
          .join(", ") || "empty"}.`,
        data: {
          kind: "inventory",
          used_slots: usedSlots,
          free_slots: freeSlots,
          held_item: heldItem,
          offhand_item: offhandItem,
          armor,
          totals,
          items: detailedItems,
        },
      };
    }

    case "commands": {
      const { commands, totalCount } = store.getAvailableCommands();
      const filteredCommands = normalizedQuery
        ? commands.filter((signature) => signature.toLowerCase().includes(normalizedQuery))
        : commands;
      return {
        summary: `Server permits ${totalCount} command(s)${params.query ? `; ${filteredCommands.length} match '${params.query}'` : ""}. Execute via chat("/<command> ...").`,
        data: {
          kind: "commands",
          total_permitted: totalCount,
          total_matched: filteredCommands.length,
          truncated: filteredCommands.length > limit,
          commands: filteredCommands.slice(0, limit),
        },
      };
    }

    case "hud": {
      const hud = captureHudSnapshot(bot, store.getLastActionBar(), Date.now());
      return {
        summary: `HUD snapshot: action_bar=${hud.action_bar ?? "none"} | boss_bars=${hud.boss_bars.length} | scoreboard=${hud.scoreboard ? `${hud.scoreboard.title} (${hud.scoreboard.lines.length} lines)` : "none"}.`,
        data: {
          kind: "hud",
          ...hud,
        },
      };
    }

    case "window": {
      const windowSummary = summarizeOpenWindow(bot, {
        query: params.query,
        maxLoreLines: 8,
        limit,
      });
      if (!windowSummary) {
        return {
          summary: "No server GUI / container window is currently open.",
          data: { kind: "window", open: false },
        };
      }
      return {
        summary: `Open window '${windowSummary.title}' (type=${windowSummary.type}, ${windowSummary.slots.length} non-empty slot(s)).`,
        data: {
          kind: "window",
          open: true,
          ...windowSummary,
        },
      };
    }
  }
}
