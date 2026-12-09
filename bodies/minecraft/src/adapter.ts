/**
 * `MinecraftBodyAdapter` implementing O-Machine's `om-body/0-alpha` Body Protocol.
 *
 * Lifecycle:
 * - Boots in Lobby state (`connected: false`, `options: []`) so `oms-ext-embodied`
 *   cleanly skips remote Cerebellum ticks until the Brain invokes `join_server`.
 * - Dynamically connects to Offline, AuthMeReloaded, saved `0600` profile, or Microsoft
 *   Device Code Flow Minecraft servers with strict password redaction.
 * - Continuously streams atomic `body.perception` ticks (2 Hz connected, 0.5 Hz lobby),
 *   executes TypeSafe `Jev` discrete tactics (`MinecraftTactics`), enforces an independent
 *   System-0 safe-stop watchdog, and optionally serves a live 3D `prismarine-viewer` window.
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
import type { Vec3 } from "vec3";

import {
  performAuthMeHandshake,
  ProfileStore,
  SecretRedactor,
  type ServerProfile,
} from "./auth.js";
import { buildHandshake } from "./handshake.js";
import {
  buildPerceptionFrame,
  type ChatCueRecord,
  findNearestHostiles,
} from "./perception.js";
import { MinecraftTactics } from "./tactics.js";
import {
  dispatchMinecraftTool,
  type JoinServerParams,
  type MinecraftToolHost,
} from "./tools.js";
import { startPrismarineViewer, type ViewerHandle } from "./viewer.js";

export interface MinecraftAdapterOptions {
  bodyId?: string;
  profilesFile?: string;
  viewerPort?: number;
  firstPerson?: boolean;
  watchdogMs?: number;
  povCaptureFn?: () => Promise<Buffer | null>;
  logger?: (msg: string) => void;
}

export class MinecraftBodyAdapter extends BodyAdapter implements MinecraftToolHost {
  private readonly bodyId: string;
  private readonly profiles: ProfileStore;
  private readonly redactor = new SecretRedactor();
  private readonly tactics = new MinecraftTactics();
  private readonly viewerPort?: number;
  private readonly firstPerson: boolean;
  private readonly watchdogMs: number;
  private readonly povCaptureFn?: () => Promise<Buffer | null>;
  private readonly log: (msg: string) => void;

  private bot: Bot | null = null;
  private viewer: ViewerHandle | null = null;
  private serverLabel: string | null = null;
  private shelterPos: Vec3 | null = null;
  private recentChat: ChatCueRecord[] = [];
  private sequence = 0;
  private lastDirectiveRevision = 0;
  private lastCommandAtMs = 0;
  private lastLowHealthAlertMs = 0;
  private activeSession: BodySessionHandle | null = null;

  constructor(options: MinecraftAdapterOptions = {}) {
    super();
    this.bodyId = options.bodyId ?? "minecraft";
    this.profiles = new ProfileStore(options.profilesFile);
    this.viewerPort = options.viewerPort;
    this.firstPerson = options.firstPerson ?? false;
    this.watchdogMs = options.watchdogMs ?? 20_000;
    this.povCaptureFn = options.povCaptureFn;
    this.log = options.logger ?? ((m) => console.error(`[om-body-minecraft] ${this.redactor.scrub(m)}`));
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

  getShelterPos(): Vec3 | null {
    return this.shelterPos;
  }

  setShelterPos(pos: Vec3 | null): void {
    this.shelterPos = pos;
  }

  getProfiles(): ProfileStore {
    return this.profiles;
  }

  getRedactor(): SecretRedactor {
    return this.redactor;
  }

  stopTactics(): void {
    this.tactics.stopAll(this.bot);
  }

  async onExecute(cmd: BodyExecuteCommand): Promise<BodyExecuteAck> {
    if (cmd.directive_revision < this.lastDirectiveRevision) {
      return {
        sequence: cmd.sequence,
        status: "stale_dropped",
        reason: `stale directive_revision ${cmd.directive_revision} < ${this.lastDirectiveRevision}`,
      };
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
      this.shelterPos,
      (kind, detail) => {
        this.log(`tactic event: ${kind} (${detail})`);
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
      shelterPos: this.shelterPos,
      activeExecution: this.tactics.getActiveExecution(this.bot),
      recentChat: this.recentChat,
      redactor: this.redactor,
    });

    const attachments: BinaryMediaAttachment[] = [];
    if (req.include_media && this.povCaptureFn) {
      const wantPov = req.stream_ids.length === 0 || req.stream_ids.includes("pov_rgb");
      if (wantPov) {
        const jpeg = await this.povCaptureFn().catch(() => null);
        if (jpeg && jpeg.byteLength > 0) {
          attachments.push({
            frameId: `mc_pov_${seq}_${unixNowMs()}`,
            streamId: "pov_rgb",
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
    return { result };
  }

  async onDisconnected(reason: string): Promise<void> {
    this.activeSession = null;
    this.tactics.stopAll(this.bot);
    this.log(`O-Machine transport disconnected (${reason}); tactics halted safely.`);
  }

  async runBackground(
    ack: BodyHandshakeAck,
    session: BodySessionHandle,
    stopSignal: AbortSignal,
  ): Promise<void> {
    this.activeSession = session;
    const connectedIntervalMs = Math.max(250, Math.round(1000 / Math.min(ack.negotiated_max_rate_hz, 2)));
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

      const seq = ++this.sequence;
      const frame = buildPerceptionFrame({
        sequence: seq,
        bot: this.bot,
        serverLabel: this.serverLabel,
        shelterPos: this.shelterPos,
        activeExecution: this.tactics.getActiveExecution(this.bot),
        recentChat: this.recentChat,
        redactor: this.redactor,
      });

      try {
        await session.emitPerception(frame);
      } catch {
        break;
      }

      const waitMs = this.bot && this.bot.entity ? connectedIntervalMs : lobbyIntervalMs;
      await sleepAbortable(waitMs, stopSignal);
    }
  }

  async joinServer(
    params: JoinServerParams,
    onProgress: (msg: string) => Promise<void>,
  ): Promise<Record<string, unknown>> {
    // Merge optional saved profile with explicit overrides.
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

    // Disconnect any previous server cleanly before rejoining.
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

    // Attach core Mineflayer plugins cleanly.
    bot.loadPlugin(pathfinderPkg.pathfinder);
    bot.loadPlugin(collectBlockPkg.plugin);
    bot.loadPlugin(pvpPkg.plugin);
    bot.loadPlugin(toolPkg.plugin);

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
        reject(new Error(`Kicked by server: ${this.redactor.scrub(String(reason))}`));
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
    this.recentChat = [];
    this.wireBotEvents(bot);

    // Optional AuthMe silent /register & /login handshake!
    let authMeResult = {
      authenticated: true,
      actionTaken: "none" as "none" | "registered" | "logged_in" | "already_logged_in",
      note: "No server_password provided.",
    };
    if (password) {
      await onProgress("Completing AuthMe authentication silently...");
      authMeResult = await performAuthMeHandshake(bot, password, this.redactor);
      if (!authMeResult.authenticated) {
        await this.leaveServer("AuthMe authentication failed");
        throw new Error(authMeResult.note);
      }
    }

    // Optional live 3D prismarine-viewer startup.
    let viewerUrl: string | null = null;
    if (this.viewerPort && !this.viewer) {
      try {
        this.viewer = await startPrismarineViewer(bot, this.viewerPort, this.firstPerson, 6);
        viewerUrl = this.viewer.url;
        this.log(`3D prismarine-viewer active at ${viewerUrl}`);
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
      viewer_url: viewerUrl,
    };
  }

  async leaveServer(reason = "requested by Brain"): Promise<string> {
    this.tactics.stopAll(this.bot);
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

  private wireBotEvents(bot: Bot): void {
    bot.on("chat", (username, message) => {
      if (username === bot.username) return;
      this.recentChat.push({
        text: this.redactor.scrub(`<${username}> ${message}`),
        timestampMs: unixNowMs(),
      });
      if (this.recentChat.length > 20) {
        this.recentChat = this.recentChat.slice(-10);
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
      this.tactics.stopAll(bot);
      void this.activeSession?.emitEvent({
        event_kind: "alert",
        code: "low_health_danger",
        urgency: "high",
        halt_cerebellum: true,
        summary: "Minecraft avatar died and respawned; re-evaluate survival plan.",
      });
    });

    bot.on("end", (endReason) => {
      if (this.bot === bot) {
        this.tactics.stopAll(bot);
        if (this.viewer) {
          this.viewer.close();
          this.viewer = null;
        }
        this.bot = null;
        const prev = this.serverLabel;
        this.serverLabel = null;
        this.log(`Disconnected from ${prev ?? "server"}: ${endReason}`);
      }
    });

    bot.on("error", (err) => {
      this.log(`Mineflayer error: ${err.message}`);
    });
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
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
