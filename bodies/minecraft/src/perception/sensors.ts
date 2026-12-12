/**
 * Transitional Stage-2 remainder of `perception/sensors.ts`.
 *
 * Holds ONLY projection/salience scoring and interpretation helpers (`describePlayerGaze`,
 * `rankNearbyInteractables`, `scanDynamicHarvestables`, `probeCompassHeadings`,
 * `pickDynamicShareableItems`, `extractRecentKeywords`, `selectExploreDirections`), which move
 * to `projection/salience.ts` in Stage 3 (after which this file is deleted).
 *
 * All pure factual sensors and scans now live in `observation/read/sensors.ts` and
 * `observation/read/scans.ts`.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  canHarvestBlockDynamic,
  classifyInteractableBlock,
  isLogBlock,
} from "../knowledge/blocks.js";
import {
  COMPASS_DIRECTIONS,
  getCompassDirectionFromDelta,
  isBuiltBlockName,
  isWildTreeLog,
  type NearbyInteractable,
  type NearbyPlayerFact,
} from "../observation/read/sensors.js";
import type { ObservedEvent } from "../observation/record/event_log.js";

export interface NearbyPlayerInfo {
  username: string;
  distance_m: number;
  relative_dir: string;
  compass: string;
  pos: { x: number; y: number; z: number };
  height_diff: number;
  yaw: number;
  pitch: number;
  is_sneaking: boolean;
  looking_at: string;
  held_item: string | null;
  under_attack_by: string[];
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
  bot: Bot,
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
  for (const stepDistance of [3, 6, 9, 13]) {
    const probePos = playerPosition
      .offset(forwardX * stepDistance, 1.62 + forwardY * stepDistance, forwardZ * stepDistance)
      .floored();
    const block = bot.blockAt(probePos);
    if (!block || block.name === "air" || block.name === "cave_air") continue;
    if (isBuiltBlockName(block.name)) {
      return `facing ${compass}, looking at ${block.name} structure (${stepDistance}m)`;
    }
    if (block.name === "water") sawWater = true;
    else if (isLogBlock(block.name) || block.name.endsWith("_leaves")) sawTrees = true;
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
  bot: Bot,
  players: readonly NearbyPlayerFact[],
  botPosition: Vec3,
  timePhase: string,
): NearbyPlayerInfo[] {
  return players.map((player) => ({
    username: player.username,
    distance_m: player.distance_m,
    relative_dir: player.relative_dir,
    compass: player.compass,
    pos: player.pos,
    height_diff: player.height_diff,
    yaw: player.yaw,
    pitch: player.pitch,
    is_sneaking: player.is_sneaking,
    looking_at: describePlayerGaze(
      bot,
      player.rawPosition,
      player.rawYaw,
      player.rawPitch,
      botPosition,
      timePhase,
    ),
    held_item: player.held_item,
    under_attack_by: player.under_attack_by,
  }));
}

/**
 * Dynamically discovers harvestable nearby blocks using `minecraft-data` `harvestTools`
 * (zero hardcoded block whitelist). Prioritizes ores, wild tree logs, stone, clay, sand/dirt,
 * and any block mentioned in recent chat cues.
 */
export function scanDynamicHarvestables(
  bot: Bot,
  recentKeywords: readonly string[],
  limit = 6,
): Array<{ name: string; distance_m: number; pos: Vec3 }> {
  if (!bot.entity) return [];
  const origin = bot.entity.position;

  const positions = bot.findBlocks({
    matching: (block) => {
      if (!block?.name) return false;
      if (
        block.name === "air" ||
        block.name === "cave_air" ||
        block.name === "void_air" ||
        block.name === "water" ||
        block.name === "lava" ||
        block.name === "bedrock"
      ) {
        return false;
      }
      if (
        block.name.endsWith("_leaves") ||
        block.name === "short_grass" ||
        block.name === "tall_grass" ||
        block.name === "fern"
      ) {
        return false;
      }
      if (classifyInteractableBlock(block.name) !== null || isBuiltBlockName(block.name)) {
        return false;
      }
      return canHarvestBlockDynamic(bot, block.name);
    },
    maxDistance: 24,
    count: 140,
  });

  const closestByName = new Map<string, { name: string; distance_m: number; pos: Vec3 }>();
  for (const position of positions) {
    const block = bot.blockAt(position);
    if (!block) continue;
    if (isLogBlock(block.name) && !isWildTreeLog(bot, position)) continue;
    const distance = Math.round(position.distanceTo(origin));
    const existing = closestByName.get(block.name);
    if (!existing || distance < existing.distance_m) {
      closestByName.set(block.name, { name: block.name, distance_m: distance, pos: position.clone() });
    }
  }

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

  return [...closestByName.values()]
    .sort((a, b) => scoreHarvestable(b.name, b.distance_m) - scoreHarvestable(a.name, a.distance_m))
    .slice(0, limit);
}

export function probeCompassHeadings(
  bot: Bot,
  players: ReadonlyArray<{ username: string; compass: string }>,
): Record<string, string> {
  const headings: Record<string, string> = {};
  if (!bot.entity) return headings;
  const origin = bot.entity.position.floored();

  for (const direction of COMPASS_DIRECTIONS) {
    const tags = new Set<string>();
    let sawWater = false;
    let sawTrees = false;
    let sawStone = false;
    let sawBuilt = false;

    for (const probeDistance of [8, 15, 22]) {
      const probeX = Math.round(origin.x + direction.dx * probeDistance);
      const probeZ = Math.round(origin.z + direction.dz * probeDistance);
      for (let deltaY = -3; deltaY <= 4; deltaY++) {
        const block = bot.blockAt(new Vec3(probeX, origin.y + deltaY, probeZ));
        if (!block || block.name === "air" || block.name === "cave_air") continue;
        if (block.name === "water") sawWater = true;
        else if (isLogBlock(block.name) || block.name.endsWith("_leaves")) sawTrees = true;
        else if (
          block.name === "stone" ||
          block.name === "deepslate" ||
          block.name.endsWith("_ore")
        ) {
          sawStone = true;
        } else if (isBuiltBlockName(block.name)) sawBuilt = true;
      }
    }

    for (const player of players) {
      if (player.compass === direction.name) tags.add(`player:${player.username}`);
    }
    if (sawBuilt) tags.add("built_structure");
    if (sawTrees) tags.add("trees");
    if (sawStone) tags.add("stone_or_cave");
    if (sawWater) tags.add("water");
    if (tags.size === 0) tags.add("open_terrain");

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

export function extractRecentKeywords(
  cues: readonly ObservedEvent[],
  nowMs: number,
): string[] {
  const keywords = new Set<string>();
  for (const cue of cues) {
    if (nowMs - cue.timestampMs > 25_000) continue;
    const tokens = cue.text.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? [];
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
