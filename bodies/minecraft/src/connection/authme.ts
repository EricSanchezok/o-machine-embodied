/**
 * Connection (`connection/authme.ts`) — Silent AuthMeReloaded `/register` and `/login`
 * handshake for offline-mode Minecraft servers.
 *
 * Responsibility: Register the server password with `SecretRedactor`, replay early join prompts,
 * silently dispatch `/register` or `/login`, and confirm authentication success or failure.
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

/**
 * Waits briefly for AuthMeReloaded prompts on a freshly spawned Mineflayer bot,
 * executes `/register <pwd> <pwd>` or `/login <pwd>` silently (zero password
 * logging), and confirms authentication completion.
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
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: AuthMeResult) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      bot.off("messagestr", onMessage);
      resolve({
        ...result,
        note: redactor.scrub(result.note),
      });
    };

    const onMessage = (rawMessage: string) => {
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

    // Replay any early join/AuthMe messages captured during the spawn window so we never miss
    // a fast server prompt that arrived before `spawn` resolved.
    for (const earlyMessage of earlyMessages) {
      if (settled) break;
      onMessage(earlyMessage);
    }
    if (settled) return;

    // If the server doesn't emit a prompt within 2.5s, proactively try /login once
    // (covers custom-localized AuthMe plugins or silent servers).
    fallbackTimer = setTimeout(() => {
      if (!settled && !sentRegister && !sentLogin) {
        sentLogin = true;
        actionTaken = "logged_in";
        bot.chat(`/login ${password}`);
      }
    }, 2_500);

    // If the server has no AuthMe plugin at all, finish gracefully after timeout.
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
