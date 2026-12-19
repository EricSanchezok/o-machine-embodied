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

import { bindRemovalRules, removalScope } from "../action/removal.js";
import {
  type BinaryMediaAttachment,
  type BodyActivityEvent,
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
import { BlueprintBuilder } from "../action/skills/building/building.js";
import { attachDoorNavigationHelper } from "../action/skills/primitives/navigation.js";
import { sendCommandAndCapture } from "../action/skills/social/chat.js";
import { ProfileStore } from "../connection/profiles.js";
import { MinecraftSession } from "../connection/session.js";
import { extractDisconnectReason } from "../observation/decode/text.js";
import { ChatIngest } from "../observation/ingest/chat.js";
import { attachPacketIngest } from "../observation/ingest/packets.js";
import { attachWorldEventIngest } from "../observation/ingest/world_events.js";
import { listedPlayerNames } from "../observation/read/entities.js";
import { evaluateActiveDanger, readWorldSnapshot } from "../observation/read/snapshot.js";
import { ObservationStore } from "../observation/record/store.js";
import type { ViewerCameraMode, ViewerHandle } from "../observation/view/viewer.js";
import { MinecraftVisionCapturer } from "../observation/view/vision.js";
import {
  dispatchMinecraftTool,
  type JoinServerParams,
  type MinecraftToolHost,
} from "../policy/brain/tools.js";
import { CerebellumExecutor } from "../policy/cerebellum/executor.js";
import {
  computeProgressDigest,
  filterTabuOptions,
  OptionHistory,
} from "../policy/cerebellum/option_history.js";
import { canContinueActionStep, verifyActionPreflight } from "../policy/cerebellum/preflight.js";
import { LocalProtectionCoordinator } from "../policy/reflex/reflex.js";
import { projectBrainView } from "../projection/brain_view.js";
import type { DecisionMenu, Target } from "../projection/cerebellum_menu.js";
import { projectPerceptionFrame } from "../projection/perception_frame.js";
import { SecretRedactor } from "../shared/redaction.js";
import { sleepAbortable } from "../shared/timing.js";
import { buildHandshake } from "./handshake.js";
import {
  attachRespawnHandler,
  buildJoinServerSummary,
  captureSenseMedia,
  evaluateActiveBlueprintProgress,
  IdleGlanceStepper,
  isPinnedHoldAssignment,
  startViewerIfEnabled,
} from "./lifecycle.js";
import { WorldProject } from "./project.js";
import { BodyReporter } from "./reporting.js";
import { ThoughtBubbleController } from "./thought_bubble.js";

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
  private readonly thoughtBubble: ThoughtBubbleController;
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
  private readonly idleGlance = new IdleGlanceStepper();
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
    this.thoughtBubble = new ThoughtBubbleController({
      getBot: () => this.session.getBot(),
      getStore: () => this.observationStore,
      isAuthInProgress: () => this.session.isAuthHandshakeInProgress(),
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
        if (this.thoughtBubble.onServerSystemMessage(text)) return;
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
        this.thoughtBubble.markConnected();
      },
      onAuthHandshakeFinished: () => {
        this.reporter.clearSystemNoticeTimer();
        this.thoughtBubble.markConnected();
      },
      onAfterAuth: async (bot) => ({ viewerUrl: await this.ensureViewerStarted(bot) }),
      onWillDisconnect: (bot) => {
        this.thoughtBubble.reset();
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
        duplicateReason: params => this.project.duplicateReason(params),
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
        onActionFinished: (optionId, ok, detail, revision, disposition) => {
          this.log(`tactic ${ok ? "ok" : disposition}: ${optionId} (${detail})`);
          if (optionId === "recover_corpse") this.project.remember(this.observationStore);
          if (ok && choice.finishAssignment && !this.control.held) {
            this.reporter.reportMilestone(detail);
          } else if (!this.control.held && this.assignment?.directive_revision === revision) {
            const stallSummary = this.optionHistory.getActiveStallNotice(revision);
            if (this.optionHistory.takeStallAlert(revision)) {
              this.reporter.reportStall(stallSummary);
            }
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

  onActivity(event: BodyActivityEvent): void {
    this.thoughtBubble.onBrainActivity(event);
  }

  async onControl(command: BodyControlCommand): Promise<void> {
    this.menus.clear();
    this.cerebellum.updateDirectiveRevisionOnStop(command.directive_revision);
    this.cerebellum.stop(this.session.getBot());
    this.thoughtBubble.onAmbientUpdate(null, null);
    this.log(`Body control (${command.mode}): ${command.reason}`);
  }

  async onSense(request: BodySenseRequest): Promise<SenseResponse> {
    const bot = this.session.getBot();
    const store = this.observationStore;
    const attachments: BinaryMediaAttachment[] = [];
    let mediaInfo: Record<string, unknown> | undefined;

    // Capture media FIRST so the snapshot sequence & state reflect the exact post-capture world instant.
    if (request.include_media && bot && bot.entity) {
      const captured = await captureSenseMedia({
        bot,
        getLiveBot: () => this.session.getBot(),
        store,
        streamIds: request.stream_ids,
        provisionalSeq: this.sequence + 1,
        enableVision: this.enableVision,
        viewer: this.viewer,
        visionCapturer: this.visionCapturer,
        povCaptureFn: this.povCaptureFn,
      });
      attachments.push(...captured.attachments);
      mediaInfo = captured.mediaInfo;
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
          includeTacticalFooting: true,
        }),
        controlRevision: this.control.revision,
        assignment: this.assignment,
        stallNotice: this.optionHistory.getActiveStallNotice(this.cerebellum.getDirectiveRevision()),
        activeExecution: this.arbiter.getActiveExecution(),
        interruption: this.arbiter.lastInterruption ?? undefined,
        pendingEffects: this.optionHistory.pendingEffects(),
        recentOutcomes: this.optionHistory.getRecentOutcomes(),
        blueprintProgress: freshBot?.entity
          ? evaluateActiveBlueprintProgress({
              bot: freshBot,
              store,
              blueprints: this.blueprints,
              project: this.project,
              assignment: this.assignment,
            })
          : null,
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
    let releaseHeadLock: (() => void) | null = null;
    if (locksHead) {
      this.idleGlance.stop();
      this.ambient.clearActive();
      this.attention.clearAmbientTarget();
      releaseHeadLock = this.attention.acquireActionLock();
    }
    let response: ToolResponse;
    try {
      response = await dispatchMinecraftTool(command, this, session, cancelToken);
    } finally {
      releaseHeadLock?.();
    }
    const { result, attachments } = response;
    if (command.tool_name === "chat" && !result.is_error) {
      this.thoughtBubble.onOutgoingChat();
    }
    if (!result.is_error && reviewed) this.optionHistory.resolve(reviewed, false);
    if (command.tool_name === "act" && command.args.action === "recover_corpse") {
      this.project.remember(this.observationStore);
    }
    const isDryRunBlueprint =
      command.tool_name === "design_blueprint" && command.args.dry_run === true;
    const emitsPerception =
      command.tool_name === "act" ||
      command.tool_name === "chat" ||
      (!result.is_error && !isDryRunBlueprint &&
        (command.tool_name === "pin_waypoint" || command.tool_name === "design_blueprint" || command.tool_name === "join_server"));
    if (emitsPerception) void this.emitPerceptionIfReady(true);
    return attachments?.length ? { result, attachments } : { result };
  }

  async onDisconnected(reason: string): Promise<void> {
    this.thoughtBubble.reset();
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
    return buildJoinServerSummary({
      result,
      store: this.observationStore,
      onlinePlayers: this.getOnlinePlayers(),
      visionReady: this.isVisionReady(),
    });
  }

  async leaveServer(reason = "requested by Brain"): Promise<string> {
    return this.session.disconnect(reason);
  }

  private handleWorldTransition(bot: Bot | null): void {
    if (this.projectedWorld === this.observationStore.world) return;
    if (this.projectedWorld !== undefined) {
      const server = this.session.getServerLabel();
      if (bot?.entity && server) {
        this.project.open(bot, server, this.observationStore, this.blueprints);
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
    let blueprintProgress =
      bot && bot.entity
        ? evaluateActiveBlueprintProgress({
            bot,
            store: this.observationStore,
            blueprints: this.blueprints,
            project: this.project,
            assignment: this.assignment,
          })
        : null;
    const snapshot = readWorldSnapshot({
      sequence,
      bot,
      serverLabel: this.session.getServerLabel(),
      store: this.observationStore,
      assignmentParams: (this.assignment?.params ?? null) as Record<string, unknown> | null,
      blueprintMissing: blueprintProgress?.missing ?? null,
    });
    const isPinnedHold = isPinnedHoldAssignment(this.assignment?.params);
    const hasDanger = snapshot.connected && evaluateActiveDanger(snapshot).hasDanger;
    this.cerebellum.setAmbientContext({ allowAmbientDrift: !isPinnedHold && !hasDanger, hasDanger });
    const agreement = this.assignment;
    const rev = this.cerebellum.getDirectiveRevision();
    const tracking = bot?.entity && snapshot.connected && agreement?.params?.until &&
      agreement.directive_revision === rev && (agreement.expires_at_ms ?? Infinity) > snapshot.nowMs &&
      !this.control.held && !this.arbiter.isBrainActionActive() &&
      !this.arbiter.isReflexActive() && !this.cerebellum.isActing();
    if (tracking) {
      const evidence = this.optionHistory.finishIfObserved(agreement.params, snapshot, blueprintProgress);
      if (evidence) {
        if ((agreement.params.until as { built?: boolean }).built && blueprintProgress?.complete) {
          this.blueprints.markCompleted();
          this.project.saveDesign(this.blueprints);
          blueprintProgress = null;
        }
        this.menus.clear();
        this.cerebellum.stop(bot);
        this.reporter.reportMilestone(evidence);
      }
    }
    const execution = this.arbiter.getActiveExecution();
    const recentOutcomes = this.optionHistory.getRecentOutcomes(6, rev, 35_000);
    if (snapshot.connected) {
      this.optionHistory.observeProgress(computeProgressDigest(snapshot, blueprintProgress));
      const waiting = tracking && !hasDanger && execution?.action_id === "hold_position";
      this.optionHistory.observeDestinationHold(waiting ? agreement.params : null, snapshot, rev);
      if (waiting && this.optionHistory.takeStallAlert(rev, snapshot.nowMs)) {
        this.reporter.reportStall(this.optionHistory.getActiveStallNotice(rev, snapshot.nowMs));
      }
      this.thoughtBubble.onAmbientUpdate(this.arbiter.getActiveOptionId(), blueprintProgress);
    }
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
      activeExecution: execution,
      interruption: this.arbiter.lastInterruption ? { ...this.arbiter.lastInterruption } : undefined,
      recentOutcomes,
      lastGiftTossAtMs: this.lastGiftTossAtMs,
      redactor: this.redactor,
      isUnreachableBlock: (pos) => this.unreachableBlocks.isUnreachable(pos),
      stallNotice: this.optionHistory.getUnreportedStallNotice(rev, snapshot.nowMs),
      socialEmoteCoolingDown: this.optionHistory.isSocialEmoteCoolingDown(snapshot.nowMs),
      repositionCoolingDown: this.optionHistory.isRepositionCoolingDown(
        snapshot.connected ? snapshot.health : null,
        snapshot.nowMs,
      ),
      filterOptions: (candidates, nowMs) =>
        filterTabuOptions(candidates, this.optionHistory, nowMs).filter(
          (option) => !this.optionHistory.blocks(option.id) || option.id === this.arbiter.getActiveOptionId(),
        ),
    });
  }

  private async ensureViewerStarted(bot: Bot): Promise<string | null> {
    this.viewer = await startViewerIfEnabled({
      bot,
      currentViewer: this.viewer,
      viewerPort: this.viewerPort,
      defaultCamera: this.defaultCamera,
      enableVision: this.enableVision,
      visionCapturer: this.visionCapturer,
      log: (message) => this.log(message),
    });
    return this.viewer?.url ?? null;
  }

  private detachAllHooks(includePacketIngest: boolean): void {
    this.idleGlance.stop();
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
    if (stimulus.kind.startsWith("player_")) this.optionHistory.resetSocialEmoteCooldown();
    const bot = this.session.getBot();
    const glanced = this.attention.onStimulus(stimulus, bot);
    if (glanced && bot?.entity && !this.arbiter.getActiveOptionId() && !this.control.held) {
      this.idleGlance.start(
        bot,
        this.attention,
        () =>
          this.session.getBot() === bot &&
          Boolean(bot.entity) &&
          !this.control.held &&
          !this.arbiter.getActiveOptionId() &&
          !this.arbiter.isReflexActive() &&
          !this.arbiter.isBrainActionActive() &&
          Boolean(this.attention.getActiveGlance()),
      );
    }
    if (stimulus.urgency === "alert") {
      void this.emitPerceptionIfReady();
    }
  }

  private wireBotHooks(bot: Bot): void {
    this.detachAllHooks(false);
    bindRemovalRules(bot, {
      ref: pos => this.observationStore.blockRef(pos),
      notify: detail => this.reporter.reportStall(detail),
      scope: () => removalScope(this.assignment, this.cerebellum.getDirectiveRevision(), this.observationStore),
    });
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
    const detachRespawn = attachRespawnHandler({
      bot,
      getLiveBot: () => this.session.getBot(),
      invalidateControl: () => this.control.invalidate(),
      getActiveOptionId: () => this.arbiter.getActiveOptionId(),
      stopCerebellum: () => this.cerebellum.stop(bot),
      clearLastInterruption: () => { this.arbiter.lastInterruption = null; },
      onWorldTransition: () => this.handleWorldTransition(bot),
      store: this.observationStore,
      project: this.project,
      scheduleReflex: schedule,
    });
    this.detachBotHooks = [
      attachDoorNavigationHelper(bot),
      detachRespawn,
      () => { clearInterval(timer); bot.off("physicsTick", onPhysicsTick); this.checkBreathing = undefined; },
      this.chatIngest.attach(bot),
      attachWorldEventIngest(bot, this.observationStore, {
        onBodyUpdate: schedule,
        onSalientStimulus: (stimulus) => this.handleSalientStimulus(stimulus),
        onObservedChange: () => { void this.emitPerceptionIfReady(); },
        onLowHealth: ({ health, maxHealth, threatNote }) => this.reporter.reportLowHealth(health, maxHealth, threatNote),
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
