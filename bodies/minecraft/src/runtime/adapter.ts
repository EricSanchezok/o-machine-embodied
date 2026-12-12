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

import { buildPerceptionFrame } from "../control/options.js";
import { attachLocalReflexes } from "../control/reflex.js";
import { MinecraftTactics } from "../control/tactics.js";
import {
  dispatchMinecraftTool,
  type JoinServerParams,
  type MinecraftToolHost,
} from "../control/tools.js";
import { getMinecraftRegistry } from "../knowledge/registry.js";
import { BlueprintManager } from "../motor/blueprint.js";
import { attachDoorNavigationHelper } from "../motor/navigation.js";
import {
  type DeclareCommandsPacket,
  extractAvailableCommands,
} from "../observation/decode/commands.js";
import { extractComponentPlainText, extractDisconnectReason } from "../observation/decode/text.js";
import { DynamicRecipeRegistry } from "../perception/catalog.js";
import { WorldMemory } from "../perception/memory.js";
import {
  type ChatCueRecord,
  detectBiomeName,
  findNearestHostiles,
} from "../perception/sensors.js";
import {
  performAuthMeHandshake,
  ProfileStore,
  type ServerProfile,
} from "../protocol/auth.js";
import { attachInventorySyncGuard } from "../protocol/inventory_sync.js";
import { SecretRedactor } from "../shared/redaction.js";
import { MinecraftChatBridge } from "./chat_bridge.js";
import { buildHandshake } from "./handshake.js";
import {
  startPrismarineViewer,
  type ViewerCameraMode,
  type ViewerHandle,
} from "./viewer.js";
import { MinecraftVisionCapturer, resolveRequestedStreams } from "./vision.js";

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
  private readonly blueprints = new BlueprintManager();
  private readonly serverRecipes = new DynamicRecipeRegistry();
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
  private serverLabel: string | null = null;
  private recentCues: ChatCueRecord[] = [];
  private lastActionBar: { text: string; timestampMs: number } | null = null;
  private sequence = 0;
  private lastDirectiveRevision = 0;
  private lastCommandAtMs = 0;
  private lastLowHealthAlertMs = 0;
  private lastTeammateHurtCueMs = 0;
  private lastScenicPhase: string | null = null;
  private lastGiftTossAtMs = 0;
  private lastPerceptionEmitMs = 0;
  private minPerceptionIntervalMs = 200;
  private activeSession: BodySessionHandle | null = null;

  private availableCommands: string[] = [];
  private totalCommandCount = 0;
  private lastKickReason: string | null = null;
  private lastDisconnectReason: string | null = null;
  private intentionalDisconnect = false;
  private authHandshakeInProgress = false;

  constructor(options: MinecraftAdapterOptions = {}) {
    super();
    this.bodyId = options.bodyId ?? "minecraft";
    this.profiles = new ProfileStore(options.profilesFile);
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
      getMemory: () => this.memory,
      getRedactor: () => this.redactor,
      getActiveOptionId: () => this.tactics.getActiveExecution(this.bot)?.action_id ?? null,
      isAuthHandshakeInProgress: () => this.authHandshakeInProgress,
      pushCue: (text, isPlayerChat) => this.pushCue(text, isPlayerChat),
      requestPerceptionEmit: () => {
        void this.emitPerceptionIfReady();
      },
      setLastActionBar: (entry) => {
        this.lastActionBar = entry;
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

  getBlueprints(): BlueprintManager {
    return this.blueprints;
  }

  getProfiles(): ProfileStore {
    return this.profiles;
  }

  getRedactor(): SecretRedactor {
    return this.redactor;
  }

  getServerRecipes(): DynamicRecipeRegistry {
    return this.serverRecipes;
  }

  getLastActionBar(): { text: string; timestampMs: number } | null {
    return this.lastActionBar;
  }

  getAvailableCommands(): { commands: string[]; totalCount: number } {
    return {
      commands: [...this.availableCommands],
      totalCount: this.totalCommandCount,
    };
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
    this.recentCues = this.recentCues.filter((cue) => !cue.isPlayerChat);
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
    this.recentCues.push({
      text: this.redactor.scrub(text),
      timestampMs: unixNowMs(),
      isPlayerChat,
    });
    if (this.recentCues.length > 24) {
      this.recentCues = this.recentCues.slice(-12);
    }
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
      this.memory.clearUnreachableBlocks();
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
        memory: this.memory,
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

  async onSense(request: BodySenseRequest): Promise<SenseResponse> {
    const sequence = ++this.sequence;
    const perception = buildPerceptionFrame({
      sequence,
      bot: this.bot,
      serverLabel: this.serverLabel,
      memory: this.memory,
      blueprints: this.blueprints,
      serverRecipes: this.serverRecipes,
      activeExecution: this.tactics.getActiveExecution(this.bot),
      currentDirectiveRevision: this.lastDirectiveRevision,
      recentCues: this.recentCues,
      lastActionBar: this.lastActionBar,
      lastGiftTossAtMs: this.lastGiftTossAtMs,
      redactor: this.redactor,
    });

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
    const frame = buildPerceptionFrame({
      sequence,
      bot: this.bot,
      serverLabel: this.serverLabel,
      memory: this.memory,
      blueprints: this.blueprints,
      serverRecipes: this.serverRecipes,
      activeExecution: this.tactics.getActiveExecution(this.bot),
      currentDirectiveRevision: this.lastDirectiveRevision,
      recentCues: this.recentCues,
      lastActionBar: this.lastActionBar,
      lastGiftTossAtMs: this.lastGiftTossAtMs,
      redactor: this.redactor,
    });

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

    this.availableCommands = [];
    this.totalCommandCount = 0;
    this.serverRecipes.clear();
    this.lastActionBar = null;
    this.lastKickReason = null;
    this.lastDisconnectReason = null;
    this.intentionalDisconnect = false;

    const rawClient = (
      bot as unknown as {
        _client?: { on?: (event: string, listener: (packet: unknown) => void) => void };
      }
    )._client;
    rawClient?.on?.("declare_commands", (packet) => {
      const extracted = extractAvailableCommands(packet as DeclareCommandsPacket, 250);
      this.availableCommands = extracted.commands;
      this.totalCommandCount = extracted.totalCount;
    });
    rawClient?.on?.("declare_recipes", (packet) => {
      this.serverRecipes.ingestPacket("declare_recipes", packet, getMinecraftRegistry(bot));
    });
    rawClient?.on?.("recipe_book_add", (packet) => {
      this.serverRecipes.ingestPacket("recipe_book_add", packet, getMinecraftRegistry(bot));
    });
    rawClient?.on?.("action_bar", (packet) => {
      if (packet && typeof packet === "object") {
        const plainText = extractComponentPlainText((packet as { text?: unknown }).text ?? packet);
        if (plainText) {
          this.lastActionBar = {
            text: this.redactor.scrub(plainText).slice(0, 140),
            timestampMs: unixNowMs(),
          };
        }
      }
    });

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
    this.recentCues = [];
    this.memory.reset();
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
      available_commands: [...this.availableCommands],
      total_commands: this.totalCommandCount,
      server_recipe_count: this.serverRecipes.size(),
      vision_ready: this.isVisionReady(),
      viewer_url: viewerUrl,
    };
  }

  async leaveServer(reason = "requested by Brain"): Promise<string> {
    this.intentionalDisconnect = true;
    this.tactics.stopAll(this.bot);
    this.chatBridge.clearPendingTimers();
    this.availableCommands = [];
    this.totalCommandCount = 0;
    this.serverRecipes.clear();
    this.lastActionBar = null;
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

  private detachAllBotHooks(): void {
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
  }

  private wireBotEvents(bot: Bot): void {
    this.detachAllBotHooks();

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

    bot.on("chat", (username, message) => {
      if (username === bot.username) return;
      this.chatBridge.handleIncomingPlayerChat(username, message, "chat");
    });

    bot.on("whisper", (username, message) => {
      if (username === bot.username) return;
      this.chatBridge.handleIncomingPlayerChat(username, message, "whisper");
    });

    bot.on("messagestr", (message, messagePosition) => {
      this.chatBridge.handleIncomingSystemMessage(message, messagePosition);
    });

    bot.on("kicked", (reason) => {
      this.lastKickReason = this.redactor.scrub(extractDisconnectReason(reason));
      this.log(`Kicked by server: ${this.lastKickReason}`);
    });

    bot.on("entityHurt", (entity) => {
      if (!bot.entity || !entity || entity === bot.entity || entity.type !== "player") return;
      const username = (entity as unknown as { username?: string }).username;
      if (!username || username === bot.username) return;
      const distanceMeters = entity.position.distanceTo(bot.entity.position);
      const nowMs = unixNowMs();
      if (distanceMeters <= 24 && nowMs - this.lastTeammateHurtCueMs > 4_000) {
        this.lastTeammateHurtCueMs = nowMs;
        this.pushCue(
          `Teammate ${username} just took damage (${distanceMeters.toFixed(1)}m away)!`,
        );
        void this.emitPerceptionIfReady();
      }
    });

    bot.on("playerCollect", (collector, collected) => {
      if (!bot.entity || collector.id !== bot.entity.id) return;
      const droppedItem = (
        collected as unknown as { getDroppedItem?: () => { name?: string } | null }
      ).getDroppedItem?.();
      if (!droppedItem?.name) return;
      for (const [username, player] of Object.entries(bot.players)) {
        if (username === bot.username || !player.entity) continue;
        if (player.entity.position.distanceTo(bot.entity.position) <= 8) {
          this.pushCue(`Picked up ${droppedItem.name} near ${username}`);
          void this.emitPerceptionIfReady();
          break;
        }
      }
    });

    bot.on("time", () => {
      if (!bot.entity) return;
      const wrappedTick = (((bot.time?.timeOfDay ?? 0) % 24_000) + 24_000) % 24_000;
      const scenicPhase =
        wrappedTick >= 11_800 && wrappedTick < 13_400
          ? "sunset"
          : wrappedTick >= 23_000 || wrappedTick < 900
            ? "dawn"
            : "other";
      if (scenicPhase !== "other" && scenicPhase !== this.lastScenicPhase) {
        this.lastScenicPhase = scenicPhase;
        const biome = detectBiomeName(bot, bot.entity.position);
        this.pushCue(
          scenicPhase === "sunset"
            ? `Golden sunset starting over ${biome}`
            : `Sunrise breaking over ${biome}`,
        );
      } else if (scenicPhase === "other") {
        this.lastScenicPhase = "other";
      }
    });

    bot.on("health", () => {
      const currentHealth = bot.health ?? 20;
      const nowMs = unixNowMs();
      if (currentHealth <= 8 && nowMs - this.lastLowHealthAlertMs > 8_000) {
        this.lastLowHealthAlertMs = nowMs;
        const hostiles = findNearestHostiles(bot, 14);
        const threatNote = hostiles[0]
          ? `nearest hostile: ${hostiles[0].display_name ?? hostiles[0].name} at ${hostiles[0].distance.toFixed(1)}m`
          : "environmental/fall damage";
        this.pushCue(`Low health (${Math.round(currentHealth)}/20 HP, ${threatNote})`);
        void this.emitPerceptionIfReady();
        void this.activeSession?.emitEvent({
          event_kind: "alert",
          code: "low_health_danger",
          urgency: currentHealth <= 4 ? "urgent" : "high",
          halt_cerebellum: false,
          summary: `Low health warning (${Math.round(currentHealth)}/20 HP, ${threatNote}).`,
        });
      }
    });

    bot.on("death", () => {
      if (bot.entity) {
        this.memory.setLandmark(
          "last_death",
          bot.entity.position,
          "death",
          "Dropped gear location",
        );
      }
      this.tactics.stopAll(bot);
      this.pushCue("Avatar died and respawned; gear location saved as landmark 'last_death'.");
      void this.activeSession?.emitEvent({
        event_kind: "alert",
        code: "low_health_danger",
        urgency: "high",
        halt_cerebellum: true,
        summary: "Minecraft avatar died and respawned (death coordinates saved as 'last_death').",
      });
    });

    bot.on("end", (endReason) => {
      if (this.bot !== bot) return;
      const wasIntentional = this.intentionalDisconnect;
      const disconnectDetail =
        this.lastKickReason ?? this.redactor.scrub(extractDisconnectReason(endReason));
      this.tactics.stopAll(bot);
      this.chatBridge.clearPendingTimers();
      this.availableCommands = [];
      this.totalCommandCount = 0;
      this.serverRecipes.clear();
      this.lastActionBar = null;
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

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timeoutHandle = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timeoutHandle);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
