/**
 * Observation Ingest (`observation/ingest/world_events.ts`) — Mineflayer world event listener
 * writing teammate damage, ALL-player item pickups, sunrise/sunset transitions, low health, and
 * death landmarks into `ObservationStore`.
 *
 * Responsibility: Observe Mineflayer entity/time/health/death events, update `ObservationStore`
 * (`eventLog`, `worldRecord`, and `recentCollects`), and notify callbacks for high-level reporting.
 * Non-responsibility: Does NOT execute reflexes, stop actions directly, or emit `om-body` alerts.
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Vec3 } from "vec3";
import type { Bot } from "mineflayer";

import { isContainerBlock } from "../../knowledge/blocks.js";
import { detectBiomeName, findNearestHostiles } from "../read/sensors.js";
import type { ObservationStore, SalientStimulus } from "../record/store.js";

export interface WorldEventIngestCallbacks {
  onObservedChange?: () => void;
  onBodyUpdate?: () => void;
  onSalientStimulus?: (stimulus: SalientStimulus) => void;
  onLowHealth?: (event: { health: number; threatNote: string }) => void;
  onDeath?: () => void;
}

export function attachWorldEventIngest(
  bot: Bot,
  store: ObservationStore,
  callbacks: WorldEventIngestCallbacks = {},
): () => void {
  let lastTeammateHurtCueMs = 0;
  let lastLowHealthAlertMs = 0;
  let lastScenicPhase: string | null = null;

  const onEntityHurt = (entity: {
    id?: number;
    uuid?: string;
    type?: string;
    username?: string;
    position: Vec3;
  }) => {
    if (!bot.entity || !entity || entity === (bot.entity as unknown) || entity.type !== "player") {
      return;
    }
    const username = entity.username;
    if (!username || username === bot.username) return;
    const distanceMeters = entity.position.distanceTo(bot.entity.position);
    const nowMs = unixNowMs();
    if (distanceMeters <= 24 && nowMs - lastTeammateHurtCueMs > 4_000) {
      lastTeammateHurtCueMs = nowMs;
      const stimulus = store.recordStimulus({
        kind: "player_hurt",
        urgency: "alert",
        label: `${username} took damage`,
        pos: entity.position.clone(),
        entityId: entity.id,
        entityRef: typeof entity.id === "number" ? store.entityRef(entity.id, entity.uuid) : null,
        speaker: username,
      });
      if (stimulus) callbacks.onSalientStimulus?.(stimulus);
      store.eventLog.push(
        `Teammate ${username} just took damage (${distanceMeters.toFixed(1)}m away)!`,
      );
      callbacks.onObservedChange?.();
    }
  };

  /** Record pickups for ALL players (enabling deterministic `give` receipt verification) + teammate cue. */
  const onPlayerCollect = (
    collector: { id?: number; username?: string },
    collected: { id?: number; getDroppedItem?: () => { name?: string; count?: number } | null },
  ) => {
    if (!bot.entity) return;
    const droppedItem = collected?.getDroppedItem?.();
    const itemName = droppedItem?.name ?? null;
    const count = typeof droppedItem?.count === "number" ? droppedItem.count : 1;
    const collectorId = typeof collector?.id === "number" ? collector.id : -1;
    let collectorName: string | null = collector?.username ?? null;
    if (!collectorName && collectorId === bot.entity.id) {
      collectorName = bot.username;
    } else if (!collectorName && collectorId >= 0) {
      for (const [uname, player] of Object.entries(bot.players)) {
        if (player.entity?.id === collectorId) {
          collectorName = player.username || uname;
          break;
        }
      }
    }

    const collectFact = {
      collector_id: collectorId,
      collector_name: collectorName,
      item_entity_id: typeof collected?.id === "number" ? collected.id : -1,
      item_name: itemName,
      count,
      at_ms: unixNowMs(),
    };
    store.recordCollect(collectFact);
    store.record("player_collect", collectFact, "client", true);

    if (collectorId !== bot.entity.id || !itemName) return;
    for (const [username, player] of Object.entries(bot.players)) {
      if (username === bot.username || !player.entity) continue;
      if (player.entity.position.distanceTo(bot.entity.position) <= 8) {
        store.eventLog.push(`Picked up ${itemName} near ${username}`);
        callbacks.onObservedChange?.();
        break;
      }
    }
  };

  const onTime = () => {
    if (!bot.entity) return;
    const wrappedTick = (((bot.time?.timeOfDay ?? 0) % 24_000) + 24_000) % 24_000;
    const scenicPhase =
      wrappedTick >= 11_800 && wrappedTick < 13_400
        ? "sunset"
        : wrappedTick >= 23_000 || wrappedTick < 900
          ? "dawn"
          : "other";
    if (scenicPhase !== "other" && scenicPhase !== lastScenicPhase) {
      lastScenicPhase = scenicPhase;
      const biome = detectBiomeName(bot, bot.entity.position, store);
      store.eventLog.push(
        scenicPhase === "sunset"
          ? `Golden sunset starting over ${biome}`
          : `Sunrise breaking over ${biome}`,
      );
    } else if (scenicPhase === "other") {
      lastScenicPhase = "other";
    }
  };

  const onHealth = () => {
    const currentHealth = bot.health ?? 20;
    const nowMs = unixNowMs();
    if (currentHealth <= 8 && nowMs - lastLowHealthAlertMs > 8_000) {
      lastLowHealthAlertMs = nowMs;
      const hostiles = findNearestHostiles(bot, 14);
      const threatNote = hostiles[0]
        ? `nearest hostile: ${hostiles[0].display_name ?? hostiles[0].name} at ${hostiles[0].distance.toFixed(1)}m`
        : "environmental/fall damage";
      store.eventLog.push(`Low health (${Math.round(currentHealth)}/20 HP, ${threatNote})`);
      callbacks.onObservedChange?.();
      callbacks.onLowHealth?.({ health: currentHealth, threatNote });
    }
  };

  const onDeath = () => {
    store.resetBody();
    if (bot.entity) {
      const inventory: Record<string, number> = {};
      for (const item of bot.inventory?.items?.() ?? []) {
        inventory[item.name] = (inventory[item.name] ?? 0) + item.count;
      }
      store.lastDeath = {
        dimension: bot.game?.dimension ?? null,
        pos: bot.entity.position.floored(),
        at: Date.now(),
        inventory,
      };
    }
    store.eventLog.push("Avatar died. Dropped items are unconfirmed.");
    callbacks.onDeath?.();
  };

  const onBlockUpdate = (
    before: { name: string; position: Vec3 } | null,
    after: { name: string } | null,
  ) => {
    if (!before) return;
    const pos = before.position;
    if (bot.entity && pos.distanceTo(bot.entity.position) < 5) callbacks.onBodyUpdate?.();
    const previousRef = store.blockRef(pos);
    const oldState = (before as { stateId?: number }).stateId;
    const newState = (after as { stateId?: number } | null)?.stateId;
    // Paper may coalesce removal and replacement within one tick into an
    // identical state update. Treat the container identity as uncertain.
    const uncertain =
      before.name === after?.name && oldState === newState && isContainerBlock(before.name);
    if (before.name !== after?.name || uncertain) {
      store.worldRecord.forgetContainer(pos);
      store.markBlockReplacement(pos, store.revision + 1);
    } else if (oldState !== newState) {
      store.blockVersion++;
    }
    if (oldState !== newState || before.name !== after?.name || uncertain) {
      store.record(
        "block_update",
        {
          pos,
          ref: store.blockRef(pos),
          previous_ref: previousRef,
          ...(uncertain && { identity_uncertain: true }),
          previous: before.name,
          current: after?.name ?? null,
          previous_state: oldState,
          state: newState,
        },
        "client",
        true,
      );
    }
  };

  const onUnload = (corner: Vec3) => {
    const x = Math.floor(corner.x / 16);
    const z = Math.floor(corner.z / 16);
    if (store.columns.has(x + "," + z)) {
      store.record("unload_chunk", { x, z, requires_detail: true }, "client", true);
    }
    store.unloadColumn(x, z);
  };

  const onRespawn = (packet?: Record<string, unknown>) => {
    const world = (packet?.worldState ?? packet) as Record<string, unknown> | undefined;
    const nextDim =
      typeof world?.name === "string"
        ? world.name
        : typeof world?.worldName === "string"
          ? world.worldName
          : typeof world?.dimension === "string"
            ? world.dimension
            : null;
    const currentDim = store.lastDimension ?? (bot.game?.dimension ?? null);
    // Same-dimension respawn (e.g. dying and respawning in the Overworld) preserves landmarks & known chests.
    if (!nextDim || !currentDim || nextDim !== currentDim) {
      store.worldRecord.reset();
    }
    if (nextDim) store.lastDimension = nextDim;
  };
  bot._client?.on?.("respawn", onRespawn);

  let lastPosition = "";
  const onMove = () => {
    if (!bot.entity) return;
    const { position, yaw, pitch } = bot.entity;
    const pose = [position.x, position.y, position.z, yaw, pitch].join(",");
    if (lastPosition === pose && store.viewAnchor) return;
    lastPosition = pose;
    const previous = store.lastMotion;
    const observedAtMs = Date.now();
    // Compare with the start of the view so a slow pan still registers.
    const anchor = store.viewAnchor;
    if (
      !anchor ||
      Math.cos(yaw - anchor.yaw) < Math.cos(Math.PI / 12) ||
      Math.abs(pitch - anchor.pitch) > Math.PI / 12
    ) {
      store.viewAnchor = { yaw, pitch, sinceMs: observedAtMs };
    }
    store.lastMotion = {
      y: position.y,
      observedAtMs,
      rising:
        !!previous && observedAtMs - previous.observedAtMs < 300 && position.y > previous.y + 0.005,
    };
    callbacks.onBodyUpdate?.();
    store.record(
      "player_motion",
      {
        pos: position,
        yaw,
        pitch,
        entityId: bot.entity.id,
        ref: store.entityRef(bot.entity.id, bot.entity.uuid),
      },
      "client",
      true,
    );
  };
  bot.on("move", onMove);
  bot.on("blockUpdate", onBlockUpdate);
  bot.on("chunkColumnUnload", onUnload);

  const onPlayerPosition = (entity: Bot["entity"]) => {
    if (entity === bot.entity || !entity.position) return;
    if (entity.username) {
      store.worldRecord.recordPlayerSeen(entity.username, entity.position);
      store.record(
        "tracked_player_position",
        {
          entityId: entity.id,
          ref: store.entityRef(entity.id, entity.uuid),
          uuid: entity.uuid,
          username: entity.username,
          pos: entity.position,
        },
        "client",
        true,
      );
    }
  };
  bot.on("entitySpawn", onPlayerPosition);
  bot.on("entityMoved", onPlayerPosition);
  bot.on("entityHurt", onEntityHurt as (...args: unknown[]) => void);
  bot.on("playerCollect", onPlayerCollect as (...args: unknown[]) => void);
  bot.on("time", onTime);
  bot.on("health", onHealth);
  bot.on("death", onDeath);

  const detach = () => {
    bot._client?.off?.("respawn", onRespawn);
    bot.off("move", onMove);
    bot.off("blockUpdate", onBlockUpdate);
    bot.off("chunkColumnUnload", onUnload);

    bot.off("entitySpawn", onPlayerPosition);
    bot.off("entityMoved", onPlayerPosition);
    bot.off("entityHurt", onEntityHurt as (...args: unknown[]) => void);
    bot.off("playerCollect", onPlayerCollect as (...args: unknown[]) => void);
    bot.off("time", onTime);
    bot.off("health", onHealth);
    bot.off("death", onDeath);
  };
  bot.once("end", detach);
  return detach;
}
