/**
 * Observation Record (`observation/record/dialogue.ts`) — Single source of truth for per-session
 * dialogue watermarks, recent relevant utterances, and whisper anti-leakage state.
 *
 * Responsibility: Assign strictly monotonic `Utterance.sequence` across the `om-body` connection,
 * track latest public/whisper/relevant watermarks for pre-commit `checkAction` gating, and enforce
 * deterministic unread-whisper anti-leakage state.
 * Non-responsibility: Does NOT parse raw Mineflayer lines (`observation/decode/chat.ts`), attach
 * listeners (`observation/ingest/chat.ts`), or send outgoing chat (`action/skills/chat.ts`).
 */

import type { DialogueChannel, Utterance } from "@omachine/body-sdk";

const MAX_RECENT_RELEVANT_UTTERANCES = 16;

export interface IncomingUtteranceInput {
  received_at_ms: number;
  channel: DialogueChannel;
  peer?: string;
  speaker: string;
  text: string;
  relevant: boolean;
  scene: Record<string, unknown>;
}

export interface WhisperLeakGuardStatus {
  blocked: boolean;
  peer: string | null;
  whisperSeq: number;
}

export class DialogueTracker {
  private sequence = 0;
  latestSeq = 0;
  latestRelevantSeq = 0;
  latestPublicSeq = 0;
  latestWhisperSeq = 0;
  latestWhisperPeer: string | null = null;
  lastRepliedWhisperSeq = 0;
  private recentRelevant: Utterance[] = [];
  private readonly lastRelevantSpeakerAtMs = new Map<string, number>();

  recordIncoming(input: IncomingUtteranceInput): Utterance {
    const seq = ++this.sequence;
    const utterance: Utterance = {
      sequence: seq,
      received_at_ms: input.received_at_ms,
      channel: input.channel,
      ...(input.peer ? { peer: input.peer } : {}),
      speaker: input.speaker,
      text: input.text,
      relevant: input.relevant,
      scene: input.scene,
    };

    this.latestSeq = seq;
    if (input.channel === "whisper") {
      this.latestWhisperSeq = seq;
      this.latestWhisperPeer = input.peer ?? input.speaker;
    } else {
      this.latestPublicSeq = seq;
    }

    if (input.relevant) {
      this.latestRelevantSeq = seq;
      this.lastRelevantSpeakerAtMs.set(input.speaker.toLowerCase(), input.received_at_ms);
      this.recentRelevant.push(utterance);
      if (this.recentRelevant.length > MAX_RECENT_RELEVANT_UTTERANCES) {
        this.recentRelevant.splice(0, this.recentRelevant.length - MAX_RECENT_RELEVANT_UTTERANCES);
      }
    }

    return utterance;
  }

  wasRecentlyRelevantSpeaker(speaker: string, nowMs: number, windowMs: number): boolean {
    const last = this.lastRelevantSpeakerAtMs.get(speaker.toLowerCase());
    return last !== undefined && nowMs - last <= windowMs;
  }

  relevantSince(watermark: number): Utterance[] {
    return this.recentRelevant.filter((u) => u.sequence > watermark);
  }

  checkWhisperLeakGuard(): WhisperLeakGuardStatus {
    const blocked =
      this.latestWhisperSeq > 0 &&
      this.latestWhisperSeq > this.latestPublicSeq &&
      this.latestWhisperSeq > this.lastRepliedWhisperSeq;
    return {
      blocked,
      peer: blocked ? this.latestWhisperPeer : null,
      whisperSeq: this.latestWhisperSeq,
    };
  }

  markWhisperReplied(): void {
    this.lastRepliedWhisperSeq = Math.max(this.lastRepliedWhisperSeq, this.latestWhisperSeq);
  }

  acknowledgePublicAfterWhisper(): void {
    this.lastRepliedWhisperSeq = Math.max(this.lastRepliedWhisperSeq, this.latestWhisperSeq);
  }

  /**
   * Clears world-scoped unread whisper guards and recent utterances when switching or leaving a
   * Minecraft server while keeping `sequence` monotonic with the active `om-body` WS session.
   */
  resetWorld(): void {
    this.latestWhisperPeer = null;
    this.lastRepliedWhisperSeq = this.latestWhisperSeq;
    this.recentRelevant = [];
    this.lastRelevantSpeakerAtMs.clear();
  }

  /**
   * Full reset when the `om-body` WS connection to `oms-ext-embodied` disconnects (1:1 lockstep
   * with `BodySession::reset_connection_state`).
   */
  resetSession(): void {
    this.sequence = 0;
    this.latestSeq = 0;
    this.latestRelevantSeq = 0;
    this.latestPublicSeq = 0;
    this.latestWhisperSeq = 0;
    this.latestWhisperPeer = null;
    this.lastRepliedWhisperSeq = 0;
    this.recentRelevant = [];
    this.lastRelevantSpeakerAtMs.clear();
  }
}
