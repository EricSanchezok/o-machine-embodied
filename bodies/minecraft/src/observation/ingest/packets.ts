/** Capture information while the protocol still identifies the source and the instance. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isHostileMob, PROVOKABLE_NEUTRAL_MOBS } from "../../knowledge/entities.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { classifySoundEvent } from "../../knowledge/sounds.js";
import type { SecretRedactor } from "../../shared/redaction.js";
import { type DeclareCommandsPacket, extractAvailableCommands } from "../decode/commands.js";
import { decodeBiomeColumn } from "../decode/biomes.js";
import { publicEvidence } from "../decode/evidence.js";
import { extractComponentPlainText } from "../decode/text.js";
import type { ObservationStore, SalientStimulus } from "../record/store.js";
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
  onSalientStimulus?: (stimulus: SalientStimulus) => void,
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
        if (
          store.pendingPortalDeparture?.arrivedDimension &&
          Date.now() - store.pendingPortalDeparture.atMs <= 18_000 &&
          typeof packet.x === "number" &&
          typeof packet.y === "number" &&
          typeof packet.z === "number"
        ) {
          const dep = store.pendingPortalDeparture;
          store.pendingPortalDeparture = null;
          const arrivalPos = new Vec3(
            Math.floor(packet.x),
            Math.floor(packet.y),
            Math.floor(packet.z),
          );
          const arrivedDim = dep.arrivedDimension;
          if (arrivedDim) {
            const link = store.worldRecord.recordPortalCrossing(
              dep.dimension,
              dep.pos,
              arrivedDim,
              arrivalPos,
            );
            store.worldRecord.setLandmark(
              `portal_${arrivedDim.replace(/^minecraft:/, "")}`,
              arrivalPos,
              "portal",
              `Linked ${link.kind} portal from ${dep.dimension} (${dep.pos.x},${dep.pos.y},${dep.pos.z})`,
            );
          }
        }
        onSelfUpdate?.();
      }
      if (kind === "entity_metadata" && typeof packet.entityId === "number" && Array.isArray(packet.metadata)) {
        if (bot.entity && packet.entityId === bot.entity.id) {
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
        } else {
          ingestEntityCombatMetadata(
            bot,
            store,
            packet.entityId,
            packet.metadata as Array<{ key?: number; value?: unknown }>,
            onSalientStimulus,
            onSelfUpdate,
          );
        }
      }
      if (kind === "set_cooldown") {
        const rawGroup =
          typeof packet.cooldownGroup === "string"
            ? packet.cooldownGroup
            : typeof packet.itemID === "number"
              ? ((getMinecraftRegistry(bot).items as Record<number, { name?: string }>)[packet.itemID]?.name ?? "")
              : "";
        const ticks = Number(packet.cooldownTicks ?? 0);
        if (rawGroup) store.setItemCooldown(rawGroup, ticks);
      }
      if (kind === "entity_status" && bot.entity && packet.entityId === bot.entity.id) {
        const status = Number(packet.entityStatus);
        if (status === 30) {
          store.eventLog.push("Shield broke or was disabled!");
          const stimulus = store.recordStimulus({
            kind: "sound",
            urgency: "alert",
            label: "shield broke",
            pos: bot.entity.position.clone(),
          });
          if (stimulus) onSalientStimulus?.(stimulus);
        } else if (status === 35) {
          store.eventLog.push("Totem of Undying triggered!");
          const stimulus = store.recordStimulus({
            kind: "self_hurt",
            urgency: "alert",
            label: "totem of undying saved avatar",
            pos: bot.entity.position.clone(),
          });
          if (stimulus) onSalientStimulus?.(stimulus);
        }
      }
      if (kind === "set_passengers" && bot.entity) {
        // Mineflayer 4.39.0 bug fix: on dismount, Java 1.9-1.21.4 sends
        // `set_passengers { entityId: vehicle.id, passengers: [] }`. Mineflayer only checks
        // `passengers.includes(bot.entity.id)`, so `bot.vehicle` stays stuck non-null forever!
        const curVehicle = (bot as unknown as {
          vehicle?: { id: number; passengers?: unknown[] } | null;
        }).vehicle;
        const passengers = Array.isArray(packet.passengers)
          ? (packet.passengers as number[])
          : [];
        if (
          curVehicle &&
          Number(packet.entityId) === curVehicle.id &&
          !passengers.includes(bot.entity.id)
        ) {
          (bot as unknown as { vehicle: unknown }).vehicle = null;
          if (Array.isArray(curVehicle.passengers)) {
            const idx = curVehicle.passengers.indexOf(bot.entity);
            if (idx >= 0) curVehicle.passengers.splice(idx, 1);
          }
          bot.emit("dismount" as never, curVehicle as never);
          onSelfUpdate?.();
        }
      }
      if (kind === "entity_destroy" && Array.isArray(packet.entityIds)) {
        const curVehicle = (bot as unknown as { vehicle?: { id: number } | null }).vehicle;
        if (curVehicle && (packet.entityIds as number[]).includes(curVehicle.id)) {
          (bot as unknown as { vehicle: unknown }).vehicle = null;
          bot.emit("dismount" as never, curVehicle as never);
          onSelfUpdate?.();
        }
      }
      if (kind === "death_combat_event") {
        const msg = extractComponentPlainText(packet.message);
        if (msg) {
          store.lastDeathCause = msg;
          if (store.lastDeath && !store.lastDeath.cause) {
            store.lastDeath.cause = msg;
          }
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
        const prevDimension =
          store.lastDimension ??
          (typeof bot.game?.dimension === "string" ? bot.game.dimension : null);
        const isDimensionChange =
          kind === "respawn" && nextDim !== null && prevDimension !== null && nextDim !== prevDimension;
        const priorPortalDep =
          store.pendingPortalDeparture && Date.now() - store.pendingPortalDeparture.atMs <= 18_000
            ? store.pendingPortalDeparture
            : isDimensionChange && bot.entity
              ? {
                  dimension: prevDimension!,
                  pos: bot.entity.position.floored(),
                  atMs: Date.now(),
                }
              : null;

        store.resetWorld({
          preserveWorldRecord: sameWorldRespawn,
          preservePortalLinks: isDimensionChange,
          preserveInventory,
          preserveWorldIdentity: sameWorldRespawn && nextIdentity === null,
        });
        if (nextIdentity !== null) store.worldIdentity = nextIdentity;
        if (nextDim !== null) store.lastDimension = nextDim;
        if (kind === "respawn" && bot.entity) {
          (bot as unknown as { vehicle: unknown }).vehicle = null;
          store.trackedEntities.set(bot.entity.id, store.revision + 1);
          if (isDimensionChange && priorPortalDep && nextDim) {
            // Defer recording arrival coords until the server's post-respawn `position` packet
            // delivers the exact new-dimension portal coordinates!
            store.pendingPortalDeparture = {
              ...priorPortalDep,
              arrivedDimension: nextDim,
            };
          }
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
        const causeId = cause > 0 ? cause - 1 : null;
        const directId = direct > 0 ? direct - 1 : null;
        data.caused_by = causeId;
        data.direct_source = directId;
        data.cause_ref = causeId !== null ? store.entityRef(causeId) : null;
        data.direct_ref = directId !== null ? store.entityRef(directId) : null;
        ingestDamageEventAttribution(
          bot,
          store,
          Number(packet.entityId),
          causeId,
          directId,
          packet.sourcePosition as { x?: number; y?: number; z?: number } | undefined,
          onSalientStimulus,
          onSelfUpdate,
        );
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

function resolveSoundResourceName(bot: Bot, packet: Record<string, unknown>): string | null {
  if (typeof packet.soundName === "string" && packet.soundName) return packet.soundName;
  const holder = packet.sound as
    | {
        soundId?: unknown;
        data?: { soundName?: unknown; resource?: unknown };
        soundName?: unknown;
        resource?: unknown;
      }
    | number
    | undefined;
  if (holder && typeof holder === "object") {
    if (typeof holder.data?.soundName === "string" && holder.data.soundName) {
      return holder.data.soundName;
    }
    if (typeof holder.data?.resource === "string" && holder.data.resource) {
      return holder.data.resource;
    }
    if (typeof holder.soundName === "string" && holder.soundName) return holder.soundName;
    if (typeof holder.resource === "string" && holder.resource) return holder.resource;
  }
  const nested = packet.soundEvent as { soundName?: unknown; resource?: unknown } | undefined;
  if (typeof nested?.soundName === "string" && nested.soundName) return nested.soundName;
  if (typeof nested?.resource === "string" && nested.resource) return nested.resource;

  const registry = getMinecraftRegistry(bot) as unknown as {
    soundsArray?: Array<{ id?: number; name?: string } | undefined>;
    sounds?: Record<number, { name?: string } | undefined>;
  };
  // Java 1.21.4 ItemSoundHolder (`registryEntryHolder`) decodes 0-based `packet.sound.soundId`.
  if (
    holder &&
    typeof holder === "object" &&
    typeof holder.soundId === "number" &&
    holder.soundId >= 0
  ) {
    const zeroIdx = holder.soundId;
    const byArray = registry.soundsArray?.[zeroIdx]?.name;
    if (typeof byArray === "string" && byArray) return byArray;
    const byMap = registry.sounds?.[zeroIdx + 1]?.name ?? registry.sounds?.[zeroIdx]?.name;
    if (typeof byMap === "string" && byMap) return byMap;
  }
  const rawId =
    typeof packet.soundId === "number"
      ? packet.soundId
      : typeof holder === "number"
        ? holder
        : null;
  if (rawId !== null && rawId >= 0) {
    const lookup =
      registry.sounds?.[rawId] ??
      registry.soundsArray?.[rawId] ??
      (rawId > 0 ? registry.sounds?.[rawId - 1] : undefined);
    if (typeof lookup?.name === "string" && lookup.name) return lookup.name;
  }
  return null;
}

function captureSalientPacketStimulus(
  bot: Bot,
  store: ObservationStore,
  kind: string,
  packet: Record<string, unknown>,
  onSalientStimulus?: (stimulus: SalientStimulus) => void,
): void {
  const selfPos = bot.entity?.position;
  if (!selfPos) return;

  if (kind === "sound_effect" || kind === "entity_sound_effect") {
    const soundName = resolveSoundResourceName(bot, packet);
    const classified = classifySoundEvent(soundName);
    if (classified.category === "ignore") return;

    let pos: Vec3 | null = null;
    let entityId: number | undefined;
    let entityRef: string | null | undefined;
    if (
      kind === "sound_effect" &&
      typeof packet.x === "number" &&
      typeof packet.y === "number" &&
      typeof packet.z === "number"
    ) {
      pos = new Vec3(packet.x / 8, packet.y / 8, packet.z / 8);
    } else if (kind === "entity_sound_effect" && typeof packet.entityId === "number") {
      entityId = packet.entityId;
      if (bot.entity && entityId === bot.entity.id) return;
      const entity = bot.entities?.[entityId];
      if (entity?.position) {
        pos = entity.position.clone();
        entityRef = store.entityRef(entityId, entity.uuid);
      }
    }
    if (pos) {
      const dist = pos.distanceTo(selfPos);
      if (dist > 28) return;
      if (dist < 0.85 && classified.category !== "alert") return;
    }
    const stimulus = store.recordStimulus({
      kind: "sound",
      urgency: classified.category,
      label: classified.label,
      pos,
      entityId,
      entityRef,
    });
    if (stimulus) onSalientStimulus?.(stimulus);
    return;
  }

  if (kind === "explosion") {
    const x = typeof packet.x === "number" ? packet.x : null;
    const y = typeof packet.y === "number" ? packet.y : null;
    const z = typeof packet.z === "number" ? packet.z : null;
    const pos = x !== null && y !== null && z !== null ? new Vec3(x, y, z) : null;
    if (pos && pos.distanceTo(selfPos) > 40) return;
    const stimulus = store.recordStimulus({
      kind: "explosion",
      urgency: "alert",
      label: "explosion",
      pos,
    });
    if (stimulus) onSalientStimulus?.(stimulus);
    return;
  }

  if (
    kind === "animation" &&
    typeof packet.entityId === "number" &&
    (packet.animation === 0 || packet.animation === 3) &&
    packet.entityId !== bot.entity.id
  ) {
    const entity = bot.entities?.[packet.entityId];
    if (entity?.type === "player" && entity.username && entity.position) {
      if (entity.position.distanceTo(selfPos) <= 14) {
        // Distinguish active melee combat swings from friendly waves.
        const swingingAtHostile = Object.values(bot.entities ?? {}).some(
          (other) =>
            Boolean(other) &&
            other !== entity &&
            other.isValid &&
            other.name &&
            isHostileMob(bot, other.name) &&
            other.position.distanceTo(entity.position) <= 4.8,
        );
        if (!swingingAtHostile) {
          const stimulus = store.recordStimulus({
            kind: "player_swing",
            urgency: "social",
            label: `${entity.username} waved`,
            pos: entity.position.clone(),
            entityId: entity.id,
            entityRef: store.entityRef(entity.id, entity.uuid),
            speaker: entity.username,
          });
          if (stimulus) onSalientStimulus?.(stimulus);
        }
      }
    }
    return;
  }

  if (kind === "spawn_entity" && typeof packet.entityId === "number") {
    const x = typeof packet.x === "number" ? packet.x : null;
    const y = typeof packet.y === "number" ? packet.y : null;
    const z = typeof packet.z === "number" ? packet.z : null;
    if (x === null || y === null || z === null) return;
    const pos = new Vec3(x, y, z);
    if (pos.distanceTo(selfPos) > 14) return;
    const entityTypeId = typeof packet.type === "number" ? packet.type : null;
    const entityDef =
      entityTypeId !== null
        ? (
            getMinecraftRegistry(bot).entities as Record<
              number,
              { name?: string } | undefined
            >
          )?.[entityTypeId]
        : undefined;
    const entityName = entityDef?.name;
    if (entityName && isHostileMob(bot, entityName)) {
      const stimulus = store.recordStimulus({
        kind: "hostile_appeared",
        urgency: "alert",
        label: `${entityName} appeared`,
        pos,
        entityId: packet.entityId,
        entityRef: store.entityRef(packet.entityId),
      });
      if (stimulus) onSalientStimulus?.(stimulus);
    }
  }
}

function ingestEntityCombatMetadata(
  bot: Bot,
  store: ObservationStore,
  entityId: number,
  entries: ReadonlyArray<{ key?: number; value?: unknown }>,
  onSalientStimulus?: (stimulus: SalientStimulus) => void,
  onSelfUpdate?: () => void,
): void {
  const entity = bot.entities?.[entityId];
  const entityName = entity?.name;
  if (!entity || !entityName) return;
  const registry = getMinecraftRegistry(bot);
  const metadataKeys = (
    registry.entitiesByName as Record<string, { metadataKeys?: string[] } | undefined>
  )?.[entityName]?.metadataKeys;
  if (!Array.isArray(metadataKeys) || metadataKeys.length === 0) return;

  const nowMs = Date.now();
  const prev = store.getEntityCombatMeta(entityId);
  const patch: Partial<import("../record/store.js").EntityCombatMeta> = {};
  let creeperJustIgnited = false;

  for (const entry of entries) {
    if (typeof entry.key !== "number" || entry.key < 0 || entry.key >= metadataKeys.length) continue;
    const field = metadataKeys[entry.key];
    const value = entry.value;
    if (field === "swell_dir" && typeof value === "number") {
      patch.creeperSwellDir = value;
      if (value > 0) {
        patch.creeperSwellSinceMs = prev?.creeperSwellSinceMs ?? nowMs;
        if (!prev?.creeperSwellSinceMs) creeperJustIgnited = true;
      } else {
        patch.creeperSwellSinceMs = null;
      }
    } else if (field === "is_ignited" && typeof value === "boolean") {
      patch.creeperIgnited = value;
      if (value && !prev?.creeperIgnited) {
        patch.creeperSwellSinceMs = prev?.creeperSwellSinceMs ?? nowMs;
        creeperJustIgnited = true;
      }
    } else if (field === "is_powered" && typeof value === "boolean") {
      patch.creeperPowered = value;
    } else if (field === "living_entity_flags" && typeof value === "number") {
      const active = (value & 0x01) !== 0;
      patch.handActive = active;
      patch.handActiveSinceMs = active ? (prev?.handActiveSinceMs ?? nowMs) : null;
    } else if (field === "mob_flags" && typeof value === "number") {
      patch.mobAggressive = (value & 0x04) !== 0;
    } else if (field === "is_charging_crossbow" && typeof value === "boolean") {
      patch.pillagerCharging = value;
    } else if (field === "is_charging" && typeof value === "boolean") {
      patch.ghastCharging = value;
    } else if ((field === "creepy" || field === "stared_at") && typeof value === "boolean") {
      if (value) {
        patch.endermanAggro = true;
        store.markProvokedNeutral(entityId, 35_000, nowMs);
      } else if (field === "creepy") {
        patch.endermanAggro = false;
      }
    } else if (field === "client_anger_level" && typeof value === "number") {
      patch.wardenAnger = value;
    } else if (field === "in_ground" && typeof value === "boolean") {
      patch.arrowInGround = value;
    }
  }

  if (Object.keys(patch).length > 0) {
    store.updateEntityCombatMeta(entityId, patch, nowMs);
  }

  if (creeperJustIgnited && bot.entity && entity.position.distanceTo(bot.entity.position) <= 14) {
    const stimulus = store.recordStimulus({
      kind: "creeper_fuse",
      urgency: "alert",
      label: "creeper igniting",
      pos: entity.position.clone(),
      entityId,
      entityRef: store.entityRef(entityId, entity.uuid),
    });
    if (stimulus) onSalientStimulus?.(stimulus);
    onSelfUpdate?.();
  }
}

function ingestDamageEventAttribution(
  bot: Bot,
  store: ObservationStore,
  victimId: number,
  causeId: number | null,
  directId: number | null,
  rawSourcePos: { x?: number; y?: number; z?: number } | undefined,
  onSalientStimulus?: (stimulus: SalientStimulus) => void,
  onSelfUpdate?: () => void,
): void {
  if (!bot.entity) return;
  const nowMs = Date.now();
  const causeEntity = causeId !== null ? bot.entities?.[causeId] : undefined;
  const directEntity = directId !== null ? bot.entities?.[directId] : undefined;
  const attackerEntity = causeEntity ?? directEntity;
  const attackerId = causeId ?? directId;
  const attackerName = attackerEntity?.name ?? attackerEntity?.username ?? null;
  const sourcePos =
    rawSourcePos &&
    typeof rawSourcePos.x === "number" &&
    typeof rawSourcePos.y === "number" &&
    typeof rawSourcePos.z === "number"
      ? new Vec3(rawSourcePos.x, rawSourcePos.y, rawSourcePos.z)
      : attackerEntity?.position?.clone() ?? null;

  if (victimId === bot.entity.id) {
    store.recordSelfDamage({
      atMs: nowMs,
      causeEntityId: causeId,
      causeName: attackerName,
      directEntityId: directId,
      sourcePos,
    });
    if (attackerId !== null && attackerName && PROVOKABLE_NEUTRAL_MOBS.has(attackerName)) {
      store.markProvokedNeutral(attackerId, 35_000, nowMs);
    }
    const stimulus = store.recordStimulus({
      kind: "self_hurt",
      urgency: "alert",
      label: attackerName ? `hit by ${attackerName}` : "took damage",
      pos: sourcePos ?? bot.entity.position.clone(),
      entityId: attackerId ?? undefined,
      entityRef: attackerId !== null ? store.entityRef(attackerId, attackerEntity?.uuid) : null,
    });
    if (stimulus) onSalientStimulus?.(stimulus);
    onSelfUpdate?.();
    return;
  }

  const victim = bot.entities?.[victimId];
  const victimUsername =
    victim?.username ??
    Object.values(bot.players ?? {}).find((p) => p.entity?.id === victimId)?.username ??
    null;
  if (victim && victimUsername && victimUsername !== bot.username) {
    const dist = victim.position.distanceTo(bot.entity.position);
    let resolvedAttackerId = attackerId;
    let resolvedAttackerName = attackerName;
    let resolvedAttackerEntity = attackerEntity;
    // Fallback for Paper plugins that strip `sourceCauseId`: attribute the nearest hostile within 4.2m.
    if (resolvedAttackerId === null) {
      const closestMob = Object.values(bot.entities ?? {})
        .filter(
          (e) =>
            Boolean(e) &&
            e.isValid &&
            e.id !== bot.entity.id &&
            e.id !== victimId &&
            e.name &&
            isHostileMob(bot, e.name) &&
            e.position.distanceTo(victim.position) <= 4.2,
        )
        .sort((a, b) => a.position.distanceTo(victim.position) - b.position.distanceTo(victim.position))[0];
      if (closestMob) {
        resolvedAttackerId = closestMob.id;
        resolvedAttackerName = closestMob.name ?? null;
        resolvedAttackerEntity = closestMob;
      }
    }
    if (dist <= 28 && resolvedAttackerId !== bot.entity.id) {
      store.recordCompanionAttack({
        playerUsername: victimUsername,
        attackerEntityId: resolvedAttackerId,
        attackerName: resolvedAttackerName,
        atMs: nowMs,
        playerPos: victim.position.clone(),
      });
      if (
        resolvedAttackerId !== null &&
        resolvedAttackerName &&
        PROVOKABLE_NEUTRAL_MOBS.has(resolvedAttackerName)
      ) {
        store.markProvokedNeutral(resolvedAttackerId, 35_000, nowMs);
      }
      const stimulus = store.recordStimulus({
        kind: "player_hurt",
        urgency: "alert",
        label: resolvedAttackerName
          ? `${victimUsername} attacked by ${resolvedAttackerName}`
          : `${victimUsername} took damage`,
        pos: victim.position.clone(),
        entityId: resolvedAttackerId ?? victim.id,
        entityRef:
          resolvedAttackerId !== null
            ? store.entityRef(resolvedAttackerId, resolvedAttackerEntity?.uuid)
            : store.entityRef(victim.id, victim.uuid),
        speaker: victimUsername,
      });
      if (stimulus) onSalientStimulus?.(stimulus);
    }
  }
}
