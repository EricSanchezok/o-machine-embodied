/**
 * Transitional Stage-2 `runtime/chat_bridge.ts` — Delegates incoming message ingestion to
 * `observation/ingest/chat.ts` (`ChatIngest`) while retaining debounced Brain wakeups/system
 * notices (moving to `interface/reporting.ts` in Stage 6) and `sendCommandAndCapture` (moving
 * to `action/skills/chat.ts` in Stage 4).
 */

import { type BodySessionHandle, unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import type { SystemMessageKind } from "../observation/decode/commands.js";
import { ChatIngest } from "../observation/ingest/chat.js";
import { findNearestHostiles } from "../observation/read/sensors.js";
import type { ObservationStore } from "../observation/record/store.js";
import type { SecretRedactor } from "../shared/redaction.js";

export interface ChatBridgeHost {
  getBot(): Bot | null;
  getActiveSession(): Pick<BodySessionHandle, "emitEvent"> | null;
  getObservationStore(): ObservationStore;
  getRedactor(): SecretRedactor;
  getActiveOptionId(): string | null;
  isAuthHandshakeInProgress(): boolean;
  requestPerceptionEmit(): void;
  log(message: string): void;
}

export class MinecraftChatBridge {
  private readonly ingest: ChatIngest;
  private pendingPlayerLines: string[] = [];
  private playerFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private playerWakeSequence = 0;
  private lastPlayerWakeMs = 0;

  private pendingSystemNotices: Array<{ kind: SystemMessageKind; text: string }> = [];
  private systemNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private systemNoticeSequence = 0;
  private lastAuthBlockedAlertMs = 0;

  constructor(private readonly host: ChatBridgeHost) {
    this.ingest = new ChatIngest(host.getObservationStore(), host.getRedactor(), {
      isAuthHandshakeInProgress: () => this.host.isAuthHandshakeInProgress(),
      onPlayerMessage: ({ formattedLine }) => {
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
      },
      onSystemNotice: ({ kind, text }) => {
        this.queueSystemNoticeAlert(kind, text);
      },
      onObservedChange: () => {
        this.host.requestPerceptionEmit();
      },
    });
  }

  attach(bot: Bot): () => void {
    return this.ingest.attach(bot);
  }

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
        "You are in the lobby. A server connection is required to play.",
      );
    }

    const redactor = this.host.getRedactor();
    const capturedLines: string[] = [];
    return new Promise<string[]>((resolve) => {
      let settled = false;
      let quietTimer: ReturnType<typeof setTimeout> | null = null;
      let releaseCapture = () => {};

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimeout);
        if (quietTimer) clearTimeout(quietTimer);
        releaseCapture();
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
      releaseCapture = this.ingest.captureCommandResponse(onCapturedLine);
      try {
        bot.chat(command);
      } catch {
        finish();
      }
    });
  }

  handleIncomingPlayerChat(username: string, message: string, channel: "chat" | "whisper"): void {
    this.ingest.handleIncomingPlayerChat(this.host.getBot(), username, message, channel);
  }

  handleIncomingSystemMessage(rawMessage: string, messagePosition?: string): void {
    this.ingest.handleIncomingSystemMessage(this.host.getBot(), rawMessage, messagePosition);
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
    const summary = `Player spoke in Minecraft: ${batch.join(" | ")}${liveSnapshot ? ` | ${liveSnapshot}` : ""}`;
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
    this.host.log(`server notice #${this.systemNoticeSequence}: ${joinedText}`);
    void this.host.getActiveSession()?.emitEvent({
      event_kind: "alert",
      code: `server_notice_${this.systemNoticeSequence}`,
      urgency: "high",
      halt_cerebellum: false,
      summary: `Server system notice: ${joinedText}`,
    });
  }
}
