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
import { getArmorSlotKind } from "../../knowledge/combat.js";
import { PROVOKABLE_NEUTRAL_MOBS } from "../../knowledge/entities.js";
import { formatHealthValue, getEntityMaxHealth } from "../../shared/mineflayer_ext.js";
import { readInventory } from "../read/inventory.js";
import { detectBiomeName } from "../read/sensors.js";
import { findNearestHostiles } from "../read/threats.js";
import type { ObservationStore, SalientStimulus } from "../record/store.js";

export interface WorldEventIngestCallbacks {
  onObservedChange?: () => void;
  onBodyUpdate?: () => void;
  onSalientStimulus?: (stimulus: SalientStimulus) => void;
  onLowHealth?: (event: { health: number; maxHealth: number; threatNote: string }) => void;
  onDeath?: () => void;
}

const LOW_HEALTH_CONFIRM_DELAY_MS = 120;

export function attachWorldEventIngest(
  bot: Bot,
  store: ObservationStore,
  callbacks: WorldEventIngestCallbacks = {},
): () => void {
  const lastTeammateHurtByPlayerMs = new Map<string, number>();
  let lastLowHealthAlertMs = 0;
  let lastObservedHealth = bot.health ?? 20;
  let lowHealthConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  let lastScenicPhase: string | null = null;

  const onEntityHurt = (
    entity: {
      id?: number;
      uuid?: string;
      type?: string;
      username?: string;
      position: Vec3;
    },
    source?: { id?: number; uuid?: string; name?: string; username?: string } | null,
  ) => {
    if (!bot.entity || !entity || entity === (bot.entity as unknown) || entity.type !== "player") {
      return;
    }
    const username = entity.username;
    if (!username || username === bot.username) return;
    const distanceMeters = entity.position.distanceTo(bot.entity.position);
    const nowMs = unixNowMs();
    const attackerName = source?.name ?? source?.username ?? null;
    if (source && typeof source.id === "number" && source.id !== bot.entity.id) {
      store.combat.recordCompanionAttack({
        playerUsername: username,
        attackerEntityId: source.id,
        attackerName,
        atMs: nowMs,
        playerPos: entity.position.clone(),
      });
      if (attackerName && PROVOKABLE_NEUTRAL_MOBS.has(attackerName)) {
        store.combat.markProvokedNeutral(source.id, 35_000, nowMs);
      }
    }
    const lastCue = lastTeammateHurtByPlayerMs.get(username) ?? 0;
    if (distanceMeters <= 24 && nowMs - lastCue > 3_000) {
      lastTeammateHurtByPlayerMs.set(username, nowMs);
      const stimulus = store.recordStimulus({
        kind: "player_hurt",
        urgency: "alert",
        label: attackerName ? `${username} attacked by ${attackerName}` : `${username} took damage`,
        pos: entity.position.clone(),
        entityId: typeof source?.id === "number" ? source.id : entity.id,
        entityRef:
          typeof source?.id === "number"
            ? store.entityRef(source.id, source.uuid)
            : typeof entity.id === "number"
              ? store.entityRef(entity.id, entity.uuid)
              : null,
        speaker: username,
      });
      if (stimulus) callbacks.onSalientStimulus?.(stimulus);
      store.eventLog.push(
        attackerName
          ? `Teammate ${username} was attacked by ${attackerName} (${distanceMeters.toFixed(1)}m away)!`
          : `Teammate ${username} just took damage (${distanceMeters.toFixed(1)}m away)!`,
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

  const captureLoadoutSnapshot = () => {
    const fullInv = readInventory(bot, store.inventory);
    const inventory: Record<string, number> = {};
    for (const stack of fullInv.carried) {
      inventory[stack.name] = (inventory[stack.name] ?? 0) + stack.count;
    }
    const armor: NonNullable<import("../record/store.js").LastDeathRecord["armor"]> = {};
    for (const piece of fullInv.armor) {
      if (!piece) continue;
      inventory[piece.name] = (inventory[piece.name] ?? 0) + 1;
      const slotKey = getArmorSlotKind(piece.name) ?? String(piece.slot ?? piece.name);
      armor[slotKey] = {
        name: piece.name,
        enchants: piece.enchants,
        durability_pct: piece.durability_pct,
      };
    }
    const offhand = fullInv.offhand
      ? {
          name: fullInv.offhand.name,
          count: fullInv.offhand.count,
          enchants: fullInv.offhand.enchants,
          durability_pct: fullInv.offhand.durability_pct,
        }
      : null;
    if (offhand) {
      inventory[offhand.name] = (inventory[offhand.name] ?? 0) + offhand.count;
    }
    return { inventory, armor, offhand };
  };

  const maybeCacheAliveInventory = () => {
    if (!bot.entity || (bot.health ?? 0) <= 0) return;
    const snap = captureLoadoutSnapshot();
    const total = Object.values(snap.inventory).reduce((acc, n) => acc + n, 0);
    if (total > 0) {
      store.combat.recordAliveLoadout({ atMs: Date.now(), total, ...snap });
    }
  };

  const cancelPendingLowHealthAlert = () => {
    if (lowHealthConfirmTimer) {
      clearTimeout(lowHealthConfirmTimer);
      lowHealthConfirmTimer = null;
    }
  };

  const onHealth = () => {
    const currentHealth = bot.health ?? 20;
    if (currentHealth > 0) maybeCacheAliveInventory();
    const tookDamage = currentHealth < lastObservedHealth - 0.1;
    lastObservedHealth = currentHealth;
    const nowMs = unixNowMs();
    if (tookDamage) {
      callbacks.onObservedChange?.();
    }
    const maxHealth = getEntityMaxHealth(bot);
    const lowThreshold = Math.min(8, maxHealth * 0.4);
    if (currentHealth <= 0 || currentHealth > lowThreshold) {
      // Fatal `0 HP` is handled by `onDeath` (`avatar_died`); healthy rebounds cancel transient 1-tick glitches.
      cancelPendingLowHealthAlert();
      return;
    }
    if (nowMs - lastLowHealthAlertMs <= 8_000 || lowHealthConfirmTimer) {
      return;
    }
    lowHealthConfirmTimer = setTimeout(() => {
      lowHealthConfirmTimer = null;
      if (!bot.entity) return;
      const settledHealth = bot.health ?? 20;
      const settledMax = getEntityMaxHealth(bot);
      const settledThreshold = Math.min(8, settledMax * 0.4);
      if (settledHealth <= 0 || settledHealth > settledThreshold) return;
      const confirmNowMs = unixNowMs();
      if (confirmNowMs - lastLowHealthAlertMs <= 8_000) return;
      lastLowHealthAlertMs = confirmNowMs;
      const hostiles = findNearestHostiles(bot, 14, store);
      const threatNote = hostiles[0]
        ? `nearest hostile: ${hostiles[0].display_name ?? hostiles[0].name} at ${hostiles[0].distance.toFixed(1)}m`
        : "environmental/fall damage";
      store.eventLog.push(
        `Low health (${formatHealthValue(settledHealth)}/${formatHealthValue(settledMax)} HP, ${threatNote})`,
      );
      callbacks.onObservedChange?.();
      callbacks.onLowHealth?.({ health: settledHealth, maxHealth: settledMax, threatNote });
    }, LOW_HEALTH_CONFIRM_DELAY_MS);
  };

  const onDeath = () => {
    cancelPendingLowHealthAlert();
    store.resetBody();
    if (bot.entity) {
      const liveSnap = captureLoadoutSnapshot();
      const nowMs = Date.now();
      const liveTotal = Object.values(liveSnap.inventory).reduce((acc, n) => acc + n, 0);
      // Paper 1.21.4 and grave plugins (e.g. AxGraves) can send `set_slot` clearing armor/inventory
      // 1-2 packets BEFORE `update_health(0)` fires `death`; picking the 2.5s peak alive loadout
      // preserves all 4 armor slots + offhand + carried items cleanly.
      const peak = store.combat.getPeakRecentAliveLoadout(nowMs, 2_500);
      const snap = peak && peak.total > liveTotal ? peak : liveSnap;
      const deathPos = bot.entity.position.floored();
      store.lastDeath = {
        dimension: bot.game?.dimension ?? null,
        pos: deathPos,
        at: nowMs,
        inventory: { ...snap.inventory },
        armor: { ...snap.armor },
        offhand: snap.offhand ? { ...snap.offhand } : null,
        cause: store.lastDeathCause,
        recovered: false,
        despawnAtMs: nowMs + 300_000,
      };
      store.worldRecord.setLandmark(
        "last_death",
        deathPos,
        "death",
        store.lastDeathCause ?? "Last death location",
      );
    }
    store.eventLog.push("Avatar died. Full inventory + armor + offhand snapshot saved at death landmark.");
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
  const invEmitter = bot.inventory as unknown as {
    on?: (event: string, fn: (...args: unknown[]) => void) => void;
    off?: (event: string, fn: (...args: unknown[]) => void) => void;
  } | null;
  const onUpdateSlot = () => maybeCacheAliveInventory();
  invEmitter?.on?.("updateSlot", onUpdateSlot);
  bot.on("entitySpawn", onPlayerPosition);
  bot.on("entityMoved", onPlayerPosition);
  bot.on("entityHurt", onEntityHurt as (...args: unknown[]) => void);
  bot.on("playerCollect", onPlayerCollect as (...args: unknown[]) => void);
  bot.on("time", onTime);
  bot.on("health", onHealth);
  bot.on("death", onDeath);

  const detach = () => {
    cancelPendingLowHealthAlert();
    invEmitter?.off?.("updateSlot", onUpdateSlot);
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
