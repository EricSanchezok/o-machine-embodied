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
    // Java 1.21.4 uses 22 for glow color, 23 for text, and 24 for line width.
    if (candidate.name === "text_display")
      return extractComponentPlainText(candidate.metadata[23]) || null;
  }

  return null;
}
