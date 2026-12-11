/**
 * `MinecraftBodyAdapter` v0.2 — Jev-Native Multiplayer Companion for O-Machine (`om-body/0-alpha`).
 *
 * Clean 3-layer separation:
 * - System-2 Brain: 6 instant non-blocking tools (`join_server`, `leave_server`, `server_status`,
 *   `chat`, `pin_waypoint`, `design_blueprint`) + pure natural-language `set_directive`.
 * - System-1 Cerebellum (TypeSafe Jev, up to 5 Hz event-driven): dynamically rebuilt legal action
 *   space over rich 8-dimension world perception (`follow`, `protect`, `give`, `mine`, `craft`,
 *   `smelt`, `build_next`, `sleep`, `place_torch`, `travel_to`, combat & scouting).
 * - System-0 Spinal Reflexes (4 Hz local): lava, drowning, point-blank creeper, auto-armor pickup.
 * - Bidirectional ChatBridge: coalesces incoming player chat/whispers and wakes the Brain via
 *   non-halting `BodyEvent::Alert` (`halt_cerebellum: false`) so Jev never freezes while replying.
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

import {
  performAuthMeHandshake,
  ProfileStore,
  SecretRedactor,
  type ServerProfile,
} from "./auth.js";
import { BlueprintManager } from "./blueprint.js";
import {
  classifySystemMessage,
  type DeclareCommandsPacket,
  extractAvailableCommands,
  extractDisconnectReason,
  type SystemMessageKind,
} from "./commands.js";
import { buildHandshake } from "./handshake.js";
import { WorldMemory } from "./memory.js";
import {
  buildPerceptionFrame,
  type ChatCueRecord,
  detectBiomeName,
  findNearestHostiles,
} from "./perception.js";
import { attachLocalReflexes } from "./reflex.js";
import { MinecraftTactics } from "./tactics.js";
import {
  dispatchMinecraftTool,
  type JoinServerParams,
  type MinecraftToolHost,
} from "./tools.js";
import {
  startPrismarineViewer,
  type ViewerCameraMode,
  type ViewerHandle,
} from "./viewer.js";
import { MinecraftVisionCapturer, resolveRequestedStreams } from "./vision.js";

const AUTHME_SYSTEM_NOISE =
  /please\s+(register|login)|\/register|\/login|successfully\s+(registered|logged)|welcome\s+back/i;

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
  logger?: (msg: string) => void;
}

export class MinecraftBodyAdapter extends BodyAdapter implements MinecraftToolHost {
  private readonly bodyId: string;
  private readonly profiles: ProfileStore;
  private readonly redactor = new SecretRedactor();
  private readonly memory = new WorldMemory();
  private readonly blueprints = new BlueprintManager();
  private readonly tactics = new MinecraftTactics();
  private readonly viewerPort?: number;
  private readonly defaultCamera: ViewerCameraMode;
  private readonly enableVision: boolean;
  private readonly visionCapturer: MinecraftVisionCapturer;
  private readonly watchdogMs: number;
  private readonly povCaptureFn?: () => Promise<Buffer | null>;
  private readonly log: (msg: string) => void;

  private bot: Bot | null = null;
  private viewer: ViewerHandle | null = null;
  private detachReflexes: (() => void) | null = null;
  private serverLabel: string | null = null;
  private recentCues: ChatCueRecord[] = [];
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

  // Bidirectional ChatBridge coalescing buffer (non-halting Brain wakeup).
  private pendingChatLines: string[] = [];
  private chatFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private chatWakeSeq = 0;
  private lastChatWakeMs = 0;

  // Protocol-native command discovery, slash-command response capture, and server notices.
  private availableCommands: string[] = [];
  private totalCommandCount = 0;
  private lastKickReason: string | null = null;
  private lastDisconnectReason: string | null = null;
  private intentionalDisconnect = false;
  private activeCommandCapture: ((line: string) => void) | null = null;
  private pendingSystemNotices: Array<{ kind: SystemMessageKind; text: string }> = [];
  private systemNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private systemNoticeSeq = 0;
  private lastAuthBlockedAlertMs = 0;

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
    this.log = options.logger ?? ((m) => console.error(`[om-body-minecraft] ${this.redactor.scrub(m)}`));
    this.visionCapturer = new MinecraftVisionCapturer({
      chromeBin: options.chromeBin,
      logger: (m) => this.log(`vision: ${m}`),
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

  async sendCommandAndCapture(command: string, maxWaitMs = 650): Promise<string[]> {
    const bot = this.bot;
    if (!bot || !bot.entity) {
      throw new Error(
        "Minecraft Body is currently in Lobby (not connected to any server). Call join_server first.",
      );
    }

    const captured: string[] = [];
    return new Promise<string[]>((resolve) => {
      let settled = false;
      let quietTimer: ReturnType<typeof setTimeout> | null = null;
      const prevCapture = this.activeCommandCapture;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        if (quietTimer) clearTimeout(quietTimer);
        if (this.activeCommandCapture === onLine) {
          this.activeCommandCapture = prevCapture;
        }
        resolve(captured);
      };

      const onLine = (line: string) => {
        const clean = this.redactor.scrub(line).trim();
        if (!clean) return;
        if (captured.length < 12 && captured[captured.length - 1] !== clean) {
          captured.push(clean);
        }
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(finish, 180);
      };

      const hardTimer = setTimeout(finish, Math.max(150, maxWaitMs));
      this.activeCommandCapture = onLine;
      try {
        bot.chat(command);
      } catch {
        finish();
      }
    });
  }

  pushCue(text: string): void {
    this.recentCues.push({
      text: this.redactor.scrub(text),
      timestampMs: unixNowMs(),
    });
    if (this.recentCues.length > 24) {
      this.recentCues = this.recentCues.slice(-12);
    }
  }

  async onExecute(cmd: BodyExecuteCommand): Promise<BodyExecuteAck> {
    if (cmd.directive_revision < this.lastDirectiveRevision) {
      return {
        sequence: cmd.sequence,
        status: "stale_dropped",
        reason: `stale directive_revision ${cmd.directive_revision} < ${this.lastDirectiveRevision}`,
      };
    }
    if (cmd.directive_revision > this.lastDirectiveRevision) {
      this.memory.clearTabu();
    }
    this.lastDirectiveRevision = cmd.directive_revision;
    this.lastCommandAtMs = unixNowMs();

    if (!this.bot || !this.bot.entity) {
      return {
        sequence: cmd.sequence,
        status: "safety_rejected",
        reason: "Minecraft Body is in Lobby (not connected to a server)",
      };
    }

    if (cmd.payload.mode !== "discrete") {
      return {
        sequence: cmd.sequence,
        status: "safety_rejected",
        reason: `unsupported payload mode '${cmd.payload.mode}'`,
      };
    }

    this.tactics.executeOption(
      this.bot,
      cmd.payload.option_id,
      cmd.payload.axis_choices,
      cmd.directive_revision,
      {
        memory: this.memory,
        blueprints: this.blueprints,
        onActionFinished: (optionId, ok, detail) => {
          this.memory.recordOutcome(optionId, ok, detail);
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

    return { sequence: cmd.sequence, status: "accepted" };
  }

  async onStop(cmd: BodyStopCommand): Promise<void> {
    if (cmd.directive_revision > this.lastDirectiveRevision) {
      this.lastDirectiveRevision = cmd.directive_revision;
    }
    this.tactics.stopAll(this.bot);
    this.log(`System-0 stopped (${cmd.mode}): ${cmd.reason}`);
  }

  async onSense(req: BodySenseRequest): Promise<SenseResponse> {
    const seq = ++this.sequence;
    const perception = buildPerceptionFrame({
      sequence: seq,
      bot: this.bot,
      serverLabel: this.serverLabel,
      memory: this.memory,
      blueprints: this.blueprints,
      activeExecution: this.tactics.getActiveExecution(this.bot),
      recentCues: this.recentCues,
      lastGiftTossAtMs: this.lastGiftTossAtMs,
      redactor: this.redactor,
    });

    const attachments: BinaryMediaAttachment[] = [];
    if (req.include_media && this.bot && this.bot.entity) {
      const requestedStreams = resolveRequestedStreams(req.stream_ids);
      if (this.enableVision && this.viewer && this.visionCapturer.isAvailable()) {
        const biome = detectBiomeName(this.bot, this.bot.entity.position);
        const captured = await this.visionCapturer.captureStreams(
          this.bot,
          this.viewer,
          requestedStreams,
          biome,
        );
        for (const frame of captured) {
          attachments.push({
            frameId: `mc_${frame.streamId}_${seq}_${unixNowMs()}`,
            streamId: frame.streamId,
            sequence: seq,
            timestampMs: unixNowMs(),
            mime: "image/jpeg",
            payload: frame.jpeg,
            width: frame.width,
            height: frame.height,
          });
        }
      }
      if (attachments.length === 0 && this.povCaptureFn && requestedStreams.length > 0) {
        const jpeg = await this.povCaptureFn().catch(() => null);
        if (jpeg && jpeg.byteLength > 0) {
          const fallbackStream = requestedStreams[0] ?? "pov_first_person";
          attachments.push({
            frameId: `mc_${fallbackStream}_${seq}_${unixNowMs()}`,
            streamId: fallbackStream,
            sequence: seq,
            timestampMs: unixNowMs(),
            mime: "image/jpeg",
            payload: jpeg,
            width: 960,
            height: 540,
          });
        }
      }
    }

    return { perception, attachments };
  }

  async onInvokeTool(
    cmd: BodyInvokeToolCommand,
    session: BodySessionHandle,
    cancel: ToolCancelToken,
  ): Promise<ToolResponse> {
    const result = await dispatchMinecraftTool(cmd, this, session, cancel);
    // Push an updated perception immediately after pin_waypoint / design_blueprint / join_server
    // so Jev sees the brand-new option without waiting for the periodic tick.
    if (
      !result.is_error &&
      (cmd.tool_name === "pin_waypoint" ||
        cmd.tool_name === "design_blueprint" ||
        cmd.tool_name === "join_server")
    ) {
      void this.emitPerceptionIfReady(true);
    }
    return { result };
  }

  async onDisconnected(reason: string): Promise<void> {
    this.activeSession = null;
    this.clearChatFlushTimer();
    this.clearSystemNoticeTimer();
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
    // Steady periodic heartbeat stays gentle (~1.1 Hz) to avoid saturating remote cloud rate
    // limits during calm walking, while event-driven completions still fire at up to 5 Hz!
    const connectedHeartbeatMs = 900;
    const lobbyIntervalMs = 2_000;

    while (!stopSignal.aborted) {
      const now = unixNowMs();

      // Independent System-0 watchdog: halt active tactics if commands stop arriving.
      if (
        this.bot &&
        this.lastCommandAtMs > 0 &&
        this.tactics.getActiveExecution(this.bot) !== null &&
        now - this.lastCommandAtMs > this.watchdogMs
      ) {
        this.tactics.stopAll(this.bot);
        this.log(`System-0 watchdog halted tactics after ${this.watchdogMs}ms without commands.`);
      }

      const ok = await this.emitPerceptionIfReady(true);
      if (!ok) break;

      const waitMs = this.bot && this.bot.entity ? connectedHeartbeatMs : lobbyIntervalMs;
      await sleepAbortable(waitMs, stopSignal);
    }
  }

  /**
   * Emits a fresh atomic `body.perception` frame, debounced to `minPerceptionIntervalMs` (up to 5 Hz)
   * so event-driven completions and chat/combat spikes trigger immediate TypeSafe Jev decisions.
   */
  async emitPerceptionIfReady(force = false): Promise<boolean> {
    const session = this.activeSession;
    if (!session) return false;
    const now = unixNowMs();
    if (!force && now - this.lastPerceptionEmitMs < this.minPerceptionIntervalMs) {
      return true;
    }
    this.lastPerceptionEmitMs = now;

    const seq = ++this.sequence;
    const frame = buildPerceptionFrame({
      sequence: seq,
      bot: this.bot,
      serverLabel: this.serverLabel,
      memory: this.memory,
      blueprints: this.blueprints,
      activeExecution: this.tactics.getActiveExecution(this.bot),
      recentCues: this.recentCues,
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
    onProgress: (msg: string) => Promise<void>,
  ): Promise<Record<string, unknown>> {
    const saved = params.profile ? this.profiles.get(params.profile) : undefined;
    if (params.profile && !saved) {
      throw new Error(`Saved Minecraft server profile '${params.profile}' not found.`);
    }

    const host = params.host ?? saved?.host;
    if (!host) {
      throw new Error("join_server requires 'host' (or a saved 'profile' name).");
    }
    const port = params.port ?? saved?.port ?? 25565;
    const username = params.username ?? saved?.username ?? "OMachineBot";
    const auth = params.auth ?? saved?.auth ?? "offline";
    const version = params.version ?? saved?.version;
    const password = params.server_password ?? saved?.server_password;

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
        const msg =
          data.message ??
          `Microsoft Login Required: open ${data.verification_uri ?? "https://microsoft.com/link"} and enter code ${data.user_code ?? ""}`;
        void onProgress(msg);
      },
    });

    bot.loadPlugin(pathfinderPkg.pathfinder);
    bot.loadPlugin(collectBlockPkg.plugin);
    bot.loadPlugin(pvpPkg.plugin);
    bot.loadPlugin(toolPkg.plugin);

    // Capture early AuthMe join banners and protocol-native command tree before `spawn` resolves.
    this.availableCommands = [];
    this.totalCommandCount = 0;
    this.lastKickReason = null;
    this.lastDisconnectReason = null;
    this.intentionalDisconnect = false;

    const onDeclareCommands = (packet: DeclareCommandsPacket) => {
      const extracted = extractAvailableCommands(packet);
      this.availableCommands = extracted.commands;
      this.totalCommandCount = extracted.totalCount;
    };
    const rawClient = (
      bot as unknown as { _client?: { on?: (ev: string, fn: (pkt: DeclareCommandsPacket) => void) => void } }
    )._client;
    rawClient?.on?.("declare_commands", onDeclareCommands);

    const earlyMessages: string[] = [];
    const onEarlyMessage = (msg: string) => {
      earlyMessages.push(msg);
      if (earlyMessages.length > 20) earlyMessages.shift();
    };
    bot.on("messagestr", onEarlyMessage);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        try {
          bot.quit("spawn timeout");
        } catch {
          // ignore
        }
        reject(new Error(`Timed out waiting to spawn on ${host}:${port}`));
      }, 25_000);

      const onSpawn = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onKicked = (reason: unknown) => {
        cleanup();
        const detail = this.redactor.scrub(extractDisconnectReason(reason));
        this.lastDisconnectReason = detail;
        reject(new Error(`Kicked by server: ${detail}`));
      };
      const cleanup = () => {
        clearTimeout(timer);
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
      authMeResult = await performAuthMeHandshake(bot, password, this.redactor, 8_000, earlyMessages);
      if (!authMeResult.authenticated) {
        await this.leaveServer("AuthMe authentication failed");
        throw new Error(authMeResult.note);
      }
    } else {
      bot.off("messagestr", onEarlyMessage);
    }

    let viewerUrl: string | null = null;
    const shouldStartViewer = this.viewerPort !== undefined || (this.enableVision && this.visionCapturer.isAvailable());
    if (shouldStartViewer && !this.viewer) {
      try {
        this.viewer = await startPrismarineViewer(bot, this.viewerPort ?? 0, this.defaultCamera, 6);
        viewerUrl = this.viewer.url;
        this.log(
          `3D prismarine-viewer active at ${viewerUrl} (default=${this.defaultCamera}, vision=${this.enableVision && this.visionCapturer.isAvailable() ? "ready" : "off"})`,
        );
      } catch (err) {
        this.log(`prismarine-viewer start skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const pos = bot.entity.position;
    return {
      connected: true,
      server: this.serverLabel,
      username: bot.username,
      version: bot.version,
      auth_mode: auth,
      authme_action: authMeResult.actionTaken,
      authme_note: authMeResult.note,
      pos: { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) },
      health: Math.round(bot.health ?? 20),
      food: Math.round(bot.food ?? 20),
      online_players: this.getOnlinePlayers(),
      available_commands: [...this.availableCommands],
      total_commands: this.totalCommandCount,
      vision_ready: this.isVisionReady(),
      viewer_url: viewerUrl,
    };
  }

  async leaveServer(reason = "requested by Brain"): Promise<string> {
    this.intentionalDisconnect = true;
    this.tactics.stopAll(this.bot);
    this.clearChatFlushTimer();
    this.clearSystemNoticeTimer();
    this.availableCommands = [];
    this.totalCommandCount = 0;
    if (this.detachReflexes) {
      this.detachReflexes();
      this.detachReflexes = null;
    }
    this.visionCapturer.close();
    if (this.viewer) {
      this.viewer.close();
      this.viewer = null;
    }
    const prev = this.serverLabel;
    if (this.bot) {
      const b = this.bot;
      this.bot = null;
      this.serverLabel = null;
      try {
        b.quit(reason);
      } catch {
        // ignore
      }
    }
    return prev
      ? `Disconnected from ${prev} (${reason}); returned to Lobby.`
      : "Already in Lobby.";
  }

  /**
   * Queues an incoming player chat message (scrubbed) and wakes the System-2 Brain after a short
   * 1.2s burst-coalescing window without pausing the System-1 Cerebellum (`halt_cerebellum: false`).
   */
  handleIncomingPlayerChat(username: string, message: string, channel: "chat" | "whisper"): void {
    const cleanMsg = this.redactor.scrub(message).trim();
    if (!cleanMsg || AUTHME_SYSTEM_NOISE.test(cleanMsg)) return;

    const bot = this.bot;
    let distNote = "";
    if (bot?.entity && bot.players[username]?.entity) {
      const pEnt = bot.players[username]!.entity!;
      const d = pEnt.position.distanceTo(bot.entity.position).toFixed(1);
      const held = (pEnt as unknown as { heldItem?: { name?: string } | null }).heldItem?.name;
      distNote = held ? ` (${d}m away, holding ${held})` : ` (${d}m away)`;
    }

    const prefix = channel === "whisper" ? `[whisper from ${username}${distNote}]` : `<${username}${distNote}>`;
    const formatted = `${prefix} ${cleanMsg}`;
    this.pushCue(formatted);
    this.pendingChatLines.push(formatted);
    void this.emitPerceptionIfReady();

    if (!this.chatFlushTimer) {
      const sinceLast = unixNowMs() - this.lastChatWakeMs;
      const delayMs = Math.max(1_200, 2_500 - sinceLast);
      this.chatFlushTimer = setTimeout(() => {
        this.chatFlushTimer = null;
        this.flushPendingChatToBrain();
      }, delayMs);
    }
  }

  private buildCompactLiveSnapshot(): string {
    const bot = this.bot;
    if (!bot?.entity) return "";
    const pos = bot.entity.position;
    const t = ((bot.time?.timeOfDay ?? 0) % 24_000 + 24_000) % 24_000;
    const phase = t < 1_000 ? "dawn" : t < 12_000 ? "day" : t < 13_500 ? "dusk" : "night";
    const nearbyPlayers = Object.entries(bot.players ?? {})
      .filter(([u, p]) => u !== bot.username && Boolean(p?.entity))
      .map(([u, p]) => `${u}@${p.entity!.position.distanceTo(pos).toFixed(0)}m`)
      .slice(0, 3);
    const hostiles = findNearestHostiles(bot, 18)
      .slice(0, 2)
      .map((h) => `${h.name}@${h.distance.toFixed(0)}m`);
    const active = this.tactics.getActiveExecution(bot)?.action_id ?? "idle";
    return `Live context: pos=(${Math.round(pos.x)},${Math.round(pos.y)},${Math.round(pos.z)}) ${phase} hp=${Math.round(bot.health ?? 20)}/20 food=${Math.round(bot.food ?? 20)}/20 active=${active} nearby=[${nearbyPlayers.join(",") || "none"}] hostiles=[${hostiles.join(",") || "none"}].`;
  }

  private flushPendingChatToBrain(): void {
    if (this.pendingChatLines.length === 0) return;
    const batch = this.pendingChatLines.splice(0, 6);
    this.chatWakeSeq += 1;
    this.lastChatWakeMs = unixNowMs();

    const snapshot = this.buildCompactLiveSnapshot();
    const guidance = this.isVisionReady()
      ? "If they mention scenery, looks, buildings, or surroundings, call observe(include_media=true, stream_ids=[\"pov_first_person\"|\"pov_overview\"|\"pov_surround\"]) FIRST before replying; otherwise reply directly via chat() (or chat('/...') for permitted commands) and update set_directive() if needed."
      : "Reply directly via chat() (or chat('/...') for permitted commands; check server_status().available_commands if unsure) and update set_directive() if needed.";
    const summary = `Player spoke in Minecraft: ${batch.join(" | ")}${snapshot ? ` | ${snapshot}` : ""} — ${guidance}`;
    this.log(`chat bridge wakeup #${this.chatWakeSeq}: ${batch.join(" | ")}`);
    void this.activeSession?.emitEvent({
      event_kind: "alert",
      code: `player_request_${this.chatWakeSeq}`,
      urgency: "high",
      halt_cerebellum: false,
      summary,
    });
  }

  private clearChatFlushTimer(): void {
    if (this.chatFlushTimer) {
      clearTimeout(this.chatFlushTimer);
      this.chatFlushTimer = null;
    }
    this.pendingChatLines = [];
  }

  private queueSystemNoticeAlert(kind: SystemMessageKind, text: string): void {
    const now = unixNowMs();
    if (kind === "auth_or_blocked" && now - this.lastAuthBlockedAlertMs < 8_000) {
      return;
    }
    if (!this.pendingSystemNotices.some((n) => n.text === text)) {
      this.pendingSystemNotices.push({ kind, text });
    }
    if (!this.systemNoticeTimer) {
      this.systemNoticeTimer = setTimeout(() => {
        this.systemNoticeTimer = null;
        this.flushSystemNoticesToBrain();
      }, 800);
    }
  }

  private flushSystemNoticesToBrain(): void {
    if (this.pendingSystemNotices.length === 0) return;
    const batch = this.pendingSystemNotices.splice(0, 4);
    const hasAuthBlocked = batch.some((b) => b.kind === "auth_or_blocked");
    if (hasAuthBlocked) {
      this.lastAuthBlockedAlertMs = unixNowMs();
    }
    this.systemNoticeSeq += 1;
    const joined = batch.map((b) => b.text).join(" | ");
    const guidance = hasAuthBlocked
      ? "If the server requires authentication, reconnect via join_server with server_password; if a command was rejected, check server_status().available_commands."
      : "Check server_status().available_commands and respond via chat('/...') or chat() if appropriate.";
    this.log(`server notice #${this.systemNoticeSeq}: ${joined}`);
    void this.activeSession?.emitEvent({
      event_kind: "alert",
      code: `server_notice_${this.systemNoticeSeq}`,
      urgency: "high",
      halt_cerebellum: false,
      summary: `Server system notice: ${joined} — ${guidance}`,
    });
  }

  private clearSystemNoticeTimer(): void {
    if (this.systemNoticeTimer) {
      clearTimeout(this.systemNoticeTimer);
      this.systemNoticeTimer = null;
    }
    this.pendingSystemNotices = [];
  }

  /**
   * Routes a server `messagestr` event to active slash-command capture, respawn tracking,
   * or debounced Brain alerts while ignoring actionbar noise and duplicate player chat.
   */
  handleIncomingSystemMessage(rawMessage: string, messagePosition?: string): void {
    if (messagePosition === "game_info") return;
    const scrubbed = this.redactor.scrub(rawMessage);
    const classified = classifySystemMessage(scrubbed, this.bot?.username);
    if (!classified) return;

    if (classified.kind === "respawn_set" && this.bot?.entity) {
      this.memory.setLandmark(
        "respawn",
        this.bot.entity.position,
        "shelter",
        "Confirmed respawn point",
      );
    }

    if (this.activeCommandCapture) {
      this.activeCommandCapture(classified.text);
      return;
    }

    if (classified.kind === "respawn_set") {
      this.pushCue(`[server] ${classified.text}`);
      void this.emitPerceptionIfReady();
      return;
    }

    if (classified.kind === "auth_or_blocked" || classified.kind === "action_request") {
      this.pushCue(`[server] ${classified.text}`);
      void this.emitPerceptionIfReady();
      this.queueSystemNoticeAlert(classified.kind, classified.text);
    }
  }

  private wireBotEvents(bot: Bot): void {
    if (this.detachReflexes) {
      this.detachReflexes();
    }
    this.detachReflexes = attachLocalReflexes(bot, {
      isPreempting: () => this.tactics.isReflexActive(),
      preempt: (label, fn) => {
        this.tactics.runReflexPreempt(bot, label, fn, () => {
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
      this.handleIncomingPlayerChat(username, message, "chat");
    });

    bot.on("whisper", (username, message) => {
      if (username === bot.username) return;
      this.handleIncomingPlayerChat(username, message, "whisper");
    });

    bot.on("messagestr", (message, messagePosition) => {
      this.handleIncomingSystemMessage(message, messagePosition);
    });

    bot.on("kicked", (reason) => {
      this.lastKickReason = this.redactor.scrub(extractDisconnectReason(reason));
      this.log(`Kicked by server: ${this.lastKickReason}`);
    });

    // Notice when a nearby teammate takes damage so Jev reacts immediately with protect:<player>.
    bot.on("entityHurt", (entity) => {
      if (!bot.entity || !entity || entity === bot.entity || entity.type !== "player") return;
      const username = (entity as unknown as { username?: string }).username;
      if (!username || username === bot.username) return;
      const dist = entity.position.distanceTo(bot.entity.position);
      const now = unixNowMs();
      if (dist <= 24 && now - this.lastTeammateHurtCueMs > 4_000) {
        this.lastTeammateHurtCueMs = now;
        this.pushCue(`Teammate ${username} just took damage (${dist.toFixed(1)}m away)!`);
        void this.emitPerceptionIfReady();
      }
    });

    // Attribute items collected near a teammate so Brain knows who gifted what.
    bot.on("playerCollect", (collector, collected) => {
      if (!bot.entity || collector.id !== bot.entity.id) return;
      const itemMeta = (collected as unknown as { getDroppedItem?: () => { name?: string } | null }).getDroppedItem?.();
      if (!itemMeta?.name) return;
      for (const [uname, player] of Object.entries(bot.players)) {
        if (uname === bot.username || !player.entity) continue;
        if (player.entity.position.distanceTo(bot.entity.position) <= 8) {
          this.pushCue(`Picked up ${itemMeta.name} near ${uname}`);
          void this.emitPerceptionIfReady();
          break;
        }
      }
    });

    // Subtle scenic mood cues at golden sunset / sunrise transitions (zero chat spam).
    bot.on("time", () => {
      if (!bot.entity) return;
      const t = ((bot.time?.timeOfDay ?? 0) % 24_000 + 24_000) % 24_000;
      const phase =
        t >= 11_800 && t < 13_400 ? "sunset" : t >= 23_000 || t < 900 ? "dawn" : "other";
      if (phase !== "other" && phase !== this.lastScenicPhase) {
        this.lastScenicPhase = phase;
        const biome = detectBiomeName(bot, bot.entity.position);
        this.pushCue(
          phase === "sunset"
            ? `Golden sunset starting over ${biome}`
            : `Sunrise breaking over ${biome}`,
        );
      } else if (phase === "other") {
        this.lastScenicPhase = "other";
      }
    });

    bot.on("health", () => {
      const hp = bot.health ?? 20;
      const now = unixNowMs();
      if (hp <= 8 && now - this.lastLowHealthAlertMs > 8_000) {
        this.lastLowHealthAlertMs = now;
        const hostiles = findNearestHostiles(bot, 14);
        const threat = hostiles[0]
          ? `nearest hostile: ${hostiles[0].name} at ${hostiles[0].distance.toFixed(1)}m`
          : "environmental/fall damage";
        this.pushCue(`Low health (${Math.round(hp)}/20 HP, ${threat})`);
        void this.emitPerceptionIfReady();
        void this.activeSession?.emitEvent({
          event_kind: "alert",
          code: "low_health_danger",
          urgency: hp <= 4 ? "urgent" : "high",
          halt_cerebellum: false,
          summary: `Low health warning (${Math.round(hp)}/20 HP, ${threat}).`,
        });
      }
    });

    bot.on("death", () => {
      if (bot.entity) {
        this.memory.setLandmark("last_death", bot.entity.position, "death", "Dropped gear location");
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
      if (this.bot === bot) {
        const wasIntentional = this.intentionalDisconnect;
        const kickDetail =
          this.lastKickReason ?? this.redactor.scrub(extractDisconnectReason(endReason));
        this.tactics.stopAll(bot);
        this.clearChatFlushTimer();
        this.clearSystemNoticeTimer();
        this.availableCommands = [];
        this.totalCommandCount = 0;
        if (this.detachReflexes) {
          this.detachReflexes();
          this.detachReflexes = null;
        }
        this.visionCapturer.close();
        if (this.viewer) {
          this.viewer.close();
          this.viewer = null;
        }
        this.bot = null;
        const prev = this.serverLabel;
        this.serverLabel = null;
        this.lastDisconnectReason = kickDetail;
        this.log(`Disconnected from ${prev ?? "server"}: ${kickDetail}`);
        if (!wasIntentional) {
          void this.activeSession?.emitEvent({
            event_kind: "alert",
            code: "server_disconnected",
            urgency: "high",
            halt_cerebellum: true,
            summary: `Disconnected from ${prev ?? "server"}: ${kickDetail}. Avatar is now in Lobby; inspect server_status() or call join_server to reconnect if appropriate.`,
          });
        }
      }
    });

    bot.on("error", (err) => {
      this.log(`Mineflayer error: ${err.message}`);
    });
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
