/** Read one version of the world. Only continuations may use a previously captured version. */
import { type BinaryMediaAttachment, MediaKindByte } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import { searchAllRecipes } from "../../knowledge/recipes.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import type { HandoffEvidence } from "../../shared/actions.js";
import { publicEvidence } from "../decode/evidence.js";
import type { ObservationStore } from "../record/store.js";
import { readMapSlice, renderAsciiSlices, renderTerrainHeightmap } from "../view/slice.js";
import { scanRegion } from "./blocks.js";
import { readCompanionSpacing } from "./companion.js";
import { readChanges } from "./changes.js";
import { readEntities, readPlayers } from "./entities.js";
import { readInventory } from "./inventory.js";
import { parseQuery } from "./query_params.js";
import { scanResourcesForQuery } from "./resources.js";
import { captureHudSnapshot, summarizeOpenWindow } from "./scans.js";
import { readSelf } from "./self.js";
import { readCommandNodes, readServer, readWorld } from "./server.js";
import { pointToVec3 } from "./spatial.js";
import { inspectBookshelfRing, readVillagers } from "./villagers.js";
import { readVolumeSnapshot, TERRAIN_GRID_INLINE_MAX_BYTES } from "./volume.js";
export type { QueryKind, QueryParams } from "./query_params.js";

type Fields = Record<string, unknown>;
export interface QueryContext {
  bot: Bot;
  store: ObservationStore;
  recentHandoffs?: readonly HandoffEvidence[];
}
export interface QueryResult {
  summary: string;
  data: Fields;
  ascii?: string;
  rawJsonOnly?: boolean;
  attachments?: BinaryMediaAttachment[];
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
  if (Array.isArray(data.predicted_slots) && data.predicted_slots.length)
    parts.push("Predicted slots can change. Recheck after closing the window.");
  if (data.next_cursor) parts.push("Continue with the same kind and next_cursor as cursor.");
  return { summary: parts.join(" "), data };
}

export function executeWorldQuery(
  input: unknown,
  { bot, store, recentHandoffs }: QueryContext,
): QueryResult {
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
    if (Buffer.byteLength(JSON.stringify(safeInfo)) > 20_000) {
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
    if (Buffer.byteLength(JSON.stringify(data)) <= 28_000) return describeResult(data);
    return page(
      "fields",
      Object.entries(data).map(([name, value]) => ({ name, value })),
      { layout: "fields" },
      source,
    );
  }

  const spacing = () => {
    const recent = readCompanionSpacing(bot, store, now);
    return recent ? { recent_spacing: recent } : {};
  };

  switch (kind) {
    case "self": {
      const defense = store.combat.recentDefense(now);
      return fields({ ...readSelf(bot, store), ...spacing(), ...(defense && { recent_defense: defense }) }, "self");
    }
    case "terrain": {
      const center = (
        params.center ? pointToVec3(params.center) : bot.entity.position
      ).floored();
      const radius = params.radius ?? 16;
      const height = params.height ?? 8;
      const isGrid = params.format === "grid";
      const survey = renderTerrainHeightmap(bot, store, {
        center,
        radius,
        height,
        includeGrid: isGrid,
      });
      const topSurfaceBlocks = Object.fromEntries(
        Object.entries(survey.coverage_stats.surface_block_counts)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 12),
      );
      if (isGrid) {
        const gridMeta = {
          ...version,
          kind,
          source: "terrain",
          format: "grid",
          origin: survey.origin,
          width: survey.width,
          depth: survey.depth,
          min_y: survey.min_y,
          max_y: survey.max_y,
          base_y: survey.base_y,
          observed_min_y: survey.observed_min_y,
          observed_max_y: survey.observed_max_y,
          coverage_stats: {
            ...survey.coverage_stats,
            surface_block_counts: topSurfaceBlocks,
          },
          flattest_origins: survey.flattest_origins,
          axis: "heights[dz][dx] and surface_blocks[dz][dx] run north->south (dz=0..depth-1) and west->east (dx=0..width-1) from origin={x,z}. Null means empty or unknown.",
        };
        const gridData = publicEvidence(
          {
            ...gridMeta,
            heights: survey.heights ?? [],
            surface_blocks: survey.surface_blocks ?? [],
          },
          store.redactor,
        ) as Fields;
        const encodedGrid = JSON.stringify(gridData);
        const gridBytes = Buffer.byteLength(encodedGrid, "utf8");
        if (params.export_blob === true || gridBytes > TERRAIN_GRID_INLINE_MAX_BYTES) {
          const frameId = `terrain_grid_r${store.revision}_${now}`;
          const attachment: BinaryMediaAttachment = {
            frameId,
            streamId: "terrain_grid",
            sequence: store.revision,
            timestampMs: now,
            mime: "application/json",
            mediaKind: MediaKindByte.Custom,
            payload: Buffer.from(encodedGrid, "utf8"),
          };
          const summaryData = publicEvidence(
            {
              ...gridMeta,
              exported_as_blob: true,
              blob_frame_id: frameId,
              blob_stream_id: "terrain_grid",
              blob_mime: "application/json",
              blob_bytes: gridBytes,
            },
            store.redactor,
          ) as Fields;
          return {
            summary: `terrain grid ${survey.width}×${survey.depth} at revision ${store.revision}. Exported lossless grid (${gridBytes} bytes) as JSON attachment '${frameId}'.`,
            data: summaryData,
            attachments: [attachment],
            rawJsonOnly: true,
          };
        }
        return {
          ...describeResult({ ...gridData, exported_as_blob: false }),
          rawJsonOnly: true,
        };
      }
      const res = page("spans", survey.spans, {
        min_y: survey.min_y,
        max_y: survey.max_y,
        base_y: survey.base_y,
        observed_min_y: survey.observed_min_y,
        observed_max_y: survey.observed_max_y,
        bounds: "inclusive",
        coverage_stats: {
          ...survey.coverage_stats,
          surface_block_counts: topSurfaceBlocks,
        },
        flattest_origins: survey.flattest_origins,
        meaning:
          "Highest non-air block in this band only. Empty means air throughout the band. Unknown columns were not fully observed.",
      });
      return { ...res, ascii: survey.ascii };
    }
    case "slice": {
      const center = (
        params.center ? pointToVec3(params.center) : bot.entity.position
      ).floored();
      const slice = renderAsciiSlices(bot, store, {
        center,
        radius: params.radius ?? 8,
        axis: params.axis ?? "y",
        layers: params.layers ?? 1,
      });
      const { ascii, ...meta } = slice;
      const res = fields(meta, "terrain");
      return { ...res, ascii };
    }
    case "volume":
      return readVolumeSnapshot(bot, store, params, version, now);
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
          params.center ? pointToVec3(params.center) : bot.entity.position,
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
      const injuries = store.combat.recentPlayerDamage(now);
      const players = readPlayers(bot, store);
      return page(
        "players",
        players.filter((player) => matches([player.username, player.display_name, player.team])),
        {
          ...spacing(),
          ...(injuries.length && { recent_player_damage: injuries }),
          ...(recentHandoffs?.length && { recent_handoffs: recentHandoffs }),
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
      const injuries = store.combat.recentPlayerDamage(now);
      const combat = store.combat.recentCombat(now);
      const damageTaken = store.combat.recentDamageTaken(now);
      const defense = store.combat.recentDefense(now);
      const interrupted = store.combat.recentMeleeInterruption(now);
      return page(
        "entities",
        entities,
        {
          scope: "tracked entities",
          ...spacing(),
          origin: params.center ?? bot.entity.position,
          ...(combat.length && { recent_combat: combat }),
          ...(interrupted && { recent_melee_interruption: interrupted }),
          ...(damageTaken.length && { recent_damage_taken: damageTaken }),
          ...(defense && { recent_defense: defense }),
          ...(injuries.length && { recent_player_damage: injuries }),
          ...(recentHandoffs?.length && { recent_handoffs: recentHandoffs }),
        },
        "tracked entities",
      );
    }
    case "villagers": {
      const center = params.center ? pointToVec3(params.center) : bot.entity.position;
      const radius = params.radius ?? 48;
      const villagers = readVillagers(bot, store, { center, radius, query });
      return page(
        "villagers",
        villagers,
        {
          origin: center,
          radius,
          inspected_count: villagers.filter((v) => v.inspected).length,
          scope: "Live tracked villagers/wandering traders fused with archived trade offers.",
        },
        "villager registry",
      );
    }
    case "blocks":
    case "containers": {
      const {
        matches: rows,
        counts,
        coverage,
        nearbySigns,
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
      if (kind === "containers") {
        headers.inspected = rows.filter((row) => row.inspected).length;
        let lidBlockedCount = 0;
        let doubleChests = 0;
        let withSignsCount = 0;
        let withCustomNameCount = 0;
        for (const row of rows) {
          if (row.lid_blocked === true) lidBlockedCount++;
          if (row.is_double === true) doubleChests++;
          if (Array.isArray(row.signs) && row.signs.length > 0) withSignsCount++;
          if (typeof row.custom_name === "string" && row.custom_name.length > 0) withCustomNameCount++;
        }
        headers.warehouse_summary = {
          total_containers: rows.length,
          double_chests: doubleChests,
          lid_blocked: lidBlockedCount,
          with_signs: withSignsCount,
          with_custom_name: withCustomNameCount,
        };
        if (nearbySigns.length > 0) {
          headers.nearby_signs = nearbySigns.slice(0, 64);
          if (nearbySigns.length > 64) {
            headers.nearby_signs_total = nearbySigns.length;
          }
        }
        const activeFurnaces = store.worldRecord.listActiveFurnaces();
        if (activeFurnaces.length > 0) {
          headers.active_furnaces = activeFurnaces.map((f) => ({
            pos: { x: f.pos.x, y: f.pos.y, z: f.pos.z },
            station: f.station,
            input: f.input,
            output: f.output,
            remaining_input: f.remainingInput,
            eta_s: Math.max(0, Math.round((f.estimatedReadyAtMs - now) / 1000)),
          }));
        }
        const activeBrewing = store.worldRecord.listActiveBrewingStands();
        if (activeBrewing.length > 0) {
          headers.active_brewing_stands = activeBrewing.map((b) => ({
            pos: { x: b.pos.x, y: b.pos.y, z: b.pos.z },
            target_potion: b.targetPotion,
            container_kind: b.containerKind,
            current_ingredient: b.currentIngredient,
            remaining_steps: b.remainingSteps,
            bottle_count: b.bottleCount,
            fuel_remaining: b.fuelRemaining,
            eta_s: Math.max(0, Math.round((b.estimatedReadyAtMs - now) / 1000)),
          }));
        }
        const tableId = getMinecraftRegistry(bot)?.blocksByName?.["enchanting_table"]?.id;
        if (typeof tableId === "number") {
          const nearTables = bot.findBlocks({ matching: tableId, maxDistance: 24, count: 4 });
          if (nearTables.length > 0) {
            headers.enchanting_tables = nearTables.map((p) => inspectBookshelfRing(bot, p));
          }
        }
      }
      return page(kind, rows, headers, "terrain");
    }
    case "resources": {
      const targetQuery = query?.trim() ?? "";
      if (!targetQuery) {
        throw new Error(
          "Specify 'query' with an item, block, fluid, or mob name (e.g. 'iron_ore', 'oak_log', 'lava_bucket', 'bone', 'obsidian').",
        );
      }
      const radius = Math.min(96, Math.max(8, Math.round(params.radius ?? 48)));
      const radar = scanResourcesForQuery(bot, targetQuery, { maxDistance: radius });
      const originCell = bot.entity.position.floored();
      return fields(
        {
          query: radar.query,
          origin: { x: originCell.x, y: originCell.y, z: originCell.z },
          radius,
          routes: radar.routes,
          veins: radar.veins.map(({ positions: _positions, ...v }) => v),
          trees: radar.trees.map(({ positions: _positions, ...t }) => t),
          fluids: radar.fluids,
          prey: radar.prey,
          hints: radar.hints,
        },
        "resource radar",
      );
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
      const { carried, totals, held, armor, offhand, slots, predictedSlots } = readInventory(
        bot,
        store.inventory,
        store.getServerItemRegistries(),
        "preview",
      );
      const cursor = store.inventory.cursor;
      const interrupted = store.combat.recentMeleeInterruption(now);
      const facts = {
        totals,
        ...(interrupted && { recent_melee_interruption: interrupted }),
        ...(predictedSlots.length ? { predicted_slots: predictedSlots } : {}),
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
      const recentSystemMessages = store
        .getRecentSystemMessages({ maxAgeMs: 60_000, limit: 12, nowMs: now })
        .map((entry) => ({
          kind: entry.kind,
          text: store.redactor ? store.redactor.scrub(entry.text) : entry.text,
          age_ms: Math.max(0, now - entry.timestampMs),
        }));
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
      return fields(
        {
          ...hud,
          ...(recentSystemMessages.length > 0
            ? { recent_system_messages: recentSystemMessages }
            : {}),
          title,
          subtitle,
          ...titleStatus,
          ...extra,
        },
        "display",
      );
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
