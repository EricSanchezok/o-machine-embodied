/**
 * `knowledge/sounds.ts` — Pure static Minecraft 1.21.4 sound-event classification.
 *
 * Boundary: static game knowledge only. Never reads live world state, bot entities, or policies.
 */

export type SoundSalienceCategory = "alert" | "social" | "ambient" | "ignore";

export interface ClassifiedSound {
  category: SoundSalienceCategory;
  label: string;
}

const ALERT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/creeper\.primed/, "creeper hiss"],
  [/tnt\.primed/, "tnt fuse"],
  [/generic\.explode|wind_charge\.burst/, "explosion"],
  [/bow\.shoot|crossbow\.shoot|skeleton\.shoot|blaze\.shoot|ghast\.shoot/, "ranged shot"],
  [/warden\.(?:roar|sonic_boom|heartbeat|angry)|ravager\.roar|wither\.spawn/, "dangerous mob sound"],
  [/enderman\.(?:scream|stare)/, "aggravated enderman"],
  [/phantom\.swoop|spider\.ambient|zombie\.ambient|skeleton\.ambient|drowned\.ambient|pillager\.ambient/, "hostile mob sound"],
  [/item\.shield\.break/, "shield broke"],
  [/shield\.block/, "shield blocked"],
  [/player\.hurt/, "player hurt"],
  [/block\..+\.break/, "block broken"],
];

const SOCIAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/chest\.open|barrel\.open|shulker_box\.open/, "container opened"],
  [/chest\.close|barrel\.close|shulker_box\.close/, "container closed"],
  [/(?:door|trapdoor|fence_gate)\.open/, "door opened"],
  [/(?:door|trapdoor|fence_gate)\.close/, "door closed"],
  [/bell\.use|note_block/, "bell or note"],
  [/item\.pickup/, "item pickup"],
  [/generic\.(?:eat|drink)/, "eating or drinking"],
  [/(?:lever|button|pressure_plate)\.click/, "switch click"],
];

const AMBIENT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/weather\.thunder/, "thunder"],
  [/water\.ambient/, "flowing water"],
  [/lava\.(?:ambient|pop)/, "lava bubbling"],
  [/bat\.ambient|ambient\.cave/, "cave sound"],
];

const IGNORE_PATTERN =
  /^(?:music\.|ui\.|ambient\.underwater\.loop|block\..+\.(?:step|hit|fall)|entity\..+\.step|item\.armor\.equip)/;

/**
 * Classifies a Minecraft sound resource name (with or without `minecraft:` namespace) into a
 * factual salience tier and concise human-readable label.
 */
export function classifySoundEvent(rawName: string | null | undefined): ClassifiedSound {
  if (!rawName) return { category: "ignore", label: "" };
  const normalized = rawName.trim().toLowerCase().replace(/^minecraft:/, "");
  if (!normalized || IGNORE_PATTERN.test(normalized)) {
    return { category: "ignore", label: "" };
  }
  for (const [pattern, label] of ALERT_PATTERNS) {
    if (pattern.test(normalized)) return { category: "alert", label };
  }
  for (const [pattern, label] of SOCIAL_PATTERNS) {
    if (pattern.test(normalized)) return { category: "social", label };
  }
  for (const [pattern, label] of AMBIENT_PATTERNS) {
    if (pattern.test(normalized)) return { category: "ambient", label };
  }
  return { category: "ignore", label: "" };
}
