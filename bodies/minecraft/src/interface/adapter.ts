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
import { attachNativeRouteControls } from "../action/skills/primitives/navigation.js";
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
import type { ViewerHandle } from "../observation/view/viewer.js";
import { BodyCamera, type CameraOptions } from "./camera.js";
import {
  dispatchMinecraftTool,
  type JoinServerParams,
  type MinecraftToolHost,
} from "../policy/brain/tools.js";
import { CerebellumExecutor } from "../policy/cerebellum/executor.js";
import { OptionHistory } from "../policy/cerebellum/option_history.js";
import { canContinueActionStep } from "../policy/cerebellum/preflight.js";
import { LocalProtectionCoordinator } from "../policy/reflex/reflex.js";
import { projectBrainView } from "../projection/brain_view.js";
import type { DecisionMenu } from "../projection/cerebellum_menu.js";
import { projectPerceptionFrame } from "../projection/perception_frame.js";
import { SecretRedactor } from "../shared/redaction.js";
import { sleepAbortable } from "../shared/timing.js";
import { buildHandshake } from "./handshake.js";
import {
  attachRespawnHandler,
  buildJoinServerSummary,
  evaluateActiveBlueprintProgress,
  IdleGlanceStepper,
} from "./lifecycle.js";
import { getMountedVehicle } from "../shared/mineflayer_ext.js";
import { observeFootstep } from "../observation/ingest/footsteps.js";
import { Assignment } from "./assignment.js";
import { availableChoices, matchesTarget, resolveChoice } from "./choices.js";
import { stationaryActivity } from "../shared/activity.js";
import { WorldProject } from "./project.js";
import { BodyReporter } from "./reporting.js";
import { ThoughtBubbleController } from "./thought_bubble.js";


export interface MinecraftAdapterOptions extends CameraOptions {
  bodyId?: string;
  profilesFile?: string;
  watchdogMs?: number;
  logger?: (message: string) => void;
}

export class MinecraftBodyAdapter extends BodyAdapter implements MinecraftToolHost {
  private readonly bodyId: string;
  private readonly redactor = new SecretRedactor();
  private readonly observationStore: ObservationStore;
  private readonly arbiter = new BodyArbiter(
    this.control,
    (bot) => this.session.retireStalledDriver(bot),
    () => {
      // A whole action can fit between two observations. Break only the
      // pending pause, keeping the journey and any unresolved failures.
      if (this.canAdvanceActivity) return;
      this.task.interruptPause();
      this.optionHistory.interruptDestinationHold();
    },
  );
  private readonly attention = new AttentionController();
  private readonly ambient = new AmbientPresenceController();
  private readonly task: Assignment;
  private get assignment() {
    return this.task.current;
  }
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
  private readonly camera: BodyCamera;
  private readonly watchdogMs: number;
  private readonly log: (message: string) => void;

  private detachPacketIngest: (() => void) | null = null;
  private detachBotHooks: Array<() => void> = [];
  private readonly idleGlance = new IdleGlanceStepper();
  private sequence = 0;
  private lastCommandAtMs = 0;
  private checkBreathing?: () => void;
  private lastGiftTossAtMs = 0;
  private lastPerceptionEmitMs = -Infinity;
  private pendingPerception?: NodeJS.Timeout;
  private minPerceptionIntervalMs = 200;
  private activeSession: BodySessionHandle | null = null;

  constructor(options: MinecraftAdapterOptions = {}) {
    super();
    this.bodyId = options.bodyId ?? "minecraft";
    this.observationStore = new ObservationStore({ redactor: this.redactor });
    this.task = new Assignment(this.observationStore.combat);
    this.cerebellum = new CerebellumExecutor(
      this.arbiter,
      this.optionHistory,
      this.attention,
      this.ambient,
    );
    this.watchdogMs = options.watchdogMs ?? 20_000;
    this.log =
      options.logger ??
      ((message) => console.error(`[om-body-minecraft] ${this.redactor.scrub(message)}`));
    this.camera = new BodyCamera(options, this.log);
    this.reporter = new BodyReporter({
      getBot: () => this.session.getBot(),
      getActiveSession: () => this.activeSession,
      getActiveOptionId: () => this.arbiter.getActiveOptionId(),
      log: (message) => this.log(message),
    }, this.redactor);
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
    this.project = new WorldProject(
      profiles.filePath + ".work",
      this.bodyId,
      () => this.task.activeParams,
      (...args) => {
        if (this.task.recordTransfer(...args)) this.menus.clear();
      },
    );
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
          () => {
            const interrupted = Boolean(this.task.activeParams);
            this.project.terrain?.revoke();
            this.revokeActivity();
            this.control.invalidate();
            this.observationStore.views.reset();
            this.camera.attention.reset();
            this.unreachableBlocks.clear();
            this.cerebellum.stop(bot);
            if (interrupted) this.reporter.reportRelocation();
            queueMicrotask(() => {
              if (this.session.getBot() === bot) void this.emitPerceptionIfReady();
            });
          },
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
      onAfterAuth: async (bot) => ({ viewerUrl: await this.camera.start(bot, this.observationStore, this.project.viewDirectory) }),
      onWillDisconnect: (bot) => {
        this.thoughtBubble.reset();
        this.revokeActivity();
        this.project.flushSync();
        this.control.invalidate();
        this.cerebellum.stop(bot);
        this.reporter.clearPendingTimers();
        this.observationStore.clearConnectionState();
        this.detachAllHooks(true);
        this.camera.close();
      },
      onUnexpectedDisconnect: (previousServer, detail) => {
        this.reporter.reportUnexpectedDisconnect(previousServer, detail);
      },
      log: (message) => this.log(message),
    });
  }

  getViewer(): ViewerHandle | null {
    return this.camera.viewer;
  }

  get visionCapturer() { return this.camera.capturer; }

  getSession(): MinecraftSession {
    return this.session;
  }

  buildHandshake(): BodyHandshake {
    return buildHandshake(this.bodyId, this.isVisionReady(), this.camera.auxiliary);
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

  getActivityProgress() {
    return this.task.progress(this.project.terrain?.grants);
  }

  get allowAttacks() {
    return this.task.activeParams?.allow_attacks !== false;
  }

  getProtectedPartner(): string | undefined {
    return this.task.protectedPartner;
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
    return this.camera.enabled;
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

  sendCommandAndCapture(command: string, maxWaitMs = 650, beforeSend?: () => void): Promise<string[]> {
    return sendCommandAndCapture(
      this.session.getBot(),
      command,
      this.chatIngest,
      this.redactor,
      maxWaitMs,
      beforeSend,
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
    const previousActivity = this.assignment?.params.activity;
    if (!this.task.accept(context, this.project.terrain?.grants)) return;
    const trail = this.observationStore.mobility.companion;
    if (trail.player !== this.assignment?.params.partner) trail.reset();
    if (
      !previousActivity &&
      this.assignment?.params.activity &&
      this.camera.enabled &&
      this.camera.viewer
    )
      this.camera.capturer.warmUp(this.camera.viewer);
    this.menus.clear();
    this.optionHistory.beginAssignment();
    this.unreachableBlocks.clear();
    if (!this.arbiter.isReflexActive() && !this.arbiter.isBrainActionActive())
      this.cerebellum.stop(this.session.getBot());
    await this.emitPerceptionIfReady(true);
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
    const decision = resolveChoice(
      command,
      this.menus.get(command.source_perception_sequence),
      this.task,
      this.getBot(),
      this.observationStore,
      this.blueprints,
      nowMs,
    );
    // One decision per observation, including a rejected choice. A later
    // change of position must not make that old choice executable again.
    this.menus.delete(command.source_perception_sequence);
    if ("rejection" in decision) return decision.rejection;
    const { bot, assignment, choice, axes, gaze } = decision;
    this.lastCommandAtMs = nowMs;
    const menuHealth = bot.health;
    const disposition = this.cerebellum.executeOption(
      bot,
      choice,
      axes,
      command.directive_revision,
      {
        worldRecord: this.observationStore.worldRecord,
        unreachable: this.unreachableBlocks,
        store: this.observationStore,
        blueprints: this.blueprints,
        inventoryTargets: assignment.params.until?.inventory,
        protectedPartner: this.getProtectedPartner(),
        allowAttacks: this.allowAttacks,
        reserve: assignment.params.reserve,
        allowContainerDemolition: assignment.params.allow_container_demolition === true,
        saveDesign: () => this.project.saveDesign(this.blueprints),
        matches: (target) => matchesTarget(bot, this.observationStore, target),
        duplicateReason: (params) => this.project.duplicateReason(params),
        submit: (params, id, attempt) => this.project.submit(bot, params, id, attempt),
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
          if (this.control.held || !this.task.accepts(assignment)) return;
          const milestone = ok && this.task.confirmed(choice, detail);
          if (milestone) {
            this.menus.clear();
            this.reporter.reportMilestone(assignment.directive_revision, milestone);
          } else {
            const stallSummary = this.optionHistory.getActiveStallNotice(revision);
            if (this.optionHistory.takeStallAlert(revision)) {
              this.reporter.reportStall(revision, stallSummary);
            }
          }
          void this.emitPerceptionIfReady();
        },
        onCue: (text) => this.pushCue(text),
        onGiftTossed: () => this.notifyGiftTossed(),
        onCombatSwing: (targetPos) => this.camera.viewer?.notifyCombatSwing(targetPos),
        onArrowShot: (from, to) => this.camera.viewer?.notifyArrowShot(from, to),
      },
      gaze,
    );

    return {
      sequence: command.sequence,
      status: disposition === "deferred" ? "deferred" : "accepted",
    };
  }

  onActivity(event: BodyActivityEvent): void {
    this.thoughtBubble.onBrainActivity(event);
  }

  private revokeActivity(revision?: number): void {
    this.task.cancel(revision);
    this.observationStore.mobility.companion.reset();
    this.menus.clear();
    this.optionHistory.beginAssignment();
  }

  async onControl(command: BodyControlCommand): Promise<void> {
    this.observationStore.views.reset();
    this.camera.attention.reset();
    this.revokeActivity(command.directive_revision);
    this.cerebellum.stop(this.session.getBot());
    this.thoughtBubble.onAmbientUpdate(null, null);
    this.log(`Body control (${command.mode}): ${command.reason}`);
  }

  private evaluateBlueprint(bot: Bot | null) {
    if (!bot?.entity) return null;
    return evaluateActiveBlueprintProgress({
      bot,
      store: this.observationStore,
      blueprints: this.blueprints,
      project: this.project,
      assignment: this.assignment,
    });
  }

  async onSense(request: BodySenseRequest): Promise<SenseResponse> {
    const store = this.observationStore;
    const { attachments, mediaInfo } = await this.camera.sense(request, () => this.getBot(), store, this.sequence + 1);
    const sequence = ++this.sequence;
    for (const attachment of attachments) {
      attachment.sequence = sequence;
    }

    const freshBot = this.session.getBot();
    this.project.reconcilePending();
    const perception = projectBrainView(
      {
        snapshot: readWorldSnapshot({
          sequence,
          bot: freshBot,
          serverLabel: this.session.getServerLabel(),
          store,
          includeTacticalFooting: true,
          assignmentParams: this.assignment?.params,
        }),
        controlRevision: this.control.revision,
        assignment: this.task.projection,
        activityProgress: this.getActivityProgress(),
        stallNotice: this.optionHistory.getActiveStallNotice(this.task.revision),
        activeExecution: this.arbiter.getActiveExecution(),
        interruption: this.arbiter.lastInterruption ?? undefined,
        pendingEffects: this.project.pendingEffects(),
        recentOutcomes: this.optionHistory.getRecentOutcomes(),
        recentHandoffs: this.project.recentHandoffs(),
        blueprintProgress: this.evaluateBlueprint(freshBot),
        lastGiftTossAtMs: this.lastGiftTossAtMs,
        redactor: this.redactor,
      },
      store.lastDeath,
    );
    const cue = this.camera.attention.recent(unixNowMs());
    if (cue) (perception.state as Record<string, unknown>).visual_change = cue;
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
    let releaseHeadLock: (() => void) | undefined;
    if (command.tool_name === "act") {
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
    this.cancelPendingPerception();
    this.task.reset();
    this.menus.clear();
    this.observationStore.dialogue.resetSession();
    this.reporter.clearPendingTimers();
    if (!this.arbiter.isReflexActive() || !this.control.allowsLocalProtection) {
      this.cerebellum.stop(this.session.getBot());
    }
    this.observationStore.views.reset();
    this.camera.attention.reset();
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
    const idleIntervalMs = Math.max(this.minPerceptionIntervalMs, 500);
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

      const emitted = await this.emitPerceptionIfReady();
      if (!emitted && (stopSignal.aborted || this.activeSession !== session)) {
        break;
      }

      const active = this.arbiter.getActiveOptionId();
      const waitMs = !bot?.entity
        ? lobbyIntervalMs
        : active && active !== "hold_position"
          ? this.minPerceptionIntervalMs
          : idleIntervalMs;
      await sleepAbortable(Math.max(25, waitMs - (unixNowMs() - nowMs)), stopSignal);
    }
  }

  private cancelPendingPerception() {
    clearTimeout(this.pendingPerception);
    this.pendingPerception = undefined;
  }

  async emitPerceptionIfReady(force = false): Promise<boolean> {
    const session = this.activeSession;
    if (!session) return false;
    const now = performance.now();
    const remaining = this.lastPerceptionEmitMs + this.minPerceptionIntervalMs - now;
    if (!force && remaining > 0) {
      // Coalesce bursts into one fresh read at the next permitted instant.
      // Queuing captured frames here could revive a superseded target.
      this.pendingPerception ??= setTimeout(() => {
        this.pendingPerception = undefined;
        if (this.activeSession === session) void this.emitPerceptionIfReady();
      }, Math.ceil(remaining)).unref();
      return true;
    }
    this.cancelPendingPerception();
    this.lastPerceptionEmitMs = now;

    const { frame, attachments } = this.buildCurrentPerceptionFrame(++this.sequence, session);
    try {
      await session.emitPerception(frame, attachments);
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
      this.camera.close();
      const server = this.session.getServerLabel();
      if (bot?.entity && server) {
        this.project.open(bot, server, this.observationStore, this.blueprints);
        void this.camera.start(bot, this.observationStore, this.project.viewDirectory);
      } else {
        this.blueprints.clear();
      }
      this.revokeActivity();
      if (!this.arbiter.isReflexActive() && !this.arbiter.isBrainActionActive()) {
        this.cerebellum.stop(bot);
      }
    }
    this.projectedWorld = this.observationStore.world;
  }

  private get canAdvanceActivity(): boolean {
    return !this.control.held &&
      !this.arbiter.isBrainActionActive() &&
      !this.arbiter.isReflexActive() &&
      this.cerebellum.activeOperation?.kind !== "act";
  }

  private buildCurrentPerceptionFrame(sequence: number, session: BodySessionHandle) {
    const bot = this.session.getBot();
    this.project.reconcilePending();
    let blueprintProgress = this.evaluateBlueprint(bot);
    const snapshot = readWorldSnapshot({
      sequence,
      bot,
      serverLabel: this.session.getServerLabel(),
      store: this.observationStore,
      assignmentParams: (this.assignment?.params ?? null) as Record<string, unknown> | null,
      blueprintMissing: blueprintProgress?.missing ?? null,
    });
    const isPinnedHold = stationaryActivity(this.assignment?.params);
    const danger = snapshot.connected ? evaluateActiveDanger(snapshot) : undefined;
    const hasDanger = danger?.hasDanger ?? false;
    this.cerebellum.setAmbientContext({ allowAmbientDrift: !isPinnedHold && !hasDanger, hasDanger });
    const agreement = this.assignment;
    const rev = this.task.revision;
    const operation = this.cerebellum.activeOperation;
    const tracking =
      !!bot?.entity &&
      snapshot.connected &&
      !!agreement &&
      !this.task.completed &&
      this.task.accepts(agreement, snapshot.nowMs);
    const canAdvance = this.canAdvanceActivity;
    if (tracking) {
      const seatLoss = canAdvance && this.observationStore.mobility.transit.takeSeatLoss();
      if (seatLoss) this.reporter.reportStall(rev, seatLoss, snapshot.nowMs);
      const previousPhase = this.task.currentPhase;
      const milestone = this.task.observe(snapshot, blueprintProgress, { operation, canAdvance, danger });
      if (milestone && this.task.accepts(agreement)) {
        if (milestone.terminal && agreement.params.until?.built && blueprintProgress?.complete) {
          this.blueprints.markCompleted();
          this.project.saveDesign(this.blueprints);
          blueprintProgress = null;
        }
        // A report within the same phase cannot invalidate a decision still in flight.
        if (this.task.currentPhase !== previousPhase) this.menus.clear();
        if (milestone.terminal) this.cerebellum.stop(bot);
        this.reporter.reportMilestone(agreement.directive_revision, milestone, snapshot);
      }
    }
    const execution = this.arbiter.getActiveExecution();
    const recentOutcomes = this.optionHistory.getRecentOutcomes(6, rev, 35_000);
    let destinationPause: string | undefined;
    if (snapshot.connected) {
      const progress = this.optionHistory.observeActivity(snapshot, {
        revision: rev,
        params: agreement?.params,
        blueprint: blueprintProgress,
        operation,
        actionId: execution?.action_id,
        canTrackPause: tracking && canAdvance && !this.task.completed && !hasDanger,
      });
      destinationPause = progress.destinationPause;
      if (progress.alert) this.reporter.reportStall(rev, progress.alert, snapshot.nowMs);
      this.thoughtBubble.onAmbientUpdate(this.arbiter.getActiveOptionId(), blueprintProgress);
    }
    const attachments = snapshot.connected && bot?.entity && this.camera.enabled && this.camera.viewer
      ? this.camera.attention.update(snapshot, bot, this.observationStore, this.visionCapturer,
          this.camera.viewer, session, hasDanger || this.control.held || this.arbiter.isReflexActive())
      : [];
    const frame = projectPerceptionFrame({
      assignment: this.task.projection,
      activityProgress: this.getActivityProgress(),
      movement: this.cerebellum.getMovement(),
      pendingEffects: this.project.pendingEffects(),
      onMenu: (menu, standby) => {
        if (standby) {
          this.menus.clear();
          this.cerebellum.releaseHold(bot);
          return;
        }
        this.menus.set(sequence, menu);
        if (this.menus.size > 24) this.menus.delete(this.menus.keys().next().value!);
      },
      controlRevision: this.control.revision,
      snapshot,
      blueprintProgress,
      activeExecution: execution,
      interruption: this.arbiter.lastInterruption ? { ...this.arbiter.lastInterruption } : undefined,
      recentOutcomes,
      recentHandoffs: this.project.recentHandoffs(snapshot.nowMs),
      lastGiftTossAtMs: this.lastGiftTossAtMs,
      redactor: this.redactor,
      isUnreachableBlock: (pos) => this.unreachableBlocks.isUnreachable(pos),
      destinationPause,
      stallNotice: this.optionHistory.getUnreportedStallNotice(rev, snapshot.nowMs),
      socialEmoteCoolingDown: this.optionHistory.isSocialEmoteCoolingDown(snapshot.nowMs),
      repositionCoolingDown: snapshot.connected && this.optionHistory.isRepositionCoolingDown(snapshot),
      filterOptions: (candidates, nowMs, actions) =>
        bot
          ? availableChoices(
              candidates,
              actions,
              nowMs,
              bot,
              this.task,
              this.optionHistory,
              this.project,
              this.cerebellum.activeChoice,
              (reason) => this.reporter.reportStall(agreement?.directive_revision, reason, nowMs),
            )
          : [],
    });
    const cue = this.camera.attention.recent(snapshot.nowMs);
    if (cue && snapshot.connected) (frame.state as Record<string, unknown>).visual_change = cue;
    return { frame, attachments };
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
      ref: (pos) => this.observationStore.blockRef(pos),
      notify: (detail) => this.reporter.reportStall(this.assignment?.directive_revision, detail),
      scope: () => removalScope(this.assignment, this.task.revision, this.observationStore),
    });
    const reflex = new LocalProtectionCoordinator(this.arbiter, this.observationStore);
    let queued = false;
    const schedule = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (this.checkBreathing !== schedule || this.session.isAuthHandshakeInProgress()) return;
        const current = this.assignment;
        if (current && !this.task.accepts(current)) {
          this.revokeActivity();
          if (!this.arbiter.isReflexActive() && !this.arbiter.isBrainActionActive())
            this.cerebellum.stop(bot);
        }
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
    const onPhysicsTick = () => {
      schedule();
      if (bot.entity)
        this.observationStore.mobility.transit.sample(
          bot.entity.position,
          !getMountedVehicle(bot) && bot.entity.onGround,
        );
      observeFootstep(bot, this.observationStore, this.assignment?.params.partner);
    };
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
      attachNativeRouteControls(bot),
      detachRespawn,
      () => { clearInterval(timer); bot.off("physicsTick", onPhysicsTick); this.checkBreathing = undefined; },
      this.chatIngest.attach(bot),
      attachWorldEventIngest(bot, this.observationStore, {
        onBodyUpdate: schedule,
        onCellUpdate: (...event) => this.project.terrain?.observe(...event),
        onObservedChange: () => { void this.emitPerceptionIfReady(); },
        onLowHealth: ({ health, maxHealth, threatNote }) => this.reporter.reportLowHealth(health, maxHealth, threatNote),
        onDeath: () => {
          this.project.terrain?.revoke();
          this.revokeActivity();
          this.cerebellum.stop(bot);
          this.control.invalidate();
          this.project.remember(this.observationStore);
          this.reporter.reportDeath();
        },
      }),
    ];
  }
}
