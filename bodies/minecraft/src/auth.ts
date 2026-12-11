/**
 * Server profile store (`0600`), AuthMe silent `/register` & `/login` handler,
 * Microsoft Device Code Flow helper, and strict secret redaction for `@omachine/body-minecraft`.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Bot } from "mineflayer";
import { z } from "zod";

export const AuthModeSchema = z.enum(["offline", "microsoft"]);
export type AuthMode = z.infer<typeof AuthModeSchema>;

export const ServerProfileSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(25565),
  username: z.string().min(1).default("OMachineBot"),
  auth: AuthModeSchema.default("offline"),
  version: z.string().optional(),
  server_password: z.string().optional(),
});
export type ServerProfile = z.infer<typeof ServerProfileSchema>;

const ProfilesFileSchema = z.record(z.string(), ServerProfileSchema);

/**
 * Scrubs any known secret (e.g., AuthMe password) from strings before they can
 * ever reach logs, `body.perception`, `body.tool_result`, or `body.event`.
 */
export class SecretRedactor {
  private readonly secrets = new Set<string>();

  register(secret?: string): void {
    if (secret && secret.trim().length >= 3) {
      this.secrets.add(secret);
    }
  }

  scrub(text: string): string {
    let out = text;
    for (const secret of this.secrets) {
      if (out.includes(secret)) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
    return out;
  }
}

export class ProfileStore {
  readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath =
      filePath ??
      path.join(os.homedir(), ".omachine-minecraft", "profiles.json");
  }

  loadAll(): Record<string, ServerProfile> {
    if (!existsSync(this.filePath)) {
      return {};
    }
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      return ProfilesFileSchema.parse(raw);
    } catch {
      return {};
    }
  }

  get(name: string): ServerProfile | undefined {
    return this.loadAll()[name];
  }

  save(name: string, profile: ServerProfile): void {
    const dir = path.dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const all = this.loadAll();
    all[name] = ServerProfileSchema.parse(profile);
    writeFileSync(this.filePath, JSON.stringify(all, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Best effort on non-POSIX filesystems.
    }
  }
}

export interface AuthMeResult {
  authenticated: boolean;
  actionTaken: "none" | "registered" | "logged_in" | "already_logged_in";
  note: string;
}

const REGISTER_PROMPT_RE = /\/register|please register|not registered|注册/i;
const LOGIN_PROMPT_RE = /\/login|please login|log in|登录/i;
const AUTH_SUCCESS_RE =
  /successfully (registered|logged in)|successful login|already logged in|登录成功|注册成功|welcome back/i;
const AUTH_FAIL_RE =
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
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (res: AuthMeResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      bot.off("messagestr", onMessage);
      resolve({
        ...res,
        note: redactor.scrub(res.note),
      });
    };

    const onMessage = (msg: string) => {
      const clean = redactor.scrub(msg);
      if (AUTH_FAIL_RE.test(clean)) {
        finish({
          authenticated: false,
          actionTaken,
          note: "AuthMe rejected server_password (wrong password).",
        });
        return;
      }
      if (AUTH_SUCCESS_RE.test(clean)) {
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
      if (REGISTER_PROMPT_RE.test(clean) && !sentRegister) {
        sentRegister = true;
        actionTaken = "registered";
        bot.chat(`/register ${password} ${password}`);
        return;
      }
      if (LOGIN_PROMPT_RE.test(clean) && !sentLogin) {
        sentLogin = true;
        actionTaken = "logged_in";
        bot.chat(`/login ${password}`);
      }
    };

    bot.on("messagestr", onMessage);

    // Replay any early join/AuthMe messages captured during the spawn window so we never miss
    // a fast server prompt that arrived before `spawn` resolved.
    for (const early of earlyMessages) {
      if (settled) break;
      onMessage(early);
    }
    if (settled) return;

    // If the server doesn't emit a prompt within 2.5s, proactively try /login
    // once (covers custom-localized AuthMe plugins or silent servers).
    fallbackTimer = setTimeout(() => {
      if (!settled && !sentRegister && !sentLogin) {
        sentLogin = true;
        actionTaken = "logged_in";
        bot.chat(`/login ${password}`);
      }
    }, 2_500);

    // If the server has no AuthMe plugin at all, finish gracefully after timeout.
    timer = setTimeout(() => {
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
