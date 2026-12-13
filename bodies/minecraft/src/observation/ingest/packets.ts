/** Capture information while the protocol still identifies the source and the instance. */
import type { Bot } from "mineflayer";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import type { SecretRedactor } from "../../shared/redaction.js";
import { type DeclareCommandsPacket, extractAvailableCommands } from "../decode/commands.js";
import { decodeBiomeColumn } from "../decode/biomes.js";
import { publicEvidence } from "../decode/evidence.js";
import { extractComponentPlainText } from "../decode/text.js";
import type { ObservationStore } from "../record/store.js";
import { observeClientRequests } from "./requests.js";
import { applyInventoryPacket } from "./inventory.js";

const transport = new Set([
  "keep_alive",
  "ping",
  "ping_response",
  "cookie_request",
  "store_cookie",
  "debug_sample",
  "bundle_delimiter",
]);

/** High-frequency entity movement/rotation/velocity deltas tracked via Mineflayer live entities without flooding ChangeHistory. */
const highFreqEntityMotion = new Set([
  "rel_entity_move",
  "entity_move_look",
  "entity_look",
  "entity_head_rotation",
  "entity_velocity",
]);

const inventory = new Set([
  "open_window",
  "open_horse_window",
  "close_window",
  "window_items",
  "set_slot",
  "set_cursor_item",
  "set_player_inventory",
  "craft_progress_bar",
  "trade_list",
]);

const current = new Set([
  "difficulty",
  "server_data",
  "simulation_distance",
  "update_view_distance",
  "update_view_position",
  "set_ticking_state",
  "abilities",
  "feature_flags",
  "tags",
  "select_known_packs",
  "spawn_position",
  "initialize_world_border",
  "recipe_book_settings",
  "server_links",
  "custom_report_details",
  "playerlist_header",
  "update_time",
  "set_title_text",
  "set_title_subtitle",
  "set_title_time",
  "camera",
  "select_advancement_tab",
  "statistics",
]);

/** Java marks both transmitted and explicitly empty sections as known. Bit zero is below minY. */
function lightMask(raw: unknown): bigint {
  if (!Array.isArray(raw)) return 0n;
  let bits = 0n;
  for (const [index, value] of raw.entries()) {
    const word = Array.isArray(value)
      ? (BigInt(value[0] >>> 0) << 32n) | BigInt(value[1] >>> 0)
      : BigInt.asUintN(64, BigInt(value));
    bits |= word << BigInt(index * 64);
  }
  return bits;
}

export function attachPacketIngest(
  bot: Bot,
  store: ObservationStore,
  redactor: SecretRedactor,
  onSelfUpdate?: () => void,
): () => void {
  const client = bot._client;
  if (!client?.on) return () => {};
  store.connection++;
  store.registryVersion++;
  const connection = store.connection;
  const detachRequests = observeClientRequests(bot, store, redactor);
  const onCommands = (packet: DeclareCommandsPacket) => {
    if (store.connection !== connection) return;
    const { commands, totalCount } = extractAvailableCommands(packet);
    store.setAvailableCommands(
      commands.map((value) => redactor.scrub(value)),
      totalCount,
    );
    store.commandTree = publicEvidence(packet, redactor);
    store.record(
      "declare_commands",
      {
        commands: store.getAvailableCommands().commands,
        tree: store.commandTree,
        totalCount,
      },
      "server",
      true,
    );
  };
  const onBar = (packet: { text?: unknown }) => {
    if (store.connection !== connection) return;
    const text = redactor.scrub(extractComponentPlainText(packet?.text ?? packet));
    store.setActionBar(text);
    store.record("action_bar", { text }, "server", true);
  };
  const onClose = () => {
    if (store.connection !== connection) return;
    const window = store.inventory.window;
    if (window) {
      store.record(
        "close_window",
        { windowId: window.id, instance: window.instance },
        "client",
        true,
      );
      store.inventory.close();
    }
  };
  const onPacket = (packet: Record<string, unknown>, meta: { name: string; state: string }) => {
    const kind = meta.name;
    if (
      store.connection !== connection ||
      !["play", "configuration"].includes(meta.state) ||
      transport.has(kind) ||
      kind === "declare_commands" ||
      kind === "action_bar"
    ) {
      return;
    }
    if (highFreqEntityMotion.has(kind)) {
      store.touchChannel(kind);
      return;
    }
    try {
      if (inventory.has(kind)) {
        applyInventoryPacket(bot, store, kind, packet);
        return;
      }
      if (kind === "position") {
        store.positionCorrection++;
        store.previousAir = null;
        store.lastMotion = null;
        onSelfUpdate?.();
      }
      if (
        kind === "entity_metadata" &&
        bot.entity &&
        packet.entityId === bot.entity.id &&
        Array.isArray(packet.metadata)
      ) {
        const keys = bot.registry.entitiesByName.player?.metadataKeys;
        const airKey = keys?.indexOf("air_supply") ?? -1;
        const poseKey = keys?.indexOf("pose") ?? -1;
        for (const entry of packet.metadata) {
          if (entry.key === airKey && airKey >= 0) {
            store.previousAir =
              store.air?.positionCorrection === store.positionCorrection ? store.air : null;
            store.air = Number.isInteger(entry.value)
              ? {
                  ticks: entry.value,
                  observedAtMs: Date.now(),
                  revision: store.revision + 1,
                  positionCorrection: store.positionCorrection,
                }
              : null;
          }
          if (entry.key === poseKey || entry.key === airKey) onSelfUpdate?.();
        }
      }
      if (kind === "respawn" || kind === "login") {
        const world = (packet.worldState ?? packet) as Record<string, unknown>;
        const nextDim =
          typeof world.name === "string"
            ? world.name
            : typeof world.worldName === "string"
              ? world.worldName
              : typeof world.dimension === "string"
                ? world.dimension
                : null;
        const nextIdentity =
          world.hashedSeed != null
            ? `${String(nextDim ?? "")}/${String(world.hashedSeed)}`
            : null;
        const sameWorldRespawn =
          kind === "respawn" &&
          ((nextIdentity !== null && store.worldIdentity !== null && nextIdentity === store.worldIdentity) ||
            (nextIdentity === null &&
              nextDim !== null &&
              store.lastDimension !== null &&
              nextDim === store.lastDimension));
        const copyMeta = Number(packet.copyMetadata ?? 0);
        const preserveInventory = sameWorldRespawn && (copyMeta & 0x01) !== 0;

        store.resetWorld({
          preserveWorldRecord: sameWorldRespawn,
          preserveInventory,
        });
        if (nextIdentity !== null) store.worldIdentity = nextIdentity;
        if (nextDim !== null) store.lastDimension = nextDim;
        if (kind === "respawn" && bot.entity) {
          store.trackedEntities.set(bot.entity.id, store.revision + 1);
        }
      }
      if (kind === "start_configuration" || kind === "transfer") {
        store.clearConnectionState(kind === "start_configuration");
        store.registryVersion++;
      }
      if (
        kind === "declare_recipes" ||
        kind === "recipe_book_add" ||
        kind === "recipe_book_remove"
      ) {
        store.serverRecipes.ingestPacket(kind, packet, getMinecraftRegistry(bot));
      }
      if (kind === "map_chunk" || kind === "unload_chunk") {
        const x = Number(packet.x);
        const z = Number(packet.z);
        const revision = store.record(kind, { x, z, requires_detail: true }, "server", true);
        if (store.columns.has(x + "," + z)) store.unloadColumn(x, z);
        const key = x + "," + z;
        if (kind === "map_chunk") {
          store.columns.set(key, {
            revision,
            blockLight: lightMask(packet.blockLightMask) | lightMask(packet.emptyBlockLightMask),
            skyLight: lightMask(packet.skyLightMask) | lightMask(packet.emptySkyLightMask),
            biomes: true,
          });
          store.blockVersion++;
        } else {
          store.columns.delete(key);
          store.blockVersion++;
        }
        return;
      }
      if (kind === "custom_payload") {
        recordPluginMessage(store, packet);
        return;
      }
      if (kind === "chunk_biomes" && Array.isArray(packet.biomes)) {
        // Mineflayer 4.39.0 does not apply biome deltas. Keep only changed columns.
        const columns = packet.biomes.map(({ position, data }) => {
          const column = store.columns.get(position.x + "," + position.z);
          if (!column) return { position, reason: "unloaded" };
          try {
            if (
              !Buffer.isBuffer(data) ||
              !bot.game ||
              !("height" in bot.game) ||
              typeof bot.game.height !== "number"
            ) {
              throw new Error("Unsupported biome update");
            }
            column.biomeIds = decodeBiomeColumn(data, bot.game.height);
            column.biomes = true;
            return { position };
          } catch {
            delete column.biomeIds;
            column.biomes = false;
            return { position, reason: "biome_update_not_decoded" };
          }
        });
        store.record(kind, { columns, requires_detail: true }, "server", true);
        return;
      }
      if (kind === "update_light") {
        const { chunkX, chunkZ } = packet;
        const column = store.columns.get(chunkX + "," + chunkZ);
        if (column) {
          column.blockLight |=
            lightMask(packet.blockLightMask) | lightMask(packet.emptyBlockLightMask);
          column.skyLight |= lightMask(packet.skyLightMask) | lightMask(packet.emptySkyLightMask);
        }
        store.record(kind, { chunkX, chunkZ, requires_detail: true }, "server", true);
        return;
      }
      if (kind === "entity_destroy" && Array.isArray(packet.entityIds)) {
        if (bot.entity && packet.entityIds.includes(bot.entity.id)) store.resetBody();
        const removed = packet.entityIds.map((id) => ({
          id,
          ref: store.entityRef(id),
          pos: bot.entities[id]?.position,
        }));
        store.record(kind, { entityIds: packet.entityIds, removed }, "server", true);
        for (const id of packet.entityIds) store.trackedEntities.delete(Number(id));
        return;
      }
      if (kind === "spawn_entity" || kind === "spawn_entity_experience_orb" || kind === "login") {
        store.trackedEntities.set(Number(packet.entityId), store.revision + 1);
      }
      if (kind === "clear_titles") {
        store.server.delete("set_title_text");
        store.server.delete("set_title_subtitle");
        if (packet.reset) store.server.delete("set_title_time");
      }
      if (kind === "system_chat" && packet.isActionBar) {
        store.setActionBar(redactor.scrub(extractComponentPlainText(packet.content)));
      }
      if (
        kind === "player_chat" ||
        kind === "profileless_chat" ||
        (kind === "system_chat" && !packet.isActionBar)
      ) {
        store.record(kind, { text_withheld: true }, "server", true);
        return;
      }
      const data = publicEvidence(packet, redactor) as Record<string, unknown>;
      if (kind === "tab_complete") {
        const id = Number(packet.transactionId);
        const pending = store.completions.get(id);
        store.completions.delete(id);
        if (pending && pending.expires > Date.now()) {
          data.input = pending.input;
          data.request_revision = pending.request;
          data.tree_revision = pending.tree_revision;
          data.tree_changed =
            pending.tree_revision !== (store.channels.get("declare_commands")?.revision ?? null);
        } else data.request_unknown = true;
      }
      if (kind.startsWith("scoreboard_") || kind === "reset_score") {
        applyScoreboardPacket(store, kind, data);
      }
      if (kind.startsWith("world_border_")) {
        const previous = store.server.get("initialize_world_border") as
          | Record<string, unknown>
          | undefined;
        const update =
          kind === "world_border_size"
            ? { oldDiameter: data.diameter, newDiameter: data.diameter, speed: 0 }
            : data;
        store.server.set("initialize_world_border", { ...previous, ...update });
      }
      if (current.has(kind)) store.server.set(kind, data);
      if (kind === "registry_data") store.server.set("registry:" + String(packet.id), data);
      if (kind === "add_resource_pack") {
        store.server.set("pack:" + String(packet.uuid), {
          uuid: packet.uuid,
          requested: true,
          applied: null,
        });
      }
      if (kind === "remove_resource_pack") {
        for (const key of store.server.keys()) {
          if (
            key.startsWith("pack:") &&
            (packet.uuid == null || key === "pack:" + String(packet.uuid))
          ) {
            store.server.delete(key);
          }
        }
      }
      if (kind === "map") applyMapPatch(store, packet, data);
      if (kind === "add_resource_pack" || kind === "server_data" || kind === "server_links") {
        delete data.url;
      }
      if (typeof packet.entityId === "number") {
        data.instance = store.trackedEntities.get(packet.entityId);
        data.ref = store.entityRef(packet.entityId);
        if (kind !== "spawn_entity" && !("x" in data) && bot.entities[packet.entityId]?.position) {
          data.last_tracked_pos = bot.entities[packet.entityId]!.position;
        }
      }
      if (kind === "damage_event") {
        // Java 1.21.4 reserves 0 for no source and transmits entity ids plus one.
        const cause = Number(packet.sourceCauseId);
        const direct = Number(packet.sourceDirectId);
        data.caused_by = cause > 0 ? cause - 1 : null;
        data.direct_source = direct > 0 ? direct - 1 : null;
        data.cause_ref = cause > 0 ? store.entityRef(cause - 1) : null;
        data.direct_ref = direct > 0 ? store.entityRef(direct - 1) : null;
      }
      if (
        kind === "sound_effect" &&
        typeof packet.x === "number" &&
        typeof packet.y === "number" &&
        typeof packet.z === "number"
      ) {
        data.pos = { x: packet.x / 8, y: packet.y / 8, z: packet.z / 8 };
      }
      store.record(kind, data, "server", true);
    } catch {
      store.record("observation_gap", { kind, reason: "decode_failed" }, "server", true);
    }
  };
  const detach = () => {
    detachRequests();
    client.off("packet", onPacket);
    client.off("declare_commands", onCommands);
    client.off("action_bar", onBar);
    bot.off("windowClose", onClose);
    bot.off("end", detach);
  };
  client.on("packet", onPacket);
  client.on("declare_commands", onCommands);
  client.on("action_bar", onBar);
  bot.on("windowClose", onClose);
  bot.once("end", detach);
  return detach;
}

function applyScoreboardPacket(
  store: ObservationStore,
  kind: string,
  data: Record<string, unknown>,
) {
  // Java 1.21.4 omits the old score action flag and sends removals separately.
  switch (kind) {
    case "scoreboard_objective": {
      const name = String(data.name);
      const title = extractComponentPlainText(data.displayText);
      const objective = store.objectives.get(name);
      if (data.action === 0) store.objectives.set(name, { title, scores: new Map() });
      if (data.action === 2 && objective) objective.title = title;
      if (data.action === 1) {
        store.objectives.delete(name);
        if (store.sidebar === name) store.sidebar = null;
      }
      break;
    }
    case "scoreboard_display_objective":
      if (data.position === 1) store.sidebar = data.name ? String(data.name) : null;
      break;
    case "scoreboard_score": {
      const name = String(data.itemName);
      const label = extractComponentPlainText(data.display_name) || name;
      store.objectives
        .get(String(data.scoreName))
        ?.scores.set(name, { label, value: Number(data.value) });
      break;
    }
    case "reset_score":
      for (const [name, objective] of store.objectives) {
        if (data.objective_name == null || data.objective_name === name) {
          objective.scores.delete(String(data.entity_name));
        }
      }
      break;
  }
}

function applyMapPatch(
  store: ObservationStore,
  packet: Record<string, unknown>,
  data: Record<string, unknown>,
) {
  const id = String(packet.itemDamage);
  const columns = Number(packet.columns ?? 0);
  const rows = Number(packet.rows ?? 0);
  const bytes = Buffer.isBuffer(packet.data) ? packet.data : null;
  if (bytes && bytes.length > 0 && columns > 0) {
    const pixels = store.maps.get(id) ?? new Array<number | null>(128 * 128).fill(null);
    const baseX = Number(packet.x ?? 0);
    const baseY = Number(packet.y ?? 0);
    for (let i = 0; i < bytes.length; i++) {
      const x = baseX + (i % columns);
      const y = baseY + Math.floor(i / columns);
      if (x >= 0 && x < 128 && y >= 0 && y < 128) pixels[x + 128 * y] = bytes[i]!;
    }
    store.setMapPixels(id, pixels);
  }
  // Keep compact metadata in ChangeHistory instead of duplicating up to 16,384 pixel bytes per patch.
  delete data.data;
  data.map_id = id;
  data.patch_width = columns;
  data.patch_height = rows;
  data.patch_bytes = bytes?.length ?? 0;
  store.server.set("map:" + id, { scale: packet.scale, icons: data.icons });
}

/** Only the standard registration list is public text. Unknown channels retain no payload. */
function recordPluginMessage(store: ObservationStore, packet: Record<string, unknown>) {
  const channel = packet.channel;
  const bytes = Buffer.isBuffer(packet.data) ? packet.data.length : undefined;
  if (channel !== "minecraft:register" && channel !== "minecraft:unregister") {
    store.record(
      "custom_payload",
      {
        channel,
        bytes,
        reason: channel === "minecraft:brand" ? "decoded_by_mineflayer" : "unrecognized_channel",
      },
      "server",
      true,
    );
    return;
  }
  const names = Buffer.isBuffer(packet.data) ? packet.data.toString("utf8").split("\0") : [];
  if (!names.length || names.some((name) => !/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(name))) {
    store.record(
      "custom_payload",
      { channel, bytes, reason: "invalid_channel_list" },
      "server",
      true,
    );
    return;
  }
  const channels = new Set(store.server.get("registered_channels") as string[] | undefined);
  for (const name of names) {
    if (channel === "minecraft:register") channels.add(name);
    else channels.delete(name);
  }
  store.server.set("registered_channels", [...channels]);
  store.record("custom_payload", { channel, bytes, names }, "server", true);
}
