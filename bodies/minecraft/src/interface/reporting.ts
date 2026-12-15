/**
 * Interface (`interface/reporting.ts`) — Single `om-body/0-beta` `body.event` reporter for
 * `@omachine/body-minecraft`.
 *
 * Responsibility: Debounce and emit ordered channel-pure conversations (public vs private whisper,
 * with mutex + bounded offline buffer + immediate pre-commit flush), server system notices (fixed
 * `server_notice` code + automatic batch rescheduling), low-health warnings, dedicated `avatar_died`
 * alerts, and factual unexpected disconnect alerts in full compliance with Spec 0001.
 * Non-responsibility: Does NOT decode/classify raw Mineflayer messages (`observation/ingest/chat.ts`)
 * or send outgoing Minecraft commands (`action/skills/chat.ts`).
 */

import { randomUUID } from "node:crypto";
import {
  type BodyEvent,
  type BodySessionHandle,
  type Utterance,
  unixNowMs,
} from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import type { SystemMessageKind } from "../observation/decode/commands.js";
import { formatHealthValue } from "../shared/mineflayer_ext.js";

const MAX_PENDING_PLAYER_LINES = 64;
const MAX_PENDING_SYSTEM_NOTICES = 32;

export interface BodyReporterHost {
  getBot(): Bot | null;
  getActiveSession(): Pick<BodySessionHandle, "emitEvent"> | null;
  getActiveOptionId(): string | null;
  log(message: string): void;
}

export class BodyReporter {
  private pendingPlayerLines: Utterance[] = [];
  private playerFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushingChat = false;
  private batchId = randomUUID();

  private pendingSystemNotices: Array<{ kind: SystemMessageKind; text: string }> = [];
  private systemNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAuthBlockedAlertMs = 0;

  constructor(private readonly host: BodyReporterHost) {}

  private emitEventSafely(payload: BodyEvent): void {
    const session = this.host.getActiveSession();
    if (!session) return;
    void Promise.resolve(session.emitEvent(payload)).catch((error) => {
      this.host.log(
        `emitEvent(${payload.event_kind}) failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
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
    this.flushingChat = false;
    this.batchId = randomUUID();
  }

  clearSystemNoticeTimer(): void {
    if (this.systemNoticeTimer) {
      clearTimeout(this.systemNoticeTimer);
      this.systemNoticeTimer = null;
    }
    this.pendingSystemNotices = [];
  }

  queuePlayerChat(line: Utterance): void {
    this.pendingPlayerLines.push(line);
    if (this.pendingPlayerLines.length > MAX_PENDING_PLAYER_LINES) {
      this.pendingPlayerLines.splice(0, this.pendingPlayerLines.length - MAX_PENDING_PLAYER_LINES);
    }
    this.scheduleSpeech(300);
  }

  private scheduleSpeech(delayMs: number): void {
    if (this.playerFlushTimer) return;
    this.playerFlushTimer = setTimeout(() => {
      this.playerFlushTimer = null;
      void this.flushPendingPlayerChat();
    }, delayMs);
  }

  /**
   * Immediately cancels any pending debounce timer and flushes queued player dialogue to
   * `oms-ext-embodied` (called when `checkAction` intercepts a tool call on buffered dialogue).
   */
  async flushPlayerChatNow(): Promise<void> {
    if (this.playerFlushTimer) {
      clearTimeout(this.playerFlushTimer);
      this.playerFlushTimer = null;
    }
    await this.flushPendingPlayerChat();
  }

  queueSystemNotice(kind: SystemMessageKind, text: string): void {
    const nowMs = unixNowMs();
    if (kind === "auth_or_blocked" && nowMs - this.lastAuthBlockedAlertMs < 8_000) {
      return;
    }
    if (!this.pendingSystemNotices.some((notice) => notice.text === text)) {
      this.pendingSystemNotices.push({ kind, text });
      if (this.pendingSystemNotices.length > MAX_PENDING_SYSTEM_NOTICES) {
        this.pendingSystemNotices.shift();
      }
    }
    this.scheduleSystemNoticeFlush(800);
  }

  private scheduleSystemNoticeFlush(delayMs: number): void {
    if (this.systemNoticeTimer) return;
    this.systemNoticeTimer = setTimeout(() => {
      this.systemNoticeTimer = null;
      this.flushSystemNotices();
    }, delayMs);
  }

  reportStall(detail?: string): void {
    const body = detail?.trim()
      ? `${detail.trim()} The companion is still active.`
      : "An assigned action repeatedly failed or made no measurable progress. Review recent outcomes and current conditions. The companion is still active.";
    this.emitEventSafely({
      event_kind: "alert",
      code: "activity_stalled",
      urgency: "normal",
      halt_cerebellum: false,
      summary: body,
    });
  }

  reportMilestone(evidence: string): void {
    this.emitEventSafely({
      event_kind: "alert",
      code: "activity_threshold",
      urgency: "normal",
      halt_cerebellum: false,
      summary:
        "Paused at the requested stopping point. Observed " +
        evidence +
        ". Check the remaining agreement before continuing.",
    });
  }

  reportLowHealth(health: number, maxHealth: number, threatNote: string): void {
    this.emitEventSafely({
      event_kind: "alert",
      code: "low_health_danger",
      urgency: "high",
      halt_cerebellum: false,
      summary: `Low health warning (${formatHealthValue(health)}/${formatHealthValue(maxHealth)} HP, ${threatNote}).`,
    });
  }

  reportDeath(): void {
    // Dedicated `avatar_died` code so a prior low-health cooldown never swallows death alerts,
    // using `urgency: "high", halt_cerebellum: true` to soft-pause cleanly without locking
    // the hardware-style `operator_safety_locked` interlock.
    this.emitEventSafely({
      event_kind: "alert",
      code: "avatar_died",
      urgency: "high",
      halt_cerebellum: true,
      summary:
        "The avatar died. Check the recorded location, inventory and actual drops after respawn.",
    });
  }

  reportUnexpectedDisconnect(previousServer: string | null, detail: string): void {
    this.emitEventSafely({
      event_kind: "alert",
      code: "server_disconnected",
      urgency: "high",
      halt_cerebellum: true,
      summary: `Disconnected from ${previousServer ?? "server"}: ${detail}. Avatar returned to Lobby.`,
    });
  }

  private async flushPendingPlayerChat(): Promise<void> {
    if (this.flushingChat || this.pendingPlayerLines.length === 0) return;
    const session = this.host.getActiveSession();
    if (!session) {
      this.scheduleSpeech(500);
      return;
    }

    this.flushingChat = true;
    const batch_id = this.batchId;
    const firstChannel = this.pendingPlayerLines[0]?.channel ?? "public";
    let sliceLen = 0;
    while (
      sliceLen < this.pendingPlayerLines.length &&
      sliceLen < 12 &&
      (this.pendingPlayerLines[sliceLen]?.channel ?? "public") === firstChannel
    ) {
      sliceLen++;
    }
    const lines = this.pendingPlayerLines.slice(0, sliceLen);
    try {
      await session.emitEvent({
        event_kind: "dialogue",
        batch_id,
        lines,
        pending: this.pendingPlayerLines.length > lines.length,
      });
      if (this.batchId !== batch_id) return;
      this.batchId = randomUUID();
      this.pendingPlayerLines.splice(0, lines.length);
    } catch (error) {
      this.host.log(
        `dialogue flush failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (this.batchId === batch_id) this.scheduleSpeech(500);
      return;
    } finally {
      this.flushingChat = false;
    }

    if (this.pendingPlayerLines.length > 0) {
      this.scheduleSpeech(0);
    }
  }

  private flushSystemNotices(): void {
    if (this.pendingSystemNotices.length === 0) return;
    const batch = this.pendingSystemNotices.splice(0, 4);
    const hasAuthBlocked = batch.some((notice) => notice.kind === "auth_or_blocked");
    if (hasAuthBlocked) {
      this.lastAuthBlockedAlertMs = unixNowMs();
    }
    const joinedText = batch.map((notice) => notice.text).join(" | ");
    this.host.log(`server notice (${batch.length} line(s))`);
    this.emitEventSafely({
      event_kind: "alert",
      code: "server_notice",
      urgency: "high",
      halt_cerebellum: false,
      summary: `Server system notice: ${joinedText}`,
    });
    if (this.pendingSystemNotices.length > 0) {
      this.scheduleSystemNoticeFlush(800);
    }
  }
}
