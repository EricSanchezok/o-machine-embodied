/**
 * Interface Lifecycle Helpers (`interface/lifecycle.ts`) — Media capture during `onSense` and
 * post-respawn `keepInventory` reconciliation extracted from `interface/adapter.ts`.
 */

import { type BinaryMediaAttachment, unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import { readInventory } from "../observation/read/inventory.js";
import { detectBiomeName } from "../observation/read/sensors.js";
import type { ObservationStore } from "../observation/record/store.js";
import {
  startPrismarineViewer,
  type ViewerCameraMode,
  type ViewerHandle,
} from "../observation/view/viewer.js";
import {
  type MinecraftVisionCapturer,
  resolveRequestedStreams,
} from "../observation/view/vision.js";
import type { WorldProject } from "./project.js";

export async function captureSenseMedia(options: {
  bot: Bot;
  getLiveBot: () => Bot | null;
  store: ObservationStore;
  streamIds: readonly string[] | undefined;
  provisionalSeq: number;
  enableVision: boolean;
  viewer: ViewerHandle | null;
  visionCapturer: MinecraftVisionCapturer;
  povCaptureFn?: () => Promise<Buffer | null>;
}): Promise<{ attachments: BinaryMediaAttachment[]; mediaInfo: Record<string, unknown> }> {
  const {
    bot,
    getLiveBot,
    store,
    streamIds,
    provisionalSeq,
    enableVision,
    viewer,
    visionCapturer,
    povCaptureFn,
  } = options;
  const attachments: BinaryMediaAttachment[] = [];
  const requestedStreams = resolveRequestedStreams(streamIds ?? []);
  const { connection, world, revision: startRevision } = store;
  const started = unixNowMs();

  if (requestedStreams.length > 0 && enableVision && viewer && visionCapturer.isAvailable()) {
    const biome = detectBiomeName(bot, bot.entity.position, store);
    const capturedFrames = await visionCapturer
      .captureStreams(bot, viewer, requestedStreams, biome)
      .catch(() => []);
    for (const frame of capturedFrames) {
      attachments.push({
        frameId: `mc_${frame.streamId}_${provisionalSeq}_${unixNowMs()}`,
        streamId: frame.streamId,
        sequence: provisionalSeq,
        timestampMs: unixNowMs(),
        mime: "image/jpeg",
        payload: frame.jpeg,
        width: frame.width,
        height: frame.height,
      });
    }
  }
  if (attachments.length === 0 && povCaptureFn && requestedStreams.includes("pov_first_person")) {
    const jpegBuffer = await povCaptureFn().catch(() => null);
    if (jpegBuffer && jpegBuffer.byteLength > 0) {
      const fallbackStream = "pov_first_person";
      attachments.push({
        frameId: `mc_${fallbackStream}_${provisionalSeq}_${unixNowMs()}`,
        streamId: fallbackStream,
        sequence: provisionalSeq,
        timestampMs: unixNowMs(),
        mime: "image/jpeg",
        payload: jpegBuffer,
        width: 960,
        height: 540,
      });
    }
  }

  const changed = bot !== getLiveBot() || connection !== store.connection || world !== store.world;
  if (changed) attachments.length = 0;

  return {
    attachments,
    mediaInfo: {
      requested: requestedStreams,
      captured: attachments.map((frame) => frame.streamId),
      started_at_ms: started,
      ended_at_ms: unixNowMs(),
      start_revision: startRevision,
      end_revision: store.revision,
      world_changed: changed,
    },
  };
}

/**
 * Reconciles `keepInventory` after respawn inventory packets settle so we never chase an empty
 * corpse site when all gear was preserved on death.
 */
export function reconcileKeepInventoryAfterRespawn(
  bot: Bot,
  store: ObservationStore,
  project: WorldProject,
): void {
  const death = store.lastDeath;
  if (!death || death.recovered || !bot.entity) return;
  const expectedEntries = Object.entries(death.inventory);
  // Never mark an empty death snapshot as `keepInventory` (otherwise we would erase `last_death`!).
  if (expectedEntries.length === 0) return;
  const inv = readInventory(bot, store.inventory);
  const totalNow: Record<string, number> = { ...inv.totals };
  for (const piece of inv.armor) totalNow[piece.name] = (totalNow[piece.name] ?? 0) + 1;
  if (inv.offhand) {
    totalNow[inv.offhand.name] = (totalNow[inv.offhand.name] ?? 0) + inv.offhand.count;
  }
  let missing = 0;
  for (const [name, expectedCount] of expectedEntries) {
    if ((totalNow[name] ?? 0) < expectedCount) {
      missing += expectedCount - (totalNow[name] ?? 0);
    }
  }
  if (missing === 0) {
    death.recovered = true;
    store.worldRecord.removeLandmark("last_death");
    project.remember(store);
  }
}

export async function startViewerIfEnabled(options: {
  bot: Bot;
  currentViewer: ViewerHandle | null;
  viewerPort?: number;
  defaultCamera: ViewerCameraMode;
  enableVision: boolean;
  visionCapturer: MinecraftVisionCapturer;
  log: (message: string) => void;
}): Promise<ViewerHandle | null> {
  const { bot, currentViewer, viewerPort, defaultCamera, enableVision, visionCapturer, log } =
    options;
  const shouldStartViewer =
    viewerPort !== undefined || (enableVision && visionCapturer.isAvailable());
  if (!shouldStartViewer || currentViewer) {
    return currentViewer;
  }
  try {
    const viewer = await startPrismarineViewer(bot, viewerPort ?? 0, defaultCamera, 6);
    log(
      `3D prismarine-viewer active at ${viewer.url} (default=${defaultCamera}, vision=${enableVision && visionCapturer.isAvailable() ? "ready" : "off"})`,
    );
    if (enableVision && visionCapturer.isAvailable()) {
      visionCapturer.warmUp(viewer);
    }
    return viewer;
  } catch (error) {
    log(
      `prismarine-viewer start skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}
