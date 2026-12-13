/**
 * Observation Decode (`observation/decode/chat.ts`) — Pure stateless parsers for incoming
 * Minecraft private whispers, outgoing whisper echoes, and plugin-prefixed public chat lines.
 *
 * Responsibility: Decode vanilla and Paper / EssentialsX / CMI / localized whisper formats into
 * `(speaker, text)` while strictly ignoring outgoing self-echoes (`[me -> ...]`, `You whisper to ...`),
 * and decode plugin-prefixed public chat lines.
 * Non-responsibility: Does NOT mutate `ObservationStore`, scrub secrets, track deduplication
 * state, or emit `om-body` events (`observation/ingest/chat.ts`).
 */

export interface ParsedChatLine {
  speaker: string;
  text: string;
}

const SELF_TOKENS = new Set(["me", "you", "我", "你"]);

const OUTGOING_WHISPER_PATTERNS: RegExp[] = [
  /^you\s+whisper\s+to\s+[A-Za-z0-9_]{1,32}\s*:/i,
  /^你悄悄对\s*[A-Za-z0-9_]{1,32}\s*说\s*[:：]/i,
  /^\[(?:(?:msg|pm|whisper|tell|私聊|密语)\]\s*\[)?(?:me|you|我)\s*(?:->|→|»)\s*[A-Za-z0-9_]{1,32}\]/i,
];

const BRACKET_ARROW_WHISPER =
  /^(?:\[(?:msg|pm|whisper|tell|私聊|密语)\]\s*)?\[(?:[^\]\n]{1,24}\s+)?([A-Za-z0-9_]{1,32})\s*(?:->|→|»)\s*([A-Za-z0-9_\u4e00-\u9fff]{1,32})\]\s*[:：]?\s*(.+)$/i;

const VANILLA_WHISPER = /^([A-Za-z0-9_]{1,32})\s+whispers to you\s*:\s*(.+)$/i;

const CJK_WHISPER = /^([A-Za-z0-9_]{1,32})\s*悄悄对你说\s*[:：]\s*(.+)$/i;

const PREFIXED_TAG_WHISPER =
  /^\[(?:msg|pm|whisper|tell|私聊|密语)\]\s*(?:\[[^\]\n]{1,24}\]\s*)?(?:<([A-Za-z0-9_]{1,32})>|([A-Za-z0-9_]{1,32}))(?:\s*(?:->|→|»)\s*(?:me|you|我|[A-Za-z0-9_]{1,32}))?\s*[:：»>]\s*(.+)$/i;

const ARROW_BARE_WHISPER =
  /^([A-Za-z0-9_]{1,32})\s*(?:->|→|»)\s*(me|you|我|[A-Za-z0-9_]{1,32})\s*[:：]\s*(.+)$/i;

const PLUGIN_PUBLIC_CHAT =
  /^(?:\[[^\]\n]{1,32}\]\s+){1,3}(?:<([A-Za-z0-9_]{1,32})>|([A-Za-z0-9_]{1,32}))\s*[:»>]\s+(.+)$/;

/**
 * Returns `true` when `token` refers to the local bot itself (`me`, `you`, `我`, `你`, or
 * `botUsername`). Used to neutralize Mineflayer's legacy `[sender -> target]` whisper pattern
 * matching outgoing EssentialsX echoes like `[me -> Eric] hi` as speaker `"me"`.
 */
export function isSelfWhisperToken(token: string, botUsername?: string): boolean {
  const lower = token.trim().toLowerCase();
  if (!lower) return false;
  if (SELF_TOKENS.has(lower)) return true;
  return Boolean(botUsername && lower === botUsername.trim().toLowerCase());
}

/**
 * Returns `true` when `cleaned` is an outgoing whisper echo from the server (e.g. `[me -> Eric] hi`
 * or `You whisper to Eric: hi`), which must never be re-ingested as an incoming whisper.
 */
export function isOutgoingWhisperEcho(cleaned: string, botUsername?: string): boolean {
  const trimmed = cleaned.trim();
  if (!trimmed) return false;
  if (OUTGOING_WHISPER_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return true;
  }
  const bracket = BRACKET_ARROW_WHISPER.exec(trimmed);
  if (bracket) {
    const sender = bracket[1]!;
    if (isSelfWhisperToken(sender, botUsername)) return true;
  }
  const bare = ARROW_BARE_WHISPER.exec(trimmed);
  if (bare) {
    const sender = bare[1]!;
    if (isSelfWhisperToken(sender, botUsername)) return true;
  }
  return false;
}

/**
 * Parses a cleaned server `messagestr` line into an incoming private whisper `(speaker, text)`.
 * Strictly ignores outgoing whisper echoes and self-authored lines.
 */
export function parsePluginWhisper(cleaned: string, botUsername?: string): ParsedChatLine | null {
  const trimmed = cleaned.trim();
  if (!trimmed || isOutgoingWhisperEcho(trimmed, botUsername)) return null;

  const vanilla = VANILLA_WHISPER.exec(trimmed);
  if (vanilla) {
    const speaker = vanilla[1]!.trim();
    const text = vanilla[2]!.trim();
    if (speaker && text && !isSelfWhisperToken(speaker, botUsername)) return { speaker, text };
    return null;
  }

  const cjk = CJK_WHISPER.exec(trimmed);
  if (cjk) {
    const speaker = cjk[1]!.trim();
    const text = cjk[2]!.trim();
    if (speaker && text && !isSelfWhisperToken(speaker, botUsername)) return { speaker, text };
    return null;
  }

  const bracket = BRACKET_ARROW_WHISPER.exec(trimmed);
  if (bracket) {
    const speaker = bracket[1]!.trim();
    const recipient = bracket[2]!.trim();
    const text = bracket[3]!.trim();
    if (
      speaker &&
      text &&
      !isSelfWhisperToken(speaker, botUsername) &&
      isSelfWhisperToken(recipient, botUsername)
    ) {
      return { speaker, text };
    }
    return null;
  }

  const tagged = PREFIXED_TAG_WHISPER.exec(trimmed);
  if (tagged) {
    const speaker = (tagged[1] ?? tagged[2] ?? "").trim();
    const text = tagged[3]!.trim();
    if (speaker && text && !isSelfWhisperToken(speaker, botUsername)) return { speaker, text };
    return null;
  }

  const bare = ARROW_BARE_WHISPER.exec(trimmed);
  if (bare) {
    const speaker = bare[1]!.trim();
    const recipient = bare[2]!.trim();
    const text = bare[3]!.trim();
    if (
      speaker &&
      text &&
      !isSelfWhisperToken(speaker, botUsername) &&
      isSelfWhisperToken(recipient, botUsername)
    ) {
      return { speaker, text };
    }
  }

  return null;
}

/**
 * Returns `true` if `cleaned` is either an incoming or outgoing private whisper line (so system
 * message classifiers never mistake private chat for server notices).
 */
export function isAnyWhisperLine(cleaned: string, botUsername?: string): boolean {
  return isOutgoingWhisperEcho(cleaned, botUsername) || parsePluginWhisper(cleaned, botUsername) !== null;
}

/**
 * Parses common Paper/Vault/LuckPerms prefixed public chat lines like `[VIP] Eric: hello`.
 */
export function parsePluginPublicChat(cleaned: string): ParsedChatLine | null {
  const match = PLUGIN_PUBLIC_CHAT.exec(cleaned.trim());
  if (!match) return null;
  const speaker = (match[1] ?? match[2] ?? "").trim();
  const text = match[3]!.trim();
  if (!speaker || !text) return null;
  return { speaker, text };
}
