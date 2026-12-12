/**
 * Observation Record (`observation/record/event_log.ts`) — Bounded chronological buffer of
 * observed world events (player chat, server notices, combat/scenic cues).
 *
 * Responsibility: Record scrubbed `ObservedEvent` entries with the exact 24 -> 12 trim rule
 * and support pruning answered player chat entries.
 * Non-responsibility: Does NOT decide when to wake Brain or emit `body.event` alerts
 * (that belongs to `interface/reporting.ts`).
 */

import { unixNowMs } from "@omachine/body-sdk";

import type { SecretRedactor } from "../../shared/redaction.js";

export interface ObservedEvent {
  text: string;
  timestampMs: number;
  isPlayerChat?: boolean;
}

const MAX_LOG_ENTRIES = 24;
const TRIM_TARGET_ENTRIES = 12;

export class EventLog {
  private entries: ObservedEvent[] = [];
  chatRevision=0;

  constructor(private readonly redactor?: SecretRedactor) {}

  push(text: string, isPlayerChat = false, timestampMs = unixNowMs()): void {
    if(isPlayerChat) this.chatRevision++;
    this.entries.push({
      text: this.redactor ? this.redactor.scrub(text) : text,
      timestampMs,
      isPlayerChat,
    });
    if (this.entries.length > MAX_LOG_ENTRIES) {
      this.entries = this.entries.slice(-TRIM_TARGET_ENTRIES);
    }
  }

  list(): readonly ObservedEvent[] {
    return this.entries;
  }

  prunePlayerChat(): void {
    this.entries = this.entries.filter((entry) => !entry.isPlayerChat);
  }

  clear(): void {
    this.entries = [];
  }
}
