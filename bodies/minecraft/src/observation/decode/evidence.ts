import type { SecretRedactor } from "../../shared/redaction.js";

// Structured, protocol-decoded values only. Never traverse a live bot, socket or window.
const privateField =
  /^(cookie|password|token|signature|salt|previousMessages|chatSession|properties|publicKey|privateKey|accessToken|serverIcon|iconBytes|profile|custom_data|textures|skinData|sessionUuid|secret|nonce|url)$/i;

/** Anchored to command boundary (start of line or whitespace before `/`) so URLs like `https://x/l foo` are never mangled. */
const AUTH_COMMAND_LINE_RE =
  /(^|[\r\n\s])\/(?:login|register|changepassword|reg|password|authme|cp|unregister|email|l)\s+\S+[^\r\n]*/gi;

const MAX_EVIDENCE_DEPTH = 16;

function sanitizeEvidence(
  value: unknown,
  redactor: SecretRedactor | undefined,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (typeof value === "string") {
    const text = redactor?.scrub(value) ?? value;
    return text.replace(AUTH_COMMAND_LINE_RE, "$1[authentication removed]");
  }
  if (typeof value === "bigint") return value.toString();
  if (ArrayBuffer.isView(value)) return { bytes: value.byteLength };
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (depth >= MAX_EVIDENCE_DEPTH) return "[max_depth]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeEvidence(item, redactor, seen, depth + 1));
    }
    const record = value as Record<string, unknown>;
    if (record.type === "custom_data" || record.type === "profile") {
      return { type: record.type, omitted: "private_component" };
    }
    return Object.fromEntries(
      Object.entries(record)
        .filter(
          ([key]) =>
            !privateField.test(key) ||
            (key === "properties" &&
              (typeof record.parser === "string" ||
                (!Array.isArray(record.properties) &&
                  typeof record.properties === "object" &&
                  ("pos" in record || "window_id" in record)))),
        )
        .map(([key, field]) => [
          redactor?.scrub(key) ?? key,
          sanitizeEvidence(field, redactor, seen, depth + 1),
        ]),
    );
  } finally {
    seen.delete(value);
  }
}

export function publicEvidence(value: unknown, redactor?: SecretRedactor): unknown {
  return sanitizeEvidence(value, redactor, new WeakSet(), 0);
}
