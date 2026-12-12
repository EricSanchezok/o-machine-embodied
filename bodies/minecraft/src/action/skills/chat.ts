/**
 * Action Skill (`action/skills/chat.ts`) — Outgoing Minecraft chat messages and slash-command
 * execution paired with `observation/ingest/chat.ts`'s capture hook.
 *
 * Responsibility: Transmit scrubbed chat messages or `/`-prefixed server commands through
 * Mineflayer and collect immediate server text responses via `ChatIngest.captureCommandResponse`.
 * Non-responsibility: Does NOT classify incoming messages (`observation/ingest/chat.ts`),
 * debounce Brain wakeups, or emit `om-body` events (`interface/reporting.ts`).
 */

import type { Bot } from "mineflayer";

import type { ChatIngest } from "../../observation/ingest/chat.js";
import type { SecretRedactor } from "../../shared/redaction.js";

export function sendChatMessage(bot: Bot, message: string): void {
  bot.chat(message);
}

/**
 * Sends a `/`-prefixed Minecraft command and captures immediate server response lines
 * through `chatIngest.captureCommandResponse(...)`.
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
    try {
      bot.chat(command);
    } catch {
      finish();
    }
  });
}
