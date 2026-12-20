/**
 * Observation Ingest (`observation/ingest/packets.ts`) — Top-level protocol packet router.
 *
 * Responsibility: Wire Mineflayer's raw client packet stream to `ObservationStore`, delegating
 * inventory packets (`inventory.ts`), combat/stimulus packets (`packet_combat.ts`), and
 * world/vehicle/chunk/map/scoreboard packets (`packet_world.ts`).
 */

import {channel as terrainChannel} from "../view/horizon_protocol.js";
import type { Bot } from "mineflayer";

import { PROJECTILE_ENTITY_NAMES } from "../../knowledge/entities.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import type { SecretRedactor } from "../../shared/redaction.js";
import { type DeclareCommandsPacket, extractAvailableCommands } from "../decode/commands.js";
import { publicEvidence } from "../decode/evidence.js";
import { extractComponentPlainText } from "../decode/text.js";
import type { ObservationStore, SalientStimulus } from "../record/store.js";
import { applyInventoryPacket } from "./inventory.js";
import {
  applyDamageEventPacket,
  captureSalientPacketStimulus,
  handleCooldownAndStatusPacket,
  handleEntityMetadataPacket,
} from "./packet_combat.js";
import {
  applyMapPatch,
  applyScoreboardPacket,
  handleChunkOrLightPacket,
  handleEntityDestroyPacket,
  handlePositionPacket,
  handleSetPassengersPacket,
  handleTileEntityDataPacket,
  handleWorldTransitionPacket,
  recordPluginMessage,
} from "./packet_world.js";
import { observeClientRequests } from "./requests.js";

const TRANSPORT_PACKETS = new Set([
  "keep_alive",
  "ping",
  "ping_response",
  "cookie_request",
  "store_cookie",
  "debug_sample",
  "bundle_delimiter",
]);

/** High-frequency entity movement/rotation/velocity deltas tracked via Mineflayer live entities without flooding ChangeHistory. */
const HIGH_FREQ_ENTITY_MOTION = new Set([
  "rel_entity_move",
  "entity_move_look",
  "entity_look",
  "entity_head_rotation",
  "entity_velocity",
]);

// Metadata, head turns and velocity say nothing about the position after relocation.
const ENTITY_POSITION_PACKETS = new Set([
  "rel_entity_move",
  "entity_move_look",
  "entity_teleport",
  "entity_position_sync",
  "sync_entity_position",
  "spawn_entity",
]);

/** A position packet can repeat the launch point one tick after spawn.
 * The driver's live entity still has the preceding coordinates here. */
function changesPosition(packet: Record<string, unknown>, previous: Bot["entity"]["position"]) {
  const { x, y, z, dX, dY, dZ } = packet;
  if (typeof x === "number" && typeof y === "number" && typeof z === "number")
    return x !== previous.x || y !== previous.y || z !== previous.z;
  return [dX, dY, dZ].some(delta => typeof delta === "number" && delta !== 0);
}

const INVENTORY_PACKETS = new Set([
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

const CURRENT_SERVER_STATE_PACKETS = new Set([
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

export function attachPacketIngest(
  bot: Bot,
  store: ObservationStore,
  redactor: SecretRedactor,
  onSelfUpdate?: () => void,
  onSalientStimulus?: (stimulus: SalientStimulus) => void,
  relocated?: () => void,
): () => void {
  const client = bot._client;
  if (!client?.on) return () => {};
  store.connection++;
  store.registryVersion++;
  const connection = store.connection;
  const callbacks = { onSelfUpdate, onSalientStimulus };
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

  const onClose = (closed?: { id: number }) => {
    if (store.connection !== connection) return;
    const window = store.inventory.window;
    // The generic server packet precedes Mineflayer's windowClose. Only a
    // local close runs its copyInventory step before emitting this event.
    if (!window || (closed && window.id !== closed.id)) return;
    store.record(
      "close_window",
      { windowId: window.id, instance: window.instance },
      "client",
      true,
    );
    store.inventory.close();
    store.inventory.reconcilePlayerGridWithLiveSlots(bot.inventory?.slots);
  };

  const onInventorySlotUpdate = (
    slot: number,
    _oldItem: unknown,
    newItem: { name?: string; count?: number } | null,
  ) => {
    if (store.connection !== connection) return;
    if (slot >= 0 && slot <= 45) {
      store.inventory.reconcilePlayerSlotWithLive(slot, newItem);
    }
  };

  // The raw packet precedes Mineflayer's listeners, regardless of plugin load order.
  // Consume only the matching position update, never a look or local prediction.
  let pendingMotion: number | undefined;
  const onVehicleMotion = (vehicle: Bot["entity"]) => {
    if (vehicle.id !== pendingMotion || store.connection !== connection || !bot.entity) return;
    pendingMotion = undefined;
    const passenger = store.mobility.transit.moved(vehicle);
    if (passenger) bot.entity.position.set(passenger.x, passenger.y, passenger.z);
  };

  const onPacket = (packet: Record<string, unknown>, meta: { name: string; state: string }) => {
    pendingMotion = undefined;
    const kind = meta.name;
    if (
      store.connection !== connection ||
      !["play", "configuration"].includes(meta.state) ||
      TRANSPORT_PACKETS.has(kind) ||
      kind === "declare_commands" ||
      kind === "action_bar"
    ) {
      return;
    }
    if (typeof packet.entityId === "number" && ENTITY_POSITION_PACKETS.has(kind)) {
      store.mobility.transit.refresh(packet.entityId);
      if (kind !== "spawn_entity") {
        pendingMotion = packet.entityId;
        const entity = bot.entities?.[packet.entityId];
        if (entity?.name && PROJECTILE_ENTITY_NAMES.has(entity.name) && changesPosition(packet, entity.position))
          store.combat.updateEntityCombatMeta(packet.entityId, { projectilePositionAtMs: Date.now() });
      }
    }
    if (HIGH_FREQ_ENTITY_MOTION.has(kind)) {
      store.touchChannel(kind);
      return;
    }
    try {
      if (kind === "open_book") {
        // Servers may lend a book for only one packet. Never read the next held stack.
        const hand = packet.hand;
        const slot =
          hand === 1 || hand === "off_hand"
            ? 45
            : hand === 0 || hand === "main_hand"
              ? 36 + bot.quickBarSlot
              : null;
        type BookComponent = { type: string; data?: unknown };
        const item =
          slot === null
            ? null
            : (bot.inventory?.slots[slot] as {
                componentMap?: Map<string, BookComponent>;
                components?: BookComponent[];
              } | null);
        const component =
          item?.componentMap?.get("written_book_content") ??
          item?.components?.find((c) => c.type === "written_book_content");
        const raw = (component?.data as { pages?: unknown[] } | undefined)?.pages;
        const visible = Array.isArray(raw) ? raw : [];
        let truncated = visible.length > 32;
        const pages = visible.slice(0, 32).map((page) => {
          const data = page as { filteredContent?: unknown; content?: unknown };
          const content =
            data?.filteredContent ?? data?.content ?? (typeof page === "string" ? page : null);
          if (content === null) return null;
          const text = redactor.scrub(extractComponentPlainText(content));
          if (text.length > 1024) truncated = true;
          return text.slice(0, 1024);
        });
        store.record(
          kind,
          {
            hand,
            slot,
            pages,
            missing: !pages.length || pages.includes(null),
            truncated,
            page_count: visible.length,
          },
          "server",
          true,
        );
        return;
      }
      if (INVENTORY_PACKETS.has(kind)) {
        applyInventoryPacket(bot, store, kind, packet);
        return;
      }
      if (kind === "position") handlePositionPacket(store, packet, onSelfUpdate, bot, relocated);
      if (kind === "entity_metadata") handleEntityMetadataPacket(bot, store, packet, callbacks);
      if (kind === "set_cooldown" || kind === "entity_status" || kind === "death_combat_event") {
        handleCooldownAndStatusPacket(bot, store, kind, packet, callbacks);
      }
      if (kind === "set_passengers") handleSetPassengersPacket(bot, packet, onSelfUpdate, store);
      if (kind === "entity_destroy") {
        handleEntityDestroyPacket(bot, store, packet, onSelfUpdate);
        return;
      }
      if (kind === "respawn" || kind === "login") {
        handleWorldTransitionPacket(bot, store, kind, packet);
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
      if (handleChunkOrLightPacket(bot, store, kind, packet)) return;
      if (kind === "tile_entity_data") {
        handleTileEntityDataPacket(bot, store, packet);
      }
      if (kind === "block_change" || kind === "block_update") {
        const loc = packet.location as { x?: unknown; y?: unknown; z?: unknown } | undefined;
        if (
          loc &&
          typeof loc.x === "number" &&
          typeof loc.y === "number" &&
          typeof loc.z === "number"
        ) {
          store.markLocalBlockDirtyAtPoint(loc.x, loc.y, loc.z, bot.entity?.position);
        } else {
          store.localBlockVersion++;
        }
      }
      if (kind === "multi_block_change") {
        const cc = packet.chunkCoordinates as { x?: unknown; z?: unknown } | undefined;
        if (cc && typeof cc.x === "number" && typeof cc.z === "number") {
          store.markLocalBlockDirtyAtChunk(cc.x, cc.z, bot.entity?.position);
        } else if (typeof packet.chunkX === "number" && typeof packet.chunkZ === "number") {
          store.markLocalBlockDirtyAtChunk(packet.chunkX, packet.chunkZ, bot.entity?.position);
        } else {
          store.localBlockVersion++;
        }
      }
      if (kind === "custom_payload") {
        if(packet.channel!==terrainChannel) recordPluginMessage(store, packet);
        return;
      }
      if (kind === "abilities" && typeof packet.flags === "number") {
        const wasFlying = store.serverFlying;
        const nowFlying = (packet.flags & 0x02) !== 0;
        store.serverFlying = nowFlying;
        store.serverAllowFlying = (packet.flags & 0x04) !== 0;
        if (nowFlying) {
          try {
            bot.creative?.startFlying?.();
            if (bot.physics) (bot.physics as { gravity?: number }).gravity = 0;
            if (bot.entity?.velocity) bot.entity.velocity.y = 0;
          } catch {
            // Ignore mock bots without creative/physics plugins.
          }
        } else if (wasFlying) {
          try {
            bot.creative?.stopFlying?.();
          } catch {
            // Ignore mock bots without creative/physics plugins.
          }
        }
      }
      if (kind === "position" && store.serverFlying && bot.entity?.velocity) {
        bot.entity.velocity.y = 0;
      }
      if (kind === "spawn_entity" || kind === "spawn_entity_experience_orb" || kind === "login") {
        const id = Number(packet.entityId);
        store.combat.clearEntityState(id);
        if (kind === "spawn_entity" && typeof packet.type === "number") {
          const name = getMinecraftRegistry(bot).entities[packet.type]?.name;
          if (name && PROJECTILE_ENTITY_NAMES.has(name))
            store.combat.updateEntityCombatMeta(id, { projectilePositionAtMs: Date.now() });
        }
        store.trackedEntities.set(id, store.revision + 1);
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
        } else {
          data.request_unknown = true;
        }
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
      if (CURRENT_SERVER_STATE_PACKETS.has(kind)) store.server.set(kind, data);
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
        applyDamageEventPacket(bot, store, packet, data, callbacks);
      }
      if (
        kind === "sound_effect" &&
        typeof packet.x === "number" &&
        typeof packet.y === "number" &&
        typeof packet.z === "number"
      ) {
        data.pos = { x: packet.x / 8, y: packet.y / 8, z: packet.z / 8 };
      }
      captureSalientPacketStimulus(bot, store, kind, packet, onSalientStimulus);
      store.record(kind, data, "server", true);
    } catch {
      store.record("observation_gap", { kind, reason: "decode_failed" }, "server", true);
    }
  };

  let attachedInventory:
    | (typeof bot.inventory & {
        on?: (event: string, listener: typeof onInventorySlotUpdate) => void;
        off?: (event: string, listener: typeof onInventorySlotUpdate) => void;
      })
    | undefined;
  const attachInventoryListener = () => {
    const inv = bot.inventory as typeof attachedInventory;
    if (!inv || inv === attachedInventory || typeof inv.on !== "function") return;
    attachedInventory?.off?.("updateSlot", onInventorySlotUpdate);
    inv.on("updateSlot", onInventorySlotUpdate);
    attachedInventory = inv;
  };

  bot.on("entityMoved", onVehicleMotion);
  const detach = () => {
    bot.off("entityMoved", onVehicleMotion);
    detachRequests();
    client.off("packet", onPacket);
    client.off("declare_commands", onCommands);
    client.off("action_bar", onBar);
    bot.off("windowClose", onClose);
    bot.off("login", attachInventoryListener);
    bot.off("spawn", attachInventoryListener);
    attachedInventory?.off?.("updateSlot", onInventorySlotUpdate);
    attachedInventory = undefined;
    bot.off("end", detach);
  };
  client.on("packet", onPacket);
  client.on("declare_commands", onCommands);
  client.on("action_bar", onBar);
  bot.on("windowClose", onClose);
  attachInventoryListener();
  bot.on("login", attachInventoryListener);
  bot.on("spawn", attachInventoryListener);
  bot.once("end", detach);
  return detach;
}
