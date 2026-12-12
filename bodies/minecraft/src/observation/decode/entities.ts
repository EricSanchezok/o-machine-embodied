/**
 * `observation/decode/entities.ts` — Entity display name and hologram text decoder
 * (LevelledMobs custom names, NPC labels, Waystone/Brewery/Grave `armor_stand` & `text_display`).
 *
 * Boundary: `observation/decode` only. Imports ONLY `./text.js`.
 */

import { extractComponentPlainText } from "./text.js";

/**
 * Extracts a clean display name / hologram text from any Minecraft entity.
 */
export function extractEntityDisplayName(entity: unknown): string | null {
  if (!entity || typeof entity !== "object") return null;
  const candidate = entity as {
    name?: string;
    customName?: unknown;
    metadata?: unknown[];
  };

  if (candidate.customName) {
    const cleaned = extractComponentPlainText(candidate.customName);
    if (cleaned) return cleaned;
  }

  if (Array.isArray(candidate.metadata)) {
    // Index 2 is standard Entity custom_name (Optional<Component>) in 1.21.4.
    const customNameMeta = candidate.metadata[2];
    if (customNameMeta) {
      const cleaned = extractComponentPlainText(customNameMeta);
      if (cleaned) return cleaned;
    }
    // `text_display` entities store their chat component around metadata index 23.
    if (candidate.name === "text_display") {
      for (const metaIndex of [23, 22, 24]) {
        const displayMeta = candidate.metadata[metaIndex];
        if (displayMeta) {
          const cleaned = extractComponentPlainText(displayMeta);
          if (cleaned) return cleaned;
        }
      }
    }
  }

  return null;
}
