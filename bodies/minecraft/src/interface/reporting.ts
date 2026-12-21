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
import type { ConnectedWorldSnapshot } from "../observation/read/snapshot.js";
import { describeActivityObservation } from "../projection/activity_observation.js";
import { formatHealthValue } from "../shared/mineflayer_ext.js";
import { SecretRedactor } from "../shared/redaction.js";
import type { Milestone } from "./assignment.js";

const MAX_PENDING_PLAYER_LINES = 64;
const MAX_PENDING_SYSTEM_NOTICES = 32;
// Reserve space in the 1 KiB alert for telemetry tags, labels and the 240-byte preview.
const MILESTONE_DETAIL_BUDGET_BYTES = 640;

export interface BodyReporterHost {
  getBot(): Bot | null;
  getActiveSession(): Pick<BodySessionHandle, "emitEvent"> | null;
  getActiveOptionId(): string | null;
  log(message: string): void;
}

export class BodyReporter {
  private pendingPlayerLines: Utterance[] = [];
  private playerFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private lastQueuedSequence = 0;
  private activeBatch: Extract<BodyEvent, { event_kind: "dialogue" }> | null = null;
  private chatDelivery: Promise<void> | null = null;

  private pendingSystemNotices: Array<{ kind: SystemMessageKind; text: string }> = [];
  private systemNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingTurnNotices: string[] = [];
  private turnNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAuthBlockedAlertMs = 0;

  constructor(
    private readonly host: BodyReporterHost,
    private readonly redactor = new SecretRedactor(),
  ) {}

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
    this.activeBatch = null;
    this.chatDelivery = null;
    this.lastQueuedSequence = 0;
  }

  clearSystemNoticeTimer(): void {
    if (this.systemNoticeTimer) {
      clearTimeout(this.systemNoticeTimer);
      this.systemNoticeTimer = null;
    }
    this.pendingSystemNotices = [];
    if (this.turnNoticeTimer) {
      clearTimeout(this.turnNoticeTimer);
      this.turnNoticeTimer = null;
    }
    this.pendingTurnNotices = [];
  }

  queuePlayerChat(line: Utterance): void {
    if (line.sequence <= this.lastQueuedSequence) return;
    this.lastQueuedSequence = line.sequence;
    this.pendingPlayerLines.push(line);
    if (this.pendingPlayerLines.length > MAX_PENDING_PLAYER_LINES) {
      const ambient = this.pendingPlayerLines.findIndex((entry) => entry.relevant === false);
      this.pendingPlayerLines.splice(Math.max(0, ambient), 1);
      this.host.log("Dialogue buffer full. Dropped one buffered line.");
    }
    if (!this.chatDelivery) this.scheduleSpeech(line.relevant === false ? 300 : 0);
  }

  private scheduleSpeech(delayMs: number): void {
    if (this.playerFlushTimer) {
      if (delayMs !== 0 || this.activeBatch) return;
      clearTimeout(this.playerFlushTimer);
    }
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
    if (kind === "turn_or_match_event") {
      if (!this.pendingTurnNotices.includes(text)) {
        this.pendingTurnNotices.push(text);
        if (this.pendingTurnNotices.length > MAX_PENDING_SYSTEM_NOTICES) {
          this.pendingTurnNotices.shift();
        }
      }
      this.scheduleTurnNoticeFlush(350);
      return;
    }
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

  private scheduleTurnNoticeFlush(delayMs: number): void {
    if (this.turnNoticeTimer) return;
    this.turnNoticeTimer = setTimeout(() => {
      this.turnNoticeTimer = null;
      this.flushTurnNotices();
    }, delayMs);
  }

  private scheduleSystemNoticeFlush(delayMs: number): void {
    if (this.systemNoticeTimer) return;
    this.systemNoticeTimer = setTimeout(() => {
      this.systemNoticeTimer = null;
      this.flushSystemNotices();
    }, delayMs);
  }

  reportStall(revision: number | undefined, detail?: string, observedAtMs = unixNowMs()): void {
    // A queued alert can arrive after recovery or even a new assignment.
    const activity = revision ? `Activity revision ${revision}. ` : "";
    const evidence = detail?.trim() ||
      "An assigned action repeatedly failed or made no measurable progress. Review recent outcomes and current conditions.";
    this.emitEventSafely({
      event_kind: "alert",
      code: "activity_stalled",
      cooldown_secs: 0,
      urgency: "normal",
      halt_cerebellum: false,
      summary: this.redactor.scrub(`${activity}Observed at ${observedAtMs} ms. ${evidence}`),
    });
  }

  reportMilestone(revision: number, result: Milestone, observation?: ConnectedWorldSnapshot): void {
    const at = new Date(observation?.nowMs ?? unixNowMs()).toISOString();
    const outcome = result.terminal
      ? `Reached the agreed stopping point. ${result.evidence}. The task is complete.`
      : `${result.evidence}. The task is still active.`;
    let summary = this.redactor.scrub(`Activity revision ${revision} at ${at}. ${outcome}`);
    if (observation) {
      for (const detail of describeActivityObservation(observation)) {
        const expanded = summary + " " + this.redactor.scrub(detail);
        if (Buffer.byteLength(expanded) > MILESTONE_DETAIL_BUDGET_BYTES) break;
        summary = expanded;
      }
    }
    this.emitEventSafely({
      event_kind: "alert",
      code: "activity_threshold",
      cooldown_secs: 0,
      urgency: "normal",
      halt_cerebellum: false,
      summary,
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

  reportRelocation(): void {
    this.emitEventSafely({
      event_kind: "alert",
      code: "avatar_relocated",
      urgency: "high",
      halt_cerebellum: true,
      summary: "The server moved the avatar to a new location. The previous activity stopped. Check the landing and surroundings before resuming.",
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

  private flushPendingPlayerChat(): Promise<void> {
    if (this.chatDelivery) return this.chatDelivery;
    if (!this.activeBatch && !this.pendingPlayerLines.length) return Promise.resolve();
    const delivery = Promise.resolve()
      .then(async () => {
        while (delivery === this.chatDelivery && (this.activeBatch || this.pendingPlayerLines.length)) {
          const session = this.host.getActiveSession();
          if (!session) {
            this.scheduleSpeech(500);
            return;
          }
          const batch = (this.activeBatch ??= this.takeDialogueBatch());
          try {
            await session.emitEvent(batch);
          } catch (error) {
            if (batch !== this.activeBatch) return;
            this.host.log(
              `Dialogue flush failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            this.scheduleSpeech(500);
            return;
          }
          if (batch !== this.activeBatch) return;
          this.activeBatch = null;
        }
      })
      .finally(() => {
        if (delivery !== this.chatDelivery) return;
        this.chatDelivery = null;
        if (!this.activeBatch && this.pendingPlayerLines.length) this.scheduleSpeech(0);
      });
    this.chatDelivery = delivery;
    return delivery;
  }

  // Freeze the retry unit before sending. Later lines cannot change a batch already in flight.
  private takeDialogueBatch(): Extract<BodyEvent, { event_kind: "dialogue" }> {
    const first = this.pendingPlayerLines[0]!;
    const channel = first.channel ?? "public";
    let count = 1;
    for (; count < this.pendingPlayerLines.length && count < 12; count++) {
      const next = this.pendingPlayerLines[count]!;
      if ((next.channel ?? "public") !== channel) break;
      if (channel === "whisper" && (next.peer ?? next.speaker) !== (first.peer ?? first.speaker)) break;
    }
    const lines = this.pendingPlayerLines.splice(0, count);
    return {
      event_kind: "dialogue",
      batch_id: randomUUID(),
      lines,
      pending: this.pendingPlayerLines.length > 0,
    };
  }

  private flushTurnNotices(): void {
    if (this.pendingTurnNotices.length === 0) return;
    const batch = this.pendingTurnNotices.splice(0, 4);
    const joinedText = batch.join(" | ");
    this.host.log(`interactive turn event (${batch.length} line(s))`);
    this.emitEventSafely({
      event_kind: "alert",
      code: "interactive_turn",
      urgency: "high",
      halt_cerebellum: false,
      cooldown_secs: 1,
      summary: `Interactive turn/match update: ${joinedText}`,
    });
    if (this.pendingTurnNotices.length > 0) {
      this.scheduleTurnNoticeFlush(350);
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
      cooldown_secs: 2,
      summary: `Server system notice: ${joinedText}`,
    });
    if (this.pendingSystemNotices.length > 0) {
      this.scheduleSystemNoticeFlush(800);
    }
  }
}
