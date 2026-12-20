/**
 * Observation Ingest (`observation/ingest/packet_world.ts`) — World transition, portal pairing,
 * vehicle passenger/destroy sync, chunk/biome/light updates, scoreboard, map patch, and plugin
 * channel packet handlers.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { parseLightMaskBigInt as lightMask } from "../../shared/light_compat.js";
import { clearMountedVehicle, getMountedVehicle } from "../../shared/mineflayer_ext.js";
import { decodeBiomeColumn } from "../decode/biomes.js";
import { extractComponentPlainText } from "../decode/text.js";
import type { ObservationStore } from "../record/store.js";

export function handlePositionPacket(
  store: ObservationStore,
  packet: Record<string, unknown>,
  onSelfUpdate?: () => void,
  bot?: Bot,
  relocated?: () => void,
): void {
  const previous = bot?.entity?.position;
  const value = (key: "x" | "y" | "z", bit: number) => {
    const flags = packet.flags;
    const relative =
      typeof flags === "number"
        ? (flags & bit) !== 0
        : Boolean((flags as Record<string, boolean> | undefined)?.[key]);
    return Number(packet[key]) + (relative ? (previous?.[key] ?? NaN) : 0);
  };
  const position = new Vec3(value("x", 1), value("y", 2), value("z", 4));
  const valid = [position.x, position.y, position.z].every(Number.isFinite);
  if (valid && store.mobility.transit.position(position, previous) === "relocation" && bot?.entity) {
    store.mobility.transit.invalidate(bot.entities, bot.entity.id);
    store.mobility.companion.reset();
    store.mobility.obstacles.clear();
    store.combat.resetForBody();
    store.viewAnchor = null;
    store.neighborhoodCache = null;
    relocated?.();
  }
  store.positionCorrection++;
  store.previousAir = null;
  store.lastMotion = null;
  const dep = store.mobility.pendingPortalDeparture;
  if (dep?.arrivedDimension && Date.now() - dep.atMs <= 18_000 && valid) {
    store.mobility.pendingPortalDeparture = null;
    const arrivalPos = position.floored();
    const arrivedDim = dep.arrivedDimension;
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
  onSelfUpdate?.();
}

export function handleSetPassengersPacket(
  bot: Bot,
  packet: Record<string, unknown>,
  onSelfUpdate?: () => void,
  store?: ObservationStore,
): void {
  if (!bot.entity) return;
  // Mineflayer 4.39.0 bug fix: on dismount, Java 1.9-1.21.4 sends
  // `set_passengers { entityId: vehicle.id, passengers: [] }`. Mineflayer only checks
  // `passengers.includes(bot.entity.id)`, so `bot.vehicle` stays stuck non-null forever!
  const curVehicle = getMountedVehicle(bot);
  const passengers = Array.isArray(packet.passengers) ? (packet.passengers as number[]) : [];
  const id = Number(packet.entityId);
  const seat = passengers.indexOf(bot.entity.id);
  if (seat >= 0 && bot.entities[id]?.position) {
    store?.mobility.transit.board(bot.entities[id]!, seat, bot.entity.position);
    onSelfUpdate?.();
  } else if (id === -1 || seat < 0) {
    store?.mobility.transit.detach(id === -1 ? (curVehicle?.id ?? -1) : id, true);
  }
  if (curVehicle && Number(packet.entityId) === curVehicle.id && !passengers.includes(bot.entity.id)) {
    clearMountedVehicle(bot);
    bot.emit("dismount" as never, curVehicle as never);
    onSelfUpdate?.();
  }
}

/** Unified single `entity_destroy` handler covering vehicle unmount, self body reset, and tracking. */
export function handleEntityDestroyPacket(
  bot: Bot,
  store: ObservationStore,
  packet: Record<string, unknown>,
  onSelfUpdate?: () => void,
): void {
  if (!Array.isArray(packet.entityIds)) return;
  const ids = packet.entityIds as number[];
  const curVehicle = getMountedVehicle(bot);
  if (curVehicle && ids.includes(curVehicle.id)) {
    clearMountedVehicle(bot);
    bot.emit("dismount" as never, curVehicle as never);
    onSelfUpdate?.();
  }
  if (bot.entity && ids.includes(bot.entity.id)) store.resetBody();
  const removed = ids.map((id) => ({
    id,
    ref: store.entityRef(id),
    pos: bot.entities[id]?.position,
  }));
  store.record("entity_destroy", { entityIds: ids, removed }, "server", true);
  for (const id of ids) {
    store.trackedEntities.delete(id);
    store.combat.clearEntityState(id);
    store.mobility.transit.detach(id, false);
    store.mobility.transit.refresh(id);
  }
}

export function handleWorldTransitionPacket(
  bot: Bot,
  store: ObservationStore,
  kind: "respawn" | "login",
  packet: Record<string, unknown>,
): void {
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
    world.hashedSeed != null ? `${String(nextDim ?? "")}/${String(world.hashedSeed)}` : null;
  const sameWorldRespawn =
    kind === "respawn" &&
    ((nextIdentity !== null &&
      store.worldIdentity !== null &&
      nextIdentity === store.worldIdentity) ||
      (nextIdentity === null &&
        nextDim !== null &&
        store.lastDimension !== null &&
        nextDim === store.lastDimension));
  const copyMeta = Number(packet.copyMetadata ?? 0);
  const preserveInventory = sameWorldRespawn && (copyMeta & 0x01) !== 0;
  const prevDimension =
    store.lastDimension ?? (typeof bot.game?.dimension === "string" ? bot.game.dimension : null);
  const isDimensionChange =
    kind === "respawn" && nextDim !== null && prevDimension !== null && nextDim !== prevDimension;
  const pendingDep = store.mobility.pendingPortalDeparture;
  const priorPortalDep =
    pendingDep && Date.now() - pendingDep.atMs <= 18_000
      ? pendingDep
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
  store.mobility.transit.enter(isDimensionChange ? "dimension" : kind);
  if (nextIdentity !== null) store.worldIdentity = nextIdentity;
  if (nextDim !== null) store.lastDimension = nextDim;
  if (kind === "respawn" && bot.entity) {
    clearMountedVehicle(bot);
    store.trackedEntities.set(bot.entity.id, store.revision + 1);
    if (isDimensionChange && priorPortalDep && nextDim) {
      // Defer recording arrival coords until the server's post-respawn `position` packet
      // delivers the exact new-dimension portal coordinates!
      store.mobility.pendingPortalDeparture = {
        ...priorPortalDep,
        arrivedDimension: nextDim,
      };
    }
  }
}

export function handleChunkOrLightPacket(
  bot: Bot,
  store: ObservationStore,
  kind: string,
  packet: Record<string, unknown>,
): boolean {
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
      store.markLocalBlockDirtyAtChunk(x, z, bot.entity?.position);
    } else {
      store.columns.delete(key);
      store.blockVersion++;
      store.markLocalBlockDirtyAtChunk(x, z, bot.entity?.position);
    }
    return true;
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
    return true;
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
    return true;
  }

  return false;
}

/** Refreshes local block/warehouse observation caches when a nearby block entity (e.g. sign text) updates. */
export function handleTileEntityDataPacket(
  bot: Bot,
  store: ObservationStore,
  packet?: Record<string, unknown>,
): void {
  store.blockVersion++;
  const loc = packet?.location as { x?: unknown; y?: unknown; z?: unknown } | undefined;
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

export function applyScoreboardPacket(
  store: ObservationStore,
  kind: string,
  data: Record<string, unknown>,
): void {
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

export function applyMapPatch(
  store: ObservationStore,
  packet: Record<string, unknown>,
  data: Record<string, unknown>,
): void {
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
export function recordPluginMessage(
  store: ObservationStore,
  packet: Record<string, unknown>,
): void {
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
  const names: string[] = Buffer.isBuffer(packet.data)
    ? packet.data.toString("utf8").split("\0")
    : Array.isArray(packet.data) && packet.data.every(value=>typeof value==="string") ? [...packet.data] : [];
  // Paper can terminate its registration list with a NUL after the final channel.
  if (names.at(-1) === "") names.pop();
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
