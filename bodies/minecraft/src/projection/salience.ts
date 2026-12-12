/**
 * Projection (`projection/salience.ts`) — Interpretive narration, relevance scoring, and
 * salience ranking over pure factual observations (`observation/read/*`).
 *
 * Responsibility: Turn raw world facts into human/LLM/Cerebellum-salient views: player gaze
 * descriptions, interactable priority ranking, harvestable resource scoring, craftable/smeltable
 * prioritization, shareable item scoring, compass terrain summaries, explore heading selection,
 * and scenic mood/vantage labels.
 * Non-responsibility: Does NOT mutate `ObservationStore`, perform Minecraft actions, enforce
 * Cerebellum tabu lists, or emit `om-body` protocol frames.
 */

import type { Vec3 } from "vec3";
import { isLogBlock } from "../knowledge/blocks.js";
import { getSmeltOutput, RAW_MEAT_TO_COOKED } from "../knowledge/items.js";
import type { RecipeSearchEntry } from "../knowledge/recipes.js";
import {
  COMPASS_DIRECTIONS,
  getCompassDirectionFromDelta,
  isBuiltBlockName,
  type NearbyInteractable,
  type NearbyPlayerFact,
} from "../observation/read/sensors.js";
import type { ObservedEvent } from "../observation/record/event_log.js";

export interface NearbyPlayerInfo {
  ref: string | null;
  username: string;
  distance_m: number;
  relative_dir: string;
  compass: string;
  pos: { x: number; y: number; z: number };
  height_diff: number;
  yaw: number;
  pitch: number;
  velocity?: NearbyPlayerFact["velocity"];
  is_sprinting?: boolean;
  is_sneaking: boolean;
  looking_at: string;
  held_item: string | null;
  nearby_threats: string[];
}

export function deriveSkyMood(
  weather: "unknown" | "clear" | "rain" | "thunder",
  timePhase: "unknown" | "dawn" | "day" | "dusk" | "night",
): string {
  if (weather === "thunder") return "stormy_thunder";
  if (weather === "rain") return "rainy_overcast";
  if (weather === "unknown" || timePhase === "unknown") return "unknown";
  if (timePhase === "dusk") return "golden_sunset";
  if (timePhase === "dawn") return "soft_dawn";
  if (timePhase === "night") return "starry_night";
  return "clear_day";
}

export function deriveVantage(
  depthBand: "deep_slate" | "shallow_cave" | "surface",
  roundedY: number,
  waterNearby: boolean,
  biome: string,
): string {
  if (depthBand !== "surface") return "underground";
  if (roundedY >= 82) return "hilltop_vista";
  if (waterNearby) return "waterside";
  if (biome.includes("forest") || biome.includes("taiga") || biome.includes("jungle")) {
    return "forest";
  }
  return "open_terrain";
}

export function rankNearbyInteractables(
  interactables: readonly NearbyInteractable[],
): NearbyInteractable[] {
  const categoryPriority: Record<string, number> = {
    container: 100,
    bed: 95,
    door: 80,
    switch: 75,
    vehicle: 70,
    npc: 68,
    animal: 62,
    furnace: 55,
    station: 50,
    generic: 45,
  };
  const rankInteractable = (entry: NearbyInteractable): number => {
    if (entry.category === "door" && entry.target.endsWith("_trapdoor")) return 40;
    return categoryPriority[entry.category] ?? 0;
  };

  return [...interactables].sort(
    (a, b) => rankInteractable(b) - rankInteractable(a) || a.distance_m - b.distance_m,
  );
}

export function describePlayerGaze(
  samples: NearbyPlayerFact["gazeSamples"],
  playerPosition: Vec3,
  playerYaw: number,
  playerPitch: number,
  botPosition: Vec3,
  timePhase: string,
): string {
  const forwardX = -Math.sin(playerYaw) * Math.cos(playerPitch);
  const forwardY = Math.sin(playerPitch);
  const forwardZ = -Math.cos(playerYaw) * Math.cos(playerPitch);
  const compass = getCompassDirectionFromDelta(forwardX, forwardZ);

  const vectorToBot = botPosition.offset(0, 1.4, 0).minus(playerPosition.offset(0, 1.62, 0));
  const distanceToBot = vectorToBot.norm();
  if (distanceToBot > 0.3 && distanceToBot <= 12) {
    const alignmentDot =
      (vectorToBot.x * forwardX + vectorToBot.y * forwardY + vectorToBot.z * forwardZ) /
      distanceToBot;
    if (alignmentDot >= 0.88) {
      return `looking at you (${distanceToBot.toFixed(1)}m)`;
    }
  }

  let sawWater = false;
  let sawTrees = false;
  for (const { distance: stepDistance, name } of samples) {
    if (!name) continue;
    if (isBuiltBlockName(name))
      return `facing ${compass}, looking at ${name} structure (${stepDistance}m)`;
    if (name === "water") sawWater = true;
    else if (isLogBlock(name) || name.endsWith("_leaves")) sawTrees = true;
  }

  if (playerPitch > 0.35) {
    const skyLabel =
      timePhase === "dusk" ? "sunset sky" : timePhase === "night" ? "night sky" : "sky";
    return `looking up at ${skyLabel} (${compass})`;
  }
  const features: string[] = [];
  if (sawWater) features.push("water");
  if (sawTrees) features.push("trees");
  if (timePhase === "dusk" || timePhase === "dawn") features.push(`${timePhase} horizon`);
  return features.length > 0
    ? `facing ${compass} toward ${features.join(" & ")}`
    : `facing ${compass}`;
}

export function enrichPlayersWithGaze(
  players: readonly NearbyPlayerFact[],
  botPosition: Vec3,
  timePhase: string,
): NearbyPlayerInfo[] {
  return players.map((player) => ({
    ref: player.ref,
    username: player.username,
    distance_m: player.distance_m,
    relative_dir: player.relative_dir,
    compass: player.compass,
    pos: player.pos,
    height_diff: player.height_diff,
    yaw: player.yaw,
    pitch: player.pitch,
    velocity: player.velocity,
    is_sprinting: player.is_sprinting,
    is_sneaking: player.is_sneaking,
    looking_at: describePlayerGaze(
      player.gazeSamples,
      player.rawPosition,
      player.rawYaw,
      player.rawPitch,
      botPosition,
      timePhase,
    ),
    held_item: player.held_item,
    nearby_threats: player.nearby_threats,
  }));
}

export function rankHarvestables<T extends { name: string; distance_m: number; pos: Vec3 }>(
  candidates: readonly T[],
  recentKeywords: readonly string[],
  limit = 6,
) {
  const scoreHarvestable = (blockName: string, distance: number): number => {
    let score = 20 - Math.min(18, distance * 0.6);
    for (const keyword of recentKeywords) {
      if (keyword.length >= 3 && blockName.includes(keyword)) score += 90;
    }
    if (
      blockName.includes("diamond_ore") ||
      blockName.includes("emerald_ore") ||
      blockName.includes("ancient_debris")
    ) {
      score += 85;
    } else if (blockName.includes("iron_ore") || blockName.includes("gold_ore")) {
      score += 70;
    } else if (
      blockName.includes("coal_ore") ||
      blockName.includes("copper_ore") ||
      blockName.includes("redstone_ore") ||
      blockName.includes("lapis_ore")
    ) {
      score += 55;
    } else if (isLogBlock(blockName)) {
      score += 65;
    } else if (blockName === "stone" || blockName === "deepslate" || blockName === "cobblestone") {
      score += 45;
    } else if (
      blockName === "clay" ||
      blockName === "sand" ||
      blockName === "gravel" ||
      blockName === "sugar_cane" ||
      blockName === "pumpkin" ||
      blockName === "melon"
    ) {
      score += 30;
    } else if (blockName === "grass_block" || blockName === "dirt") {
      score += 5;
    }
    return score;
  };

  return [...candidates]
    .sort((a, b) => scoreHarvestable(b.name, b.distance_m) - scoreHarvestable(a.name, a.distance_m))
    .slice(0, limit);
}

export function rankCraftables(
  results: readonly RecipeSearchEntry[],
  hasNearbyCraftingTable: boolean,
  recentKeywords: readonly string[],
  limit = 4,
) {
  const scoreCraftable = (entry: RecipeSearchEntry): number => {
    const itemName = entry.item;
    let score = 10;
    for (const keyword of recentKeywords) {
      if (keyword.length >= 3 && itemName.includes(keyword)) score += 80;
    }
    if (itemName === "crafting_table") {
      return entry.have_count === 0 && !hasNearbyCraftingTable ? 100 : -100;
    }
    if (itemName === "furnace") return entry.have_count === 0 ? 88 : -50;
    if (itemName === "shield") return entry.have_count === 0 ? 85 : -50;
    if (itemName.endsWith("_pickaxe") || itemName.endsWith("_sword") || itemName.endsWith("_axe")) {
      score += entry.have_count === 0 ? 75 : 5;
    } else if (itemName === "torch" || itemName === "lantern") {
      score += entry.have_count < 8 ? 72 : 10;
    } else if (itemName === "stick") {
      score += entry.have_count < 8 ? 68 : -30;
    } else if (itemName.endsWith("_planks")) {
      score += entry.have_count < 16 ? 65 : -40;
    } else if (
      itemName.endsWith("_bed") ||
      itemName === "chest" ||
      itemName === "bread" ||
      itemName === "bow" ||
      itemName === "arrow"
    ) {
      score += entry.have_count === 0 ? 60 : 12;
    } else if (
      itemName.endsWith("_helmet") ||
      itemName.endsWith("_chestplate") ||
      itemName.endsWith("_leggings") ||
      itemName.endsWith("_boots")
    ) {
      score += entry.have_count === 0 ? 62 : 0;
    } else if (
      itemName.endsWith("_door") ||
      itemName.endsWith("_boat") ||
      itemName === "bucket" ||
      itemName === "ladder"
    ) {
      score += entry.have_count === 0 ? 35 : 8;
    }
    return score;
  };

  return results
    .map((entry) => ({ entry, score: scoreCraftable(entry) }))
    .filter((scored) => scored.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.item.localeCompare(b.entry.item))
    .slice(0, limit)
    .map((scored) => ({
      item: scored.entry.item,
      needsTable: scored.entry.needs_table,
      haveCount: scored.entry.have_count,
    }));
}

export function rankSmeltables(
  countsByName: Record<string, number>,
  hasFurnaceAndFuel: boolean,
  limit = 3,
) {
  if (!hasFurnaceAndFuel) return [];
  const candidates: Array<{ input: string; output: string; haveInput: number; priority: number }> =
    [];
  for (const [inputName, haveInput] of Object.entries(countsByName)) {
    const outputName = getSmeltOutput(inputName);
    if (!outputName) continue;
    let priority = 20;
    if (inputName.startsWith("raw_") || inputName.endsWith("_ore")) priority = 80;
    else if (RAW_MEAT_TO_COOKED[inputName]) priority = 75;
    else if (inputName.endsWith("_log")) priority = 40;
    candidates.push({ input: inputName, output: outputName, haveInput, priority });
  }
  candidates.sort((a, b) => b.priority - a.priority || b.haveInput - a.haveInput);
  return candidates
    .slice(0, limit)
    .map(({ input, output, haveInput }) => ({ input, output, haveInput }));
}

export function describeCompassHeadings(
  samples: Record<string, (string | null)[]>,
  players: ReadonlyArray<{ username: string; compass: string }>,
): Record<string, string> {
  const headings: Record<string, string> = {};

  for (const direction of COMPASS_DIRECTIONS) {
    const tags = new Set<string>();
    let sawWater = false;
    let sawTrees = false;
    let sawStone = false;
    let sawBuilt = false;

    const blocks = samples[direction.name] ?? [];
    for (const name of blocks) {
      if (!name || name === "air" || name === "cave_air") continue;
      if (name === "water") sawWater = true;
      else if (isLogBlock(name) || name.endsWith("_leaves")) sawTrees = true;
      else if (name === "stone" || name === "deepslate" || name.endsWith("_ore")) sawStone = true;
      else if (isBuiltBlockName(name)) sawBuilt = true;
    }

    for (const player of players) {
      if (player.compass === direction.name) tags.add(`player:${player.username}`);
    }
    if (sawBuilt) tags.add("built_structure");
    if (sawTrees) tags.add("trees");
    if (sawStone) tags.add("stone_or_cave");
    if (sawWater) tags.add("water");
    if (tags.size === 0)
      tags.add(blocks.length && !blocks.includes(null) ? "open_terrain" : "unknown");

    headings[direction.name] = [...tags].join(", ");
  }
  return headings;
}

/**
 * Dynamically picks salient shareable items from ALL items in inventory (zero whitelist).
 */
export function pickDynamicShareableItems(
  inventoryCounts: Record<string, number>,
  recentKeywords: readonly string[],
  limit = 4,
): Array<{ name: string; count: number }> {
  const entries = Object.entries(inventoryCounts).filter(([, count]) => count > 0);
  const scoreItem = (itemName: string, count: number): number => {
    let score = Math.min(30, count);
    for (const keyword of recentKeywords) {
      if (keyword.length >= 3 && itemName.includes(keyword)) score += 120;
    }
    if (itemName.endsWith("_ingot") || itemName === "diamond" || itemName === "emerald") {
      score += 50;
    }
    if (
      itemName.startsWith("cooked_") ||
      itemName === "bread" ||
      itemName === "golden_carrot" ||
      itemName === "apple"
    ) {
      score += 45;
    }
    if (
      isLogBlock(itemName) ||
      itemName.endsWith("_planks") ||
      itemName === "cobblestone" ||
      itemName === "torch" ||
      itemName === "coal"
    ) {
      score += 38;
    }
    if (
      itemName.endsWith("_pickaxe") ||
      itemName.endsWith("_sword") ||
      itemName.endsWith("_axe") ||
      itemName === "shield"
    ) {
      score += 32;
    }
    return score;
  };
  return entries
    .sort((a, b) => scoreItem(b[0], b[1]) - scoreItem(a[0], a[1]))
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));
}

export function extractRecentKeywords(events: readonly ObservedEvent[], nowMs: number): string[] {
  const keywords = new Set<string>();
  for (const event of events) {
    if (nowMs - event.timestampMs > 25_000) continue;
    const tokens = event.text.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? [];
    for (const token of tokens) keywords.add(token);
  }
  return [...keywords];
}

/**
 * Picks up to `limit` spatially spread, feature-rich compass directions.
 */
export function selectExploreDirections(
  headings: Record<string, string>,
  limit = 4,
): Array<[string, string]> {
  const directionOrder = COMPASS_DIRECTIONS.map((entry) => entry.name);
  const scoreHeading = (description: string): number => {
    let score = 5;
    if (description.includes("player:")) score += 50;
    if (description.includes("built_structure")) score += 30;
    if (description.includes("trees")) score += 20;
    if (description.includes("stone_or_cave")) score += 15;
    return score;
  };

  const candidates = Object.entries(headings)
    .filter(([, description]) => !description.includes("water"))
    .map(([direction, description]) => ({
      direction,
      description,
      orderIndex: Math.max(0, directionOrder.indexOf(direction)),
      score: scoreHeading(description),
    }))
    .sort((a, b) => b.score - a.score || a.orderIndex - b.orderIndex);

  const selected: typeof candidates = [];
  const compassGap = (indexA: number, indexB: number) => {
    const diff = Math.abs(indexA - indexB);
    return Math.min(diff, 8 - diff);
  };

  for (const candidate of candidates) {
    if (selected.length >= limit) break;
    if (selected.every((existing) => compassGap(existing.orderIndex, candidate.orderIndex) >= 2)) {
      selected.push(candidate);
    }
  }
  for (const candidate of candidates) {
    if (selected.length >= limit) break;
    if (!selected.some((existing) => existing.direction === candidate.direction)) {
      selected.push(candidate);
    }
  }

  return selected.map((entry) => [entry.direction, entry.description]);
}
