/**
 * Layer 0 (`protocol/text.ts`) — Minecraft rich-text, 1.21.4 NBT component, and disconnect-reason
 * plain-text decoders.
 *
 * Pure utility module with zero internal dependencies. All higher layers decode server chat,
 * item names, entity holograms, scoreboards, and kick reasons through this single source.
 */

const MINECRAFT_FORMATTING_CODE_PATTERN = /§[0-9a-fk-or]/gi;

/**
 * Strips legacy Minecraft section-sign formatting codes (`§a`, `§l`, ...) and normalizes whitespace.
 */
export function stripMinecraftFormatting(raw: string): string {
  return raw.replace(MINECRAFT_FORMATTING_CODE_PATTERN, "").replace(/\s+/g, " ").trim();
}

function collectComponentPlainText(node: unknown, parts: string[], depth: number): void {
  if (depth > 28 || node === null || node === undefined) return;

  if (typeof node === "string") {
    const cleaned = stripMinecraftFormatting(node);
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

  const record = node as Record<string, unknown>;

  // Minecraft 1.21.4 prismarine-nbt wrapper: `{ type: "string"|"compound"|"list", value: ... }`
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
      return;
    }
    const innerValue = record["value"];
    if (
      tagType === "list" &&
      innerValue &&
      typeof innerValue === "object" &&
      "value" in (innerValue as Record<string, unknown>)
    ) {
      collectComponentPlainText((innerValue as Record<string, unknown>)["value"], parts, depth + 1);
      return;
    }
    collectComponentPlainText(innerValue, parts, depth + 1);
    return;
  }

  if ("text" in record) {
    collectComponentPlainText(record["text"], parts, depth + 1);
  }
  if ("translate" in record) {
    const translateParts: string[] = [];
    collectComponentPlainText(record["translate"], translateParts, depth + 1);
    const hasExplicitText = "text" in record;
    if (!hasExplicitText && translateParts.length > 0) {
      parts.push(translateParts.join(" "));
    }
    if ("with" in record) {
      collectComponentPlainText(record["with"], parts, depth + 1);
    }
  }
  if ("extra" in record) {
    collectComponentPlainText(record["extra"], parts, depth + 1);
  }
}

/**
 * Extracts clean plain text from strings, JSON chat components, or deeply nested
 * Minecraft 1.21.4 NBT compound chat components. Returns `""` for whitespace-only
 * decorative components instead of leaking raw NBT JSON.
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
        return parts.join(" ").replace(/\s+/g, " ").trim();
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
  return parts.join(" ").replace(/\s+/g, " ").trim();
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
