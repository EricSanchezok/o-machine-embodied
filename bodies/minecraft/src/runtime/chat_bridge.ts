/**
 * Layer 4 (`runtime/chat_bridge.ts`) — Bidirectional player chat & server system-notice bridge
 * with debounced Brain wakeups, AuthMe handshake suppression, and slash-command output capture.
 *
 * Extracted out of `adapter.ts` so session assembly and chat/notice coalescing each stay focused.
 * Imports ONLY Layer 0 (`protocol/*`) and Layer 1 (`perception/*`).
 */

import { type BodySessionHandle, unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import type { WorldMemory } from "../perception/memory.js";
import { findNearestHostiles } from "../perception/sensors.js";
import type { SecretRedactor } from "../protocol/auth.js";
import { classifySystemMessage, type SystemMessageKind } from "../protocol/commands.js";
import { stripMinecraftFormatting } from "../protocol/text.js";

const AUTHME_CHAT_NOISE_PATTERN =
  /please\s+(register|login)|\/register|\/login|successfully\s+(registered|logged)|welcome\s+back/i;

export interface ChatBridgeHost {
  getBot(): Bot | null;
  getActiveSession(): BodySessionHandle | null;
  getMemory(): WorldMemory;
  getRedactor(): SecretRedactor;
  getActiveOptionId(): string | null;
  isVisionReady(): boolean;
  isAuthHandshakeInProgress(): boolean;
  pushCue(text: string, isPlayerChat?: boolean): void;
  requestPerceptionEmit(): void;
  setLastActionBar(entry: { text: string; timestampMs: number }): void;
  log(message: string): void;
}

export class MinecraftChatBridge {
  private pendingPlayerLines: string[] = [];
  private playerFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private playerWakeSequence = 0;
  private lastPlayerWakeMs = 0;

  private pendingSystemNotices: Array<{ kind: SystemMessageKind; text: string }> = [];
  private systemNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private systemNoticeSequence = 0;
  private lastAuthBlockedAlertMs = 0;

  private activeCommandCapture: ((line: string) => void) | null = null;

  constructor(private readonly host: ChatBridgeHost) {}

  clearPendingTimers(): void {
    this.clearPlayerChatTimer();
    this.clearSystemNoticeTimer();
  }

  clearPlayerChatTimer(): void {
    if (this.playerFlushTimer) {
      clearTimeout(this.playerFlushTimer);
      this.playerFlushTimer = null;
    }
    this.pendingPlayerLines = [];
  }

  clearSystemNoticeTimer(): void {
    if (this.systemNoticeTimer) {
      clearTimeout(this.systemNoticeTimer);
      this.systemNoticeTimer = null;
    }
    this.pendingSystemNotices = [];
  }

  /**
   * Sends a `/`-prefixed Minecraft command and captures immediate server response lines.
   */
  async sendCommandAndCapture(command: string, maxWaitMs = 650): Promise<string[]> {
    const bot = this.host.getBot();
    if (!bot || !bot.entity) {
      throw new Error(
        "Minecraft Body is currently in Lobby (not connected to any server). Call join_server first.",
      );
    }

    const redactor = this.host.getRedactor();
    const capturedLines: string[] = [];
    return new Promise<string[]>((resolve) => {
      let settled = false;
      let quietTimer: ReturnType<typeof setTimeout> | null = null;
      const previousCapture = this.activeCommandCapture;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimeout);
        if (quietTimer) clearTimeout(quietTimer);
        if (this.activeCommandCapture === onCapturedLine) {
          this.activeCommandCapture = previousCapture;
        }
        resolve(capturedLines);
      };

      const onCapturedLine = (line: string) => {
        const cleaned = redactor.scrub(line).trim();
        if (!cleaned) return;
        if (capturedLines.length < 12 && capturedLines[capturedLines.length - 1] !== cleaned) {
          capturedLines.push(cleaned);
        }
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(finish, 180);
      };

      const hardTimeout = setTimeout(finish, Math.max(150, maxWaitMs));
      this.activeCommandCapture = onCapturedLine;
      try {
        bot.chat(command);
      } catch {
        finish();
      }
    });
  }

  handleIncomingPlayerChat(username: string, message: string, channel: "chat" | "whisper"): void {
    const scrubbedMessage = this.host.getRedactor().scrub(message).trim();
    if (!scrubbedMessage || AUTHME_CHAT_NOISE_PATTERN.test(scrubbedMessage)) return;

    const bot = this.host.getBot();
    let distanceLabel = "";
    if (bot?.entity && bot.players[username]?.entity) {
      const playerEntity = bot.players[username]!.entity!;
      const distanceMeters = playerEntity.position.distanceTo(bot.entity.position).toFixed(1);
      const heldItem = (playerEntity as unknown as { heldItem?: { name?: string } | null }).heldItem
        ?.name;
      distanceLabel = heldItem
        ? ` (${distanceMeters}m away, holding ${heldItem})`
        : ` (${distanceMeters}m away)`;
    }

    const speakerPrefix =
      channel === "whisper"
        ? `[whisper from ${username}${distanceLabel}]`
        : `<${username}${distanceLabel}>`;
    const formattedLine = `${speakerPrefix} ${scrubbedMessage}`;
    this.host.pushCue(formattedLine, true);
    this.pendingPlayerLines.push(formattedLine);
    this.host.requestPerceptionEmit();

    if (!this.playerFlushTimer) {
      const elapsedSinceLastWake = unixNowMs() - this.lastPlayerWakeMs;
      const delayMs = Math.max(1_200, 2_500 - elapsedSinceLastWake);
      this.playerFlushTimer = setTimeout(() => {
        this.playerFlushTimer = null;
        this.flushPendingPlayerChat();
      }, delayMs);
    }
  }

  handleIncomingSystemMessage(rawMessage: string, messagePosition?: string): void {
    const redactor = this.host.getRedactor();
    if (messagePosition === "game_info") {
      const cleanedActionBar = stripMinecraftFormatting(redactor.scrub(rawMessage));
      if (cleanedActionBar) {
        this.host.setLastActionBar({
          text: cleanedActionBar.slice(0, 140),
          timestampMs: unixNowMs(),
        });
      }
      return;
    }

    const bot = this.host.getBot();
    const scrubbed = redactor.scrub(rawMessage);
    const classified = classifySystemMessage(scrubbed, bot?.username);
    if (!classified) return;

    if (classified.kind === "respawn_set" && bot?.entity) {
      this.host
        .getMemory()
        .setLandmark("respawn", bot.entity.position, "shelter", "Confirmed respawn point");
    }

    if (this.activeCommandCapture) {
      this.activeCommandCapture(classified.text);
      return;
    }

    if (classified.kind === "respawn_set") {
      this.host.pushCue(`[server] ${classified.text}`);
      this.host.requestPerceptionEmit();
      return;
    }

    if (classified.kind === "auth_or_blocked" || classified.kind === "action_request") {
      if (classified.kind === "auth_or_blocked" && this.host.isAuthHandshakeInProgress()) {
        return;
      }
      this.host.pushCue(`[server] ${classified.text}`);
      this.host.requestPerceptionEmit();
      this.queueSystemNoticeAlert(classified.kind, classified.text);
    }
  }

  private buildCompactLiveSnapshot(): string {
    const bot = this.host.getBot();
    if (!bot?.entity) return "";
    const position = bot.entity.position;
    const wrappedTick = (((bot.time?.timeOfDay ?? 0) % 24_000) + 24_000) % 24_000;
    const timePhase =
      wrappedTick < 1_000
        ? "dawn"
        : wrappedTick < 12_000
          ? "day"
          : wrappedTick < 13_500
            ? "dusk"
            : "night";
    const nearbyPlayers = Object.entries(bot.players ?? {})
      .filter(([username, player]) => username !== bot.username && Boolean(player?.entity))
      .map(
        ([username, player]) =>
          `${username}@${player.entity!.position.distanceTo(position).toFixed(0)}m`,
      )
      .slice(0, 3);
    const hostiles = findNearestHostiles(bot, 18)
      .slice(0, 2)
      .map((hostile) => `${hostile.display_name ?? hostile.name}@${hostile.distance.toFixed(0)}m`);
    const activeOption = this.host.getActiveOptionId() ?? "idle";
    return `Live context: pos=(${Math.round(position.x)},${Math.round(position.y)},${Math.round(position.z)}) ${timePhase} hp=${Math.round(bot.health ?? 20)}/20 food=${Math.round(bot.food ?? 20)}/20 active=${activeOption} nearby=[${nearbyPlayers.join(",") || "none"}] hostiles=[${hostiles.join(",") || "none"}].`;
  }

  private flushPendingPlayerChat(): void {
    if (this.pendingPlayerLines.length === 0) return;
    const batch = this.pendingPlayerLines.splice(0, 6);
    this.playerWakeSequence += 1;
    this.lastPlayerWakeMs = unixNowMs();

    const liveSnapshot = this.buildCompactLiveSnapshot();
    const guidance = this.host.isVisionReady()
      ? 'If they mention scenery, looks, buildings, or surroundings, call observe(include_media=true, stream_ids=["pov_first_person"|"pov_overview"|"pov_surround"]) FIRST before replying; reply via chat(), use query()/act() for exact items/recipes/containers/repairs, or update set_directive() for continuous tasks.'
      : "Reply via chat() (or chat('/...') for permitted commands), use query()/act() for exact items/recipes/containers/repairs, or update set_directive() for continuous tasks.";
    const summary = `Player spoke in Minecraft: ${batch.join(" | ")}${liveSnapshot ? ` | ${liveSnapshot}` : ""} — ${guidance}`;
    this.host.log(`chat bridge wakeup #${this.playerWakeSequence}: ${batch.join(" | ")}`);
    void this.host.getActiveSession()?.emitEvent({
      event_kind: "alert",
      code: `player_request_${this.playerWakeSequence}`,
      urgency: "high",
      halt_cerebellum: false,
      summary,
    });
  }

  private queueSystemNoticeAlert(kind: SystemMessageKind, text: string): void {
    const nowMs = unixNowMs();
    if (kind === "auth_or_blocked" && nowMs - this.lastAuthBlockedAlertMs < 8_000) {
      return;
    }
    if (!this.pendingSystemNotices.some((notice) => notice.text === text)) {
      this.pendingSystemNotices.push({ kind, text });
    }
    if (!this.systemNoticeTimer) {
      this.systemNoticeTimer = setTimeout(() => {
        this.systemNoticeTimer = null;
        this.flushSystemNotices();
      }, 800);
    }
  }

  private flushSystemNotices(): void {
    if (this.pendingSystemNotices.length === 0) return;
    const batch = this.pendingSystemNotices.splice(0, 4);
    const hasAuthBlocked = batch.some((notice) => notice.kind === "auth_or_blocked");
    if (hasAuthBlocked) {
      this.lastAuthBlockedAlertMs = unixNowMs();
    }
    this.systemNoticeSequence += 1;
    const joinedText = batch.map((notice) => notice.text).join(" | ");
    const guidance = hasAuthBlocked
      ? "If the server requires authentication, reconnect via join_server with server_password; if a command was rejected, check query(kind='commands')."
      : "Check query(kind='commands') and respond via chat('/...') or chat() if appropriate.";
    this.host.log(`server notice #${this.systemNoticeSequence}: ${joinedText}`);
    void this.host.getActiveSession()?.emitEvent({
      event_kind: "alert",
      code: `server_notice_${this.systemNoticeSequence}`,
      urgency: "high",
      halt_cerebellum: false,
      summary: `Server system notice: ${joinedText} — ${guidance}`,
    });
  }
}
