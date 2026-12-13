/**
 * Connection (`connection/authme.ts`) — Silent AuthMeReloaded `/register` and `/login`
 * handshake for offline-mode Minecraft servers.
 *
 * Responsibility: Register the server password with `SecretRedactor`, replay early join system
 * prompts, silently dispatch `/register` or `/login` ONLY in response to genuine system prompts,
 * and confirm authentication success, rejection, or disconnect.
 * Non-responsibility: Does NOT persist credentials (`connection/profiles.ts`), manage Mineflayer
 * bot lifecycle (`connection/session.ts`), or emit `om-body` events.
 */

import type { Bot } from "mineflayer";

import type { SecretRedactor } from "../shared/redaction.js";

export interface AuthMeResult {
  authenticated: boolean;
  actionTaken: "none" | "registered" | "logged_in" | "already_logged_in";
  note: string;
}

const REGISTER_PROMPT_PATTERN = /\/register|please register|not registered|注册/i;
const LOGIN_PROMPT_PATTERN = /\/login|please login|log in|登录/i;
const AUTH_SUCCESS_PATTERN =
  /successfully (registered|logged in)|successful login|already logged in|登录成功|注册成功|welcome back/i;
const AUTH_FAILURE_PATTERN =
  /wrong password|invalid password|密码错误|incorrect password|max number of registration/i;
const PLAYER_CHAT_PREFIX_PATTERN =
  /^(?:<[A-Za-z0-9_]{1,32}>|(?:\[[^\]\n]{1,32}\]\s+){1,3}(?:<[A-Za-z0-9_]{1,32}>|[A-Za-z0-9_]{1,32})\s*[:»>])\s+/;

/**
 * Returns true only for server/system announcements, strictly rejecting player chat or whispers
 * so another player cannot spoof an AuthMe prompt to trigger `/login` or `/register`.
 */
export function isAuthMeSystemMessage(
  rawMessage: string,
  messagePosition?: string,
  sender?: unknown,
): boolean {
  if (messagePosition === "chat" || messagePosition === "game_info") return false;
  if (typeof sender === "string" && sender.trim().length > 0 && sender !== "00000000-0000-0000-0000-000000000000") {
    return false;
  }
  const trimmed = rawMessage.trim();
  if (!trimmed || PLAYER_CHAT_PREFIX_PATTERN.test(trimmed)) return false;
  return messagePosition === undefined || messagePosition === "system";
}

/**
 * Waits briefly for genuine AuthMeReloaded system prompts on a freshly spawned Mineflayer bot,
 * executes `/register <pwd> <pwd>` or `/login <pwd>` silently (zero password logging), and
 * confirms authentication completion. Never blindly transmits `/login` on non-AuthMe servers.
 */
export async function performAuthMeHandshake(
  bot: Bot,
  password: string,
  redactor: SecretRedactor,
  timeoutMs = 8_000,
  earlyMessages: readonly string[] = [],
): Promise<AuthMeResult> {
  redactor.register(password);

  return new Promise<AuthMeResult>((resolve) => {
    let settled = false;
    let actionTaken: AuthMeResult["actionTaken"] = "none";
    let sentRegister = false;
    let sentLogin = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: AuthMeResult) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      bot.off("messagestr", onMessage);
      bot.off("end", onEnd);
      bot.off("kicked", onKicked);
      resolve({
        ...result,
        note: redactor.scrub(result.note),
      });
    };

    const onEnd = () => {
      finish({
        authenticated: false,
        actionTaken,
        note: "Disconnected from server during AuthMe handshake.",
      });
    };

    const onKicked = () => {
      finish({
        authenticated: false,
        actionTaken,
        note: "Kicked by server during AuthMe handshake.",
      });
    };

    const onMessage = (
      rawMessage: string,
      messagePosition?: string,
      _jsonMsg?: unknown,
      sender?: unknown,
    ) => {
      if (!isAuthMeSystemMessage(rawMessage, messagePosition, sender)) return;
      const scrubbed = redactor.scrub(rawMessage);
      if (AUTH_FAILURE_PATTERN.test(scrubbed)) {
        finish({
          authenticated: false,
          actionTaken,
          note: "AuthMe rejected server_password (wrong password).",
        });
        return;
      }
      if (AUTH_SUCCESS_PATTERN.test(scrubbed)) {
        if (actionTaken === "none") {
          actionTaken = "already_logged_in";
        }
        finish({
          authenticated: true,
          actionTaken,
          note: "AuthMe authentication confirmed.",
        });
        return;
      }
      if (REGISTER_PROMPT_PATTERN.test(scrubbed) && !sentRegister) {
        sentRegister = true;
        actionTaken = "registered";
        bot.chat(`/register ${password} ${password}`);
        return;
      }
      if (LOGIN_PROMPT_PATTERN.test(scrubbed) && !sentLogin) {
        sentLogin = true;
        actionTaken = "logged_in";
        bot.chat(`/login ${password}`);
      }
    };

    bot.on("messagestr", onMessage);
    bot.on("end", onEnd);
    bot.on("kicked", onKicked);

    // Replay any early system messages captured during the spawn window so we never miss
    // a fast server prompt that arrived before `spawn` resolved.
    for (const earlyMessage of earlyMessages) {
      if (settled) break;
      onMessage(earlyMessage, "system");
    }
    if (settled) return;

    // If the server has no AuthMe plugin (never emitted a system prompt), finish gracefully
    // without leaking `/login <password>` to a non-AuthMe server.
    timeoutTimer = setTimeout(() => {
      finish({
        authenticated: true,
        actionTaken,
        note:
          actionTaken === "none"
            ? "No AuthMe prompt observed; continuing as connected."
            : "AuthMe command dispatched (no explicit confirmation banner matched).",
      });
    }, timeoutMs);
  });
}
