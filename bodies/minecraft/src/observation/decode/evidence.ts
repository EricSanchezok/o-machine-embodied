import type { SecretRedactor } from "../../shared/redaction.js";

// Structured, protocol-decoded values only. Never traverse a live bot, socket or window.
const privateField =
  /^(cookie|password|token|signature|salt|previousMessages|chatSession|properties|publicKey|privateKey|accessToken|serverIcon|iconBytes|profile|custom_data|textures|skinData|sessionUuid|secret|nonce|url)$/i;

export function publicEvidence(value: unknown, redactor?: SecretRedactor): unknown {
  if (typeof value === "string") {
    const text = redactor?.scrub(value) ?? value;
    return text.replace(
      /\/(?:login|register|changepassword|reg|password|l)\s+\S+[^\r\n]*/gi,
      "[authentication removed]",
    );
  }
  if (typeof value === "bigint") return value.toString();
  if (ArrayBuffer.isView(value)) return { bytes: value.byteLength };
  if (Array.isArray(value)) return value.map((item) => publicEvidence(item, redactor));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record.type === "custom_data" || record.type === "profile")
      return { type: record.type, omitted: "private_component" };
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
        .map(([key, field]) => [redactor?.scrub(key) ?? key, publicEvidence(field, redactor)]),
    );
  }
  return value;
}
