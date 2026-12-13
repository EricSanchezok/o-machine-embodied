/** Read one version of the world. Only continuations may use a previously captured version. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isAirBlock } from "../../knowledge/blocks.js";
import { searchAllRecipes } from "../../knowledge/recipes.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { publicEvidence } from "../decode/evidence.js";
import type { ObservationStore } from "../record/store.js";
import { readMapSlice } from "../view/slice.js";
import { scanRegion } from "./blocks.js";
import { readChanges } from "./changes.js";
import { readEntities, readPlayers } from "./entities.js";
import { readInventory } from "./inventory.js";
import { parseQuery } from "./query_params.js";
import { captureHudSnapshot, summarizeOpenWindow } from "./scans.js";
import { readSelf } from "./self.js";
import { readCommandNodes, readServer, readWorld } from "./server.js";
export type { QueryKind, QueryParams } from "./query_params.js";

type Fields = Record<string, unknown>;
export interface QueryContext {
  bot: Bot;
  store: ObservationStore;
}
export interface QueryResult {
  summary: string;
  data: Fields;
}

function describeResult(data: Fields): QueryResult {
  const parts = [String(data.kind) + " at revision " + data.revision + "."];
  if (data.gap)
    parts.push("Changes have a gap. Read the current state before following new changes.");
  if (data.ref_status === "unavailable")
    parts.push("This object is no longer tracked here. Search again for its current ref.");
  if (data.total_matched != null)
    parts.push(data.returned + " rows returned, " + data.total_matched + " matching.");
  if (data.lower_bound != null)
    parts.push("At least " + data.lower_bound + " matches. Only part of the area was observed.");
  if (data.layout === "fields") parts.push("Read named fields in order.");
  if (data.next_cursor) parts.push("Continue with the same kind and next_cursor as cursor.");
  return { summary: parts.join(" "), data };
}

export function executeWorldQuery(input: unknown, { bot, store }: QueryContext): QueryResult {
  const params = parseQuery(input);
  const { kind, limit = 40, query, ref, detail } = params;
  if (params.cursor) return describeResult(store.pages.next(kind, params.cursor, limit));

  const now = Date.now();
  const version = {
    revision: store.revision,
    read_at: new Date(now).toISOString(),
    connection: store.connection,
    world: store.world,
    dimension: bot.game?.dimension ?? null,
    registry_version: store.registryVersion,
  };
  const filter = query?.toLowerCase();
  const matches = (value: unknown) =>
    !filter || (JSON.stringify(value) ?? "").toLowerCase().includes(filter);
  function page(
    key: string,
    rows: unknown[],
    headers: Fields = {},
    source = "client",
  ): QueryResult {
    const info: Fields = { ...version, source, total_matched: rows.length, ...headers };
    if (ref && kind !== "changes") info.ref_status = rows.length ? "current" : "unavailable";
    const safeInfo = publicEvidence(info, store.redactor) as Fields;
    // Long item descriptions, sidebar lines and server fields must remain recoverable.
    if (Buffer.byteLength(JSON.stringify(safeInfo)) > 5000) {
      const entries = Object.entries({ ...safeInfo, [key]: rows }).map(([name, value]) => ({
        name,
        value,
      }));
      return describeResult(
        store.pages.start(
          kind,
          "fields",
          publicEvidence(entries, store.redactor) as unknown[],
          { ...version, source, total_matched: entries.length, layout: "fields" },
          limit,
        ),
      );
    }
    const safeRows = ["players", "inventory", "window", "recipes", "server"].includes(kind)
      ? (publicEvidence(rows, store.redactor) as unknown[])
      : rows;
    return describeResult(store.pages.start(kind, key, safeRows, safeInfo, limit));
  }
  function fields(values: Fields, source: string): QueryResult {
    const data = publicEvidence({ ...values, ...version, kind, source }, store.redactor) as Fields;
    if (Buffer.byteLength(JSON.stringify(data)) <= 7000) return describeResult(data);
    return page(
      "fields",
      Object.entries(data).map(([name, value]) => ({ name, value })),
      { layout: "fields" },
      source,
    );
  }

  switch (kind) {
    case "self":
      return fields(readSelf(bot, store), "self");
    case "terrain": {
      const center = (params.center ? new Vec3(...params.center) : bot.entity.position).floored();
      const radius = params.radius ?? 16;
      const height = params.height ?? 8;
      const dimension = bot.game as { minY?: number; height?: number };
      const bottom = dimension.minY ?? -64;
      const minY = Math.max(bottom, center.y - height);
      const maxY = Math.min(bottom + (dimension.height ?? 384) - 1, center.y + height);
      if (maxY < minY) throw new Error("Choose a vertical band inside this dimension.");
      const spans: Array<{
        z: number;
        from_x: number;
        to_x: number;
        top_y: number | null;
        block: string | null;
        status: string;
      }> = [];
      const pos = center.clone();
      for (pos.z = center.z - radius; pos.z <= center.z + radius; pos.z++) {
        for (pos.x = center.x - radius; pos.x <= center.x + radius; pos.x++) {
          let top: number | null = null,
            name: string | null = null,
            status = "empty";
          for (pos.y = maxY; pos.y >= minY; pos.y--) {
            const block = bot.blockAt(pos, false);
            if (!block) {
              status = "unknown";
              break;
            }
            if (isAirBlock(block.name)) continue;
            name = block.name;
            top = pos.y;
            status = top === maxY ? "at_upper_limit" : "observed";
            break;
          }
          const last = spans.at(-1);
          if (
            last &&
            last.z === pos.z &&
            last.top_y === top &&
            last.block === name &&
            last.status === status
          )
            last.to_x = pos.x;
          else
            spans.push({ z: pos.z, from_x: pos.x, to_x: pos.x, top_y: top, block: name, status });
        }
      }
      return page("spans", spans, {
        min_y: minY,
        max_y: maxY,
        bounds: "inclusive",
        meaning:
          "Highest non-air block in this band only. Empty means air throughout the band. Unknown columns were not fully observed.",
      });
    }
    case "world": {
      if (params.shape === "slice") {
        const radius = Math.ceil(params.radius ?? 16);
        if (radius > 255)
          throw new Error(
            "Use a radius up to 255 for a horizontal map. Move center to read another area.",
          );
        const { rows, min } = readMapSlice(
          bot,
          store,
          params.center ? new Vec3(...params.center) : bot.entity.position,
          radius,
        );
        const unknown = rows.reduce(
          (count, row) => count + row.cells.filter((cell) => cell === null).length,
          0,
        );
        return page(
          "rows",
          rows,
          {
            min,
            unavailable_cells: unknown,
            complete: !unknown,
            axis: "Rows increase southward, cells eastward. Null means unknown.",
          },
          "terrain",
        );
      }
      const { columns, ...world } = readWorld(bot, store);
      return page("columns", columns, { ...world, scope: "received chunk columns" }, "terrain");
    }
    case "players": {
      const players = readPlayers(bot, store);
      return page(
        "players",
        players.filter((player) => matches([player.username, player.display_name, player.team])),
        {
          listed: players.filter((player) => player.listed).length,
          other_listed: players.filter((player) => player.listed && !player.self).length,
          other_tracked: players.filter((player) => player.tracked && !player.self).length,
          scope:
            "Profiles announced to this character. A missing position does not prove a player left.",
        },
        "player list and tracked entities",
      );
    }
    case "server":
      return page("sections", readServer(bot, store, query, detail), {}, "server");
    case "changes": {
      const { events, ...status } = readChanges(
        store,
        params.since_revision,
        params,
        bot.entity.position,
      );
      return page(
        "events",
        events,
        {
          ...status,
          scope:
            "Received changes in revision order. Reread affected sections marked requires_detail.",
        },
        "history",
      );
    }
    case "entities": {
      const entities = readEntities(bot, store, params);
      return page(
        "entities",
        entities,
        { scope: "tracked entities", origin: params.center ?? bot.entity.position },
        "tracked entities",
      );
    }
    case "blocks":
    case "containers": {
      const {
        matches: rows,
        counts,
        coverage,
      } = scanRegion(bot, store, params, kind === "containers");
      const { unavailable_sections, ...area } = coverage;
      const exact = coverage.exact_in_requested_area;
      const headers: Fields = {
        origin: params.center ?? bot.entity.position,
        coverage: {
          ...area,
          unavailable_sections: unavailable_sections.slice(0, 64),
          unavailable_section_count: unavailable_sections.length,
          omitted_sections: Math.max(0, unavailable_sections.length - 64),
        },
        counts_by_type: counts,
        total_matched: exact,
        lower_bound: exact === null ? rows.length : undefined,
      };
      if (kind === "containers") headers.inspected = rows.filter((row) => row.inspected).length;
      return page(kind, rows, headers, "terrain");
    }
    case "recipes": {
      const serverRegistries = store.getServerItemRegistries();
      const tableId = getMinecraftRegistry(bot)?.blocksByName?.["crafting_table"]?.id;
      const hasNearbyCraftingTable = Boolean(
        tableId !== undefined &&
          bot.findBlock({
            matching: tableId,
            maxDistance: 8,
          }),
      );
      const { results } = searchAllRecipes(bot, store.serverRecipes.list(), {
        query,
        detail,
        craftableOnly: params.craftable_only,
        limit: Infinity,
        inventoryCounts: readInventory(bot, store.inventory, serverRegistries).totals,
        hasNearbyCraftingTable,
        serverRecipesVersion: store.serverRecipes.version,
        itemTags: store.getItemTags(getMinecraftRegistry(bot)),
      });
      return page(
        "results",
        results,
        {
          server_recipe_count: store.serverRecipes.size(),
          craftable_only: Boolean(params.craftable_only),
          scope:
            "Estimated from observed items and known crafting stations. The server may apply additional rules.",
        },
        "recipe book and game catalog",
      );
    }
    case "inventory": {
      const { carried, totals, held, armor, offhand, slots } = readInventory(
        bot,
        store.inventory,
        store.getServerItemRegistries(),
      );
      const cursor = store.inventory.cursor;
      const facts = {
        totals,
        held_item: held,
        armor,
        offhand_item: offhand,
        used_slots: carried.length,
        free_slots: 36 - carried.length,
        cursor_known: cursor !== undefined,
        cursor_item: cursor ?? null,
      };
      if (detail) {
        const entries = slots.map((item, slot) => ({
          slot,
          item,
          confirmed: store.inventory.player.has(slot),
        }));
        return page(
          "slots",
          entries.filter((row) => matches(row.item)),
          facts,
          "inventory",
        );
      }
      return page("items", carried.filter(matches), facts, "inventory");
    }
    case "commands": {
      const { commands, totalCount } = store.getAvailableCommands();
      const last = store.channels.get("declare_commands");
      const overview = {
        advertised_roots: totalCount,
        advertised_at: last ? new Date(last.observedAtMs).toISOString() : null,
        tree_revision: last?.revision ?? null,
        scope: "Syntax last announced to you. Availability can change.",
      };
      if (detail) return page("nodes", readCommandNodes(store, query), overview, "command tree");
      return page(
        "commands",
        commands.filter((signature) => !filter || signature.toLowerCase().includes(filter)),
        overview,
        "command tree",
      );
    }
    case "hud": {
      const hud = captureHudSnapshot(bot, store, now);
      const timing = store.server.get("set_title_time") as
        | { fadeIn: number; stay: number; fadeOut: number }
        | undefined;
      const received = store.channels.get("set_title_text")?.observedAtMs;
      const duration =
        timing && [timing.fadeIn, timing.stay, timing.fadeOut].every((ticks) => ticks >= 0)
          ? (timing.fadeIn + timing.stay + timing.fadeOut) * 50
          : null;
      const expired = duration !== null && received !== undefined && now - received >= duration;
      const title = expired ? null : (store.server.get("set_title_text") ?? null);
      const subtitle = expired ? null : (store.server.get("set_title_subtitle") ?? null);
      const titleStatus = title
        ? {
            title_received_at: received === undefined ? null : new Date(received).toISOString(),
            title_duration_ms: duration,
          }
        : {};
      const extra = detail
        ? {
            timing: store.server.get("set_title_time"),
            player_list: store.server.get("playerlist_header"),
            objectives: [...store.objectives].map(([name, obj]) => ({
              name,
              title: obj.title,
              scores: [...obj.scores],
            })),
          }
        : {};
      return fields({ ...hud, title, subtitle, ...titleStatus, ...extra }, "display");
    }
    case "window": {
      const menu = summarizeOpenWindow(bot, {
        query,
        store,
        maxLoreLines: Infinity,
        limit: Infinity,
      });
      if (!menu) return fields({ open: false }, "window");
      const { slots, ...summary } = menu;
      const active = store.inventory.window;
      const extra =
        active?.id === menu.window_id
          ? {
              instance: active.instance,
              complete: active.full,
              state_id: active.stateId,
              ...(detail ? { properties: active.properties, trades: active.trades } : {}),
            }
          : { complete: false };
      const cursor = store.inventory.cursor;
      return page(
        "slots",
        slots,
        {
          ...summary,
          ...extra,
          open: true,
          cursor_known: cursor !== undefined,
          cursor_item: cursor ?? null,
        },
        "window",
      );
    }
  }
}
