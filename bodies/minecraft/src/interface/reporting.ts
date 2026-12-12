/**
 * Interface (`interface/reporting.ts`) — Single `om-body/0-alpha` `body.event` reporter for
 * `@omachine/body-minecraft`.
 *
 * Responsibility: Debounce and emit player chat wakeups (`player_request_N`), server system
 * notices (`server_notice_N` with 8 s auth-block cooldown), low-health warnings, death alerts,
 * and unexpected disconnect alerts in full compliance with Spec 0001 (pure factual reporting
 * without prescriptive follow-up guidance).
 * Non-responsibility: Does NOT decode/classify raw Mineflayer messages (`observation/ingest/chat.ts`)
 * or send outgoing Minecraft commands (`action/skills/chat.ts`).
 */

import { type BodySessionHandle, unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import type { SystemMessageKind } from "../observation/decode/commands.js";
import { findNearestHostiles } from "../observation/read/sensors.js";

export interface BodyReporterHost {
  getBot(): Bot | null;
  getActiveSession(): Pick<BodySessionHandle, "emitEvent"> | null;
  getActiveOptionId(): string | null;
  log(message: string): void;
}

export class BodyReporter {
  private pendingPlayerLines: string[] = [];
  private playerFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private playerWakeSequence = 0;
  private lastPlayerWakeMs = 0;

  private pendingSystemNotices: Array<{ kind: SystemMessageKind; text: string }> = [];
  private systemNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private systemNoticeSequence = 0;
  private lastAuthBlockedAlertMs = 0;

  constructor(private readonly host: BodyReporterHost) {}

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

  queuePlayerChat(formattedLine: string): void {
    this.pendingPlayerLines.push(formattedLine);
    if (!this.playerFlushTimer) {
      const elapsedSinceLastWake = unixNowMs() - this.lastPlayerWakeMs;
      const delayMs = Math.max(1_200, 2_500 - elapsedSinceLastWake);
      this.playerFlushTimer = setTimeout(() => {
        this.playerFlushTimer = null;
        this.flushPendingPlayerChat();
      }, delayMs);
    }
  }

  queueSystemNotice(kind: SystemMessageKind, text: string): void {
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

  reportLowHealth(health: number, threatNote: string): void {
    void this.host.getActiveSession()?.emitEvent({
      event_kind: "alert",
      code: "low_health_danger",
      urgency: health <= 4 ? "urgent" : "high",
      halt_cerebellum: false,
      summary: `Low health warning (${Math.round(health)}/20 HP, ${threatNote}).`,
    });
  }

  reportDeath(): void {
    void this.host.getActiveSession()?.emitEvent({
      event_kind: "alert",
      code: "low_health_danger",
      urgency: "high",
      halt_cerebellum: true,
      summary: "Minecraft avatar died and respawned (death coordinates saved as 'last_death').",
    });
  }

  reportUnexpectedDisconnect(previousServer: string | null, detail: string): void {
    void this.host.getActiveSession()?.emitEvent({
      event_kind: "alert",
      code: "server_disconnected",
      urgency: "high",
      halt_cerebellum: true,
      summary: `Disconnected from ${previousServer ?? "server"}: ${detail}. Avatar is now in Lobby; inspect server_status() or call join_server to reconnect if appropriate.`,
    });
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
