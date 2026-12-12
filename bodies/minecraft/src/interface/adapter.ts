/**
 * Interface (`interface/adapter.ts`) — Thin `om-body/0-beta` `BodyAdapter` shell assembling
 * the POMDP subsystems (`connection/`, `observation/`, `projection/`, `action/`, `policy/`,
 * `interface/`).
 *
 * Responsibility: Wire `MinecraftSession`, `ObservationStore` + ingest hooks, `projectPerceptionFrame`,
 * `BodyArbiter`, `CerebellumExecutor`, `BreathingReflex`, `dispatchMinecraftTool`, `BodyReporter`,
 * vision capture, perception cadence throttling, and watchdog supervision.
 * Non-responsibility: Does NOT implement game sensing, salience scoring, motor skills, connection
 * protocols, or alert debouncing inline.
 */

import {
  type BinaryMediaAttachment,
  BodyAdapter,
  type BodyExecuteAck,
  type BodyExecuteCommand,
  type BodyHandshake,
  type BodyHandshakeAck,
  type BodyInvokeToolCommand,
  type BodySenseRequest,
  type BodySessionHandle,
  type BodyControlCommand,
  type SenseResponse,
  type ToolCancelToken,
  type ToolResponse,
  unixNowMs,
} from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import { BodyArbiter } from "../action/arbiter.js";
import { UnreachableBlocks } from "../action/reachability.js";
import { BlueprintBuilder } from "../action/skills/building.js";
import { sendCommandAndCapture } from "../action/skills/chat.js";
import { attachDoorNavigationHelper } from "../action/skills/navigation.js";
import { ProfileStore } from "../connection/profiles.js";
import { MinecraftSession } from "../connection/session.js";
import { extractDisconnectReason } from "../observation/decode/text.js";
import { ChatIngest } from "../observation/ingest/chat.js";
import { attachPacketIngest } from "../observation/ingest/packets.js";
import { attachWorldEventIngest } from "../observation/ingest/world_events.js";
import { listedPlayerNames } from "../observation/read/entities.js";
import { detectBiomeName } from "../observation/read/sensors.js";
import { ObservationStore } from "../observation/record/store.js";
import {
  startPrismarineViewer,
  type ViewerCameraMode,
  type ViewerHandle,
} from "../observation/view/viewer.js";
import { readServerOverview } from "../observation/read/server.js";
import { MinecraftVisionCapturer, resolveRequestedStreams } from "../observation/view/vision.js";
import {
  dispatchMinecraftTool,
  type JoinServerParams,
  type MinecraftToolHost,
} from "../policy/brain/tools.js";
import { CerebellumExecutor } from "../policy/cerebellum/executor.js";
import { filterTabuOptions, OptionHistory } from "../policy/cerebellum/option_history.js";
import { BreathingReflex } from "../policy/reflex/reflex.js";
import { readWorldSnapshot } from "../observation/read/snapshot.js";
import { projectPerceptionFrame } from "../projection/perception_frame.js";
import { SecretRedactor } from "../shared/redaction.js";
import { sleepAbortable } from "../shared/timing.js";
import { buildHandshake } from "./handshake.js";
import { BodyReporter } from "./reporting.js";

export interface MinecraftAdapterOptions {
  bodyId?: string;
  profilesFile?: string;
  viewerPort?: number;
  firstPerson?: boolean;
  defaultCamera?: ViewerCameraMode;
  enableVision?: boolean;
  chromeBin?: string;
  watchdogMs?: number;
  povCaptureFn?: () => Promise<Buffer | null>;
  logger?: (message: string) => void;
}

export class MinecraftBodyAdapter extends BodyAdapter implements MinecraftToolHost {
  private readonly bodyId: string;
  private readonly redactor = new SecretRedactor();
  private readonly observationStore: ObservationStore;
  private readonly arbiter = new BodyArbiter(this.control);
  private readonly optionHistory = new OptionHistory();
  private readonly unreachableBlocks = new UnreachableBlocks();
  private readonly blueprints = new BlueprintBuilder();
  private readonly cerebellum: CerebellumExecutor;
  private readonly reporter: BodyReporter;
  private readonly chatIngest: ChatIngest;
  private readonly session: MinecraftSession;
  private readonly viewerPort?: number;
  private readonly defaultCamera: ViewerCameraMode;
  private readonly enableVision: boolean;
  private readonly visionCapturer: MinecraftVisionCapturer;
  private readonly watchdogMs: number;
  private readonly povCaptureFn?: () => Promise<Buffer | null>;
  private readonly log: (message: string) => void;

  private viewer: ViewerHandle | null = null;
  private detachPacketIngest: (() => void) | null = null;
  private detachBotHooks: Array<() => void> = [];
  private sequence = 0;
  private lastCommandAtMs = 0;
  private checkBreathing?: () => void;
  private lastGiftTossAtMs = 0;
  private lastPerceptionEmitMs = 0;
  private minPerceptionIntervalMs = 200;
  private activeSession: BodySessionHandle | null = null;

  constructor(options: MinecraftAdapterOptions = {}) {
    super();
    this.bodyId = options.bodyId ?? "minecraft";
    this.observationStore = new ObservationStore({ redactor: this.redactor });
    this.cerebellum = new CerebellumExecutor(this.arbiter, this.optionHistory);
    this.viewerPort = options.viewerPort;
    this.defaultCamera =
      options.defaultCamera ?? (options.firstPerson ? "first_person" : "overview");
    this.enableVision = options.enableVision ?? true;
    this.watchdogMs = options.watchdogMs ?? 20_000;
    this.povCaptureFn = options.povCaptureFn;
    this.log =
      options.logger ??
      ((message) => console.error(`[om-body-minecraft] ${this.redactor.scrub(message)}`));
    this.visionCapturer = new MinecraftVisionCapturer({
      chromeBin: options.chromeBin,
      logger: (message) => this.log(`vision: ${message}`),
    });
    this.reporter = new BodyReporter({
      getBot: () => this.session.getBot(),
      getActiveSession: () => this.activeSession,
      getActiveOptionId: () => this.arbiter.getActiveOptionId(),
      log: (message) => this.log(message),
    });
    this.chatIngest = new ChatIngest(this.observationStore, this.redactor, {
      isAuthHandshakeInProgress: () => this.session.isAuthHandshakeInProgress(),
      onPlayerMessage: ({ formattedLine }) => {
        this.reporter.queuePlayerChat(formattedLine);
        void this.emitPerceptionIfReady();
      },
      onSystemNotice: ({ kind, text }) => {
        this.reporter.queueSystemNotice(kind, text);
      },
      onObservedChange: () => {
        void this.emitPerceptionIfReady();
      },
    });
    this.session = new MinecraftSession(new ProfileStore(options.profilesFile), this.redactor, {
      formatDisconnectReason: extractDisconnectReason,
      onBeforeSpawn: (bot) => {
        this.observationStore.clearConnectionState();
        this.detachPacketIngest?.();
        this.detachPacketIngest = attachPacketIngest(
          bot,
          this.observationStore,
          this.redactor,
          () => this.checkBreathing?.(),
        );
      },
      onSpawned: (bot) => {
        this.control.invalidate();
        this.arbiter.lastInterruption = null;
        this.optionHistory.reset();
        this.unreachableBlocks.clear();
        this.blueprints.clear();
        this.observationStore.worldRecord.setLandmark(
          "spawn",
          bot.entity.position,
          "spawn",
          "Initial spawn point",
        );
        this.wireBotHooks(bot);
      },
      onAuthHandshakeFinished: () => {
        this.reporter.clearSystemNoticeTimer();
      },
      onAfterAuth: async (bot) => ({ viewerUrl: await this.ensureViewerStarted(bot) }),
      onWillDisconnect: (bot) => {
        this.control.invalidate();
        this.cerebellum.stop(bot);
        this.reporter.clearPendingTimers();
        this.observationStore.clearConnectionState();
        this.detachAllHooks(true);
        this.visionCapturer.close();
        if (this.viewer) {
          this.viewer.close();
          this.viewer = null;
        }
      },
      onUnexpectedDisconnect: (previousServer, detail) => {
        this.reporter.reportUnexpectedDisconnect(previousServer, detail);
      },
      log: (message) => this.log(message),
    });
  }

  getViewer(): ViewerHandle | null {
    return this.viewer;
  }

  getSession(): MinecraftSession {
    return this.session;
  }

  buildHandshake(): BodyHandshake {
    return buildHandshake(this.bodyId);
  }

  getBot(): Bot | null {
    return this.session.getBot();
  }

  getServerLabel(): string | null {
    return this.session.getServerLabel();
  }

  getObservationStore(): ObservationStore {
    return this.observationStore;
  }

  getArbiter(): BodyArbiter {
    return this.arbiter;
  }

  getUnreachableBlocks(): UnreachableBlocks {
    return this.unreachableBlocks;
  }

  getBlueprints(): BlueprintBuilder {
    return this.blueprints;
  }

  listSavedProfiles(): string[] {
    return this.session.listSavedProfiles();
  }

  getRedactor(): SecretRedactor {
    return this.redactor;
  }

  getOnlinePlayers(): string[] {
    const bot = this.session.getBot();
    return bot ? listedPlayerNames(bot) : [];
  }

  isVisionReady(): boolean {
    return this.enableVision && this.visionCapturer.isAvailable();
  }

  getLastDisconnectReason(): string | null {
    return this.session.getLastDisconnectReason();
  }

  notifyGiftTossed(): void {
    this.lastGiftTossAtMs = unixNowMs();
  }

  prunePlayerChatCues(): void {
    this.observationStore.eventLog.prunePlayerChat();
  }

  sendCommandAndCapture(command: string, maxWaitMs = 650): Promise<string[]> {
    return sendCommandAndCapture(
      this.session.getBot(),
      command,
      this.chatIngest,
      this.redactor,
      maxWaitMs,
    );
  }

  handleIncomingPlayerChat(username: string, message: string, channel: "chat" | "whisper"): void {
    this.chatIngest.handleIncomingPlayerChat(this.session.getBot(), username, message, channel);
  }

  handleIncomingSystemMessage(rawMessage: string, messagePosition?: string): void {
    this.chatIngest.handleIncomingSystemMessage(this.session.getBot(), rawMessage, messagePosition);
  }

  pushCue(text: string, isPlayerChat = false): void {
    this.observationStore.eventLog.push(text, isPlayerChat);
  }

  async onExecute(command: BodyExecuteCommand): Promise<BodyExecuteAck> {
    if (
      command.control_revision !== this.control.revision ||
      command.source_perception_sequence > this.sequence
    ) {
      return {
        sequence: command.sequence,
        status: "stale_dropped",
        reason: "The decision's observation is no longer valid.",
      };
    }
    if (this.control.held) {
      return {
        sequence: command.sequence,
        status: "safety_rejected",
        reason: "Control is on hold.",
      };
    }
    const revisionStatus = this.cerebellum.advanceDirectiveRevision(
      command.directive_revision,
      this.unreachableBlocks,
    );
    if (revisionStatus === "stale") {
      return {
        sequence: command.sequence,
        status: "stale_dropped",
        reason: `stale directive_revision ${command.directive_revision} < ${this.cerebellum.getDirectiveRevision()}`,
      };
    }
    this.lastCommandAtMs = unixNowMs();

    const bot = this.session.getBot();
    if (!bot || !bot.entity) {
      return {
        sequence: command.sequence,
        status: "safety_rejected",
        reason: "Minecraft Body is in Lobby (not connected to a server)",
      };
    }

    if (command.payload.mode !== "discrete") {
      return {
        sequence: command.sequence,
        status: "safety_rejected",
        reason: `unsupported payload mode '${command.payload.mode}'`,
      };
    }

    const disposition = this.cerebellum.executeOption(
      bot,
      command.payload.option_id,
      command.payload.axis_choices,
      command.directive_revision,
      {
        worldRecord: this.observationStore.worldRecord,
        unreachable: this.unreachableBlocks,
        blueprints: this.blueprints,
        onActionFinished: (optionId, ok, detail) => {
          this.log(`tactic ${ok ? "ok" : "fail"}: ${optionId} (${detail})`);
          void this.emitPerceptionIfReady();
        },
        onCue: (text) => this.pushCue(text),
        onGiftTossed: () => {
          this.lastGiftTossAtMs = unixNowMs();
        },
        onCombatSwing: (targetPos) => {
          this.viewer?.notifyCombatSwing(targetPos);
        },
        onArrowShot: (from, to) => {
          this.viewer?.notifyArrowShot(from, to);
        },
      },
    );

    return {
      sequence: command.sequence,
      status: disposition === "deferred" ? "deferred" : "accepted",
    };
  }

  async onControl(command: BodyControlCommand): Promise<void> {
    this.cerebellum.updateDirectiveRevisionOnStop(command.directive_revision);
    this.cerebellum.stop(this.session.getBot());
    this.log(`Body control (${command.mode}): ${command.reason}`);
  }

  async onSense(request: BodySenseRequest): Promise<SenseResponse> {
    const sequence = ++this.sequence;
    const perception = this.buildCurrentPerceptionFrame(sequence);
    const bot = this.session.getBot();

    const attachments: BinaryMediaAttachment[] = [];
    if (request.include_media && bot && bot.entity) {
      const requestedStreams = resolveRequestedStreams(request.stream_ids);
      const { connection, world, revision } = this.observationStore;
      const started = unixNowMs();
      if (
        requestedStreams.length > 0 &&
        this.enableVision &&
        this.viewer &&
        this.visionCapturer.isAvailable()
      ) {
        const biome = detectBiomeName(bot, bot.entity.position, this.observationStore);
        const capturedFrames = await this.visionCapturer
          .captureStreams(bot, this.viewer, requestedStreams, biome)
          .catch(() => []);
        for (const frame of capturedFrames) {
          attachments.push({
            frameId: `mc_${frame.streamId}_${sequence}_${unixNowMs()}`,
            streamId: frame.streamId,
            sequence,
            timestampMs: unixNowMs(),
            mime: "image/jpeg",
            payload: frame.jpeg,
            width: frame.width,
            height: frame.height,
          });
        }
      }
      if (
        attachments.length === 0 &&
        this.povCaptureFn &&
        requestedStreams.includes("pov_first_person")
      ) {
        const jpegBuffer = await this.povCaptureFn().catch(() => null);
        if (jpegBuffer && jpegBuffer.byteLength > 0) {
          const fallbackStream = "pov_first_person";
          attachments.push({
            frameId: `mc_${fallbackStream}_${sequence}_${unixNowMs()}`,
            streamId: fallbackStream,
            sequence,
            timestampMs: unixNowMs(),
            mime: "image/jpeg",
            payload: jpegBuffer,
            width: 960,
            height: 540,
          });
        }
      }
      const changed =
        bot !== this.session.getBot() ||
        connection !== this.observationStore.connection ||
        world !== this.observationStore.world;
      if (changed) attachments.length = 0;
      (perception.state as Record<string, unknown>).media = {
        requested: requestedStreams,
        captured: attachments.map((frame) => frame.streamId),
        started_at_ms: started,
        ended_at_ms: unixNowMs(),
        start_revision: revision,
        end_revision: this.observationStore.revision,
        world_changed: changed,
      };
    }
    return { perception, attachments };
  }

  async onInvokeTool(
    command: BodyInvokeToolCommand,
    session: BodySessionHandle,
    cancelToken: ToolCancelToken,
  ): Promise<ToolResponse> {
    const result = await dispatchMinecraftTool(command, this, session, cancelToken);
    if (
      command.tool_name === "act" ||
      command.tool_name === "chat" ||
      (!result.is_error &&
        (command.tool_name === "pin_waypoint" ||
          command.tool_name === "design_blueprint" ||
          command.tool_name === "join_server"))
    ) {
      void this.emitPerceptionIfReady(true);
    }
    return { result };
  }

  async onDisconnected(reason: string): Promise<void> {
    this.activeSession = null;
    this.reporter.clearPendingTimers();
    // Losing the controller leaves an unlocked local ascent under its own deadline.
    // Losing the Minecraft connection always stops the whole body in onWillDisconnect.
    if (!this.arbiter.isReflexActive() || !this.control.allowsLocalProtection) {
      this.cerebellum.stop(this.session.getBot());
    }
    this.visionCapturer.close();
    this.log(`O-Machine transport disconnected (${reason}). Remote actions stopped.`);
  }

  async runBackground(
    ack: BodyHandshakeAck,
    session: BodySessionHandle,
    stopSignal: AbortSignal,
  ): Promise<void> {
    this.activeSession = session;
    const rateHz = Math.min(Math.max(1, ack.negotiated_max_rate_hz), 5);
    this.minPerceptionIntervalMs = Math.max(200, Math.round(1000 / rateHz));
    const connectedHeartbeatMs = 900;
    const lobbyIntervalMs = 2_000;

    while (!stopSignal.aborted) {
      const nowMs = unixNowMs();
      const bot = this.session.getBot();

      if (
        bot &&
        this.lastCommandAtMs > 0 &&
        !this.arbiter.isBrainActionActive() &&
        !this.arbiter.isReflexActive() &&
        this.arbiter.getActiveExecution() !== null &&
        nowMs - this.lastCommandAtMs > this.watchdogMs
      ) {
        this.cerebellum.stop(bot);
        this.log(`System-0 watchdog halted tactics after ${this.watchdogMs}ms without commands.`);
      }

      const emitted = await this.emitPerceptionIfReady(true);
      if (!emitted) break;

      const waitMs = bot && bot.entity ? connectedHeartbeatMs : lobbyIntervalMs;
      await sleepAbortable(waitMs, stopSignal);
    }
  }

  async emitPerceptionIfReady(force = false): Promise<boolean> {
    const session = this.activeSession;
    if (!session) return false;
    const nowMs = unixNowMs();
    if (!force && nowMs - this.lastPerceptionEmitMs < this.minPerceptionIntervalMs) {
      return true;
    }
    this.lastPerceptionEmitMs = nowMs;

    const frame = this.buildCurrentPerceptionFrame(++this.sequence);
    try {
      await session.emitPerception(frame);
      return true;
    } catch {
      return false;
    }
  }

  async joinServer(
    params: JoinServerParams,
    onProgress: (message: string) => Promise<void>,
  ): Promise<Record<string, unknown>> {
    const result = await this.session.connect(params, onProgress);
    const { bot, serverLabel, authMode, authMe, viewerUrl } = result;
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
      food: bot.food ?? null,
      ...readServerOverview(this.observationStore, this.getOnlinePlayers()),
      server_recipe_count: this.observationStore.serverRecipes.size(),
      vision_ready: this.isVisionReady(),
      viewer_url: viewerUrl,
    };
  }

  async leaveServer(reason = "requested by Brain"): Promise<string> {
    return this.session.disconnect(reason);
  }

  private buildCurrentPerceptionFrame(sequence: number) {
    const bot = this.session.getBot();
    const blueprintProgress = bot && bot.entity ? this.blueprints.evaluateProgress(bot) : null;
    const recentOutcomes = this.optionHistory.getRecentOutcomes(
      6,
      this.cerebellum.getDirectiveRevision(),
      35_000,
    );
    return projectPerceptionFrame({
      controlRevision: this.control.revision,
      snapshot: readWorldSnapshot({
        sequence,
        bot,
        serverLabel: this.session.getServerLabel(),
        store: this.observationStore,
      }),
      blueprintProgress,
      activeExecution: this.arbiter.getActiveExecution(),
      interruption: this.arbiter.lastInterruption
        ? { ...this.arbiter.lastInterruption }
        : undefined,
      recentOutcomes,
      lastGiftTossAtMs: this.lastGiftTossAtMs,
      redactor: this.redactor,
      filterOptions: (candidates, nowMs) =>
        filterTabuOptions(candidates, this.optionHistory, nowMs),
    });
  }

  private async ensureViewerStarted(bot: Bot): Promise<string | null> {
    const shouldStartViewer =
      this.viewerPort !== undefined || (this.enableVision && this.visionCapturer.isAvailable());
    if (!shouldStartViewer || this.viewer) {
      return this.viewer?.url ?? null;
    }
    try {
      this.viewer = await startPrismarineViewer(bot, this.viewerPort ?? 0, this.defaultCamera, 6);
      this.log(
        `3D prismarine-viewer active at ${this.viewer.url} (default=${this.defaultCamera}, vision=${this.enableVision && this.visionCapturer.isAvailable() ? "ready" : "off"})`,
      );
      if (this.enableVision && this.visionCapturer.isAvailable()) {
        this.visionCapturer.warmUp(this.viewer);
      }
      return this.viewer.url;
    } catch (error) {
      this.log(
        `prismarine-viewer start skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private detachAllHooks(includePacketIngest: boolean): void {
    for (const detach of this.detachBotHooks) {
      detach();
    }
    this.detachBotHooks = [];
    if (includePacketIngest && this.detachPacketIngest) {
      this.detachPacketIngest();
      this.detachPacketIngest = null;
    }
  }

  private wireBotHooks(bot: Bot): void {
    this.detachAllHooks(false);
    const reflex = new BreathingReflex(this.arbiter, this.observationStore);
    let queued = false;
    const schedule = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (this.checkBreathing !== schedule || this.session.isAuthHandshakeInProgress()) return;
        this.arbiter.recordMovement(bot);
        const revision = this.control.revision;
        reflex.update(bot);
        if (this.control.revision !== revision)
          setImmediate(() => {
            if (this.checkBreathing === schedule) void this.emitPerceptionIfReady();
          });
      });
    };
    this.checkBreathing = schedule;
    const timer = setInterval(schedule, 250);
    const onRespawn = () => {
      this.control.invalidate();
      this.cerebellum.stop(bot);
      this.arbiter.lastInterruption = null;
      schedule();
    };
    bot._client.on("respawn", onRespawn);
    this.detachBotHooks = [
      attachDoorNavigationHelper(bot),
      () => {
        clearInterval(timer);
        this.checkBreathing = undefined;
        bot._client.off("respawn", onRespawn);
      },
      this.chatIngest.attach(bot),
      attachWorldEventIngest(bot, this.observationStore, {
        onBodyUpdate: schedule,
        onObservedChange: () => {
          void this.emitPerceptionIfReady();
        },
        onLowHealth: ({ health, threatNote }) => {
          this.reporter.reportLowHealth(health, threatNote);
        },
        onDeath: () => {
          this.cerebellum.stop(bot);
          this.control.invalidate();
          this.reporter.reportDeath();
        },
      }),
    ];
  }
}
