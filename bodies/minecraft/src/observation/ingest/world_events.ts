/**
 * Observation Ingest (`observation/ingest/world_events.ts`) — Mineflayer world event listener
 * writing teammate damage, pickups, sunrise/sunset transitions, low health, and death landmarks
 * into `ObservationStore`.
 *
 * Responsibility: Observe Mineflayer entity/time/health/death events, update `ObservationStore`
 * (`eventLog` and `worldRecord`), and notify callbacks for high-level reporting or action halts.
 * Non-responsibility: Does NOT execute reflexes, stop actions directly, or emit `om-body` alerts.
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import { detectBiomeName, findNearestHostiles } from "../read/sensors.js";
import type { ObservationStore } from "../record/store.js";

export interface WorldEventIngestCallbacks {
  onObservedChange?: () => void;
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
    type?: string;
    username?: string;
    position: { distanceTo: (other: unknown) => number };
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
      store.eventLog.push(`Teammate ${username} just took damage (${distanceMeters.toFixed(1)}m away)!`);
      callbacks.onObservedChange?.();
    }
  };

  const onPlayerCollect = (
    collector: { id?: number },
    collected: { getDroppedItem?: () => { name?: string } | null },
  ) => {
    if (!bot.entity || collector.id !== bot.entity.id) return;
    const droppedItem = collected.getDroppedItem?.();
    if (!droppedItem?.name) return;
    for (const [username, player] of Object.entries(bot.players)) {
      if (username === bot.username || !player.entity) continue;
      if (player.entity.position.distanceTo(bot.entity.position) <= 8) {
        store.eventLog.push(`Picked up ${droppedItem.name} near ${username}`);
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
      const biome = detectBiomeName(bot, bot.entity.position);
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
    if (bot.entity) {
      store.worldRecord.setLandmark(
        "last_death",
        bot.entity.position,
        "death",
        "Dropped gear location",
      );
    }
    store.eventLog.push(
      "Avatar died and respawned; gear location saved as landmark 'last_death'.",
    );
    callbacks.onDeath?.();
  };

  bot.on("entityHurt", onEntityHurt as (...args: unknown[]) => void);
  bot.on("playerCollect", onPlayerCollect as (...args: unknown[]) => void);
  bot.on("time", onTime);
  bot.on("health", onHealth);
  bot.on("death", onDeath);

  const detach = () => {
    bot.off("entityHurt", onEntityHurt as (...args: unknown[]) => void);
    bot.off("playerCollect", onPlayerCollect as (...args: unknown[]) => void);
    bot.off("time", onTime);
    bot.off("health", onHealth);
    bot.off("death", onDeath);
  };
  bot.once("end", detach);
  return detach;
}
