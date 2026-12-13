/**
 * Interface (`interface/adapter.ts`) — Thin `om-body/0-beta` `BodyAdapter` shell assembling
 * the POMDP subsystems (`connection/`, `observation/`, `projection/`, `action/`, `policy/`,
 * `interface/`).
 *
 * Responsibility: Wire `MinecraftSession`, `ObservationStore` + ingest hooks, `projectPerceptionFrame`,
 * `BodyArbiter`, `CerebellumExecutor`, `BreathingReflex`, `dispatchMinecraftTool`, `BodyReporter`,
 * vision capture, perception cadence throttling, and resilient watchdog supervision.
 * Non-responsibility: Does NOT implement game sensing, salience scoring, preflight rules, motor
 * skills, connection protocols, or alert debouncing inline.
 */

import {
  type BinaryMediaAttachment,
  BodyAdapter,
  type BodyControlCommand,
  type BodyExecuteAck,
  type BodyExecuteCommand,
  type BodyHandshake,
  type BodyHandshakeAck,
  type BodyInvokeToolCommand,
  type BodyProjectionContext,
  type BodySenseRequest,
  type BodySessionHandle,
  type SenseResponse,
  type ToolCancelToken,
  type ToolResponse,
  unixNowMs,
} from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import { BodyArbiter } from "../action/arbiter.js";
import { AmbientPresenceController } from "../action/ambient.js";
import { AttentionController } from "../action/attention.js";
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
import { readInventory } from "../observation/read/inventory.js";
import { detectBiomeName } from "../observation/read/sensors.js";
import { readServerOverview } from "../observation/read/server.js";
import { evaluateActiveDanger, readWorldSnapshot } from "../observation/read/snapshot.js";
import { ObservationStore } from "../observation/record/store.js";
import {
  startPrismarineViewer,
  type ViewerCameraMode,
  type ViewerHandle,
} from "../observation/view/viewer.js";
import { MinecraftVisionCapturer, resolveRequestedStreams } from "../observation/view/vision.js";
import {
  dispatchMinecraftTool,
  type JoinServerParams,
  type MinecraftToolHost,
} from "../policy/brain/tools.js";
import { CerebellumExecutor } from "../policy/cerebellum/executor.js";
import { filterTabuOptions, OptionHistory } from "../policy/cerebellum/option_history.js";
import { canContinueActionStep, verifyActionPreflight } from "../policy/cerebellum/preflight.js";
import { LocalProtectionCoordinator } from "../policy/reflex/reflex.js";
import { projectBrainView } from "../projection/brain_view.js";
import type { DecisionMenu, Target } from "../projection/cerebellum_menu.js";
import { projectPerceptionFrame } from "../projection/perception_frame.js";
import { SecretRedactor } from "../shared/redaction.js";
import { sleepAbortable } from "../shared/timing.js";
import { buildHandshake } from "./handshake.js";
import { WorldProject } from "./project.js";
import { BodyReporter } from "./reporting.js";

const MENU_TTL_MS = 8_000;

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
  private readonly attention = new AttentionController();
  private readonly ambient = new AmbientPresenceController();
  private assignment?: BodyProjectionContext;
  private projectedWorld?: number;
  private readonly menus = new Map<number, DecisionMenu>();
  private readonly optionHistory = new OptionHistory();
  readonly project: WorldProject;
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
  private idleGlanceTimer: ReturnType<typeof setInterval> | null = null;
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
    this.cerebellum = new CerebellumExecutor(
      this.arbiter,
      this.optionHistory,
      this.attention,
      this.ambient,
    );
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
    const onSalientStimulus = (
      stimulus: import("../observation/record/store.js").SalientStimulus,
    ) => this.handleSalientStimulus(stimulus);
    this.chatIngest = new ChatIngest(this.observationStore, this.redactor, {
      isAuthHandshakeInProgress: () => this.session.isAuthHandshakeInProgress(),
      getActivePartner: () =>
        typeof this.assignment?.params?.partner === "string"
          ? this.assignment.params.partner
          : null,
      onPlayerMessage: (line) => {
        this.reporter.queuePlayerChat(line);
        void this.emitPerceptionIfReady();
      },
      onSystemNotice: ({ kind, text }) => {
        this.reporter.queueSystemNotice(kind, text);
      },
      onObservedChange: () => {
        void this.emitPerceptionIfReady();
      },
      onSalientStimulus,
    });
    const profiles = new ProfileStore(options.profilesFile);
    this.project = new WorldProject(profiles.filePath + ".work", this.bodyId);
    this.session = new MinecraftSession(profiles, this.redactor, {
      formatDisconnectReason: extractDisconnectReason,
      onBeforeSpawn: (bot) => {
        this.observationStore.clearConnectionState();
        this.detachPacketIngest?.();
        this.detachPacketIngest = attachPacketIngest(
          bot,
          this.observationStore,
          this.redactor,
          () => this.checkBreathing?.(),
          onSalientStimulus,
        );
      },
      onSpawned: (bot, server) => {
        this.control.invalidate();
        this.arbiter.lastInterruption = null;
        this.menus.clear();
        this.optionHistory.reset();
        this.unreachableBlocks.clear();
        this.projectedWorld = this.observationStore.world;
        this.project.open(bot, server, this.observationStore, this.blueprints);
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
        this.project.flushSync();
        this.menus.clear();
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

  flushPendingDialogue(): Promise<void> {
    return this.reporter.flushPlayerChatNow();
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

  async onProjectionContext(context: BodyProjectionContext): Promise<void> {
    const status = this.cerebellum.advanceDirectiveRevision(
      context.directive_revision,
      this.unreachableBlocks,
    );
    if (status === "stale") return;
    if (status === "advanced") {
      this.menus.clear();
      if (!this.arbiter.isReflexActive() && !this.arbiter.isBrainActionActive())
        this.cerebellum.stop(this.session.getBot());
    }
    this.assignment = context;
    await this.emitPerceptionIfReady(true);
  }

  private matches(bot: Bot, target: Target): boolean {
    if (target.block) {
      const currentRef = this.observationStore.blockRef(target.pos);
      return (
        bot.blockAt(target.pos)?.name === target.block &&
        currentRef !== null &&
        currentRef === target.ref
      );
    }
    if (target.player || target.entity !== undefined) {
      const entity = target.player
        ? bot.players[target.player]?.entity
        : bot.entities[target.entity!];
      return !!entity && this.observationStore.entityRef(entity.id, entity.uuid) === target.ref;
    }
    return true;
  }

  async onExecute(command: BodyExecuteCommand): Promise<BodyExecuteAck> {
    const nowMs = unixNowMs();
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
    const menu = this.menus.get(command.source_perception_sequence);
    const assignment = this.assignment;
    if (
      !menu ||
      !assignment ||
      menu.world !== this.observationStore.world ||
      menu.connection !== this.observationStore.connection ||
      nowMs - menu.issuedAt > MENU_TTL_MS ||
      command.directive_revision !== assignment.directive_revision ||
      command.valid_until_ms < nowMs ||
      (assignment.expires_at_ms ?? Infinity) <= nowMs
    ) {
      return {
        sequence: command.sequence,
        status: "stale_dropped",
        reason: "This activity or observation expired.",
      };
    }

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

    const choice = menu.actions.get(command.payload.option_id);
    const axes = command.payload.axis_choices;
    if (
      !choice ||
      (choice.target && !this.matches(bot, choice.target)) ||
      (choice.window !== undefined && bot.currentWindow?.id !== choice.window) ||
      Object.entries(axes).some(
        ([name, value]) =>
          !menu.axes.some((axis) => axis.name === name && Object.hasOwn(axis.choices, value)),
      )
    ) {
      return {
        sequence: command.sequence,
        status: "stale_dropped",
        reason: "The selected action or target is unavailable.",
      };
    }

    const preflight = verifyActionPreflight(bot, choice, this.observationStore, this.blueprints);
    if (!preflight.ok) {
      return {
        sequence: command.sequence,
        status: "stale_dropped",
        reason: preflight.reason,
      };
    }

    this.menus.delete(command.source_perception_sequence);
    this.lastCommandAtMs = nowMs;
    const menuHealth = bot.health;
    const disposition = this.cerebellum.executeOption(
      bot,
      choice,
      command.payload.axis_choices,
      command.directive_revision,
      {
        worldRecord: this.observationStore.worldRecord,
        unreachable: this.unreachableBlocks,
        store: this.observationStore,
        blueprints: this.blueprints,
        reserve: (this.assignment?.params?.reserve as Record<string, number> | undefined) ?? undefined,
        allowContainerDemolition: this.assignment?.params?.allow_container_demolition === true,
        saveDesign: () => this.project.saveDesign(this.blueprints),
        matches: (target) => this.matches(bot, target),
        submit: (params, id) => this.project.submit(bot, params, id),
        canContinue: (step) =>
          canContinueActionStep({
            bot,
            choice,
            step,
            commandDirectiveRevision: command.directive_revision,
            assignment: this.assignment,
            blueprints: this.blueprints,
            menuHealth,
            nowMs: unixNowMs(),
          }),
        onActionFinished: (optionId, ok, detail) => {
          this.log(`tactic ${ok ? "ok" : "fail"}: ${optionId} (${detail})`);
          if (ok && choice.finishAssignment && !this.control.held) {
            this.reporter.reportMilestone(detail);
          }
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
      menu.gaze.get(axes.gaze ?? ""),
    );

    return {
      sequence: command.sequence,
      status: disposition === "deferred" ? "deferred" : "accepted",
    };
  }

  async onControl(command: BodyControlCommand): Promise<void> {
    this.menus.clear();
    this.cerebellum.updateDirectiveRevisionOnStop(command.directive_revision);
    this.cerebellum.stop(this.session.getBot());
    this.log(`Body control (${command.mode}): ${command.reason}`);
  }

  async onSense(request: BodySenseRequest): Promise<SenseResponse> {
    const bot = this.session.getBot();
    const store = this.observationStore;
    const attachments: BinaryMediaAttachment[] = [];
    let mediaInfo: Record<string, unknown> | undefined;

    // Capture media FIRST so the snapshot sequence & state reflect the exact post-capture world instant.
    if (request.include_media && bot && bot.entity) {
      const requestedStreams = resolveRequestedStreams(request.stream_ids);
      const { connection, world, revision: startRevision } = store;
      const started = unixNowMs();
      const provisionalSeq = this.sequence + 1;
      if (
        requestedStreams.length > 0 &&
        this.enableVision &&
        this.viewer &&
        this.visionCapturer.isAvailable()
      ) {
        const biome = detectBiomeName(bot, bot.entity.position, store);
        const capturedFrames = await this.visionCapturer
          .captureStreams(bot, this.viewer, requestedStreams, biome)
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
      if (
        attachments.length === 0 &&
        this.povCaptureFn &&
        requestedStreams.includes("pov_first_person")
      ) {
        const jpegBuffer = await this.povCaptureFn().catch(() => null);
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
      const changed =
        bot !== this.session.getBot() ||
        connection !== store.connection ||
        world !== store.world;
      if (changed) attachments.length = 0;
      mediaInfo = {
        requested: requestedStreams,
        captured: attachments.map((frame) => frame.streamId),
        started_at_ms: started,
        ended_at_ms: unixNowMs(),
        start_revision: startRevision,
        end_revision: store.revision,
        world_changed: changed,
      };
    }

    const sequence = ++this.sequence;
    for (const attachment of attachments) {
      attachment.sequence = sequence;
    }

    const freshBot = this.session.getBot();
    const perception = projectBrainView(
      {
        snapshot: readWorldSnapshot({
          sequence,
          bot: freshBot,
          serverLabel: this.session.getServerLabel(),
          store,
        }),
        controlRevision: this.control.revision,
        assignment: this.assignment,
        activeExecution: this.arbiter.getActiveExecution(),
        interruption: this.arbiter.lastInterruption ?? undefined,
        pendingEffects: this.optionHistory.pendingEffects(),
        recentOutcomes: this.optionHistory.getRecentOutcomes(),
        blueprintProgress: freshBot?.entity ? this.blueprints.evaluateProgress(freshBot, store) : null,
        lastGiftTossAtMs: this.lastGiftTossAtMs,
        redactor: this.redactor,
      },
      store.lastDeath,
    );
    if (mediaInfo) {
      (perception.state as Record<string, unknown>).media = mediaInfo;
    }
    return { perception, attachments };
  }

  async onInvokeTool(
    command: BodyInvokeToolCommand,
    session: BodySessionHandle,
    cancelToken: ToolCancelToken,
  ): Promise<ToolResponse> {
    const reviewed =
      command.tool_name === "update_project" && typeof command.args.reviewed === "string"
        ? this.project.pendingOption(command.args.reviewed)
        : undefined;
    const locksHead = command.tool_name === "act";
    if (locksHead) {
      this.stopIdleGlanceStepper();
      this.ambient.clearActive();
      this.attention.clearAmbientTarget();
      this.attention.setActionLock(true);
    }
    let result: Awaited<ReturnType<typeof dispatchMinecraftTool>>;
    try {
      result = await dispatchMinecraftTool(command, this, session, cancelToken);
    } finally {
      if (locksHead) this.attention.setActionLock(false);
    }
    if (!result.is_error && reviewed) this.optionHistory.resolve(reviewed, false);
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
    this.project.flushSync();
    this.activeSession = null;
    this.assignment = undefined;
    this.menus.clear();
    this.cerebellum.resetDirectiveRevision();
    this.observationStore.dialogue.resetSession();
    this.reporter.clearPendingTimers();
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
    const connectedHeartbeatMs = 500;
    const lobbyIntervalMs = 2_000;

    while (!stopSignal.aborted && this.activeSession === session) {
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
      if (!emitted && (stopSignal.aborted || this.activeSession !== session)) {
        break;
      }

      const waitMs = bot && bot.entity ? connectedHeartbeatMs : lobbyIntervalMs;
      await sleepAbortable(Math.max(25, waitMs - (unixNowMs() - nowMs)), stopSignal);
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
    } catch (error) {
      this.log(
        `emitPerception failed (will retry): ${error instanceof Error ? error.message : String(error)}`,
      );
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

  private handleWorldTransition(bot: Bot | null): void {
    if (this.projectedWorld === this.observationStore.world) return;
    if (this.projectedWorld !== undefined) {
      if (bot?.entity && this.session.getServerLabel()) {
        this.project.open(
          bot,
          this.session.getServerLabel()!,
          this.observationStore,
          this.blueprints,
        );
      } else {
        this.blueprints.clear();
      }
      this.menus.clear();
      this.optionHistory.beginAssignment();
      if (!this.arbiter.isReflexActive() && !this.arbiter.isBrainActionActive()) {
        this.cerebellum.stop(bot);
      }
    }
    this.projectedWorld = this.observationStore.world;
  }

  private buildCurrentPerceptionFrame(sequence: number) {
    const bot = this.session.getBot();
    const blueprintProgress =
      bot && bot.entity ? this.blueprints.evaluateProgress(bot, this.observationStore) : null;
    const snapshot = readWorldSnapshot({
      sequence,
      bot,
      serverLabel: this.session.getServerLabel(),
      store: this.observationStore,
    });
    const assignmentParams = (this.assignment?.params ?? {}) as Record<string, unknown>;
    const allowedList = Array.isArray(assignmentParams["allowed"])
      ? (assignmentParams["allowed"] as string[])
      : null;
    const isPinnedHold =
      Boolean(assignmentParams["once"]) ||
      assignmentParams["build_revision"] !== undefined ||
      assignmentParams["destination"] !== undefined ||
      (allowedList !== null && allowedList.length > 0 && allowedList.every((k) => k === "hold"));
    const hasDanger = snapshot.connected && evaluateActiveDanger(snapshot).hasDanger;
    this.cerebellum.setAmbientContext({
      allowAmbientDrift: !isPinnedHold && !hasDanger,
      hasDanger,
    });
    const agreement = this.assignment;
    if (
      bot?.entity &&
      snapshot.connected &&
      agreement?.params?.until &&
      agreement.directive_revision === this.cerebellum.getDirectiveRevision() &&
      (agreement.expires_at_ms ?? Infinity) > unixNowMs() &&
      !this.control.held &&
      !this.arbiter.isBrainActionActive() &&
      !this.arbiter.isReflexActive() &&
      !this.cerebellum.isActing()
    ) {
      const evidence = this.optionHistory.finishIfObserved(
        agreement.params,
        snapshot,
        blueprintProgress,
      );
      if (evidence) {
        this.menus.clear();
        this.cerebellum.stop(bot);
        this.reporter.reportMilestone(evidence);
      }
    }
    const recentOutcomes = this.optionHistory.getRecentOutcomes(
      6,
      this.cerebellum.getDirectiveRevision(),
      35_000,
    );
    return projectPerceptionFrame({
      assignment: this.assignment,
      movement: this.cerebellum.getMovement(),
      pendingEffects: this.optionHistory.pendingEffects(),
      onMenu: (menu) => {
        this.menus.set(sequence, menu);
        if (this.menus.size > 24) this.menus.delete(this.menus.keys().next().value!);
      },
      controlRevision: this.control.revision,
      snapshot,
      blueprintProgress,
      activeExecution: this.arbiter.getActiveExecution(),
      interruption: this.arbiter.lastInterruption
        ? { ...this.arbiter.lastInterruption }
        : undefined,
      recentOutcomes,
      lastGiftTossAtMs: this.lastGiftTossAtMs,
      redactor: this.redactor,
      filterOptions: (candidates, nowMs) =>
        filterTabuOptions(candidates, this.optionHistory, nowMs).filter(
          (option) =>
            !this.optionHistory.blocks(option.id) || option.id === this.arbiter.getActiveOptionId(),
        ),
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

  private startIdleGlanceStepper(bot: Bot): void {
    this.attention.step(bot, { step: null, isMoving: false, mode: "hold" }, 50);
    if (this.idleGlanceTimer) return;
    this.idleGlanceTimer = setInterval(() => {
      const liveBot = this.session.getBot();
      if (
        !liveBot?.entity ||
        liveBot !== bot ||
        this.control.held ||
        this.arbiter.getActiveOptionId() ||
        this.arbiter.isReflexActive() ||
        this.arbiter.isBrainActionActive() ||
        !this.attention.getActiveGlance()
      ) {
        this.stopIdleGlanceStepper();
        return;
      }
      this.attention.step(liveBot, { step: null, isMoving: false, mode: "hold" }, 50);
    }, 50);
  }

  private stopIdleGlanceStepper(): void {
    if (this.idleGlanceTimer) {
      clearInterval(this.idleGlanceTimer);
      this.idleGlanceTimer = null;
    }
  }

  private detachAllHooks(includePacketIngest: boolean): void {
    this.stopIdleGlanceStepper();
    for (const detach of this.detachBotHooks) {
      detach();
    }
    this.detachBotHooks = [];
    if (includePacketIngest && this.detachPacketIngest) {
      this.detachPacketIngest();
      this.detachPacketIngest = null;
    }
  }

  private handleSalientStimulus(
    stimulus: import("../observation/record/store.js").SalientStimulus,
  ): void {
    const bot = this.session.getBot();
    const glanced = this.attention.onStimulus(stimulus, bot);
    if (glanced && bot?.entity && !this.arbiter.getActiveOptionId() && !this.control.held) {
      this.startIdleGlanceStepper(bot);
    }
    if (stimulus.urgency === "alert") {
      void this.emitPerceptionIfReady();
    }
  }

  private reconcileKeepInventoryAfterRespawn(bot: Bot): void {
    const death = this.observationStore.lastDeath;
    if (!death || death.recovered || !bot.entity) return;
    const expectedEntries = Object.entries(death.inventory);
    // Never mark an empty death snapshot as `keepInventory` (otherwise we would erase `last_death`!).
    if (expectedEntries.length === 0) return;
    const inv = readInventory(bot, this.observationStore.inventory);
    const totalNow: Record<string, number> = { ...inv.totals };
    for (const piece of inv.armor) totalNow[piece.name] = (totalNow[piece.name] ?? 0) + 1;
    if (inv.offhand) totalNow[inv.offhand.name] = (totalNow[inv.offhand.name] ?? 0) + inv.offhand.count;
    let missing = 0;
    for (const [name, expectedCount] of expectedEntries) {
      if ((totalNow[name] ?? 0) < expectedCount) {
        missing += expectedCount - (totalNow[name] ?? 0);
      }
    }
    if (missing === 0) {
      death.recovered = true;
      this.observationStore.worldRecord.removeLandmark("last_death");
      this.project.remember(this.observationStore);
    }
  }

  private wireBotHooks(bot: Bot): void {
    this.detachAllHooks(false);
    const reflex = new LocalProtectionCoordinator(
      this.arbiter,
      this.observationStore,
      (tempPos) => {
        if (this.blueprints.getActive()) {
          this.blueprints.recordScaffoldCell(tempPos);
          this.project.saveDesign(this.blueprints);
        }
      },
    );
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
    // Run S0 local protection on 20Hz `physicsTick` (50ms) for WAN-accurate MLG falls & shield bracing,
    // with a 100ms fallback timer for environments where physicsTick is paused.
    const timer = setInterval(schedule, 100);
    const onPhysicsTick = () => schedule();
    bot.on("physicsTick", onPhysicsTick);
    const onRespawn = () => {
      this.control.invalidate();
      const isPortalTransit = this.arbiter.getActiveOptionId()?.startsWith("brain:portal") ?? false;
      if (!isPortalTransit) {
        this.cerebellum.stop(bot);
      }
      this.arbiter.lastInterruption = null;
      // Run world-transition side effects right on respawn (outside frame projection).
      queueMicrotask(() => {
        if (this.session.getBot() === bot) {
          this.handleWorldTransition(bot);
        }
      });
      // Reconcile `keepInventory` after respawn inventory packets settle so we never chase an empty corpse.
      setTimeout(() => {
        if (this.session.getBot() === bot) {
          this.reconcileKeepInventoryAfterRespawn(bot);
        }
      }, 650);
      schedule();
    };
    bot._client.on("respawn", onRespawn);
    this.detachBotHooks = [
      attachDoorNavigationHelper(bot),
      () => {
        clearInterval(timer);
        bot.off("physicsTick", onPhysicsTick);
        this.checkBreathing = undefined;
        bot._client.off("respawn", onRespawn);
      },
      this.chatIngest.attach(bot),
      attachWorldEventIngest(bot, this.observationStore, {
        onBodyUpdate: schedule,
        onSalientStimulus: (stimulus) => this.handleSalientStimulus(stimulus),
        onObservedChange: () => {
          void this.emitPerceptionIfReady();
        },
        onLowHealth: ({ health, threatNote }) => {
          this.reporter.reportLowHealth(health, threatNote);
        },
        onDeath: () => {
          this.cerebellum.stop(bot);
          this.control.invalidate();
          this.project.remember(this.observationStore);
          this.reporter.reportDeath();
        },
      }),
    ];
  }
}
