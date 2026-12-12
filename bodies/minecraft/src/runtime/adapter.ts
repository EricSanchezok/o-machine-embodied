/**
 * Layer 4 (`runtime/adapter.ts`) — Top-level `MinecraftBodyAdapter` lifecycle shell assembling
 * Layers 0–4 (`protocol/`, `perception/`, `motor/`, `control/`, `runtime/`).
 *
 * Manages Mineflayer connection lifecycle (`joinServer`/`leaveServer`), event hook attachment,
 * `om-body/0-alpha` transport callbacks (`onExecute`, `onStop`, `onSense`, `onInvokeTool`,
 * `runBackground`), watchdog supervision, and delegates chat/system notices to `chat_bridge.ts`.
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
  type BodyStopCommand,
  type SenseResponse,
  type ToolCancelToken,
  type ToolResponse,
  unixNowMs,
} from "@omachine/body-sdk";
import mineflayer, { type Bot } from "mineflayer";
import collectBlockPkg from "mineflayer-collectblock";
import pathfinderPkg from "mineflayer-pathfinder";
import pvpPkg from "mineflayer-pvp";
import toolPkg from "mineflayer-tool";

import { UnreachableBlocks } from "../action/reachability.js";
import { BlueprintBuilder } from "../action/skills/building.js";
import { attachDoorNavigationHelper } from "../action/skills/navigation.js";
import { attachLocalReflexes } from "../control/reflex.js";
import { MinecraftTactics } from "../control/tactics.js";
import {
  dispatchMinecraftTool,
  type JoinServerParams,
  type MinecraftToolHost,
} from "../control/tools.js";
import { extractDisconnectReason } from "../observation/decode/text.js";
import { attachInventorySyncGuard } from "../observation/ingest/inventory_resync.js";
import { attachPacketIngest } from "../observation/ingest/packets.js";
import { attachWorldEventIngest } from "../observation/ingest/world_events.js";
import { detectBiomeName } from "../observation/read/sensors.js";
import { ObservationStore } from "../observation/record/store.js";
import {
  startPrismarineViewer,
  type ViewerCameraMode,
  type ViewerHandle,
} from "../observation/view/viewer.js";
import { MinecraftVisionCapturer, resolveRequestedStreams } from "../observation/view/vision.js";
import { WorldMemory } from "../perception/memory.js";
import { projectPerceptionFrame } from "../projection/perception_frame.js";
import {
  performAuthMeHandshake,
  ProfileStore,
  type ServerProfile,
} from "../protocol/auth.js";
import { SecretRedactor } from "../shared/redaction.js";
import { sleepAbortable } from "../shared/timing.js";
import { MinecraftChatBridge } from "./chat_bridge.js";
import { buildHandshake } from "./handshake.js";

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
  private readonly profiles: ProfileStore;
  private readonly redactor = new SecretRedactor();
  private readonly memory = new WorldMemory();
  private readonly observationStore: ObservationStore;
  private readonly unreachableBlocks = new UnreachableBlocks();
  private readonly blueprints = new BlueprintBuilder();
  private readonly tactics = new MinecraftTactics();
  private readonly chatBridge: MinecraftChatBridge;
  private readonly viewerPort?: number;
  private readonly defaultCamera: ViewerCameraMode;
  private readonly enableVision: boolean;
  private readonly visionCapturer: MinecraftVisionCapturer;
  private readonly watchdogMs: number;
  private readonly povCaptureFn?: () => Promise<Buffer | null>;
  private readonly log: (message: string) => void;

  private bot: Bot | null = null;
  private viewer: ViewerHandle | null = null;
  private detachReflexes: (() => void) | null = null;
  private detachInventorySync: (() => void) | null = null;
  private detachDoorNavigation: (() => void) | null = null;
  private detachPacketIngest: (() => void) | null = null;
  private detachChatIngest: (() => void) | null = null;
  private detachWorldEvents: (() => void) | null = null;
  private serverLabel: string | null = null;
  private sequence = 0;
  private lastDirectiveRevision = 0;
  private lastCommandAtMs = 0;
  private lastGiftTossAtMs = 0;
  private lastPerceptionEmitMs = 0;
  private minPerceptionIntervalMs = 200;
  private activeSession: BodySessionHandle | null = null;

  private lastKickReason: string | null = null;
  private lastDisconnectReason: string | null = null;
  private intentionalDisconnect = false;
  private authHandshakeInProgress = false;

  constructor(options: MinecraftAdapterOptions = {}) {
    super();
    this.bodyId = options.bodyId ?? "minecraft";
    this.profiles = new ProfileStore(options.profilesFile);
    this.observationStore = new ObservationStore({
      redactor: this.redactor,
      worldRecord: this.memory,
    });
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
    this.chatBridge = new MinecraftChatBridge({
      getBot: () => this.bot,
      getActiveSession: () => this.activeSession,
      getObservationStore: () => this.observationStore,
      getRedactor: () => this.redactor,
      getActiveOptionId: () => this.tactics.getActiveExecution(this.bot)?.action_id ?? null,
      isAuthHandshakeInProgress: () => this.authHandshakeInProgress,
      requestPerceptionEmit: () => {
        void this.emitPerceptionIfReady();
      },
      log: (message) => this.log(message),
    });
  }

  getViewer(): ViewerHandle | null {
    return this.viewer;
  }

  buildHandshake(): BodyHandshake {
    return buildHandshake(this.bodyId);
  }

  getBot(): Bot | null {
    return this.bot;
  }

  getServerLabel(): string | null {
    return this.serverLabel;
  }

  getMemory(): WorldMemory {
    return this.memory;
  }

  getObservationStore(): ObservationStore {
    return this.observationStore;
  }

  getUnreachableBlocks(): UnreachableBlocks {
    return this.unreachableBlocks;
  }

  getBlueprints(): BlueprintBuilder {
    return this.blueprints;
  }

  getProfiles(): ProfileStore {
    return this.profiles;
  }

  getRedactor(): SecretRedactor {
    return this.redactor;
  }

  getAvailableCommands(): { commands: string[]; totalCount: number } {
    return this.observationStore.getAvailableCommands();
  }

  getOnlinePlayers(): string[] {
    if (!this.bot?.players) return [];
    return Object.keys(this.bot.players)
      .filter((name) => Boolean(name && name.trim()))
      .sort((a, b) => a.localeCompare(b));
  }

  isVisionReady(): boolean {
    return this.enableVision && this.visionCapturer.isAvailable();
  }

  getLastDisconnectReason(): string | null {
    return this.lastDisconnectReason;
  }

  notifyGiftTossed(): void {
    this.lastGiftTossAtMs = unixNowMs();
  }

  prunePlayerChatCues(): void {
    this.observationStore.eventLog.prunePlayerChat();
  }

  async runBrainAction<T>(
    label: string,
    action: (isCancelled: () => boolean) => Promise<T>,
    externalCancelled?: () => boolean,
  ): Promise<T> {
    if (!this.bot || !this.bot.entity) {
      throw new Error(
        "You are in the lobby. A server connection is required to play.",
      );
    }
    return this.tactics.runBrainAction(this.bot, label, action, externalCancelled);
  }

  sendCommandAndCapture(command: string, maxWaitMs = 650): Promise<string[]> {
    return this.chatBridge.sendCommandAndCapture(command, maxWaitMs);
  }

  handleIncomingPlayerChat(username: string, message: string, channel: "chat" | "whisper"): void {
    this.chatBridge.handleIncomingPlayerChat(username, message, channel);
  }

  handleIncomingSystemMessage(rawMessage: string, messagePosition?: string): void {
    this.chatBridge.handleIncomingSystemMessage(rawMessage, messagePosition);
  }

  pushCue(text: string, isPlayerChat = false): void {
    this.observationStore.eventLog.push(text, isPlayerChat);
  }

  async onExecute(command: BodyExecuteCommand): Promise<BodyExecuteAck> {
    if (command.directive_revision < this.lastDirectiveRevision) {
      return {
        sequence: command.sequence,
        status: "stale_dropped",
        reason: `stale directive_revision ${command.directive_revision} < ${this.lastDirectiveRevision}`,
      };
    }
    if (command.directive_revision > this.lastDirectiveRevision) {
      this.memory.clearTabu();
      this.unreachableBlocks.clear();
    }
    this.lastDirectiveRevision = command.directive_revision;
    this.lastCommandAtMs = unixNowMs();

    if (!this.bot || !this.bot.entity) {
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

    this.tactics.executeOption(
      this.bot,
      command.payload.option_id,
      command.payload.axis_choices,
      command.directive_revision,
      {
        worldRecord: this.observationStore.worldRecord,
        unreachable: this.unreachableBlocks,
        blueprints: this.blueprints,
        onActionFinished: (optionId, ok, detail, revision) => {
          this.memory.recordOutcome(optionId, ok, detail, revision);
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

    return { sequence: command.sequence, status: "accepted" };
  }

  async onStop(command: BodyStopCommand): Promise<void> {
    if (command.directive_revision > this.lastDirectiveRevision) {
      this.lastDirectiveRevision = command.directive_revision;
    }
    this.tactics.stopAll(this.bot);
    this.log(`System-0 stopped (${command.mode}): ${command.reason}`);
  }

  private buildCurrentPerceptionFrame(sequence: number) {
    const blueprintProgress =
      this.bot && this.bot.entity ? this.blueprints.evaluateProgress(this.bot) : null;
    const recentOutcomes = this.memory.getRecentOutcomes(6, this.lastDirectiveRevision, 35_000);
    return projectPerceptionFrame({
      sequence,
      bot: this.bot,
      serverLabel: this.serverLabel,
      store: this.observationStore,
      blueprintProgress,
      activeExecution: this.tactics.getActiveExecution(this.bot),
      recentOutcomes,
      lastGiftTossAtMs: this.lastGiftTossAtMs,
      redactor: this.redactor,
      filterOptions: (candidates, nowMs) =>
        candidates.filter((option) => !this.memory.isTabu(option.id, nowMs)),
    });
  }

  async onSense(request: BodySenseRequest): Promise<SenseResponse> {
    const sequence = ++this.sequence;
    const perception = this.buildCurrentPerceptionFrame(sequence);

    const attachments: BinaryMediaAttachment[] = [];
    if (request.include_media && this.bot && this.bot.entity) {
      const requestedStreams = resolveRequestedStreams(request.stream_ids);
      if (this.enableVision && this.viewer && this.visionCapturer.isAvailable()) {
        const biome = detectBiomeName(this.bot, this.bot.entity.position);
        const capturedFrames = await this.visionCapturer.captureStreams(
          this.bot,
          this.viewer,
          requestedStreams,
          biome,
        );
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
      if (attachments.length === 0 && this.povCaptureFn && requestedStreams.length > 0) {
        const jpegBuffer = await this.povCaptureFn().catch(() => null);
        if (jpegBuffer && jpegBuffer.byteLength > 0) {
          const fallbackStream = requestedStreams[0] ?? "pov_first_person";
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
    this.chatBridge.clearPendingTimers();
    this.tactics.stopAll(this.bot);
    this.visionCapturer.close();
    this.log(`O-Machine transport disconnected (${reason}); tactics halted safely.`);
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

      if (
        this.bot &&
        this.lastCommandAtMs > 0 &&
        !this.tactics.isBrainActionActive() &&
        this.tactics.getActiveExecution(this.bot) !== null &&
        nowMs - this.lastCommandAtMs > this.watchdogMs
      ) {
        this.tactics.stopAll(this.bot);
        this.log(`System-0 watchdog halted tactics after ${this.watchdogMs}ms without commands.`);
      }

      const emitted = await this.emitPerceptionIfReady(true);
      if (!emitted) break;

      const waitMs = this.bot && this.bot.entity ? connectedHeartbeatMs : lobbyIntervalMs;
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

    const sequence = ++this.sequence;
    const frame = this.buildCurrentPerceptionFrame(sequence);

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
    const savedProfile = params.profile ? this.profiles.get(params.profile) : undefined;
    if (params.profile && !savedProfile) {
      throw new Error(`Saved Minecraft server profile '${params.profile}' not found.`);
    }

    const host = params.host ?? savedProfile?.host;
    if (!host) {
      throw new Error("join_server requires 'host' (or a saved 'profile' name).");
    }
    const port = params.port ?? savedProfile?.port ?? 25565;
    const username = params.username ?? savedProfile?.username ?? "OMachineBot";
    const auth = params.auth ?? savedProfile?.auth ?? "offline";
    const version = params.version ?? savedProfile?.version;
    const password = params.server_password ?? savedProfile?.server_password;

    if (password) {
      this.redactor.register(password);
    }

    if (params.save_profile) {
      const profileToSave: ServerProfile = {
        host,
        port,
        username,
        auth,
        version,
        server_password: password,
      };
      this.profiles.save(params.save_profile, profileToSave);
    }

    if (this.bot) {
      await this.leaveServer("switching server");
    }

    await onProgress(`Connecting to ${host}:${port} as ${username} (auth=${auth})...`);

    const bot = mineflayer.createBot({
      host,
      port,
      username,
      auth,
      version: version || undefined,
      hideErrors: false,
      onMsaCode: (data: { user_code?: string; verification_uri?: string; message?: string }) => {
        const notice =
          data.message ??
          `Microsoft Login Required: open ${data.verification_uri ?? "https://microsoft.com/link"} and enter code ${data.user_code ?? ""}`;
        void onProgress(notice);
      },
    });

    bot.loadPlugin(pathfinderPkg.pathfinder);
    bot.loadPlugin(collectBlockPkg.plugin);
    bot.loadPlugin(pvpPkg.plugin);
    bot.loadPlugin(toolPkg.plugin);

    this.observationStore.clearConnectionState();
    this.lastKickReason = null;
    this.lastDisconnectReason = null;
    this.intentionalDisconnect = false;

    this.detachPacketIngest?.();
    this.detachPacketIngest = attachPacketIngest(bot, this.observationStore, this.redactor);

    const earlyMessages: string[] = [];
    const onEarlyMessage = (message: string) => {
      earlyMessages.push(message);
      if (earlyMessages.length > 20) earlyMessages.shift();
    };
    bot.on("messagestr", onEarlyMessage);

    await new Promise<void>((resolve, reject) => {
      const spawnTimeout = setTimeout(() => {
        detachSpawnListeners();
        try {
          bot.quit("spawn timeout");
        } catch {
          // Ignore quit errors on timeout.
        }
        reject(new Error(`Timed out waiting to spawn on ${host}:${port}`));
      }, 25_000);

      const onSpawn = () => {
        detachSpawnListeners();
        resolve();
      };
      const onError = (error: Error) => {
        detachSpawnListeners();
        reject(error);
      };
      const onKicked = (reason: unknown) => {
        detachSpawnListeners();
        const detail = this.redactor.scrub(extractDisconnectReason(reason));
        this.lastDisconnectReason = detail;
        reject(new Error(`Kicked by server: ${detail}`));
      };
      const detachSpawnListeners = () => {
        clearTimeout(spawnTimeout);
        bot.off("spawn", onSpawn);
        bot.off("error", onError);
        bot.off("kicked", onKicked);
      };

      bot.once("spawn", onSpawn);
      bot.once("error", onError);
      bot.once("kicked", onKicked);
    });

    this.bot = bot;
    this.serverLabel = `${host}:${port}`;
    this.observationStore.eventLog.clear();
    this.memory.reset();
    this.unreachableBlocks.clear();
    this.blueprints.clear();
    this.memory.setLandmark("spawn", bot.entity.position, "spawn", "Initial spawn point");
    this.wireBotEvents(bot);

    let authMeResult = {
      authenticated: true,
      actionTaken: "none" as "none" | "registered" | "logged_in" | "already_logged_in",
      note: "No server_password provided.",
    };
    if (password) {
      await onProgress("Completing AuthMe authentication silently...");
      bot.off("messagestr", onEarlyMessage);
      this.authHandshakeInProgress = true;
      try {
        authMeResult = await performAuthMeHandshake(
          bot,
          password,
          this.redactor,
          8_000,
          earlyMessages,
        );
      } finally {
        this.authHandshakeInProgress = false;
      }
      this.chatBridge.clearSystemNoticeTimer();
      if (!authMeResult.authenticated) {
        await this.leaveServer("AuthMe authentication failed");
        throw new Error(authMeResult.note);
      }
    } else {
      bot.off("messagestr", onEarlyMessage);
    }

    let viewerUrl: string | null = null;
    const shouldStartViewer =
      this.viewerPort !== undefined || (this.enableVision && this.visionCapturer.isAvailable());
    if (shouldStartViewer && !this.viewer) {
      try {
        this.viewer = await startPrismarineViewer(
          bot,
          this.viewerPort ?? 0,
          this.defaultCamera,
          6,
        );
        viewerUrl = this.viewer.url;
        this.log(
          `3D prismarine-viewer active at ${viewerUrl} (default=${this.defaultCamera}, vision=${this.enableVision && this.visionCapturer.isAvailable() ? "ready" : "off"})`,
        );
        if (this.enableVision && this.visionCapturer.isAvailable()) {
          this.visionCapturer.warmUp(this.viewer);
        }
      } catch (error) {
        this.log(
          `prismarine-viewer start skipped: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const position = bot.entity.position;
    const { commands: availableCommands, totalCount: totalCommands } =
      this.observationStore.getAvailableCommands();
    return {
      connected: true,
      server: this.serverLabel,
      username: bot.username,
      version: bot.version,
      auth_mode: auth,
      authme_action: authMeResult.actionTaken,
      authme_note: authMeResult.note,
      pos: { x: Math.round(position.x), y: Math.round(position.y), z: Math.round(position.z) },
      health: Math.round(bot.health ?? 20),
      food: Math.round(bot.food ?? 20),
      online_players: this.getOnlinePlayers(),
      available_commands: availableCommands,
      total_commands: totalCommands,
      server_recipe_count: this.observationStore.serverRecipes.size(),
      vision_ready: this.isVisionReady(),
      viewer_url: viewerUrl,
    };
  }

  async leaveServer(reason = "requested by Brain"): Promise<string> {
    this.intentionalDisconnect = true;
    this.tactics.stopAll(this.bot);
    this.chatBridge.clearPendingTimers();
    this.observationStore.clearConnectionState();
    this.detachAllBotHooks();
    this.visionCapturer.close();
    if (this.viewer) {
      this.viewer.close();
      this.viewer = null;
    }
    const previousServer = this.serverLabel;
    if (this.bot) {
      const botToQuit = this.bot;
      this.bot = null;
      this.serverLabel = null;
      try {
        botToQuit.quit(reason);
      } catch {
        // Ignore quit errors on already-closed sockets.
      }
    }
    return previousServer
      ? `Disconnected from ${previousServer} (${reason}); returned to Lobby.`
      : "Already in Lobby.";
  }

  private detachAllBotHooks(includePacketIngest = true): void {
    if (this.detachReflexes) {
      this.detachReflexes();
      this.detachReflexes = null;
    }
    if (this.detachInventorySync) {
      this.detachInventorySync();
      this.detachInventorySync = null;
    }
    if (this.detachDoorNavigation) {
      this.detachDoorNavigation();
      this.detachDoorNavigation = null;
    }
    if (this.detachChatIngest) {
      this.detachChatIngest();
      this.detachChatIngest = null;
    }
    if (this.detachWorldEvents) {
      this.detachWorldEvents();
      this.detachWorldEvents = null;
    }
    if (includePacketIngest && this.detachPacketIngest) {
      this.detachPacketIngest();
      this.detachPacketIngest = null;
    }
  }

  private wireBotEvents(bot: Bot): void {
    this.detachAllBotHooks(false);

    this.detachInventorySync = attachInventorySyncGuard(bot, () => {
      void this.emitPerceptionIfReady();
    });

    this.detachDoorNavigation = attachDoorNavigationHelper(bot);

    this.detachReflexes = attachLocalReflexes(bot, {
      isPreempting: () => this.tactics.isReflexActive(),
      preempt: (label, action) => {
        this.tactics.runReflexPreempt(bot, label, action, () => {
          void this.emitPerceptionIfReady();
        });
      },
      onCue: (text) => {
        this.pushCue(text);
        void this.emitPerceptionIfReady();
      },
    });

    this.detachChatIngest = this.chatBridge.attach(bot);

    this.detachWorldEvents = attachWorldEventIngest(bot, this.observationStore, {
      onObservedChange: () => {
        void this.emitPerceptionIfReady();
      },
      onLowHealth: ({ health, threatNote }) => {
        void this.activeSession?.emitEvent({
          event_kind: "alert",
          code: "low_health_danger",
          urgency: health <= 4 ? "urgent" : "high",
          halt_cerebellum: false,
          summary: `Low health warning (${Math.round(health)}/20 HP, ${threatNote}).`,
        });
      },
      onDeath: () => {
        this.tactics.stopAll(bot);
        void this.activeSession?.emitEvent({
          event_kind: "alert",
          code: "low_health_danger",
          urgency: "high",
          halt_cerebellum: true,
          summary: "Minecraft avatar died and respawned (death coordinates saved as 'last_death').",
        });
      },
    });

    bot.on("kicked", (reason) => {
      this.lastKickReason = this.redactor.scrub(extractDisconnectReason(reason));
      this.log(`Kicked by server: ${this.lastKickReason}`);
    });

    bot.on("end", (endReason) => {
      if (this.bot !== bot) return;
      const wasIntentional = this.intentionalDisconnect;
      const disconnectDetail =
        this.lastKickReason ?? this.redactor.scrub(extractDisconnectReason(endReason));
      this.tactics.stopAll(bot);
      this.chatBridge.clearPendingTimers();
      this.observationStore.clearConnectionState();
      this.detachAllBotHooks();
      this.visionCapturer.close();
      if (this.viewer) {
        this.viewer.close();
        this.viewer = null;
      }
      this.bot = null;
      const previousServer = this.serverLabel;
      this.serverLabel = null;
      this.lastDisconnectReason = disconnectDetail;
      this.log(`Disconnected from ${previousServer ?? "server"}: ${disconnectDetail}`);
      if (!wasIntentional) {
        void this.activeSession?.emitEvent({
          event_kind: "alert",
          code: "server_disconnected",
          urgency: "high",
          halt_cerebellum: true,
          summary: `Disconnected from ${previousServer ?? "server"}: ${disconnectDetail}. Avatar is now in Lobby; inspect server_status() or call join_server to reconnect if appropriate.`,
        });
      }
    });

    bot.on("error", (error) => {
      this.log(`Mineflayer error: ${error.message}`);
    });
  }
}
