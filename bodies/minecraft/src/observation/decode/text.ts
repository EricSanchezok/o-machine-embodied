/**
 * `observation/decode/text.ts` — Pure Minecraft rich-text, 1.21.4 NBT chat component,
 * MiniMessage/Paper hex-color, and disconnect-reason plain-text decoders.
 *
 * Boundary: `observation/decode` only. Zero imports outside `observation/decode`.
 */

/** Matches both legacy `§0-§r` codes and Paper/Bungee 24-bit hex `§x§r§r§g§g§b§b` codes. */
const MINECRAFT_FORMATTING_CODE_PATTERN = /§x(?:§[0-9a-f]){6}|§[0-9a-fklmnor]/gi;

/** Strips legacy & Paper hex formatting codes without trimming internal fragment spacing. */
function stripFormattingRaw(raw: string): string {
  return raw.replace(MINECRAFT_FORMATTING_CODE_PATTERN, "");
}

/**
 * Strips legacy & hex Minecraft formatting codes and normalizes outer/repeated whitespace.
 */
export function stripMinecraftFormatting(raw: string): string {
  return stripFormattingRaw(raw).replace(/\s+/g, " ").trim();
}

function renderSubComponent(node: unknown, depth: number): string {
  const parts: string[] = [];
  collectComponentPlainText(node, parts, depth);
  return parts.join("");
}

function unwrapNbt(node: unknown): unknown {
  if (!node || typeof node !== "object" || Array.isArray(node)) return node;
  const record = node as Record<string, unknown>;
  if ("type" in record && "value" in record) {
    const tagType = record["type"];
    if (
      tagType === "byte" ||
      tagType === "short" ||
      tagType === "int" ||
      tagType === "long" ||
      tagType === "float" ||
      tagType === "double"
    ) {
      return undefined;
    }
    const inner = record["value"];
    if (
      tagType === "list" &&
      inner &&
      typeof inner === "object" &&
      "value" in (inner as Record<string, unknown>)
    ) {
      return (inner as Record<string, unknown>)["value"];
    }
    return inner;
  }
  return node;
}

function formatTranslation(template: string, args: string[]): string {
  let positionalIdx = 0;
  let replaced = false;
  const formatted = template.replace(/%(?:(\d+)\$)?([sd%])/g, (match, indexStr, spec) => {
    if (spec === "%") return "%";
    replaced = true;
    const idx = indexStr ? Number(indexStr) - 1 : positionalIdx++;
    return idx >= 0 && idx < args.length ? args[idx]! : match;
  });
  if (replaced || args.length === 0) return formatted;
  return `${formatted} ${args.join(" ")}`;
}

function collectComponentPlainText(node: unknown, parts: string[], depth: number): void {
  if (depth > 28 || node === null || node === undefined) return;

  if (typeof node === "string") {
    const cleaned = stripFormattingRaw(node);
    if (cleaned) parts.push(cleaned);
    return;
  }
  if (typeof node === "number" || typeof node === "boolean") {
    parts.push(String(node));
    return;
  }
  if (Array.isArray(node)) {
    for (const element of node) {
      collectComponentPlainText(element, parts, depth + 1);
    }
    return;
  }
  if (typeof node !== "object") return;

  const unwrapped = unwrapNbt(node);
  if (unwrapped !== node) {
    collectComponentPlainText(unwrapped, parts, depth + 1);
    return;
  }

  const record = node as Record<string, unknown>;

  if ("text" in record) {
    collectComponentPlainText(record["text"], parts, depth + 1);
  }
  if ("translate" in record) {
    const translateKey = renderSubComponent(record["translate"], depth + 1);
    const fallbackText =
      "fallback" in record ? renderSubComponent(record["fallback"], depth + 1) : "";
    const withRaw = unwrapNbt(record["with"]);
    const argItems = Array.isArray(withRaw) ? withRaw : withRaw !== undefined ? [withRaw] : [];
    const argStrings = argItems
      .map((arg) => renderSubComponent(arg, depth + 1))
      .filter((s) => s.length > 0);
    const baseTemplate = fallbackText || translateKey;
    if (!("text" in record) && baseTemplate) {
      parts.push(formatTranslation(baseTemplate, argStrings));
    } else if (argStrings.length > 0) {
      parts.push(argStrings.join(" "));
    }
  }
  if ("keybind" in record && !("text" in record)) {
    const key = renderSubComponent(record["keybind"], depth + 1);
    if (key) parts.push(key);
  }
  if ("selector" in record && !("text" in record)) {
    const sel = renderSubComponent(record["selector"], depth + 1);
    if (sel) parts.push(sel);
  }
  if ("score" in record && !("text" in record)) {
    const scoreObj = unwrapNbt(record["score"]);
    if (scoreObj && typeof scoreObj === "object") {
      const val = renderSubComponent((scoreObj as Record<string, unknown>)["value"], depth + 1);
      if (val) parts.push(val);
    }
  }
  if ("extra" in record) {
    collectComponentPlainText(record["extra"], parts, depth + 1);
  }
}

/**
 * Extracts clean plain text from strings, JSON chat components, prismarine-chat objects, or
 * deeply nested Minecraft 1.21.4 NBT compound chat components while preserving original sibling
 * concatenation (preventing MiniMessage gradient text and `<Player>` tags from splitting apart).
 */
export function extractComponentPlainText(raw: unknown): string {
  if (raw === null || raw === undefined) return "";

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const parts: string[] = [];
        collectComponentPlainText(parsed, parts, 0);
        return parts.join("").replace(/\s+/g, " ").trim();
      } catch {
        return stripMinecraftFormatting(trimmed);
      }
    }
    return stripMinecraftFormatting(trimmed);
  }

  if (typeof raw === "object") {
    const objectValue = raw as Record<string, unknown>;
    if (
      typeof objectValue["toString"] === "function" &&
      objectValue["toString"] !== Object.prototype.toString
    ) {
      const rendered = stripMinecraftFormatting(String(objectValue));
      if (rendered && rendered !== "[object Object]" && !rendered.startsWith('{"type":"compound"')) {
        return rendered;
      }
    }
  }

  const parts: string[] = [];
  collectComponentPlainText(raw, parts, 0);
  return parts.join("").replace(/\s+/g, " ").trim();
}

/**
 * Extracts a human-readable disconnect/kick message from strings, JSON chat components,
 * or Minecraft 1.21.4 NBT compound packets (preventing `[object Object]`).
 */
export function extractDisconnectReason(reason: unknown): string {
  if (reason === null || reason === undefined) {
    return "disconnected by server";
  }
  const plainText = extractComponentPlainText(reason);
  if (plainText) return plainText;
  if (typeof reason === "string") {
    return stripMinecraftFormatting(reason) || "disconnected by server";
  }
  try {
    return stripMinecraftFormatting(JSON.stringify(reason)).slice(0, 240);
  } catch {
    return "disconnected by server";
  }
}
