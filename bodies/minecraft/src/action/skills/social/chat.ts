/**
 * Action Skill (`action/skills/social/chat.ts`) — Outgoing Minecraft chat messages, private
 * whispers, slash-command execution, and sideband telemetry gating through ONE unified per-bot
 * anti-spam token bucket matching Paper/Vanilla `chatSpamTickCount`.
 *
 * Responsibility: Transmit scrubbed chat messages, `/`-prefixed server commands, and low-priority
 * sideband commands (`/om-bubble`) without ever tripping Paper `disconnect.spam` kicks, and capture
 * immediate server responses.
 * Non-responsibility: Does NOT classify incoming messages (`observation/ingest/chat.ts`),
 * debounce Brain wakeups, or emit `om-body` events (`interface/reporting.ts`).
 */

import type { Bot } from "mineflayer";

import type { ChatIngest } from "../../../observation/ingest/chat.js";
import type { SecretRedactor } from "../../../shared/redaction.js";
import { delay } from "../../../shared/timing.js";

/**
 * Paper/Vanilla `chatSpamTickCount` adds +20 ticks per chat/command packet and drains -1 tick/tick
 * (steady-state 1.0 cmd/s, kick threshold = 200 ticks ≈ 10 burst commands).
 * A shared 6-token bucket refilling at 1 token / 1,100 ms guarantees every bot stays strictly below
 * Paper's kick threshold even under rapid command loops + concurrent sideband `/om-bubble` traffic.
 */
export const CHAT_BUCKET_CAPACITY = 6;
export const CHAT_BUCKET_REFILL_MS = 1_100;
export const CHAT_MIN_BURST_GAP_MS = 350;
export const SIDEBAND_MIN_TOKENS = 4;
export const SIDEBAND_CLEAR_MIN_TOKENS = 3;

interface BotChatRateLimiter {
  tokens: number;
  lastRefillMs: number;
  lastSendMs: number;
  highPriorityPending: number;
  queue: Promise<void>;
}

const limiterByBot = new WeakMap<Bot, BotChatRateLimiter>();

function getLimiter(bot: Bot): BotChatRateLimiter {
  let limiter = limiterByBot.get(bot);
  if (!limiter) {
    limiter = {
      tokens: CHAT_BUCKET_CAPACITY,
      lastRefillMs: 0,
      lastSendMs: 0,
      highPriorityPending: 0,
      queue: Promise.resolve(),
    };
    limiterByBot.set(bot, limiter);
  }
  return limiter;
}

function refillLimiter(limiter: BotChatRateLimiter, nowMs: number): void {
  if (limiter.lastRefillMs === 0) {
    limiter.lastRefillMs = nowMs;
    return;
  }
  if (nowMs > limiter.lastRefillMs) {
    limiter.tokens = Math.min(
      CHAT_BUCKET_CAPACITY,
      limiter.tokens + (nowMs - limiter.lastRefillMs) / CHAT_BUCKET_REFILL_MS,
    );
    limiter.lastRefillMs = nowMs;
  }
}

/** Exposes remaining token count for diagnostics and unit tests. */
export function getChatRateLimitTokens(bot: Bot, nowMs = Date.now()): number {
  const limiter = getLimiter(bot);
  refillLimiter(limiter, nowMs);
  return limiter.tokens;
}

async function enqueueRateLimitedSend(
  bot: Bot,
  payload: string,
  onDispatched?: () => void,
): Promise<void> {
  const limiter = getLimiter(bot);
  limiter.highPriorityPending++;
  const previous = limiter.queue;
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  limiter.queue = next;
  await previous;
  try {
    const now0 = Date.now();
    refillLimiter(limiter, now0);
    const gapWaitMs =
      limiter.lastSendMs > 0 ? Math.max(0, CHAT_MIN_BURST_GAP_MS - (now0 - limiter.lastSendMs)) : 0;
    const tokenWaitMs =
      limiter.tokens >= 1 ? 0 : Math.ceil((1 - limiter.tokens) * CHAT_BUCKET_REFILL_MS);
    const waitMs = Math.max(gapWaitMs, tokenWaitMs);
    if (waitMs > 0) {
      await delay(waitMs);
      refillLimiter(limiter, Date.now());
    }
    const sendNow = Date.now();
    limiter.tokens = Math.max(0, limiter.tokens - 1);
    limiter.lastSendMs = sendNow;
    limiter.lastRefillMs = sendNow;
    onDispatched?.();
    bot.chat(payload);
  } finally {
    limiter.highPriorityPending = Math.max(0, limiter.highPriorityPending - 1);
    release();
  }
}

/**
 * Low-priority non-blocking sideband send (e.g., overhead `/om-bubble` updates) sharing the exact
 * same per-bot token bucket as `chat` and `command`. Returns `false` without sending whenever
 * high-priority traffic is pending or spare bucket headroom is low, so sideband cosmetics can never
 * compete with real player chat/commands or contribute to `disconnect.spam`.
 */
export function trySendSidebandCommand(
  bot: Bot,
  command: string,
  options: { nowMs?: number; isClear?: boolean } = {},
): boolean {
  const limiter = getLimiter(bot);
  if (limiter.highPriorityPending > 0) return false;
  const nowMs = options.nowMs ?? Date.now();
  refillLimiter(limiter, nowMs);
  const minTokens = options.isClear ? SIDEBAND_CLEAR_MIN_TOKENS : SIDEBAND_MIN_TOKENS;
  if (limiter.tokens < minTokens) return false;
  if (!options.isClear && limiter.lastSendMs > 0 && nowMs - limiter.lastSendMs < CHAT_MIN_BURST_GAP_MS) {
    return false;
  }
  limiter.tokens = Math.max(0, limiter.tokens - 1);
  limiter.lastSendMs = nowMs;
  limiter.lastRefillMs = nowMs;
  bot.chat(command);
  return true;
}

export function sendChatMessage(bot: Bot, message: string): void {
  const limiter = getLimiter(bot);
  const now = Date.now();
  refillLimiter(limiter, now);
  if (
    limiter.highPriorityPending === 0 &&
    limiter.tokens >= 1 &&
    (limiter.lastSendMs === 0 || now - limiter.lastSendMs >= CHAT_MIN_BURST_GAP_MS)
  ) {
    limiter.tokens = Math.max(0, limiter.tokens - 1);
    limiter.lastSendMs = now;
    limiter.lastRefillMs = now;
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
 * command (rate-limited through the shared per-bot anti-spam bucket).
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
 * Sends a `/`-prefixed Minecraft command through the shared per-bot anti-spam token bucket and
 * captures immediate server response lines via token-isolated `chatIngest.captureCommandResponse`.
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
  const waitBudgetMs = Math.max(150, maxWaitMs);
  return new Promise<string[]>((resolve) => {
    let settled = false;
    let dispatched = false;
    let quietTimer: ReturnType<typeof setTimeout> | null = null;
    let responseTimer: ReturnType<typeof setTimeout> | null = null;
    let releaseCapture = () => {};

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(outerGuardTimer);
      if (responseTimer) clearTimeout(responseTimer);
      if (quietTimer) clearTimeout(quietTimer);
      releaseCapture();
      resolve(capturedLines);
    };

    const onCapturedLine = (line: string) => {
      if (!dispatched) return;
      const cleaned = redactor.scrub(line).trim();
      if (!cleaned) return;
      if (capturedLines.length < 12 && capturedLines[capturedLines.length - 1] !== cleaned) {
        capturedLines.push(cleaned);
      }
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, 180);
    };

    // Upper safety guard covering queue pacing + response capture, while starting the actual
    // response window once the shared token bucket dispatches the command on the wire.
    const outerGuardTimer = setTimeout(finish, Math.max(30_000, waitBudgetMs + 15_000));
    releaseCapture = chatIngest.captureCommandResponse(onCapturedLine);
    enqueueRateLimitedSend(bot, command, () => {
      dispatched = true;
      responseTimer = setTimeout(finish, waitBudgetMs);
    }).catch(() => finish());
  });
}
