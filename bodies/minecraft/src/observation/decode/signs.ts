/**
 * `observation/decode/signs.ts` — Java 1.21.4 sign block-entity decoder and line sanitizer.
 *
 * Fixes `prismarine-block` 1.23.0's `JSON.parse` crash on 1.20+/1.21.4 `front_text.messages`
 * (which may arrive as plain strings, JSON chat strings, or nested NBT compounds) and supports
 * both modern dual-sided signs and legacy `Text1..Text4`.
 *
 * Boundary: `observation/decode` only. Imports ONLY `./text.js`.
 */

import { extractComponentPlainText } from "./text.js";

export interface DecodedSignText {
  front: string[];
  back: string[];
  isWaxed: boolean;
  hasText: boolean;
}

export const SIGN_MAX_LINES = 4;
export const SIGN_MAX_LINE_LENGTH = 45;

/**
 * Sanitizes arbitrary lines into exact Java 1.21.4 `update_sign` bounds (4 lines, <= 45 chars
 * each, no raw control chars/newlines) so Mineflayer never emits an uncaught `error`.
 */
export function sanitizeSignLines(lines: readonly string[]): [string, string, string, string] {
  const expanded: string[] = [];
  for (const raw of lines) {
    if (expanded.length >= SIGN_MAX_LINES) break;
    const parts = String(raw ?? "").split(/\r?\n/);
    for (const part of parts) {
      if (expanded.length >= SIGN_MAX_LINES) break;
      const cleaned = part
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .trim()
        .slice(0, SIGN_MAX_LINE_LENGTH);
      expanded.push(cleaned);
    }
  }
  while (expanded.length < SIGN_MAX_LINES) expanded.push("");
  return [expanded[0]!, expanded[1]!, expanded[2]!, expanded[3]!];
}

function unwrapCompound(node: unknown): Record<string, unknown> | null {
  if (!node || typeof node !== "object" || Array.isArray(node)) return null;
  const rec = node as Record<string, unknown>;
  if (rec["type"] === "compound" && rec["value"] && typeof rec["value"] === "object") {
    return rec["value"] as Record<string, unknown>;
  }
  return rec;
}

function unwrapList(node: unknown): unknown[] | null {
  if (Array.isArray(node)) return node;
  if (!node || typeof node !== "object") return null;
  const rec = node as Record<string, unknown>;
  if (rec["type"] === "list" && rec["value"] && typeof rec["value"] === "object") {
    const inner = (rec["value"] as Record<string, unknown>)["value"];
    if (Array.isArray(inner)) return inner;
  }
  if (Array.isArray(rec["value"])) return rec["value"] as unknown[];
  return null;
}

function unwrapBool(node: unknown): boolean {
  if (typeof node === "boolean") return node;
  if (typeof node === "number") return node !== 0;
  if (node && typeof node === "object" && "value" in (node as Record<string, unknown>)) {
    const val = (node as Record<string, unknown>)["value"];
    return Boolean(val);
  }
  return false;
}

function decodeMessageLine(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '""' || trimmed === '{"text":""}') return "";
    // Handle JSON-quoted plain strings like `"[ORES]"` as well as JSON chat objects.
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === "string") return extractComponentPlainText(parsed);
      } catch {
        // Fall through to plain-text decoder.
      }
    }
    return extractComponentPlainText(trimmed);
  }
  return extractComponentPlainText(raw);
}

function decodeSignSide(sideNode: unknown): string[] {
  const compound = unwrapCompound(sideNode);
  if (!compound) return [];
  const rawMessages = unwrapList(compound["messages"]) ?? unwrapList(compound["filtered_messages"]);
  if (!rawMessages) return [];
  const lines = rawMessages.slice(0, SIGN_MAX_LINES).map(decodeMessageLine);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Decodes Java 1.20+/1.21.4 (`front_text.messages` / `back_text.messages`) and legacy
 * (`Text1..Text4`) sign block entity NBT into clean plain-text lines without throwing.
 */
export function decodeSignBlockEntity(
  blockEntity: unknown,
  fallbackSignText?: string,
): DecodedSignText {
  const root = unwrapCompound(blockEntity);
  let front: string[] = [];
  let back: string[] = [];
  let isWaxed = false;

  if (root) {
    isWaxed = unwrapBool(root["is_waxed"] ?? root["isWaxed"]);
    if ("front_text" in root || "back_text" in root) {
      front = decodeSignSide(root["front_text"]);
      back = decodeSignSide(root["back_text"]);
    } else if (
      "Text1" in root ||
      "Text2" in root ||
      "Text3" in root ||
      "Text4" in root
    ) {
      front = [root["Text1"], root["Text2"], root["Text3"], root["Text4"]].map(decodeMessageLine);
      while (front.length > 0 && front[front.length - 1] === "") front.pop();
    }
  }

  if (front.length === 0 && back.length === 0 && typeof fallbackSignText === "string") {
    const fallbackLines = fallbackSignText
      .split(/\r?\n/)
      .slice(0, SIGN_MAX_LINES)
      .map((l) => extractComponentPlainText(l));
    while (fallbackLines.length > 0 && fallbackLines[fallbackLines.length - 1] === "") {
      fallbackLines.pop();
    }
    front = fallbackLines;
  }

  const hasText = front.some((l) => l.length > 0) || back.some((l) => l.length > 0);
  return { front, back, isWaxed, hasText };
}

/**
 * Safely reads sign text from a Mineflayer block instance without triggering `prismarine-block`'s
 * unsafe `JSON.parse` getter on 1.21.4 NBT components.
 */
export function readBlockSignText(block: unknown): DecodedSignText {
  if (!block || typeof block !== "object") {
    return { front: [], back: [], isWaxed: false, hasText: false };
  }
  const b = block as { entity?: unknown; blockEntity?: unknown; signText?: unknown };
  if (b.entity !== undefined && b.entity !== null) {
    return decodeSignBlockEntity(b.entity);
  }
  try {
    if (b.blockEntity !== undefined && b.blockEntity !== null) {
      return decodeSignBlockEntity(b.blockEntity);
    }
  } catch {
    // Ignore simplified getter errors.
  }
  try {
    if (typeof b.signText === "string") {
      return decodeSignBlockEntity(null, b.signText);
    }
  } catch {
    // prismarine-block 1.23.0 `signText` throws SyntaxError on non-JSON 1.21.4 messages.
  }
  return { front: [], back: [], isWaxed: false, hasText: false };
}

/** Compares actual decoded sign lines against expected lines (ignoring trailing blank lines). */
export function signLinesMatch(actual: readonly string[], expected: readonly string[]): boolean {
  const norm = (arr: readonly string[]) => {
    const out = sanitizeSignLines(arr).map((s) => s.trim());
    while (out.length > 0 && out[out.length - 1] === "") out.pop();
    return out;
  };
  const a = norm(actual);
  const b = norm(expected);
  if (a.length !== b.length) return false;
  return a.every((line, i) => line === b[i]);
}
