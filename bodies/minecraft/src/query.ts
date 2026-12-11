/**
 * Lossless System-2 read-only discovery tool (`query`) for `@omachine/body-minecraft`.
 *
 * Gives the Brain unbounded access to every recipe (803+ vanilla + live server/datapack/mod),
 * nearby block coordinates and properties, entities (including plugin custom names and floating
 * text displays), containers, full inventory with 1.21.4 item components, live HUD
 * (`action_bar`, `boss_bars`, `scoreboard`), currently open server/plugin GUI window slots,
 * and full Brigadier server commands — without inflating System-1 Jev's per-tick option list.
 */

import type { Bot } from "mineflayer";

import {
  captureHudSnapshot,
  classifyInteractableBlock,
  cleanComponentText,
  type DynamicRecipeRegistry,
  extractEntityDisplayName,
  extractItemRichInfo,
  getMcData,
  isContainerBlock,
  isFurnaceBlock,
  isHostileMob,
  isVehicleOrMount,
  searchAllRecipes,
} from "./catalog.js";
import { syncInventoryWithServer } from "./inventory_sync.js";
import type { WorldMemory } from "./memory.js";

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
  memory: WorldMemory;
  serverRecipes: DynamicRecipeRegistry;
  getAvailableCommands: () => { commands: string[]; totalCount: number };
  getLastActionBar: () => { text: string; timestampMs: number } | null;
}

export interface QueryResult {
  summary: string;
  data: Record<string, unknown>;
}

export async function executeWorldQuery(
  params: QueryParams,
  ctx: QueryContext,
): Promise<QueryResult> {
  const { bot } = ctx;
  const queryNorm = params.query?.trim().toLowerCase() ?? "";
  const radius = Math.max(1, Math.min(32, Math.round(params.radius ?? 16)));
  const limit = Math.max(1, Math.min(150, Math.round(params.limit ?? 40)));
  const mcData = getMcData(bot);

  switch (params.kind) {
    case "recipes": {
      await syncInventoryWithServer(bot);
      const { results, totalMatched, truncated } = searchAllRecipes(bot, ctx.serverRecipes, {
        query: params.query,
        craftableOnly: params.craftable_only,
        limit,
      });
      const craftableCount = results.filter((r) => r.craftable_now).length;
      const summary = `Found ${totalMatched} recipe(s)${params.query ? ` matching '${params.query}'` : ""}${params.craftable_only ? " (craftable now)" : ""}: returning ${results.length} (${craftableCount} craftable now${truncated ? ", truncated — refine 'query' or raise 'limit'" : ""}).`;
      return {
        summary,
        data: {
          kind: "recipes",
          query: params.query ?? null,
          craftable_only: Boolean(params.craftable_only),
          server_recipe_count: ctx.serverRecipes.size(),
          total_matched: totalMatched,
          truncated,
          results,
        },
      };
    }

    case "blocks": {
      const origin = bot.entity.position;
      const interactableOnly = Boolean(params.interactable_only);
      const positions = bot.findBlocks({
        matching: (b) => {
          if (!b?.name || b.name === "air" || b.name === "cave_air" || b.name === "void_air") {
            return false;
          }
          if (interactableOnly && classifyInteractableBlock(b.name) === null) {
            return false;
          }
          if (queryNorm && !b.name.toLowerCase().includes(queryNorm)) {
            return false;
          }
          return true;
        },
        maxDistance: radius,
        count: Math.min(256, Math.max(limit * 3, 64)),
      });

      const records: Array<{
        name: string;
        pos: { x: number; y: number; z: number };
        distance_m: number;
        category: string | null;
        properties?: Record<string, unknown>;
      }> = [];
      const typeCounts: Record<string, number> = {};

      for (const p of positions) {
        const b = bot.blockAt(p);
        if (!b) continue;
        typeCounts[b.name] = (typeCounts[b.name] ?? 0) + 1;
        const props = (b as unknown as { getProperties?: () => Record<string, unknown> }).getProperties?.();
        const compactProps: Record<string, unknown> = {};
        if (props) {
          for (const key of ["open", "half", "facing", "age", "lit", "powered", "type", "part", "level", "occupied"]) {
            if (props[key] !== undefined) compactProps[key] = props[key];
          }
        }
        records.push({
          name: b.name,
          pos: { x: p.x, y: p.y, z: p.z },
          distance_m: Number(p.distanceTo(origin).toFixed(1)),
          category: classifyInteractableBlock(b.name),
          ...(Object.keys(compactProps).length > 0 ? { properties: compactProps } : {}),
        });
      }

      records.sort((a, b) => a.distance_m - b.distance_m);
      const truncated = records.length > limit;
      const sliced = records.slice(0, limit);
      const topCounts = Object.entries(typeCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(([k, v]) => `${k}x${v}`)
        .join(", ");

      return {
        summary: `Scanned ${records.length} block(s) within ${radius}m${params.query ? ` matching '${params.query}'` : ""}${interactableOnly ? " (interactable only)" : ""}: ${topCounts || "none"}.`,
        data: {
          kind: "blocks",
          origin: { x: Math.round(origin.x), y: Math.round(origin.y), z: Math.round(origin.z) },
          radius,
          total_matched: records.length,
          truncated,
          counts_by_type: typeCounts,
          blocks: sliced,
        },
      };
    }

    case "entities": {
      const origin = bot.entity.position;
      const entities: Array<{
        id: number;
        name: string;
        type: string;
        display_name?: string;
        category: string;
        pos: { x: number; y: number; z: number };
        distance_m: number;
        dropped_item?: Record<string, unknown>;
      }> = [];

      for (const ent of Object.values(bot.entities)) {
        if (!ent || ent === bot.entity) continue;
        const name = ent.name ?? ent.username ?? "unknown";
        const displayName = extractEntityDisplayName(ent);
        const dist = ent.position.distanceTo(origin);
        if (dist > radius) continue;

        let droppedItem: Record<string, unknown> | undefined;
        if (name === "item") {
          try {
            const rawDrop = (ent as unknown as { getDroppedItem?: () => unknown }).getDroppedItem?.();
            const rich = extractItemRichInfo(rawDrop, mcData, 3);
            if (rich) droppedItem = rich as unknown as Record<string, unknown>;
          } catch {
            // ignore
          }
        }

        if (queryNorm) {
          const hay = `${name} ${ent.username ?? ""} ${displayName ?? ""} ${String(droppedItem?.["name"] ?? "")} ${String(droppedItem?.["custom_name"] ?? "")}`.toLowerCase();
          if (!hay.includes(queryNorm)) continue;
        }

        const category =
          ent.type === "player"
            ? "player"
            : name === "item"
              ? "dropped_item"
              : name === "armor_stand" || name === "text_display"
                ? "label_or_display"
                : isHostileMob(bot, name)
                  ? "hostile"
                  : isVehicleOrMount(bot, name)
                    ? "vehicle_or_mount"
                    : ent.type ?? "entity";

        entities.push({
          id: ent.id,
          name: ent.type === "player" && ent.username ? ent.username : name,
          type: String(ent.type ?? "unknown"),
          ...(displayName ? { display_name: displayName } : {}),
          category,
          pos: {
            x: Number(ent.position.x.toFixed(1)),
            y: Number(ent.position.y.toFixed(1)),
            z: Number(ent.position.z.toFixed(1)),
          },
          distance_m: Number(dist.toFixed(1)),
          ...(droppedItem ? { dropped_item: droppedItem } : {}),
        });
      }

      entities.sort((a, b) => a.distance_m - b.distance_m);
      const truncated = entities.length > limit;
      return {
        summary: `Found ${entities.length} entity/entities within ${radius}m${params.query ? ` matching '${params.query}'` : ""}.`,
        data: {
          kind: "entities",
          radius,
          total_matched: entities.length,
          truncated,
          entities: entities.slice(0, limit),
        },
      };
    }

    case "containers": {
      const origin = bot.entity.position;
      const positions = bot.findBlocks({
        matching: (b) =>
          Boolean(b?.name) &&
          (isContainerBlock(b.name) ||
            isFurnaceBlock(b.name) ||
            b.name === "hopper" ||
            b.name === "dispenser" ||
            b.name === "dropper" ||
            b.name === "brewing_stand"),
        maxDistance: radius,
        count: 64,
      });

      const containers = positions
        .map((p) => {
          const b = bot.blockAt(p);
          const name = b?.name ?? "container";
          const known = ctx.memory.getChestAt(p);
          return {
            name,
            pos: { x: p.x, y: p.y, z: p.z },
            distance_m: Number(p.distanceTo(origin).toFixed(1)),
            inspected: Boolean(known),
            known_items: known ? known.items : null,
          };
        })
        .filter((c) => {
          if (!queryNorm) return true;
          const itemsStr = c.known_items ? Object.keys(c.known_items).join(" ") : "";
          return `${c.name} ${itemsStr}`.toLowerCase().includes(queryNorm);
        })
        .sort((a, b) => a.distance_m - b.distance_m);

      return {
        summary: `Found ${containers.length} container(s) within ${radius}m (${containers.filter((c) => c.inspected).length} already inspected; use act(action="chest", mode="inspect", pos=...) to open uninspected containers).`,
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
        .map((it) => {
          totals[it.name] = (totals[it.name] ?? 0) + it.count;
          return extractItemRichInfo(it, mcData, 10);
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
        .filter((it) => {
          if (!queryNorm) return true;
          const hay = `${it.name} ${it.custom_name ?? ""} ${(it.lore ?? []).join(" ")} ${(it.enchants ?? []).map((e) => e.name).join(" ")}`.toLowerCase();
          return hay.includes(queryNorm);
        });

      const armor = bot.inventory.slots
        .slice(5, 9)
        .map((s) => extractItemRichInfo(s, mcData, 6))
        .filter((x): x is NonNullable<typeof x> => Boolean(x));
      const offhand = extractItemRichInfo(bot.inventory.slots[45], mcData, 6);
      const held = extractItemRichInfo(bot.heldItem, mcData, 6);
      const freeSlots = Math.max(0, 36 - bot.inventory.items().length);

      return {
        summary: `Inventory (${bot.inventory.items().length}/36 slots used, ${freeSlots} free): ${Object.entries(totals).map(([k, v]) => `${k}=${v}`).join(", ") || "empty"}.`,
        data: {
          kind: "inventory",
          used_slots: bot.inventory.items().length,
          free_slots: freeSlots,
          held_item: held,
          offhand_item: offhand,
          armor,
          totals,
          items: detailedItems,
        },
      };
    }

    case "commands": {
      const { commands, totalCount } = ctx.getAvailableCommands();
      const filtered = queryNorm
        ? commands.filter((c) => c.toLowerCase().includes(queryNorm))
        : commands;
      const truncated = filtered.length > limit;
      return {
        summary: `Server permits ${totalCount} command(s)${params.query ? `; ${filtered.length} match '${params.query}'` : ""}. Execute via chat("/<command> ...").`,
        data: {
          kind: "commands",
          total_permitted: totalCount,
          total_matched: filtered.length,
          truncated,
          commands: filtered.slice(0, limit),
        },
      };
    }

    case "hud": {
      const hud = captureHudSnapshot(bot, ctx.getLastActionBar(), Date.now());
      return {
        summary: `HUD snapshot: action_bar=${hud.action_bar ?? "none"} | boss_bars=${hud.boss_bars.length} | scoreboard=${hud.scoreboard ? `${hud.scoreboard.title} (${hud.scoreboard.lines.length} lines)` : "none"}.`,
        data: {
          kind: "hud",
          ...hud,
        },
      };
    }

    case "window": {
      const win = bot.currentWindow;
      if (!win) {
        return {
          summary: "No server GUI / container window is currently open.",
          data: { kind: "window", open: false },
        };
      }
      const title = cleanComponentText((win as unknown as { title?: unknown }).title) || String(win.type ?? "window");
      const containerEnd = win.inventoryStart ?? win.slots.length;
      const slots: Array<{ slot: number; item: ReturnType<typeof extractItemRichInfo> }> = [];
      for (let i = 0; i < containerEnd; i++) {
        const rich = extractItemRichInfo(win.slots[i], mcData, 8);
        if (!rich) continue;
        if (queryNorm) {
          const hay = `${rich.name} ${rich.custom_name ?? ""} ${(rich.lore ?? []).join(" ")}`.toLowerCase();
          if (!hay.includes(queryNorm)) continue;
        }
        slots.push({ slot: i, item: rich });
      }
      return {
        summary: `Open window '${title}' (type=${String(win.type)}, ${slots.length} non-empty slot(s)). Use act(action="window", mode="click", slot=<n>) or mode="close".`,
        data: {
          kind: "window",
          open: true,
          window_id: win.id,
          type: String(win.type),
          title,
          total_slots: containerEnd,
          slots: slots.slice(0, limit),
        },
      };
    }
  }
}
