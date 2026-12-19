/**
 * Interface Lifecycle Helpers (`interface/lifecycle.ts`) — Media capture during `onSense` and
 * post-respawn `keepInventory` reconciliation extracted from `interface/adapter.ts`.
 */

import {
  type BinaryMediaAttachment,
  type BodyProjectionContext,
  unixNowMs,
} from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import type { SessionConnectResult } from "../connection/session.js";
import { readServerOverview } from "../observation/read/server.js";
import { getEntityMaxHealth } from "../shared/mineflayer_ext.js";
import type { AttentionController } from "../action/attention.js";
import type { BlueprintBuilder } from "../action/skills/building/building.js";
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
import { SURVIVES_WORLD_TRANSITION_SET, type AtomicActionName, type BlueprintProgress } from "../shared/actions.js";
import type { WorldProject } from "./project.js";

export async function captureSenseMedia(options: {
  bot: Bot;
  getLiveBot: () => Bot | null;
  store: ObservationStore;
  streamIds: readonly string[] | undefined;
  auxiliary?: boolean;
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
  const requestedStreams = resolveRequestedStreams(streamIds ?? [])
    .filter(id => options.auxiliary || id === "pov_first_person");
  const generation = store.views.generation;
  const cameras: Record<string, unknown> = {};
  const { connection, world, revision: startRevision } = store;
  const started = unixNowMs();

  if (requestedStreams.length > 0 && enableVision && viewer && visionCapturer.isAvailable()) {
    const biome = detectBiomeName(bot, bot.entity.position, store);
    const capturedFrames = await visionCapturer
      .captureStreams(bot, viewer, requestedStreams, biome)
      .catch(() => []);
    for (const frame of capturedFrames) {
      cameras[frame.streamId] = frame.eye ?? { auxiliary: true };
      attachments.push({
        frameId: `mc_${frame.streamId}_${provisionalSeq}_${unixNowMs()}`,
        streamId: frame.streamId,
        sequence: provisionalSeq,
        timestampMs: frame.eye?.capturedAtMs ?? unixNowMs(),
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

  const changed = generation !== store.views.generation || bot !== getLiveBot() || connection !== store.connection || world !== store.world;
  if (changed) attachments.length = 0;

  return {
    attachments,
    mediaInfo: {
      requested: requestedStreams,
      cameras: changed ? {} : cameras,
      coverage: !changed && attachments.length ? viewer?.coverage?.() : undefined,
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
  maps?: ObservationStore["maps"];
  horizon?: import("../observation/view/horizon.js").HorizonOptions;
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
    const viewer = await startPrismarineViewer(bot, viewerPort ?? 0, defaultCamera, 6, options.maps, options.horizon);
    log(
      `3D prismarine-viewer active at ${viewer.url} (default=${defaultCamera}, vision=${enableVision && visionCapturer.isAvailable() ? "ready" : "off"})`,
    );
    return viewer;
  } catch (error) {
    log(
      `prismarine-viewer start skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

const STATIONARY_HOLD_VERBS = new Set(["hold", "away", "shoot", "reposition", "retreat"]);

/** True when the active directive pins posture/work so ambient idle drift should stay paused. */
export function isPinnedHoldAssignment(
  assignmentParams: Record<string, unknown> | null | undefined,
): boolean {
  if (!assignmentParams) return false;
  const allowedList = Array.isArray(assignmentParams["allowed"])
    ? (assignmentParams["allowed"] as string[])
    : null;
  return (
    Boolean(assignmentParams["once"]) ||
    assignmentParams["build_revision"] !== undefined ||
    assignmentParams["destination"] !== undefined ||
    (allowedList !== null &&
      allowedList.length > 0 &&
      allowedList.includes("hold") &&
      allowedList.every((k) => STATIONARY_HOLD_VERBS.has(k)))
  );
}

/**
 * Evaluates active blueprint progress and auto-archives it once 100% matched with 0 scaffolds and
 * no pending `until.built` directive milestone, preventing finished structures from nagging on
 * subsequent player/teammate renovations.
 */
export function evaluateActiveBlueprintProgress(options: {
  bot: Bot;
  store: ObservationStore;
  blueprints: BlueprintBuilder;
  project: WorldProject;
  assignment: BodyProjectionContext | null | undefined;
}): BlueprintProgress | null {
  const { bot, store, blueprints, project, assignment } = options;
  const progress = blueprints.evaluateProgress(bot, store);
  if (!progress) return null;
  if (progress.complete && progress.unknown === 0 && progress.scaffoldCount === 0) {
    const params = assignment?.params as
      | { build_revision?: number; until?: { built?: boolean } }
      | undefined;
    const activeBuiltUntil =
      Boolean(params?.until?.built) &&
      params?.build_revision === progress.revision &&
      (assignment?.expires_at_ms ?? Infinity) > unixNowMs();
    if (!activeBuiltUntil) {
      blueprints.markCompleted();
      project.saveDesign(blueprints);
      return null;
    }
  }
  return progress;
}

/** Formats the structured response returned by `join_server`. */
export function buildJoinServerSummary(options: {
  result: SessionConnectResult;
  store: ObservationStore;
  onlinePlayers: string[];
  visionReady: boolean;
}): Record<string, unknown> {
  const { bot, serverLabel, authMode, authMe, viewerUrl } = options.result;
  const position = bot.entity.position;
  return {
    connected: true,
    server: serverLabel,
    username: bot.username,
    version: bot.version,
    auth_mode: authMode,
    authme_action: authMe.actionTaken,
    authme_note: authMe.note,
    pos: { x: position.x, y: position.y, z: position.z },
    health: bot.health ?? null,
    max_health: getEntityMaxHealth(bot),
    food: bot.food ?? null,
    ...readServerOverview(options.store, options.onlinePlayers),
    server_recipe_count: options.store.serverRecipes.size(),
    vision_ready: options.visionReady,
    viewer_url: viewerUrl,
  };
}

/** 20Hz idle glance stepper while no active Cerebellum or Brain motor action owns the head. */
export class IdleGlanceStepper {
  private timer: ReturnType<typeof setInterval> | null = null;

  start(bot: Bot, attention: AttentionController, shouldContinue: () => boolean): void {
    attention.step(bot, { step: null, isMoving: false, mode: "hold" }, 50);
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (!shouldContinue()) {
        this.stop();
        return;
      }
      attention.step(bot, { step: null, isMoving: false, mode: "hold" }, 50);
    }, 50);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

/** Handles Minecraft respawn events: invalidates control, stops non-persistent actions, and reconciles keepInventory. */
export function attachRespawnHandler(options: {
  bot: Bot;
  getLiveBot: () => Bot | null;
  invalidateControl: () => void;
  getActiveOptionId: () => string | null;
  stopCerebellum: () => void;
  clearLastInterruption: () => void;
  onWorldTransition: () => void;
  store: ObservationStore;
  project: WorldProject;
  scheduleReflex: () => void;
}): () => void {
  const { bot } = options;
  const onRespawn = () => {
    options.invalidateControl();
    const activeId = options.getActiveOptionId() ?? "";
    const activeBrainVerb = activeId.startsWith("brain:")
      ? activeId.slice("brain:".length).split(":")[0]
      : "";
    if (!SURVIVES_WORLD_TRANSITION_SET.has(activeBrainVerb as AtomicActionName)) {
      options.stopCerebellum();
    }
    options.clearLastInterruption();
    queueMicrotask(() => {
      if (options.getLiveBot() === bot) options.onWorldTransition();
    });
    setTimeout(() => {
      if (options.getLiveBot() === bot) {
        reconcileKeepInventoryAfterRespawn(bot, options.store, options.project);
      }
    }, 650);
    options.scheduleReflex();
  };
  bot._client.on("respawn", onRespawn);
  return () => {
    bot._client.off("respawn", onRespawn);
  };
}
