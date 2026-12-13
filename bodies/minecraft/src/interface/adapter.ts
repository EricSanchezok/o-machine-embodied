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
  type BodyProjectionContext,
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
import { WorldProject } from "./project.js";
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
import type { DecisionMenu, Target } from "../projection/cerebellum_menu.js";
import { CerebellumExecutor } from "../policy/cerebellum/executor.js";
import { filterTabuOptions, OptionHistory } from "../policy/cerebellum/option_history.js";
import { BreathingReflex } from "../policy/reflex/reflex.js";
import { readInventory } from "../observation/read/inventory.js";
import { readWorldSnapshot } from "../observation/read/snapshot.js";
import { projectBrainView } from "../projection/brain_view.js";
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
      onPrivateNotice: () => this.reporter.reportPrivateNotice(),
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
    if (target.block)
      return (
        bot.blockAt(target.pos)?.name === target.block &&
        this.observationStore.blockRef(target.pos) === target.ref
      );
    if (target.player || target.entity !== undefined) {
      const entity = target.player
        ? bot.players[target.player]?.entity
        : bot.entities[target.entity!];
      return !!entity && this.observationStore.entityRef(entity.id, entity.uuid) === target.ref;
    }
    return true;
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
    const menu = this.menus.get(command.source_perception_sequence);
    if (
      !menu ||
      menu.world !== this.observationStore.world ||
      menu.connection !== this.observationStore.connection ||
      menu.chatRevision !== this.observationStore.eventLog.chatRevision ||
      unixNowMs() - menu.issuedAt > 4000 ||
      command.directive_revision !== this.assignment?.directive_revision ||
      command.valid_until_ms < unixNowMs() ||
      (this.assignment.expires_at_ms ?? Infinity) <= unixNowMs()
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
    const operation = choice.operation;
    if (operation.kind === "act") {
      const { params } = operation;
      const inventory = readInventory(bot, this.observationStore.inventory).totals;
      const insufficient = Object.entries(choice.required ?? {}).some(
        ([item, count]) => (inventory[item] ?? 0) < count,
      );
      const changed = Object.entries(choice.inventory ?? {}).some(
        ([item, count]) => inventory[item] !== count,
      );
      const changedSlot =
        choice.slotItem && bot.currentWindow?.slots[Number(params.slot)]?.name !== choice.slotItem;
      const changedPlan =
        choice.blueprintRevision !== undefined &&
        choice.blueprintRevision !== this.blueprints.getActive()?.revision;
      if (insufficient || changed || changedSlot || changedPlan)
        return {
          sequence: command.sequence,
          status: "stale_dropped",
          reason: "Supplies, slot or building plan changed.",
        };
    }
    this.menus.delete(command.source_perception_sequence);
    this.lastCommandAtMs = unixNowMs();
    const menuHealth = bot.health;
    const disposition = this.cerebellum.executeOption(
      bot,
      choice,
      command.payload.axis_choices,
      command.directive_revision,
      {
        worldRecord: this.observationStore.worldRecord,
        unreachable: this.unreachableBlocks,
        matches: (target) => this.matches(bot, target),
        submit: (params, id) => this.project.submit(bot, params, id),
        canContinue: (step) => {
          if (
            command.directive_revision !== this.assignment?.directive_revision ||
            (this.assignment.expires_at_ms ?? Infinity) <= unixNowMs() ||
            menu.chatRevision !== this.observationStore.eventLog.chatRevision
          )
            return false;
          if (
            step.blueprintRevision !== undefined &&
            step.blueprintRevision !== this.blueprints.getActive()?.revision
          )
            return false;
          if (!choice.continuation) return true;
          const pos = step.target!.pos;
          if (
            bot.health < menuHealth ||
            (bot.entity as { isInWater?: boolean }).isInWater ||
            Object.values(bot.players).some(
              (p) => p.entity && p.entity !== bot.entity && p.entity.position.distanceTo(pos) < 1.5,
            )
          )
            return false;
          if (
            step.operation.kind === "act" &&
            step.operation.params.action === "mine" &&
            bot.entity.position.floored().offset(0, -1, 0).equals(pos)
          )
            return false;
          return Object.entries(step.required ?? {}).every(
            ([name, count]) =>
              bot.inventory
                .items()
                .reduce((total, i) => total + (i.name === name ? i.count : 0), 0) >= count,
          );
        },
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
    const sequence = ++this.sequence;
    const bot = this.session.getBot();
    const store = this.observationStore;
    const perception = projectBrainView(
      {
        snapshot: readWorldSnapshot({
          sequence,
          bot,
          serverLabel: this.session.getServerLabel(),
          store,
        }),
        controlRevision: this.control.revision,
        assignment: this.assignment,
        activeExecution: this.arbiter.getActiveExecution(),
        interruption: this.arbiter.lastInterruption ?? undefined,
        pendingEffects: this.optionHistory.pendingEffects(),
        recentOutcomes: this.optionHistory.getRecentOutcomes(),
        blueprintProgress: bot?.entity ? this.blueprints.evaluateProgress(bot, store) : null,
        lastGiftTossAtMs: this.lastGiftTossAtMs,
        redactor: this.redactor,
      },
      store.lastDeath,
    );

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
    const reviewed =
      command.tool_name === "update_project" && typeof command.args.reviewed === "string"
        ? this.project.pendingOption(command.args.reviewed)
        : undefined;
    const result = await dispatchMinecraftTool(command, this, session, cancelToken);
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
    this.activeSession = null;
    this.assignment = undefined;
    this.menus.clear();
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
    const connectedHeartbeatMs = 500;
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
    if (this.projectedWorld !== this.observationStore.world) {
      if (this.projectedWorld !== undefined) {
        if (bot?.entity && this.session.getServerLabel())
          this.project.open(
            bot,
            this.session.getServerLabel()!,
            this.observationStore,
            this.blueprints,
          );
        else this.blueprints.clear();
        this.menus.clear();
        this.optionHistory.beginAssignment();
        if (!this.arbiter.isReflexActive() && !this.arbiter.isBrainActionActive())
          this.cerebellum.stop(bot);
      }
      this.projectedWorld = this.observationStore.world;
    }
    const blueprintProgress =
      bot && bot.entity ? this.blueprints.evaluateProgress(bot, this.observationStore) : null;
    const snapshot = readWorldSnapshot({
      sequence,
      bot,
      serverLabel: this.session.getServerLabel(),
      store: this.observationStore,
    });
    // Do not stop an in-flight inventory change on a transient slot update.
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
    const recordDeath = () => {
      this.cerebellum.stop(bot);
      queueMicrotask(() => {
        if (this.session.getBot() === bot) this.project.remember(this.observationStore);
      });
    };
    bot.on("death", recordDeath);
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
        bot.off("death", recordDeath);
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
