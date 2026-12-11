/**
 * Rich 8-dimension world perception and dynamic legal option builder for `@omachine/body-minecraft`.
 *
 * Projects Mineflayer's live world state into structured semantic JSON (players, threats,
 * nearby built structures, natural resources, 8-compass headings, craftables, blueprints,
 * landmarks, recent action outcomes) and constructs a clean, physically valid `DiscreteOption[]`
 * list each tick so TypeSafe Jev can execute natural-language directives directly.
 */

import type {
  ActiveExecution,
  BodyPerceptionFrame,
  DiscreteOption,
  SensoryCue,
} from "@omachine/body-sdk";
import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";

import type { SecretRedactor } from "./auth.js";
import type { BlueprintManager, BlueprintProgress } from "./blueprint.js";
import {
  type CraftCandidate,
  REPLACEABLE_BLOCKS,
  scanCraftableItems,
  scanSmeltableItems,
  type SmeltCandidate,
} from "./crafting.js";
import type { WorldMemory } from "./memory.js";

export const LOG_BLOCK_NAMES = new Set([
  "oak_log",
  "birch_log",
  "spruce_log",
  "jungle_log",
  "acacia_log",
  "dark_oak_log",
  "mangrove_log",
  "cherry_log",
]);

export const STONE_AND_ORE_NAMES = new Set([
  "stone",
  "cobblestone",
  "andesite",
  "diorite",
  "granite",
  "deepslate",
  "coal_ore",
  "deepslate_coal_ore",
  "copper_ore",
  "deepslate_copper_ore",
  "iron_ore",
  "deepslate_iron_ore",
  "gold_ore",
  "deepslate_gold_ore",
  "diamond_ore",
  "deepslate_diamond_ore",
]);

export const HOSTILE_MOB_NAMES = new Set([
  "zombie",
  "husk",
  "drowned",
  "skeleton",
  "stray",
  "creeper",
  "spider",
  "cave_spider",
  "enderman",
  "witch",
  "pillager",
  "vindicator",
  "phantom",
  "slime",
  "zombie_villager",
]);

export const RANGED_HOSTILE_NAMES = new Set(["skeleton", "stray", "pillager", "witch"]);

export const PASSIVE_FOOD_ANIMALS = new Set(["cow", "pig", "sheep", "chicken", "rabbit"]);

export const EDIBLE_FOOD_NAMES = new Set([
  "golden_carrot",
  "cooked_beef",
  "cooked_porkchop",
  "cooked_mutton",
  "cooked_salmon",
  "cooked_chicken",
  "cooked_cod",
  "bread",
  "baked_potato",
  "apple",
  "carrot",
  "melon_slice",
  "sweet_berries",
  "beef",
  "porkchop",
  "mutton",
  "chicken",
  "rotten_flesh",
]);

const ARMOR_TIER_RANK: Record<string, number> = {
  leather: 1,
  golden: 2,
  chainmail: 3,
  iron: 4,
  diamond: 5,
  netherite: 6,
};

const COMPASS_DIRS: Array<{ name: string; dx: number; dz: number }> = [
  { name: "N", dx: 0, dz: -1 },
  { name: "NE", dx: 0.707, dz: -0.707 },
  { name: "E", dx: 1, dz: 0 },
  { name: "SE", dx: 0.707, dz: 0.707 },
  { name: "S", dx: 0, dz: 1 },
  { name: "SW", dx: -0.707, dz: 0.707 },
  { name: "W", dx: -1, dz: 0 },
  { name: "NW", dx: -0.707, dz: -0.707 },
];

export const MATURE_CROP_MAX_AGE: Record<string, number> = {
  wheat: 7,
  carrots: 7,
  potatoes: 7,
  beetroots: 3,
};

export const FLOWER_BLOCK_NAMES = new Set([
  "dandelion",
  "poppy",
  "blue_orchid",
  "allium",
  "azure_bluet",
  "red_tulip",
  "orange_tulip",
  "white_tulip",
  "pink_tulip",
  "oxeye_daisy",
  "cornflower",
  "lily_of_the_valley",
  "sunflower",
  "lilac",
  "rose_bush",
  "peony",
  "pink_petals",
]);

export interface ChatCueRecord {
  text: string;
  timestampMs: number;
}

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

export interface HostileInfo {
  name: string;
  id: number;
  distance: number;
  pos: Vec3;
  relative_dir: string;
  is_ranged: boolean;
  near_player: string | null;
}

export interface PerceptionContext {
  sequence: number;
  bot: Bot | null;
  serverLabel: string | null;
  memory: WorldMemory;
  blueprints: BlueprintManager;
  activeExecution: ActiveExecution | null;
  recentCues: readonly ChatCueRecord[];
  /** Timestamp of the most recent `give:<player>:<item>` toss (used to avoid immediately re-picking up gifted items). */
  lastGiftTossAtMs?: number;
  redactor: SecretRedactor;
}

export function summarizeInventory(bot: Bot): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of bot.inventory.items()) {
    counts[item.name] = (counts[item.name] ?? 0) + item.count;
  }
  return counts;
}

export function pickaxeTier(inv: Record<string, number>): number {
  if (inv["netherite_pickaxe"]) return 5;
  if (inv["diamond_pickaxe"]) return 4;
  if (inv["iron_pickaxe"]) return 3;
  if (inv["stone_pickaxe"]) return 2;
  if (inv["wooden_pickaxe"] || inv["golden_pickaxe"]) return 1;
  return 0;
}

export function canHarvestBlock(blockName: string, inv: Record<string, number>): boolean {
  if (LOG_BLOCK_NAMES.has(blockName)) return true;
  const tier = pickaxeTier(inv);
  if (blockName === "diamond_ore" || blockName === "deepslate_diamond_ore" || blockName === "gold_ore" || blockName === "deepslate_gold_ore") {
    return tier >= 3;
  }
  if (blockName === "iron_ore" || blockName === "deepslate_iron_ore") {
    return tier >= 2;
  }
  if (STONE_AND_ORE_NAMES.has(blockName)) {
    return tier >= 1;
  }
  return true;
}

export function findBestWeaponName(bot: Bot): string | null {
  const tiers = ["netherite", "diamond", "iron", "stone", "golden", "wooden"];
  const items = bot.inventory.items();
  for (const t of tiers) {
    const sword = items.find((i) => i.name === `${t}_sword`);
    if (sword) return sword.name;
  }
  for (const t of tiers) {
    const axe = items.find((i) => i.name === `${t}_axe`);
    if (axe) return axe.name;
  }
  return null;
}

export function findBestPickaxeInfo(bot: Bot): { name: string; durabilityPct: number | null } | null {
  const tiers = ["netherite", "diamond", "iron", "stone", "golden", "wooden"];
  const items = bot.inventory.items();
  for (const t of tiers) {
    const pick = items.find((i) => i.name === `${t}_pickaxe`);
    if (pick) {
      const maxD = (pick as unknown as { maxDurability?: number }).maxDurability;
      const used = (pick as unknown as { durabilityUsed?: number }).durabilityUsed;
      const pct =
        typeof maxD === "number" && maxD > 0 && typeof used === "number"
          ? Math.max(0, Math.round(((maxD - used) / maxD) * 100))
          : null;
      return { name: pick.name, durabilityPct: pct };
    }
  }
  return null;
}

export function hasUnequippedBetterGear(bot: Bot): boolean {
  const slots = bot.inventory.slots;
  const offhand = slots[45];
  if ((!offhand || offhand.name !== "shield") && bot.inventory.items().some((i) => i.name === "shield")) {
    return true;
  }
  const armorChecks: Array<{ slotIdx: number; suffix: string }> = [
    { slotIdx: 5, suffix: "_helmet" },
    { slotIdx: 6, suffix: "_chestplate" },
    { slotIdx: 7, suffix: "_leggings" },
    { slotIdx: 8, suffix: "_boots" },
  ];
  for (const { slotIdx, suffix } of armorChecks) {
    const equipped = slots[slotIdx];
    const eqRank = equipped ? armorRank(equipped.name) : 0;
    for (const item of bot.inventory.items()) {
      if (item.name.endsWith(suffix) && armorRank(item.name) > eqRank) {
        return true;
      }
    }
  }
  return false;
}

export function armorRank(itemName: string): number {
  const prefix = itemName.split("_")[0] ?? "";
  return ARMOR_TIER_RANK[prefix] ?? 0;
}

export function findEdibleFood(bot: Bot): string | null {
  for (const name of EDIBLE_FOOD_NAMES) {
    if (bot.inventory.items().some((i) => i.name === name)) {
      return name;
    }
  }
  return null;
}

export function compassFromDelta(dx: number, dz: number): string {
  // Minecraft: -Z is North, +X is East, +Z is South, -X is West.
  const angle = Math.atan2(dx, -dz); // 0 = North, +pi/2 = East
  const deg = ((angle * 180) / Math.PI + 360) % 360;
  const idx = Math.round(deg / 45) % 8;
  return COMPASS_DIRS[idx]!.name;
}

export function relativeDirection(bot: Bot, target: Vec3): string {
  const pos = bot.entity.position;
  const dx = target.x - pos.x;
  const dz = target.z - pos.z;
  const yaw = bot.entity.yaw;
  // Mineflayer yaw: 0 = South (+Z) or North (-Z); forward vector is (-sin(yaw), -cos(yaw)).
  const fx = -Math.sin(yaw);
  const fz = -Math.cos(yaw);
  const rx = Math.cos(yaw);
  const rz = -Math.sin(yaw);
  const forward = dx * fx + dz * fz;
  const right = dx * rx + dz * rz;
  const deg = (Math.atan2(right, forward) * 180) / Math.PI;
  if (Math.abs(deg) <= 35) return "ahead";
  if (Math.abs(deg) >= 145) return "behind";
  if (deg > 35 && deg < 115) return "right";
  if (deg >= 115) return "behind-right";
  if (deg < -35 && deg > -115) return "left";
  return "behind-left";
}

export function findNearestHostiles(bot: Bot, maxDistance = 24): HostileInfo[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const playerPositions: Array<{ username: string; pos: Vec3 }> = [];
  for (const [uname, player] of Object.entries(bot.players)) {
    if (uname === bot.username || !player.entity) continue;
    playerPositions.push({ username: uname, pos: player.entity.position });
  }

  const hostiles: HostileInfo[] = [];
  for (const ent of Object.values(bot.entities)) {
    if (!ent || ent === bot.entity || !ent.name) continue;
    if (!HOSTILE_MOB_NAMES.has(ent.name)) continue;
    const dist = ent.position.distanceTo(origin);
    if (dist <= maxDistance) {
      let nearPlayer: string | null = null;
      for (const p of playerPositions) {
        if (ent.position.distanceTo(p.pos) <= 7.5) {
          nearPlayer = p.username;
          break;
        }
      }
      hostiles.push({
        name: ent.name,
        id: ent.id,
        distance: dist,
        pos: ent.position.clone(),
        relative_dir: relativeDirection(bot, ent.position),
        is_ranged: RANGED_HOSTILE_NAMES.has(ent.name),
        near_player: nearPlayer,
      });
    }
  }
  hostiles.sort((a, b) => a.distance - b.distance);
  return hostiles;
}

export function detectBiomeName(bot: Bot, pos: Vec3): string {
  try {
    const world = bot.world as unknown as { getBiome?: (p: Vec3) => number } | undefined;
    const biomeId = world?.getBiome?.(pos.floored());
    if (typeof biomeId === "number") {
      const mcData = minecraftData(bot.version);
      const entry = (mcData.biomes as Record<number, { name?: string }> | undefined)?.[biomeId];
      if (entry?.name) return entry.name;
    }
  } catch {
    // ignore in minimal mock bots
  }
  return "overworld";
}

export function describePlayerGaze(
  bot: Bot,
  playerPos: Vec3,
  playerYaw: number,
  playerPitch: number,
  botPos: Vec3,
  timePhase: string,
): string {
  const fx = -Math.sin(playerYaw) * Math.cos(playerPitch);
  const fy = Math.sin(playerPitch);
  const fz = -Math.cos(playerYaw) * Math.cos(playerPitch);
  const compass = compassFromDelta(fx, fz);

  // Check if the player is looking directly at the companion.
  const toBot = botPos.offset(0, 1.4, 0).minus(playerPos.offset(0, 1.62, 0));
  const distToBot = toBot.norm();
  if (distToBot > 0.3 && distToBot <= 12) {
    const dot = (toBot.x * fx + toBot.y * fy + toBot.z * fz) / distToBot;
    if (dot >= 0.88) {
      return `looking at you (${distToBot.toFixed(1)}m)`;
    }
  }

  // Probe along the player's gaze ray for notable structures, water, or horizon.
  let sawWater = false;
  let sawTrees = false;
  for (const step of [3, 6, 9, 13]) {
    const probe = playerPos.offset(fx * step, 1.62 + fy * step, fz * step).floored();
    const blk = bot.blockAt(probe);
    if (!blk || blk.name === "air" || blk.name === "cave_air") continue;
    if (isBuiltBlockName(blk.name)) {
      return `facing ${compass}, looking at ${blk.name} structure (${step}m)`;
    }
    if (blk.name === "water") sawWater = true;
    else if (LOG_BLOCK_NAMES.has(blk.name) || blk.name.endsWith("_leaves")) sawTrees = true;
  }

  if (playerPitch > 0.35) {
    return `looking up at ${timePhase === "dusk" ? "sunset sky" : timePhase === "night" ? "night sky" : "sky"} (${compass})`;
  }
  const features: string[] = [];
  if (sawWater) features.push("water");
  if (sawTrees) features.push("trees");
  if (timePhase === "dusk" || timePhase === "dawn") features.push(`${timePhase} horizon`);
  return features.length > 0 ? `facing ${compass} toward ${features.join(" & ")}` : `facing ${compass}`;
}

export function findMatureCrops(bot: Bot, maxDistance = 18): Vec3[] {
  if (!bot.entity) return [];
  try {
    const candidates = bot.findBlocks({
      matching: (b) => Object.prototype.hasOwnProperty.call(MATURE_CROP_MAX_AGE, b.name),
      maxDistance,
      count: 16,
    });
    const mature: Vec3[] = [];
    for (const p of candidates) {
      const blk = bot.blockAt(p);
      if (!blk) continue;
      const maxAge = MATURE_CROP_MAX_AGE[blk.name];
      if (maxAge !== undefined && (blk.metadata ?? 0) >= maxAge) {
        mature.push(p.clone());
      }
    }
    return mature;
  } catch {
    return [];
  }
}

export function findNearbyPlayers(
  bot: Bot,
  hostiles: readonly HostileInfo[],
  memory: WorldMemory,
  timePhase = "day",
  maxDistance = 64,
): NearbyPlayerInfo[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const players: NearbyPlayerInfo[] = [];

  for (const [username, player] of Object.entries(bot.players)) {
    if (username === bot.username || !player.entity) continue;
    const pEnt = player.entity;
    const pPos = pEnt.position;
    const dist = pPos.distanceTo(origin);
    if (dist > maxDistance) continue;

    memory.recordPlayerSeen(username, pPos);
    const held = (pEnt as unknown as { heldItem?: { name?: string } | null }).heldItem?.name ?? null;
    const pYaw = typeof pEnt.yaw === "number" ? pEnt.yaw : 0;
    const pPitch = typeof pEnt.pitch === "number" ? pEnt.pitch : 0;
    const isSneaking = Boolean(
      (pEnt as unknown as { metadata?: unknown[] }).metadata?.[0] &&
        typeof (pEnt as unknown as { metadata?: unknown[] }).metadata?.[0] === "number" &&
        (((pEnt as unknown as { metadata?: number[] }).metadata?.[0] ?? 0) & 0x02) !== 0,
    );
    const threats = hostiles
      .filter((h) => h.pos.distanceTo(pPos) <= 8.0)
      .slice(0, 3)
      .map((h) => `${h.name}@${h.pos.distanceTo(pPos).toFixed(1)}m`);

    players.push({
      username,
      distance_m: Number(dist.toFixed(1)),
      relative_dir: relativeDirection(bot, pPos),
      compass: compassFromDelta(pPos.x - origin.x, pPos.z - origin.z),
      pos: { x: Math.round(pPos.x), y: Math.round(pPos.y), z: Math.round(pPos.z) },
      height_diff: Math.round(pPos.y - origin.y),
      yaw: Number(pYaw.toFixed(2)),
      pitch: Number(pPitch.toFixed(2)),
      is_sneaking: isSneaking,
      looking_at: describePlayerGaze(bot, pPos, pYaw, pPitch, origin, timePhase),
      held_item: held,
      under_attack_by: threats,
    });
  }

  players.sort((a, b) => a.distance_m - b.distance_m);
  return players;
}

export function findNearbyDrops(
  bot: Bot,
  maxDistance = 14,
): Array<{ id: number; distance_m: number; item_name: string | null }> {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const drops: Array<{ id: number; distance_m: number; item_name: string | null }> = [];
  for (const ent of Object.values(bot.entities)) {
    if (!ent || ent === bot.entity || ent.name !== "item") continue;
    const d = ent.position.distanceTo(origin);
    if (d > maxDistance) continue;
    let itemName: string | null = null;
    try {
      const meta = (ent as unknown as { getDroppedItem?: () => { name?: string } | null }).getDroppedItem?.();
      if (meta?.name) itemName = meta.name;
    } catch {
      // ignore older metadata shape
    }
    drops.push({ id: ent.id, distance_m: Number(d.toFixed(1)), item_name: itemName });
  }
  drops.sort((a, b) => a.distance_m - b.distance_m);
  return drops;
}

export function findNearbyAnimals(
  bot: Bot,
  maxDistance = 20,
): Array<{ name: string; id: number; distance_m: number }> {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const animals: Array<{ name: string; id: number; distance_m: number }> = [];
  for (const ent of Object.values(bot.entities)) {
    if (!ent || ent === bot.entity || !ent.name || !PASSIVE_FOOD_ANIMALS.has(ent.name)) continue;
    const d = ent.position.distanceTo(origin);
    if (d <= maxDistance) {
      animals.push({ name: ent.name, id: ent.id, distance_m: Number(d.toFixed(1)) });
    }
  }
  animals.sort((a, b) => a.distance_m - b.distance_m);
  return animals;
}

function isBuiltBlockName(name: string): boolean {
  return (
    name.endsWith("_planks") ||
    name.endsWith("_door") ||
    name.endsWith("_glass") ||
    name.endsWith("_glass_pane") ||
    name.endsWith("_stairs") ||
    name.endsWith("_slab") ||
    name.endsWith("_fence") ||
    name.endsWith("_bed") ||
    name === "glass" ||
    name === "chest" ||
    name === "furnace" ||
    name === "crafting_table" ||
    name === "torch" ||
    name === "wall_torch" ||
    name === "lantern" ||
    name === "bricks" ||
    name === "stone_bricks"
  );
}

/**
 * Checks whether a log block is part of a natural tree rather than a cabin pillar touching planks/doors/glass.
 */
export function isNaturalTreeLog(bot: Bot, pos: Vec3 | null | undefined): boolean {
  if (!pos) return true;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        const n = bot.blockAt(pos.offset(dx, dy, dz));
        if (
          n &&
          (n.name.endsWith("_planks") ||
            n.name.endsWith("_door") ||
            n.name.endsWith("_glass") ||
            n.name === "glass" ||
            n.name === "chest" ||
            n.name.endsWith("_bed"))
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

function scanNearbyStructuresSummary(bot: Bot): {
  built_block_count: number;
  center: { x: number; y: number; z: number } | null;
  highlights: string[];
} {
  if (!bot.entity) return { built_block_count: 0, center: null, highlights: [] };
  const positions = bot.findBlocks({
    matching: (b) => isBuiltBlockName(b.name),
    maxDistance: 22,
    count: 64,
  });
  if (positions.length === 0) {
    return { built_block_count: 0, center: null, highlights: [] };
  }
  const counts = new Map<string, number>();
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (const p of positions) {
    sx += p.x;
    sy += p.y;
    sz += p.z;
    const b = bot.blockAt(p);
    if (b) counts.set(b.name, (counts.get(b.name) ?? 0) + 1);
  }
  const highlights = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, c]) => `${name}x${c}`);

  return {
    built_block_count: positions.length,
    center: {
      x: Math.round(sx / positions.length),
      y: Math.round(sy / positions.length),
      z: Math.round(sz / positions.length),
    },
    highlights,
  };
}

function scanVisibleResources(
  bot: Bot,
  inv: Record<string, number>,
): Array<{ name: string; distance_m: number; pos: Vec3 }> {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const targets = [
    "diamond_ore",
    "deepslate_diamond_ore",
    "iron_ore",
    "deepslate_iron_ore",
    "coal_ore",
    "deepslate_coal_ore",
    "copper_ore",
    "oak_log",
    "birch_log",
    "spruce_log",
    "dark_oak_log",
    "acacia_log",
    "jungle_log",
    "stone",
    "deepslate",
  ];

  const found: Array<{ name: string; distance_m: number; pos: Vec3 }> = [];
  for (const blockName of targets) {
    if (!canHarvestBlock(blockName, inv)) continue;
    const b = bot.findBlock({
      matching: (blk) => blk.name === blockName,
      useExtraInfo: (blk) =>
        !LOG_BLOCK_NAMES.has(blk.name) || isNaturalTreeLog(bot, blk.position),
      maxDistance: LOG_BLOCK_NAMES.has(blockName) ? 32 : 22,
    });
    if (b) {
      found.push({
        name: b.name,
        distance_m: Math.round(b.position.distanceTo(origin)),
        pos: b.position.clone(),
      });
    }
  }
  found.sort((a, b) => a.distance_m - b.distance_m);
  return found.slice(0, 6);
}

function probeCompassHeadings(
  bot: Bot,
  players: readonly NearbyPlayerInfo[],
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!bot.entity) return result;
  const base = bot.entity.position.floored();

  for (const dir of COMPASS_DIRS) {
    const tags = new Set<string>();
    let sawWater = false;
    let sawTrees = false;
    let sawStone = false;
    let sawBuilt = false;

    for (const dist of [8, 15, 22]) {
      const px = Math.round(base.x + dir.dx * dist);
      const pz = Math.round(base.z + dir.dz * dist);
      for (let dy = -3; dy <= 4; dy++) {
        const b = bot.blockAt(new Vec3(px, base.y + dy, pz));
        if (!b || b.name === "air" || b.name === "cave_air") continue;
        if (b.name === "water") sawWater = true;
        else if (LOG_BLOCK_NAMES.has(b.name) || b.name.endsWith("_leaves")) sawTrees = true;
        else if (STONE_AND_ORE_NAMES.has(b.name)) sawStone = true;
        else if (isBuiltBlockName(b.name)) sawBuilt = true;
      }
    }

    for (const p of players) {
      if (p.compass === dir.name) tags.add(`player:${p.username}`);
    }
    if (sawBuilt) tags.add("built_structure");
    if (sawTrees) tags.add("trees");
    if (sawStone) tags.add("stone_or_cave");
    if (sawWater) tags.add("water");
    if (tags.size === 0) tags.add("open_terrain");

    result[dir.name] = [...tags].join(", ");
  }
  return result;
}

function pickShareableItems(inv: Record<string, number>, limit = 4): Array<{ name: string; count: number }> {
  const priority = [
    "diamond_pickaxe",
    "iron_pickaxe",
    "stone_pickaxe",
    "wooden_pickaxe",
    "diamond_sword",
    "iron_sword",
    "stone_sword",
    "shield",
    "cooked_beef",
    "cooked_porkchop",
    "bread",
    "apple",
    "torch",
    "iron_ingot",
    "coal",
    "cobblestone",
    "oak_planks",
    "birch_planks",
    "spruce_planks",
  ];
  const out: Array<{ name: string; count: number }> = [];
  for (const name of priority) {
    if (out.length >= limit) break;
    const count = inv[name] ?? 0;
    if (count > 0) out.push({ name, count });
  }
  return out;
}

/**
 * Computes accurate oxygen level while guarding against Paper 1.21.4 / plugin
 * entity-metadata glitches that emit spurious `oxygenLevel` readings on dry land.
 */
export function computeEffectiveOxygen(
  bot: Bot,
  pos: Vec3,
): { oxygen: number; isSubmerged: boolean } {
  const headBlock = bot.blockAt(pos.offset(0, 1.62, 0));
  const inWater = Boolean((bot.entity as unknown as { isInWater?: boolean } | undefined)?.isInWater);
  const isSubmerged = headBlock?.name === "water" || inWater;
  if (!isSubmerged) {
    return { oxygen: 20, isSubmerged: false };
  }
  const raw = Math.round(bot.oxygenLevel ?? 20);
  return { oxygen: Math.max(0, Math.min(20, raw)), isSubmerged: true };
}

/**
 * Computes effective ambient light combining block light (torches/lava) and
 * time/weather-adjusted sky light so sunlit surface terrain is never misreported as pitch dark.
 */
export function computeEffectiveLightLevel(
  feetBlock: { light?: number; skyLight?: number } | null | undefined,
  timeOfDay: number,
  weather: string,
  dimension: string,
): number {
  const blockLight = typeof feetBlock?.light === "number" ? feetBlock.light : 15;
  const skyLight = feetBlock?.skyLight;
  if (typeof skyLight !== "number") {
    return blockLight;
  }
  const isOverworld = !dimension || dimension.includes("overworld");
  if (!isOverworld) {
    return blockLight;
  }
  const t = ((timeOfDay % 24_000) + 24_000) % 24_000;
  let effectiveSky = 0;
  if (t >= 1_000 && t < 12_000) {
    effectiveSky =
      weather === "thunder"
        ? Math.max(0, skyLight - 5)
        : weather === "rain"
          ? Math.max(0, skyLight - 3)
          : skyLight;
  } else if (t < 1_000 || t < 13_500 || t >= 23_000) {
    effectiveSky = Math.max(0, skyLight - 4);
  }
  return Math.max(blockLight, effectiveSky);
}

/**
 * Picks up to `limit` spatially spread, feature-rich compass directions so scouting
 * does not stay locked onto the first two entries (`N`, `NE`) of the compass table.
 */
export function selectExploreDirections(
  headings: Record<string, string>,
  limit = 4,
): Array<[string, string]> {
  const order = COMPASS_DIRS.map((d) => d.name);
  const scoreDesc = (desc: string): number => {
    let score = 5;
    if (desc.includes("player:")) score += 50;
    if (desc.includes("built_structure")) score += 30;
    if (desc.includes("trees")) score += 20;
    if (desc.includes("stone_or_cave")) score += 15;
    return score;
  };

  const candidates = Object.entries(headings)
    .filter(([, desc]) => !desc.includes("water"))
    .map(([dir, desc]) => ({
      dir,
      desc,
      idx: Math.max(0, order.indexOf(dir)),
      score: scoreDesc(desc),
    }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx);

  const chosen: typeof candidates = [];
  const compassGap = (a: number, b: number) => {
    const diff = Math.abs(a - b);
    return Math.min(diff, 8 - diff);
  };

  for (const cand of candidates) {
    if (chosen.length >= limit) break;
    if (chosen.every((c) => compassGap(c.idx, cand.idx) >= 2)) {
      chosen.push(cand);
    }
  }
  for (const cand of candidates) {
    if (chosen.length >= limit) break;
    if (!chosen.some((c) => c.dir === cand.dir)) {
      chosen.push(cand);
    }
  }

  return chosen.map((c) => [c.dir, c.desc]);
}

export function buildPerceptionFrame(ctx: PerceptionContext): BodyPerceptionFrame {
  const now = unixNowMs();

  if (!ctx.bot || !ctx.bot.entity) {
    return {
      sequence: ctx.sequence,
      timestamp_ms: now,
      summary_text: "Minecraft Lobby (not connected to any server; call join_server to connect).",
      state: {
        connected: false,
        lobby: true,
        server: null,
      },
      tensors: [],
      frames: [],
      cues: [],
      options: [],
    };
  }

  const bot = ctx.bot;
  const pos = bot.entity.position;
  const rx = Math.round(pos.x);
  const ry = Math.round(pos.y);
  const rz = Math.round(pos.z);

  const health = Math.round(bot.health ?? 20);
  const food = Math.round(bot.food ?? 20);
  const saturation = Math.round(bot.foodSaturation ?? 0);
  const { oxygen, isSubmerged } = computeEffectiveOxygen(bot, pos);
  const timeOfDay = bot.time?.timeOfDay ?? 0;
  const timePhase =
    timeOfDay < 1_000
      ? "dawn"
      : timeOfDay < 12_000
        ? "day"
        : timeOfDay < 13_500
          ? "dusk"
          : "night";
  const isNightOrDusk = timePhase === "dusk" || timePhase === "night";
  const weather = bot.thunderState > 0 ? "thunder" : bot.isRaining ? "rain" : "clear";
  const dimension = String(bot.game?.dimension ?? "overworld");
  const feetBlock = bot.blockAt(pos.floored());
  const lightLevel = computeEffectiveLightLevel(feetBlock, timeOfDay, weather, dimension);
  const depthBand = ry <= 0 ? "deep_slate" : ry <= 52 ? "shallow_cave" : "surface";
  const facing = compassFromDelta(-Math.sin(bot.entity.yaw), -Math.cos(bot.entity.yaw));
  const onlinePlayers = Object.keys(bot.players ?? {})
    .filter((name) => Boolean(name && name.trim()))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 16);

  const inv = summarizeInventory(bot);
  const freeSlots = Math.max(0, 36 - bot.inventory.items().length);
  const bestPick = findBestPickaxeInfo(bot);
  const bestWeapon = findBestWeaponName(bot);
  const edible = findEdibleFood(bot);
  const torches = inv["torch"] ?? 0;
  const armorEquipped = bot.inventory.slots
    .slice(5, 9)
    .filter((s): s is NonNullable<typeof s> => Boolean(s))
    .map((s) => s.name);
  const offhand = bot.inventory.slots[45]?.name ?? null;
  const heldItem = bot.heldItem?.name ?? null;

  const hostiles = findNearestHostiles(bot, 24);
  const players = findNearbyPlayers(bot, hostiles, ctx.memory, timePhase, 64);
  const drops = findNearbyDrops(bot, 14);
  const animals = findNearbyAnimals(bot, 20);
  const resources = scanVisibleResources(bot, inv);
  const structures = scanNearbyStructuresSummary(bot);
  const headings = probeCompassHeadings(bot, players);
  const craftableNow = scanCraftableItems(bot, 8);
  const smeltableNow = scanSmeltableItems(bot, 3);
  const bpProgress = ctx.blueprints.evaluateProgress(bot);
  const biome = detectBiomeName(bot, pos);
  const matureCrops = findMatureCrops(bot, 18);
  const hasRangedBow = (inv["bow"] ?? 0) > 0 && (inv["arrow"] ?? 0) > 0;
  const waterNearby = Boolean(bot.findBlock({ matching: (b) => b.name === "water", maxDistance: 16 }));
  const flowersNearby = Boolean(bot.findBlock({ matching: (b) => FLOWER_BLOCK_NAMES.has(b.name), maxDistance: 14 }));
  const skyMood =
    weather === "thunder"
      ? "stormy_thunder"
      : weather === "rain"
        ? "rainy_overcast"
        : timePhase === "dusk"
          ? "golden_sunset"
          : timePhase === "dawn"
            ? "soft_dawn"
            : timePhase === "night"
              ? "starry_night"
              : "clear_day";
  const vantage =
    depthBand !== "surface"
      ? "underground"
      : ry >= 82
        ? "hilltop_vista"
        : waterNearby
          ? "waterside"
          : biome.includes("forest") || biome.includes("taiga") || biome.includes("jungle")
            ? "forest"
            : "open_terrain";

  const nearbyBed = bot.findBlock({ matching: (b) => b.name.endsWith("_bed"), maxDistance: 24 });
  const nearbyChest = bot.findBlock({
    matching: (b) => b.name === "chest" || b.name === "barrel",
    maxDistance: 20,
  });
  const nearbyTable = bot.findBlock({
    matching: (b) => b.name === "crafting_table",
    maxDistance: 20,
  });
  const nearbyFurnace = bot.findBlock({ matching: (b) => b.name === "furnace", maxDistance: 20 });

  const hazards: string[] = [];
  if ((bot.entity as unknown as { isInLava?: boolean }).isInLava) hazards.push("in_lava");
  if ((bot.entity as unknown as { isInWater?: boolean }).isInWater) hazards.push("in_water");
  if (isSubmerged && oxygen < 14) hazards.push("low_oxygen");
  if (lightLevel <= 7) hazards.push("dark_area_needs_torch");
  if (bot.findBlock({ matching: (b) => b.name === "lava", maxDistance: 8 })) hazards.push("lava_nearby");

  const options = buildDynamicOptions({
    bot,
    pos,
    inv,
    health,
    food,
    lightLevel,
    isNightOrDusk,
    weather,
    depthBand,
    torches,
    freeSlots,
    edible,
    hostiles,
    players,
    drops,
    animals,
    resources,
    headings,
    craftableNow,
    smeltableNow,
    bpProgress,
    matureCropsCount: matureCrops.length,
    nearbyBed: nearbyBed ? Math.round(nearbyBed.position.distanceTo(pos)) : null,
    nearbyChest: nearbyChest ? Math.round(nearbyChest.position.distanceTo(pos)) : null,
    nearbyTable: nearbyTable ? Math.round(nearbyTable.position.distanceTo(pos)) : null,
    nearbyFurnace: nearbyFurnace ? Math.round(nearbyFurnace.position.distanceTo(pos)) : null,
    memory: ctx.memory,
    lastGiftTossAtMs: ctx.lastGiftTossAtMs,
    now,
  });

  const cues: SensoryCue[] = ctx.recentCues
    .filter((c) => now - c.timestampMs <= 30_000)
    .slice(-6)
    .map((c) => ({
      source: "minecraft_world",
      text: ctx.redactor.scrub(c.text),
      age_ms: Math.max(0, now - c.timestampMs),
    }));

  const playerBrief =
    players.length > 0
      ? `players: ${players
          .map(
            (p) =>
              `${p.username}@${p.distance_m}m(${p.relative_dir}${p.under_attack_by.length > 0 ? `, UNDER_ATTACK:${p.under_attack_by[0]}` : ""})`,
          )
          .join(", ")}`
      : "no players nearby";

  const hostileBrief =
    hostiles.length > 0
      ? `HOSTILES: ${hostiles
          .slice(0, 3)
          .map((h) => `${h.name}@${h.distance.toFixed(1)}m`)
          .join(", ")}`
      : "no hostiles";

  const topInv = Object.entries(inv)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

  const summaryText = ctx.redactor.scrub(
    `MC ${timePhase}(t=${timeOfDay}) ${depthBand} pos=(${rx},${ry},${rz}) hp=${health}/20 food=${food}/20 light=${lightLevel} | ${playerBrief} | ${hostileBrief} | built_nearby=${structures.built_block_count} | inv: ${topInv || "empty"}`,
  );

  const landmarks = ctx.memory.listLandmarks().slice(0, 8).map((lm) => ({
    name: lm.name,
    kind: lm.kind,
    distance_m: Math.round(lm.pos.distanceTo(pos)),
    pos: { x: lm.pos.x, y: lm.pos.y, z: lm.pos.z },
    note: lm.note ?? null,
  }));

  return {
    sequence: ctx.sequence,
    timestamp_ms: now,
    summary_text: summaryText,
    state: {
      connected: true,
      server: ctx.serverLabel,
      self: {
        username: bot.username,
        pos: { x: rx, y: ry, z: rz },
        facing,
        dimension,
        depth_band: depthBand,
        time_phase: timePhase,
        time_of_day: timeOfDay,
        weather,
        light_level: lightLevel,
        health,
        food,
        saturation,
        oxygen,
        is_sleeping: Boolean(bot.isSleeping),
        held_item: heldItem,
        offhand_item: offhand,
        armor: armorEquipped,
        best_pickaxe: bestPick,
        best_weapon: bestWeapon,
        has_ranged_bow: hasRangedBow,
        torches,
        free_slots: freeSlots,
        inventory: inv,
      },
      players,
      online_players: onlinePlayers,
      threats: hostiles.slice(0, 6).map((h) => ({
        name: h.name,
        distance_m: Number(h.distance.toFixed(1)),
        relative_dir: h.relative_dir,
        is_ranged: h.is_ranged,
        near_player: h.near_player,
      })),
      drops: drops.slice(0, 6),
      surroundings: {
        scenery: {
          biome,
          vantage,
          sky_mood: skyMood,
          golden_hour: timePhase === "dawn" || timePhase === "dusk",
          water_nearby: waterNearby,
          flowers_nearby: flowersNearby,
        },
        natural_resources: resources.map((r) => ({ name: r.name, distance_m: r.distance_m })),
        mature_crops_nearby: matureCrops.length,
        nearby_structures: structures,
        stations: {
          crafting_table_m: nearbyTable ? Math.round(nearbyTable.position.distanceTo(pos)) : null,
          furnace_m: nearbyFurnace ? Math.round(nearbyFurnace.position.distanceTo(pos)) : null,
          bed_m: nearbyBed ? Math.round(nearbyBed.position.distanceTo(pos)) : null,
          chest_m: nearbyChest ? Math.round(nearbyChest.position.distanceTo(pos)) : null,
        },
        hazards,
        headings,
      },
      craftable_now: craftableNow.map((c) => c.item),
      smeltable_now: smeltableNow.map((s) => `${s.input}->${s.output}`),
      active_blueprint: bpProgress,
      landmarks,
      recent_outcomes: ctx.memory.getRecentOutcomes(6).map((o) => ({
        option: o.optionId,
        ok: o.ok,
        detail: o.detail,
      })),
      active_option: ctx.activeExecution?.action_id ?? null,
    },
    tensors: [],
    frames: [],
    cues,
    active_execution: ctx.activeExecution ?? undefined,
    options,
  };
}

interface DynamicOptionsInput {
  bot: Bot;
  pos: Vec3;
  inv: Record<string, number>;
  health: number;
  food: number;
  lightLevel: number;
  isNightOrDusk: boolean;
  weather: string;
  depthBand: string;
  torches: number;
  freeSlots: number;
  edible: string | null;
  hostiles: readonly HostileInfo[];
  players: readonly NearbyPlayerInfo[];
  drops: readonly { id: number; distance_m: number; item_name: string | null }[];
  animals: readonly { name: string; id: number; distance_m: number }[];
  resources: readonly { name: string; distance_m: number; pos: Vec3 }[];
  headings: Record<string, string>;
  craftableNow: readonly CraftCandidate[];
  smeltableNow: readonly SmeltCandidate[];
  bpProgress: BlueprintProgress | null;
  matureCropsCount: number;
  nearbyBed: number | null;
  nearbyChest: number | null;
  nearbyTable: number | null;
  nearbyFurnace: number | null;
  memory: WorldMemory;
  lastGiftTossAtMs?: number;
  now: number;
}

function buildDynamicOptions(input: DynamicOptionsInput): DiscreteOption[] {
  const options: DiscreteOption[] = [];
  const pushIfAllowed = (opt: DiscreteOption) => {
    if (options.length >= 24) return;
    if (!input.memory.isTabu(opt.id, input.now)) {
      options.push(opt);
    }
  };

  // 1. Acute Survival & Combat (highest priority so they are never truncated)
  if (input.hostiles.length > 0) {
    const closest = input.hostiles[0]!;
    const hasCloseCreeper = input.hostiles.some((h) => h.name === "creeper" && h.distance < 8);
    pushIfAllowed({
      id: "flee_danger",
      label: `Sprint away from ${input.hostiles.length} hostile(s) (closest: ${closest.name} ${closest.distance.toFixed(1)}m ${closest.relative_dir})`,
      tags: ["survival", "escape"],
      interruptible: true,
      preempt_hysteresis: hasCloseCreeper || input.health <= 10 || closest.distance <= 5,
    });
    const hasRangedBow = (input.inv["bow"] ?? 0) > 0 && (input.inv["arrow"] ?? 0) > 0;
    const rangedCreeper = hasRangedBow
      ? input.hostiles.find((h) => h.name === "creeper" && h.distance >= 4.0)
      : undefined;
    if (rangedCreeper && input.health >= 7) {
      pushIfAllowed({
        id: "attack:creeper",
        label: `Shoot nearest creeper (${rangedCreeper.distance.toFixed(1)}m ${rangedCreeper.relative_dir}) with bow and arrows from safe range`,
        tags: ["combat", "ranged"],
        interruptible: true,
        preempt_hysteresis: rangedCreeper.distance <= 12,
      });
    }
    const meleeTarget = input.hostiles.find((h) => h.name !== "creeper");
    if (meleeTarget && input.health >= 7) {
      pushIfAllowed({
        id: `attack:${meleeTarget.name}`,
        label: `Fight nearest ${meleeTarget.name} (${meleeTarget.distance.toFixed(1)}m ${meleeTarget.relative_dir}) with best weapon & shield`,
        tags: ["combat"],
        interruptible: true,
        preempt_hysteresis: meleeTarget.distance <= 4.5,
      });
    }
  }

  // While peacefully asleep with zero hostiles nearby, prioritize staying asleep so Cerebellum does not wake up mid-rest.
  if (input.bot.isSleeping && input.hostiles.length === 0) {
    pushIfAllowed({
      id: "hold_position",
      label: "Stay peacefully asleep in bed until morning or woken by a new order",
      tags: ["rest", "idle"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (input.edible && (input.food < 18 || input.health < 16)) {
    pushIfAllowed({
      id: `eat:${input.edible}`,
      label: `Eat ${input.edible} (hp=${input.health}/20, food=${input.food}/20)`,
      tags: ["survival", "heal"],
      interruptible: false,
      preempt_hysteresis: input.health <= 12 || input.food <= 8,
    });
  }

  if (hasUnequippedBetterGear(input.bot)) {
    pushIfAllowed({
      id: "equip_best_gear",
      label: "Equip better armor, off-hand shield, and best weapon from inventory",
      tags: ["combat", "gear"],
      interruptible: true,
      preempt_hysteresis: input.hostiles.length > 0,
    });
  }

  // 2. Social & Co-op Player Options (Follow, Protect, Give Item)
  for (const p of input.players.slice(0, 2)) {
    if (p.under_attack_by.length > 0) {
      pushIfAllowed({
        id: `protect:${p.username}`,
        label: `Protect ${p.username} (${p.distance_m}m ${p.relative_dir}) from ${p.under_attack_by.join(", ")}`,
        tags: ["coop", "combat"],
        interruptible: true,
        preempt_hysteresis: true,
      });
    }
    pushIfAllowed({
      id: `follow:${p.username}`,
      label: `Follow ${p.username} smoothly at ~3m (currently ${p.distance_m}m ${p.relative_dir}, holding ${p.held_item ?? "nothing"})`,
      tags: ["coop", "movement"],
      interruptible: true,
      preempt_hysteresis: false,
    });
    if (p.distance_m <= 16) {
      pushIfAllowed({
        id: `look_with:${p.username}`,
        label: `Stand beside ${p.username} (${p.distance_m}m) and look the same way they are gazing (${p.looking_at})`,
        tags: ["coop", "social"],
        interruptible: true,
        preempt_hysteresis: false,
      });
    }
    if (p.distance_m <= 24) {
      for (const share of pickShareableItems(input.inv, 3)) {
        pushIfAllowed({
          id: `give:${p.username}:${share.name}`,
          label: `Walk to ${p.username} (${p.distance_m}m) and toss ${share.name} (have ${share.count})`,
          tags: ["coop", "item"],
          interruptible: true,
          preempt_hysteresis: false,
        });
      }
    }
  }

  // 3. Sleep, Daytime Respawn Set, Lighting & Dropped Loot
  if (!input.bot.isSleeping && input.nearbyBed !== null) {
    if (input.isNightOrDusk || input.weather === "thunder") {
      pushIfAllowed({
        id: "sleep:bed",
        label: `Sleep in nearby bed (${input.nearbyBed}m away) to pass the night and set spawn`,
        tags: ["survival", "rest"],
        interruptible: true,
        preempt_hysteresis: false,
      });
    } else {
      const respawnLm = input.memory.getLandmark("respawn");
      if (!respawnLm || respawnLm.pos.distanceTo(input.pos) > 12) {
        pushIfAllowed({
          id: "set_spawn:bed",
          label: `Touch nearby bed (${input.nearbyBed}m away) to set respawn point during daytime`,
          tags: ["survival", "rest"],
          interruptible: true,
          preempt_hysteresis: false,
        });
      }
    }
  }

  if (input.lightLevel <= 7 && input.torches > 0) {
    pushIfAllowed({
      id: "place_torch",
      label: `Place a torch here (light=${input.lightLevel}, have ${input.torches} torches) to illuminate area and stop mob spawns`,
      tags: ["survival", "lighting"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (
    input.drops.length > 0 &&
    (!input.lastGiftTossAtMs || input.now - input.lastGiftTossAtMs > 6_000)
  ) {
    const names = input.drops
      .slice(0, 3)
      .map((d) => `${d.item_name ?? "item"}@${d.distance_m}m`)
      .join(", ");
    pushIfAllowed({
      id: "gather_drops",
      label: `Pick up ${input.drops.length} dropped item(s) nearby (${names})`,
      tags: ["gather", "loot"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  // 4. Active Blueprint Construction (short interruptible bursts)
  if (input.bpProgress && input.bpProgress.readyToBuildNow) {
    pushIfAllowed({
      id: `build_next:${input.bpProgress.name}`,
      label: `Place next 4 blocks of '${input.bpProgress.name}' (${input.bpProgress.placed}/${input.bpProgress.total}, ${input.bpProgress.pctDone}% done, using ${input.bpProgress.material ?? "logs->planks"})`,
      tags: ["build"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  // 5. Resource Gathering, Farming, Station Placement, Chest Logistics, Hunting, Crafting & Smelting
  if (input.matureCropsCount > 0) {
    pushIfAllowed({
      id: "farm_crops",
      label: `Harvest ${input.matureCropsCount} mature crop(s) nearby and immediately replant seeds without trampling farmland`,
      tags: ["gather", "farming"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  // Place carried utility stations (`bed`, `furnace`, `crafting_table`, `chest`) when needed nearby.
  const carriedBed = Object.keys(input.inv).find((n) => n.endsWith("_bed") && (input.inv[n] ?? 0) > 0);
  if (carriedBed && (input.nearbyBed === null || input.nearbyBed > 14)) {
    pushIfAllowed({
      id: "place_station:bed",
      label: `Place complete 2-block ${carriedBed} on clear flat ground nearby so team can sleep`,
      tags: ["station", "rest"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }
  if ((input.inv["furnace"] ?? 0) > 0 && (input.nearbyFurnace === null || input.nearbyFurnace > 14)) {
    pushIfAllowed({
      id: "place_station:furnace",
      label: "Place carried furnace nearby for smelting ores and cooking meat",
      tags: ["station", "smelt"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }
  if ((input.inv["crafting_table"] ?? 0) > 0 && (input.nearbyTable === null || input.nearbyTable > 14)) {
    pushIfAllowed({
      id: "place_station:crafting_table",
      label: "Place carried crafting_table nearby for 3x3 recipes",
      tags: ["station", "craft"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }
  if ((input.inv["chest"] ?? 0) > 0 && (input.nearbyChest === null || input.nearbyChest > 14)) {
    pushIfAllowed({
      id: "place_station:chest",
      label: "Place carried chest nearby for shared team storage",
      tags: ["station", "storage"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  for (const res of input.resources.slice(0, 4)) {
    pushIfAllowed({
      id: `mine:${res.name}`,
      label: `Harvest nearby ${res.name} (${res.distance_m}m away) with best tool`,
      tags: ["gather", LOG_BLOCK_NAMES.has(res.name) ? "wood" : "mining"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  const hasVisibleStone = input.resources.some(
    (r) => r.name === "stone" || r.name === "deepslate" || r.name.endsWith("_ore"),
  );
  if (!hasVisibleStone && pickaxeTier(input.inv) >= 1 && input.depthBand === "surface") {
    pushIfAllowed({
      id: "dig_to_stone",
      label: "Safely dig a stepped shaft down to exposed stone/ores (checks lava/gravel safety)",
      tags: ["gather", "mining"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (input.animals.length > 0 && (input.food < 16 || !input.edible)) {
    const a = input.animals[0]!;
    pushIfAllowed({
      id: `hunt:${a.name}`,
      label: `Hunt nearby ${a.name} (${a.distance_m}m away) for food/wool`,
      tags: ["gather", "food"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  for (const c of input.craftableNow.slice(0, 4)) {
    pushIfAllowed({
      id: `craft:${c.item}`,
      label: `Craft ${c.item} NOW (materials ready, have ${c.haveCount}${c.needsTable ? ", uses crafting_table" : ""})`,
      tags: ["craft"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  for (const s of input.smeltableNow.slice(0, 2)) {
    pushIfAllowed({
      id: `smelt:${s.input}`,
      label: `Smelt ${s.input} into ${s.output} in furnace (have ${s.haveInput})`,
      tags: ["smelt"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (input.nearbyChest !== null && input.freeSlots <= 6) {
    pushIfAllowed({
      id: "store_surplus_chest",
      label: `Deposit surplus blocks/ores into nearby chest (${input.nearbyChest}m away, only ${input.freeSlots} free slots)`,
      tags: ["storage"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  // Retrieve useful food/tools/materials remembered in nearby base chests when running low.
  const desiredChestItems = [
    "cooked_beef",
    "cooked_porkchop",
    "bread",
    "torch",
    "iron_pickaxe",
    "stone_pickaxe",
    "iron_sword",
    "oak_planks",
    "birch_planks",
    "cobblestone",
    "coal",
  ];
  let chestFetchAdded = 0;
  for (const itemName of desiredChestItems) {
    if (chestFetchAdded >= 2) break;
    const have = input.inv[itemName] ?? 0;
    const needMore =
      (itemName.includes("pickaxe") || itemName.includes("sword")) ? have === 0 : have < 4;
    if (!needMore) continue;
    const chest = input.memory.findChestWithItem(itemName, input.pos, 24);
    if (chest) {
      pushIfAllowed({
        id: `fetch_from_chest:${itemName}`,
        label: `Fetch ${itemName} from remembered chest (${Math.round(chest.pos.distanceTo(input.pos))}m away, chest had ${chest.items[itemName]})`,
        tags: ["storage", "supply"],
        interruptible: true,
        preempt_hysteresis: false,
      });
      chestFetchAdded += 1;
    }
  }

  // 6. Named Landmarks Travel (interruptible every tick by Jev!)
  const visiblePlayerNames = new Set(input.players.map((p) => `player_${p.username.toLowerCase()}`));
  for (const lm of input.memory.listLandmarks()) {
    if (visiblePlayerNames.has(lm.name)) continue; // already have live `follow:<player>`
    const dist = Math.round(lm.pos.distanceTo(input.pos));
    if (dist <= 4) continue;
    pushIfAllowed({
      id: `travel_to:${lm.name}`,
      label: `Travel safely to landmark '${lm.name}' (${lm.kind}, ${dist}m away${lm.note ? `: ${lm.note}` : ""})`,
      tags: ["movement", "travel"],
      interruptible: true,
      preempt_hysteresis: lm.kind === "shelter" && input.isNightOrDusk && input.hostiles.length > 0,
    });
    if (options.length >= 21) break;
  }

  // 7. Evidence-Annotated Compass Scouting (up to 4 spatially spread directions) & Hold
  const interestingDirs = selectExploreDirections(input.headings, 4);
  for (const [dir, desc] of interestingDirs) {
    pushIfAllowed({
      id: `explore:${dir}`,
      label: `Scout ${dir} (~14m): ${desc}`,
      tags: ["explore"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (!options.some((o) => o.id === "hold_position")) {
    pushIfAllowed({
      id: "hold_position",
      label: "Hold current position safely and stay alert",
      tags: ["idle"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  return options;
}
