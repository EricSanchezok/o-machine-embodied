/**
 * Interface (`interface/reporting.ts`) — Single `om-body/0-beta` `body.event` reporter for
 * `@omachine/body-minecraft`.
 *
 * Responsibility: Debounce and emit ordered public conversations, server system
 * notices (`server_notice_N` with 8 s auth-block cooldown), low-health warnings, death alerts,
 * and unexpected disconnect alerts in full compliance with Spec 0001 (pure factual reporting
 * without prescriptive follow-up guidance).
 * Non-responsibility: Does NOT decode/classify raw Mineflayer messages (`observation/ingest/chat.ts`)
 * or send outgoing Minecraft commands (`action/skills/chat.ts`).
 */

import { randomUUID } from "node:crypto";
import { type BodySessionHandle, type Utterance, unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import type { SystemMessageKind } from "../observation/decode/commands.js";

export interface BodyReporterHost {
  getBot(): Bot | null;
  getActiveSession(): Pick<BodySessionHandle, "emitEvent"> | null;
  getActiveOptionId(): string | null;
  log(message: string): void;
}

export class BodyReporter {
  private pendingPlayerLines: Utterance[] = [];
  private playerFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private batchId = randomUUID();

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
    this.scheduleSpeech(300);
  }

  private scheduleSpeech(delay: number): void {
    this.playerFlushTimer ??= setTimeout(() => {
      this.playerFlushTimer = null;
      void this.flushPendingPlayerChat();
    }, delay);
  }

  reportPrivateNotice(): void {
    void this.host.getActiveSession()?.emitEvent({
      event_kind: "alert",
      code: "private_notice",
      urgency: "normal",
      halt_cerebellum: false,
      summary:
        "A private message is waiting. There is no isolated reply channel. Leave it private.",
    });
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

  reportMilestone(evidence: string): void {
    void this.host.getActiveSession()?.emitEvent({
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
      summary:
        "The avatar died. Check the recorded location, inventory and actual drops after respawn.",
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

  private async flushPendingPlayerChat(): Promise<void> {
    const session = this.host.getActiveSession();
    if (!this.pendingPlayerLines.length) return;
    if (!session) return this.scheduleSpeech(500);
    const batch_id = this.batchId;
    const lines = this.pendingPlayerLines.slice(0, 12);
    try {
      await session.emitEvent({
        event_kind: "dialogue",
        batch_id,
        lines,
        pending: this.pendingPlayerLines.length > lines.length,
      });
    } catch {
      if (this.batchId === batch_id) this.scheduleSpeech(500);
      return;
    }
    if (this.batchId !== batch_id) return;
    this.batchId = randomUUID();
    this.pendingPlayerLines.splice(0, lines.length);
    if (this.pendingPlayerLines.length) this.scheduleSpeech(0);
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
    this.host.log(`server notice #${this.systemNoticeSequence}`);
    void this.host.getActiveSession()?.emitEvent({
      event_kind: "alert",
      code: `server_notice_${this.systemNoticeSequence}`,
      urgency: "high",
      halt_cerebellum: false,
      summary: `Server system notice: ${joinedText}`,
    });
  }
}
