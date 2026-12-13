/**
 * Action Skill (`action/skills/chat.ts`) — Outgoing Minecraft chat messages and slash-command
 * execution with token-isolated response capture and outgoing send rate-limiting.
 *
 * Responsibility: Transmit scrubbed chat messages or `/`-prefixed server commands through
 * Mineflayer without tripping Paper chat-spam kicks, and capture immediate server responses.
 * Non-responsibility: Does NOT classify incoming messages (`observation/ingest/chat.ts`),
 * debounce Brain wakeups, or emit `om-body` events (`interface/reporting.ts`).
 */

import type { Bot } from "mineflayer";

import type { ChatIngest } from "../../../observation/ingest/chat.js";
import type { SecretRedactor } from "../../../shared/redaction.js";
import { delay } from "../../../shared/timing.js";

const MIN_SEND_GAP_MS = 350;
const lastSentAtByBot = new WeakMap<Bot, number>();
const sendQueueByBot = new WeakMap<Bot, Promise<void>>();

async function enqueueRateLimitedSend(bot: Bot, payload: string): Promise<void> {
  const previous = sendQueueByBot.get(bot) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  sendQueueByBot.set(bot, next);
  await previous;
  try {
    const last = lastSentAtByBot.get(bot) ?? 0;
    const waitMs = MIN_SEND_GAP_MS - (Date.now() - last);
    if (waitMs > 0) await delay(waitMs);
    lastSentAtByBot.set(bot, Date.now());
    bot.chat(payload);
  } finally {
    release();
  }
}

export function sendChatMessage(bot: Bot, message: string): void {
  const last = lastSentAtByBot.get(bot) ?? 0;
  if (Date.now() - last >= MIN_SEND_GAP_MS) {
    lastSentAtByBot.set(bot, Date.now());
    bot.chat(message);
    return;
  }
  void enqueueRateLimitedSend(bot, message);
}

const WHISPER_COMMAND_PREFERENCE = [
  "msg",
  "tell",
  "w",
  "whisper",
  "minecraft:msg",
  "minecraft:tell",
  "minecraft:w",
] as const;

/**
 * Selects the server's preferred private whisper command root (`msg` > `tell` > `w` > `whisper`,
 * then namespaced `minecraft:msg` / `minecraft:tell` / `minecraft:w` when a plugin like EssentialsX
 * overrides bare `/msg` without granting permission), falling back to `msg` when unadvertised.
 */
export function resolveWhisperCommand(advertisedCommands: readonly string[]): string {
  const roots = new Set(
    advertisedCommands
      .map((cmd) => cmd.trim().split(/\s+/)[0]?.replace(/^\//, "").toLowerCase() ?? "")
      .filter(Boolean),
  );
  for (const preferred of WHISPER_COMMAND_PREFERENCE) {
    if (roots.has(preferred)) return preferred;
  }
  return "msg";
}

/**
 * Transmits a single-line private whisper to `target` using the server's advertised whisper
 * command (rate-limited per bot to prevent Paper chat-spam kicks).
 */
export function sendWhisperMessage(
  bot: Bot,
  target: string,
  message: string,
  advertisedCommands: readonly string[] = [],
): string {
  const cmd = resolveWhisperCommand(advertisedCommands);
  const payload = `/${cmd} ${target} ${message}`;
  sendChatMessage(bot, payload);
  return cmd;
}

/**
 * Sends a `/`-prefixed Minecraft command (rate-limited per bot) and captures immediate server
 * response lines via token-isolated `chatIngest.captureCommandResponse(...)`.
 */
export async function sendCommandAndCapture(
  bot: Bot | null,
  command: string,
  chatIngest: ChatIngest,
  redactor: SecretRedactor,
  maxWaitMs = 650,
): Promise<string[]> {
  if (!bot || !bot.entity) {
    throw new Error("You are in the lobby. A server connection is required to play.");
  }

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
    releaseCapture = chatIngest.captureCommandResponse(onCapturedLine);
    enqueueRateLimitedSend(bot, command).catch(() => finish());
  });
}
