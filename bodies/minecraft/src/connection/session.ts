/**
 * Connection (`connection/session.ts`) — Mineflayer bot connection lifecycle manager.
 *
 * Responsibility: Serialize concurrent connects, resolve saved profiles, create the Mineflayer
 * bot, load active plugins (`pathfinder`, `tool`), await `spawn` with leak-free error/end cleanup,
 * run AuthMe handshake, track disconnect/kick reasons, and disconnect cleanly.
 * Non-responsibility: Does NOT import `observation/`, `projection/`, `action/`, `policy/`, or
 * `interface/` — observation ingestion, reflexes, and viewer startup are injected via hooks from
 * `interface/adapter.ts`.
 */

import mineflayer, { type Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import toolPkg from "mineflayer-tool";

import { installJava1214LightProtocolCompat } from "../shared/light_compat.js";
import {
  installJava1214InventoryProtocolCompat,
  installSneakProtocolCompat,
} from "../shared/mineflayer_ext.js";
import { installPassengerLook } from "../shared/passenger_look.js";
import { installPositionedCollisions } from "../shared/positioned_collision.js";
import type { SecretRedactor } from "../shared/redaction.js";
import { type AuthMeResult, isAuthMeSystemMessage, performAuthMeHandshake } from "./authme.js";
import { type AuthMode, ProfileStore, type ServerProfile } from "./profiles.js";

export interface SessionConnectParams {
  host?: string;
  port?: number;
  username?: string;
  auth?: AuthMode;
  version?: string;
  server_password?: string;
  profile?: string;
  save_profile?: string;
}

export interface SessionConnectResult {
  bot: Bot;
  serverLabel: string;
  authMode: AuthMode;
  authMe: AuthMeResult;
  viewerUrl: string | null;
}

export interface MinecraftSessionHooks {
  formatDisconnectReason?: (reason: unknown) => string;
  onBeforeSpawn?: (bot: Bot) => void;
  onSpawned?: (bot: Bot, serverLabel: string) => void;
  onAuthHandshakeFinished?: () => void;
  onAfterAuth?: (bot: Bot) => Promise<{ viewerUrl: string | null }>;
  onWillDisconnect?: (bot: Bot | null, reason: string) => void;
  onUnexpectedDisconnect?: (previousServer: string | null, detail: string) => void;
  log?: (message: string) => void;
}

function forceCloseBotSocket(bot: Bot, reason: string): void {
  try {
    if (typeof bot.quit === "function") bot.quit(reason);
  } catch {
    // `bot.quit` is unmounted before login completes; fall through to raw socket teardown.
  }
  const rawClient = (
    bot as unknown as {
      _client?: { end?: (msg?: string) => void; socket?: { destroy?: () => void } };
    }
  )._client;
  try {
    rawClient?.end?.(reason);
  } catch {
    // Ignore close errors on partially closed streams.
  }
  try {
    rawClient?.socket?.destroy?.();
  } catch {
    // Ignore socket destruction errors.
  }
}

export class MinecraftSession {
  private bot: Bot | null = null;
  private serverLabel: string | null = null;
  private lastKickReason: string | null = null;
  private lastDisconnectReason: string | null = null;
  private intentionalDisconnect = false;
  private authHandshakeInProgress = false;
  private connectMutex: Promise<void> = Promise.resolve();

  constructor(
    private readonly profiles: ProfileStore,
    private readonly redactor: SecretRedactor,
    private readonly hooks: MinecraftSessionHooks = {},
  ) {}

  getBot(): Bot | null {
    return this.bot;
  }

  getServerLabel(): string | null {
    return this.serverLabel;
  }

  getLastDisconnectReason(): string | null {
    return this.lastDisconnectReason;
  }

  isAuthHandshakeInProgress(): boolean {
    return this.authHandshakeInProgress;
  }

  listSavedProfiles(): string[] {
    try {
      return Object.keys(this.profiles.loadAll());
    } catch (error) {
      this.hooks.log?.(
        `Failed to load saved profiles: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  async connect(
    params: SessionConnectParams,
    onProgress: (message: string) => Promise<void>,
  ): Promise<SessionConnectResult> {
    let releaseMutex!: () => void;
    const previous = this.connectMutex;
    this.connectMutex = new Promise<void>((resolve) => {
      releaseMutex = resolve;
    });
    await previous;
    try {
      return await this.connectExclusive(params, onProgress);
    } finally {
      releaseMutex();
    }
  }

  private async connectExclusive(
    params: SessionConnectParams,
    onProgress: (message: string) => Promise<void>,
  ): Promise<SessionConnectResult> {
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
      await this.disconnect("switching server");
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

    bot.loadPlugin(installPositionedCollisions);
    bot.loadPlugin(pathfinderPkg.pathfinder);
    bot.loadPlugin(toolPkg.plugin);
    bot.loadPlugin(installPassengerLook);
    bot.loadPlugin(installSneakProtocolCompat);
    bot.loadPlugin(installJava1214InventoryProtocolCompat);
    bot.loadPlugin(installJava1214LightProtocolCompat);

    this.lastKickReason = null;
    this.lastDisconnectReason = null;
    this.intentionalDisconnect = false;

    this.hooks.onBeforeSpawn?.(bot);

    const earlyMessages: string[] = [];
    const onEarlyMessage = (
      message: string,
      messagePosition?: string,
      _jsonMsg?: unknown,
      sender?: unknown,
    ) => {
      if (!isAuthMeSystemMessage(message, messagePosition, sender)) return;
      earlyMessages.push(message);
      if (earlyMessages.length > 20) earlyMessages.shift();
    };
    bot.on("messagestr", onEarlyMessage);

    const formatReason = this.hooks.formatDisconnectReason ?? ((raw: unknown) => String(raw));

    try {
      await new Promise<void>((resolve, reject) => {
        const spawnTimeout = setTimeout(() => {
          detachSpawnListeners();
          forceCloseBotSocket(bot, "spawn timeout");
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
          const detail = this.redactor.scrub(formatReason(reason));
          this.lastDisconnectReason = detail;
          reject(new Error(`Kicked by server: ${detail}`));
        };
        const onEndBeforeSpawn = (reason: unknown) => {
          detachSpawnListeners();
          const detail = this.redactor.scrub(formatReason(reason));
          this.lastDisconnectReason = detail;
          reject(new Error(`Connection closed before spawn: ${detail}`));
        };
        const detachSpawnListeners = () => {
          clearTimeout(spawnTimeout);
          bot.off("spawn", onSpawn);
          bot.off("error", onError);
          bot.off("kicked", onKicked);
          bot.off("end", onEndBeforeSpawn);
        };

        bot.once("spawn", onSpawn);
        bot.once("error", onError);
        bot.once("kicked", onKicked);
        bot.once("end", onEndBeforeSpawn);
      });
    } catch (error) {
      bot.off("messagestr", onEarlyMessage);
      const detail = error instanceof Error ? this.redactor.scrub(error.message) : String(error);
      this.hooks.onWillDisconnect?.(bot, detail);
      forceCloseBotSocket(bot, "spawn failed");
      throw error;
    }

    const serverLabel = `${host}:${port}`;
    this.bot = bot;
    this.serverLabel = serverLabel;

    bot.on("kicked", (reason) => {
      this.lastKickReason = this.redactor.scrub(formatReason(reason));
      this.hooks.log?.(`Kicked by server: ${this.lastKickReason}`);
    });

    bot.on("end", (endReason) => {
      if (this.bot !== bot) return;
      const wasIntentional = this.intentionalDisconnect;
      const disconnectDetail =
        this.lastKickReason ?? this.redactor.scrub(formatReason(endReason));
      const previousServer = this.serverLabel;
      this.hooks.onWillDisconnect?.(bot, disconnectDetail);
      this.bot = null;
      this.serverLabel = null;
      this.lastDisconnectReason = disconnectDetail;
      this.hooks.log?.(`Disconnected from ${previousServer ?? "server"}: ${disconnectDetail}`);
      if (!wasIntentional) {
        this.hooks.onUnexpectedDisconnect?.(previousServer, disconnectDetail);
      }
    });

    bot.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const msg = error?.message ?? "";
      const isBenignSocketClose =
        code === "EPIPE" ||
        code === "ECONNRESET" ||
        msg.includes("EPIPE") ||
        msg.includes("ECONNRESET");
      if (isBenignSocketClose && (this.intentionalDisconnect || this.lastKickReason || this.bot !== bot)) {
        return;
      }
      const writer = (
        bot._client as unknown as { serializer?: { destroyed?: boolean; writable?: boolean } }
      ).serializer;
      if (this.bot === bot && (writer?.destroyed || writer?.writable === false)) {
        this.hooks.log?.("Minecraft send stream stopped. Closing the affected session.");
        forceCloseBotSocket(bot, "Minecraft send stream stopped");
        return;
      }
      this.hooks.log?.(`Mineflayer error: ${this.redactor.scrub(msg)}`);
    });

    this.hooks.onSpawned?.(bot, serverLabel);

    let authMe: AuthMeResult = {
      authenticated: true,
      actionTaken: "none",
      note: "No server_password provided.",
    };
    if (password) {
      await onProgress("Completing AuthMe authentication silently...");
      bot.off("messagestr", onEarlyMessage);
      this.authHandshakeInProgress = true;
      try {
        authMe = await performAuthMeHandshake(bot, password, this.redactor, 8_000, earlyMessages);
      } finally {
        this.authHandshakeInProgress = false;
      }
      this.hooks.onAuthHandshakeFinished?.();
      if (!authMe.authenticated) {
        await this.disconnect("AuthMe authentication failed");
        throw new Error(authMe.note);
      }
    } else {
      bot.off("messagestr", onEarlyMessage);
    }

    if (this.bot !== bot) {
      throw new Error(
        `Disconnected from ${serverLabel} during setup${this.lastDisconnectReason ? `: ${this.lastDisconnectReason}` : "."}`,
      );
    }

    const afterAuth = (await this.hooks.onAfterAuth?.(bot)) ?? { viewerUrl: null };
    return {
      bot,
      serverLabel,
      authMode: auth,
      authMe,
      viewerUrl: afterAuth.viewerUrl,
    };
  }

  /** Fence a cancelled driver that did not yield. Never close a replacement connection. */
  retireStalledDriver(bot: Bot): void {
    forceCloseBotSocket(bot, "cancelled action did not stop");
  }

  async disconnect(reason = "requested by Brain"): Promise<string> {
    this.intentionalDisconnect = true;
    const botToQuit = this.bot;
    const previousServer = this.serverLabel;
    this.hooks.onWillDisconnect?.(botToQuit, reason);
    if (botToQuit) {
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
}
