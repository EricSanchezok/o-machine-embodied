/**
 * Rich, zero-whitelist world perception and dynamic orthogonal `DiscreteOption[]` builder
 * for `@omachine/body-minecraft` v0.5.
 *
 * All foods, hostile mobs, vehicles, animals, harvestable blocks, interactables, craftables,
 * smeltables, custom 1.21.4 item components, entity labels/holograms, and HUD streams are
 * discovered dynamically via `catalog.ts` (`minecraft-data` + live server packets).
 *
 * System-1 Jev receives a crisp, low-entropy menu (<= 40 orthogonal atomic options) while
 * System-2 Brain has unbounded access to the entire world and 803+ recipes via `query` + `act`.
 */

import type {
  ActiveExecution,
  BodyPerceptionFrame,
  DiscreteOption,
  SensoryCue,
} from "@omachine/body-sdk";
import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { isStandaloneTreeLog } from "./actions.js";
import type { SecretRedactor } from "./auth.js";
import type { BlueprintManager, BlueprintProgress } from "./blueprint.js";
import {
  canHarvestBlockDynamic,
  captureHudSnapshot,
  classifyInteractableBlock,
  type DynamicRecipeRegistry,
  extractEntityDisplayName,
  extractItemRichInfo,
  findBestSafeFood,
  getBreedingItemsForAnimal,
  getMcData,
  type InteractableCategory,
  isBedBlock,
  isContainerBlock,
  isDoorLikeBlock,
  isFurnaceBlock,
  isHostileMob,
  isLogBlock,
  isPassiveFoodAnimal,
  isVehicleOrMount,
  MATURE_CROP_MAX_AGE,
  NEUTRAL_MOB_NAMES,
  RANGED_HOSTILE_NAMES,
  scanDynamicSmeltables,
  scanSalientCraftables,
} from "./catalog.js";
import type { WorldMemory } from "./memory.js";

const MAX_JEV_OPTIONS = 40;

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
  isPlayerChat?: boolean;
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
  display_name?: string;
  id: number;
  distance: number;
  pos: Vec3;
  relative_dir: string;
  is_ranged: boolean;
  is_neutral: boolean;
  near_player: string | null;
}

export interface NearbyInteractable {
  target: string;
  kind: "block" | "entity";
  category: InteractableCategory | "vehicle" | "npc" | "animal";
  distance_m: number;
  pos: { x: number; y: number; z: number };
  open?: boolean;
  display_name?: string;
  known_items_count?: number;
}

export interface PerceptionContext {
  sequence: number;
  bot: Bot | null;
  serverLabel: string | null;
  memory: WorldMemory;
  blueprints: BlueprintManager;
  serverRecipes?: DynamicRecipeRegistry;
  activeExecution: ActiveExecution | null;
  currentDirectiveRevision?: number;
  recentCues: readonly ChatCueRecord[];
  lastActionBar?: { text: string; timestampMs: number } | null;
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
  const trident = items.find((i) => i.name === "trident" || i.name === "mace");
  return trident?.name ?? null;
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

export function compassFromDelta(dx: number, dz: number): string {
  const angle = Math.atan2(dx, -dz);
  const deg = ((angle * 180) / Math.PI + 360) % 360;
  const idx = Math.round(deg / 45) % 8;
  return COMPASS_DIRS[idx]!.name;
}

export function relativeDirection(bot: Bot, target: Vec3): string {
  const pos = bot.entity.position;
  const dx = target.x - pos.x;
  const dz = target.z - pos.z;
  const yaw = bot.entity.yaw;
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
    if (!isHostileMob(bot, ent.name)) continue;
    const dist = ent.position.distanceTo(origin);
    if (dist <= maxDistance) {
      let nearPlayer: string | null = null;
      for (const p of playerPositions) {
        if (ent.position.distanceTo(p.pos) <= 7.5) {
          nearPlayer = p.username;
          break;
        }
      }
      const displayName = extractEntityDisplayName(ent);
      hostiles.push({
        name: ent.name,
        ...(displayName ? { display_name: displayName } : {}),
        id: ent.id,
        distance: dist,
        pos: ent.position.clone(),
        relative_dir: relativeDirection(bot, ent.position),
        is_ranged: RANGED_HOSTILE_NAMES.has(ent.name),
        is_neutral: NEUTRAL_MOB_NAMES.has(ent.name),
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
      const mcData = getMcData(bot);
      const entry = (mcData.biomes as Record<number, { name?: string }> | undefined)?.[biomeId];
      if (entry?.name) return entry.name;
    }
  } catch {
    // ignore in minimal mock bots
  }
  return "overworld";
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
    isContainerBlock(name) ||
    isFurnaceBlock(name) ||
    name === "crafting_table" ||
    name === "torch" ||
    name === "wall_torch" ||
    name === "lantern" ||
    name.includes("bricks")
  );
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

  const toBot = botPos.offset(0, 1.4, 0).minus(playerPos.offset(0, 1.62, 0));
  const distToBot = toBot.norm();
  if (distToBot > 0.3 && distToBot <= 12) {
    const dot = (toBot.x * fx + toBot.y * fy + toBot.z * fz) / distToBot;
    if (dot >= 0.88) {
      return `looking at you (${distToBot.toFixed(1)}m)`;
    }
  }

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
    else if (isLogBlock(blk.name) || blk.name.endsWith("_leaves")) sawTrees = true;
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
      .filter((h) => !h.is_neutral && h.pos.distanceTo(pPos) <= 8.0)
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
): Array<{ id: number; distance_m: number; item_name: string | null; custom_name?: string }> {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const mcData = getMcData(bot);
  const drops: Array<{ id: number; distance_m: number; item_name: string | null; custom_name?: string }> = [];
  for (const ent of Object.values(bot.entities)) {
    if (!ent || ent === bot.entity || ent.name !== "item") continue;
    const d = ent.position.distanceTo(origin);
    if (d > maxDistance) continue;
    let itemName: string | null = null;
    let customName: string | undefined;
    try {
      const meta = (ent as unknown as { getDroppedItem?: () => unknown }).getDroppedItem?.();
      const rich = extractItemRichInfo(meta, mcData, 1);
      if (rich) {
        itemName = rich.name;
        customName = rich.custom_name;
      }
    } catch {
      // ignore older metadata shape
    }
    drops.push({
      id: ent.id,
      distance_m: Number(d.toFixed(1)),
      item_name: itemName,
      ...(customName ? { custom_name: customName } : {}),
    });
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
    if (!ent || ent === bot.entity || !ent.name || !isPassiveFoodAnimal(bot, ent.name)) continue;
    const d = ent.position.distanceTo(origin);
    if (d <= maxDistance) {
      animals.push({ name: ent.name, id: ent.id, distance_m: Number(d.toFixed(1)) });
    }
  }
  animals.sort((a, b) => a.distance_m - b.distance_m);
  return animals;
}

/**
 * Dynamically scans nearby interactable blocks (beds, containers, doors, switches, stations,
 * plugin blocks) and interactable entities (vehicles, mounts, villagers, breedable animals)
 * deduplicated by target name so `interact:<target>` emerges naturally from the live world.
 */
export function scanNearbyInteractables(
  bot: Bot,
  memory: WorldMemory,
  inv: Record<string, number>,
  maxDistance = 18,
): NearbyInteractable[] {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const bestByTarget = new Map<string, NearbyInteractable>();

  const positions = bot.findBlocks({
    matching: (b) => Boolean(b?.name) && classifyInteractableBlock(b.name) !== null,
    maxDistance,
    count: 64,
  });

  for (const p of positions) {
    const blk = bot.blockAt(p);
    if (!blk) continue;
    const category = classifyInteractableBlock(blk.name);
    if (!category) continue;
    const dist = Number(p.distanceTo(origin).toFixed(1));
    const prev = bestByTarget.get(blk.name);
    if (prev && prev.distance_m <= dist) continue;

    const props = (blk as unknown as { getProperties?: () => Record<string, unknown> }).getProperties?.();
    const rec: NearbyInteractable = {
      target: blk.name,
      kind: "block",
      category,
      distance_m: dist,
      pos: { x: p.x, y: p.y, z: p.z },
    };
    if (isDoorLikeBlock(blk.name) && props && typeof props["open"] === "boolean") {
      rec.open = props["open"];
    }
    if (isContainerBlock(blk.name)) {
      const known = memory.getChestAt(p);
      if (known) {
        rec.known_items_count = Object.values(known.items).reduce((a, b) => a + b, 0);
      }
    }
    bestByTarget.set(blk.name, rec);
  }

  for (const ent of Object.values(bot.entities)) {
    if (!ent || ent === bot.entity || !ent.name) continue;
    const dist = Number(ent.position.distanceTo(origin).toFixed(1));
    if (dist > 14) continue;

    let category: NearbyInteractable["category"] | null = null;
    if (isVehicleOrMount(bot, ent.name)) {
      category = "vehicle";
    } else if (ent.name === "villager" || ent.name === "wandering_trader") {
      category = "npc";
    } else {
      const breedItems = getBreedingItemsForAnimal(ent.name);
      if (breedItems.some((bi) => (inv[bi] ?? 0) > 0)) {
        category = "animal";
      }
    }
    if (!category) continue;

    const prev = bestByTarget.get(ent.name);
    if (prev && prev.distance_m <= dist) continue;
    const displayName = extractEntityDisplayName(ent);
    bestByTarget.set(ent.name, {
      target: ent.name,
      kind: "entity",
      category,
      distance_m: dist,
      pos: { x: Math.round(ent.position.x), y: Math.round(ent.position.y), z: Math.round(ent.position.z) },
      ...(displayName ? { display_name: displayName } : {}),
    });
  }

  const catRank: Record<string, number> = {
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
  const rankItem = (i: NearbyInteractable): number => {
    if (i.category === "door" && i.target.endsWith("_trapdoor")) return 40;
    return catRank[i.category] ?? 0;
  };
  return [...bestByTarget.values()].sort(
    (a, b) => rankItem(b) - rankItem(a) || a.distance_m - b.distance_m,
  );
}

/**
 * Dynamically scans nearby world text labels/holograms (named `armor_stand`, `text_display`,
 * named NPCs/mobs) so plugin markers (Waystones, Graves, Brewery, LevelledMobs) are visible.
 */
function scanNearbyWorldLabels(
  bot: Bot,
  maxDistance = 18,
): Array<{ text: string; entity: string; distance_m: number; pos: { x: number; y: number; z: number } }> {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const labels: Array<{ text: string; entity: string; distance_m: number; pos: { x: number; y: number; z: number } }> = [];
  const seen = new Set<string>();
  for (const ent of Object.values(bot.entities)) {
    if (!ent || ent === bot.entity || ent.type === "player") continue;
    const dist = ent.position.distanceTo(origin);
    if (dist > maxDistance) continue;
    const text = extractEntityDisplayName(ent);
    if (!text) continue;
    const key = `${text}@${Math.round(ent.position.x)},${Math.round(ent.position.z)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    labels.push({
      text: text.slice(0, 80),
      entity: ent.name ?? "entity",
      distance_m: Number(dist.toFixed(1)),
      pos: { x: Math.round(ent.position.x), y: Math.round(ent.position.y), z: Math.round(ent.position.z) },
    });
  }
  labels.sort((a, b) => a.distance_m - b.distance_m);
  return labels.slice(0, 8);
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

/**
 * Dynamically discovers harvestable nearby blocks using `minecraft-data` `harvestTools`
 * (zero hardcoded 15-block whitelist!). Prioritizes ores, natural tree logs, stone, clay,
 * sand/dirt, and any block mentioned in recent chat cues.
 */
function scanDynamicHarvestables(
  bot: Bot,
  recentKeywords: readonly string[],
  limit = 6,
): Array<{ name: string; distance_m: number; pos: Vec3 }> {
  if (!bot.entity) return [];
  const origin = bot.entity.position;

  const positions = bot.findBlocks({
    matching: (b) => {
      if (!b?.name) return false;
      if (b.name === "air" || b.name === "cave_air" || b.name === "void_air" || b.name === "water" || b.name === "lava" || b.name === "bedrock") {
        return false;
      }
      if (b.name.endsWith("_leaves") || b.name === "short_grass" || b.name === "tall_grass" || b.name === "fern") {
        return false;
      }
      // Don't offer interactable built fixtures as passive `mine:*` options (Brain can still `act(action="mine")` explicitly!).
      if (classifyInteractableBlock(b.name) !== null || isBuiltBlockName(b.name)) return false;
      return canHarvestBlockDynamic(bot, b.name);
    },
    maxDistance: 24,
    count: 140,
  });

  const bestByName = new Map<string, { name: string; distance_m: number; pos: Vec3 }>();
  for (const p of positions) {
    const b = bot.blockAt(p);
    if (!b) continue;
    if (isLogBlock(b.name) && !isStandaloneTreeLog(bot, p)) continue;
    const dist = Math.round(p.distanceTo(origin));
    const prev = bestByName.get(b.name);
    if (!prev || dist < prev.distance_m) {
      bestByName.set(b.name, { name: b.name, distance_m: dist, pos: p.clone() });
    }
  }

  const scoreBlock = (name: string, dist: number): number => {
    let s = 20 - Math.min(18, dist * 0.6);
    for (const kw of recentKeywords) {
      if (kw.length >= 3 && name.includes(kw)) s += 90;
    }
    if (name.includes("diamond_ore") || name.includes("emerald_ore") || name.includes("ancient_debris")) s += 85;
    else if (name.includes("iron_ore") || name.includes("gold_ore")) s += 70;
    else if (name.includes("coal_ore") || name.includes("copper_ore") || name.includes("redstone_ore") || name.includes("lapis_ore")) s += 55;
    else if (isLogBlock(name)) s += 65;
    else if (name === "stone" || name === "deepslate" || name === "cobblestone") s += 45;
    else if (name === "clay" || name === "sand" || name === "gravel" || name === "sugar_cane" || name === "pumpkin" || name === "melon") s += 30;
    else if (name === "grass_block" || name === "dirt") s += 5;
    return s;
  };

  return [...bestByName.values()]
    .sort((a, b) => scoreBlock(b.name, b.distance_m) - scoreBlock(a.name, a.distance_m))
    .slice(0, limit);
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
        else if (isLogBlock(b.name) || b.name.endsWith("_leaves")) sawTrees = true;
        else if (b.name === "stone" || b.name === "deepslate" || b.name.endsWith("_ore")) sawStone = true;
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

/**
 * Dynamically picks salient shareable items from ALL items in inventory (zero whitelist!).
 * Prioritizes items mentioned in recent chat cues, tools/food/resources, and larger stacks.
 */
function pickDynamicShareableItems(
  inv: Record<string, number>,
  recentKeywords: readonly string[],
  limit = 4,
): Array<{ name: string; count: number }> {
  const entries = Object.entries(inv).filter(([, count]) => count > 0);
  const score = (name: string, count: number): number => {
    let s = Math.min(30, count);
    for (const kw of recentKeywords) {
      if (kw.length >= 3 && name.includes(kw)) s += 120;
    }
    if (name.endsWith("_ingot") || name === "diamond" || name === "emerald") s += 50;
    if (name.startsWith("cooked_") || name === "bread" || name === "golden_carrot" || name === "apple") s += 45;
    if (isLogBlock(name) || name.endsWith("_planks") || name === "cobblestone" || name === "torch" || name === "coal") s += 38;
    if (name.endsWith("_pickaxe") || name.endsWith("_sword") || name.endsWith("_axe") || name === "shield") s += 32;
    return s;
  };
  return entries
    .sort((a, b) => score(b[0], b[1]) - score(a[0], a[1]))
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));
}

function extractRecentKeywords(cues: readonly ChatCueRecord[], now: number): string[] {
  const words = new Set<string>();
  for (const c of cues) {
    if (now - c.timestampMs > 25_000) continue;
    const tokens = c.text.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? [];
    for (const t of tokens) words.add(t);
  }
  return [...words];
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
 * Picks up to `limit` spatially spread, feature-rich compass directions.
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
  const mcData = getMcData(bot);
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
    .slice(0, 24);

  const inv = summarizeInventory(bot);
  const customItems = bot.inventory
    .items()
    .map((it) => extractItemRichInfo(it, mcData, 2))
    .filter((r): r is NonNullable<typeof r> => Boolean(r && (r.is_custom || (r.enchants && r.enchants.length > 0))))
    .slice(0, 8);
  const freeSlots = Math.max(0, 36 - bot.inventory.items().length);
  const bestPick = findBestPickaxeInfo(bot);
  const bestWeapon = findBestWeaponName(bot);
  const edible = findBestSafeFood(bot);
  const torches = inv["torch"] ?? 0;
  const armorEquipped = bot.inventory.slots
    .slice(5, 9)
    .filter((s): s is NonNullable<typeof s> => Boolean(s))
    .map((s) => s.name);
  const offhand = bot.inventory.slots[45]?.name ?? null;
  const heldItem = bot.heldItem?.name ?? null;
  const rawVehicle = (bot as unknown as { vehicle?: { name?: string } | null }).vehicle;
  const mountedVehicle = rawVehicle ? (rawVehicle.name ?? "mount") : null;

  const recentKeywords = extractRecentKeywords(ctx.recentCues, now);
  const hostiles = findNearestHostiles(bot, 24);
  const players = findNearbyPlayers(bot, hostiles, ctx.memory, timePhase, 64);
  const drops = findNearbyDrops(bot, 14);
  const animals = findNearbyAnimals(bot, 20);
  const interactables = scanNearbyInteractables(bot, ctx.memory, inv, 18);
  const worldLabels = scanNearbyWorldLabels(bot, 18);
  const resources = scanDynamicHarvestables(bot, recentKeywords, 6);
  const structures = scanNearbyStructuresSummary(bot);
  const headings = probeCompassHeadings(bot, players);
  const craftableNow = scanSalientCraftables(bot, ctx.serverRecipes ?? null, recentKeywords, 6);
  const smeltableNow = scanDynamicSmeltables(bot, 3);
  const bpProgress = ctx.blueprints.evaluateProgress(bot);
  const biome = detectBiomeName(bot, pos);
  const matureCrops = findMatureCrops(bot, 18);
  const hud = captureHudSnapshot(bot, ctx.lastActionBar ?? null, now);
  const openWindowTitle = bot.currentWindow
    ? String((bot.currentWindow as unknown as { title?: unknown }).title ?? bot.currentWindow.type ?? "window")
    : null;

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

  const nearbyBed = interactables.find((i) => i.category === "bed")?.distance_m ?? null;
  const nearbyChest = interactables.find((i) => i.category === "container")?.distance_m ?? null;
  const nearbyTable = interactables.find((i) => i.target === "crafting_table")?.distance_m ?? null;
  const nearbyFurnace = interactables.find((i) => i.category === "furnace")?.distance_m ?? null;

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
    mountedVehicle,
    hostiles,
    players,
    drops,
    animals,
    interactables,
    resources,
    headings,
    craftableNow,
    smeltableNow,
    bpProgress,
    matureCropsCount: matureCrops.length,
    nearbyBed,
    nearbyChest,
    nearbyTable,
    nearbyFurnace,
    recentKeywords,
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
          .map((h) => `${h.display_name ?? h.name}@${h.distance.toFixed(1)}m`)
          .join(", ")}`
      : "no hostiles";

  const topInv = Object.entries(inv)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

  const hudBrief = hud.action_bar ? ` | hud: ${hud.action_bar.slice(0, 60)}` : "";

  const summaryText = ctx.redactor.scrub(
    `MC ${timePhase}(t=${timeOfDay}) ${depthBand} pos=(${rx},${ry},${rz}) hp=${health}/20 food=${food}/20 light=${lightLevel} | ${playerBrief} | ${hostileBrief} | interactables=${interactables.length} | inv: ${topInv || "empty"}${hudBrief}`,
  );

  const landmarks = ctx.memory.listLandmarks().slice(0, 8).map((lm) => ({
    name: lm.name,
    kind: lm.kind,
    distance_m: Math.round(lm.pos.distanceTo(pos)),
    pos: { x: lm.pos.x, y: lm.pos.y, z: lm.pos.z },
    note: lm.note ?? null,
  }));

  const knownContainers = ctx.memory.listKnownChests(now).slice(0, 6).map((c) => ({
    pos: { x: c.pos.x, y: c.pos.y, z: c.pos.z },
    distance_m: Math.round(c.pos.distanceTo(pos)),
    items: c.items,
  }));

  const recentOutcomes = ctx.memory
    .getRecentOutcomes(6, ctx.currentDirectiveRevision, 35_000, now)
    .map((o) => ({
      option: o.optionId,
      ok: o.ok,
      detail: o.detail,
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
        mounted_vehicle: mountedVehicle,
        open_window: openWindowTitle,
        held_item: heldItem,
        offhand_item: offhand,
        armor: armorEquipped,
        best_pickaxe: bestPick,
        best_weapon: bestWeapon,
        has_ranged_bow: hasRangedBow,
        torches,
        free_slots: freeSlots,
        inventory: inv,
        ...(customItems.length > 0 ? { custom_or_enchanted_items: customItems } : {}),
      },
      players,
      online_players: onlinePlayers,
      threats: hostiles.slice(0, 6).map((h) => ({
        name: h.name,
        ...(h.display_name ? { display_name: h.display_name } : {}),
        distance_m: Number(h.distance.toFixed(1)),
        relative_dir: h.relative_dir,
        is_ranged: h.is_ranged,
        is_neutral: h.is_neutral,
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
        interactables: interactables.slice(0, 12),
        ...(worldLabels.length > 0 ? { world_labels: worldLabels } : {}),
        natural_resources: resources.map((r) => ({ name: r.name, distance_m: r.distance_m })),
        mature_crops_nearby: matureCrops.length,
        nearby_structures: structures,
        known_containers: knownContainers,
        stations: {
          crafting_table_m: nearbyTable !== null ? Math.round(nearbyTable) : null,
          furnace_m: nearbyFurnace !== null ? Math.round(nearbyFurnace) : null,
          bed_m: nearbyBed !== null ? Math.round(nearbyBed) : null,
          chest_m: nearbyChest !== null ? Math.round(nearbyChest) : null,
        },
        hazards,
        headings,
      },
      hud,
      craftable_now: craftableNow.map((c) => c.item),
      smeltable_now: smeltableNow.map((s) => `${s.input}->${s.output}`),
      active_blueprint: bpProgress,
      landmarks,
      recent_outcomes: recentOutcomes,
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
  mountedVehicle: string | null;
  hostiles: readonly HostileInfo[];
  players: readonly NearbyPlayerInfo[];
  drops: readonly { id: number; distance_m: number; item_name: string | null }[];
  animals: readonly { name: string; id: number; distance_m: number }[];
  interactables: readonly NearbyInteractable[];
  resources: readonly { name: string; distance_m: number; pos: Vec3 }[];
  headings: Record<string, string>;
  craftableNow: readonly { item: string; needsTable: boolean; haveCount: number }[];
  smeltableNow: readonly { input: string; output: string; haveInput: number }[];
  bpProgress: BlueprintProgress | null;
  matureCropsCount: number;
  nearbyBed: number | null;
  nearbyChest: number | null;
  nearbyTable: number | null;
  nearbyFurnace: number | null;
  recentKeywords: readonly string[];
  memory: WorldMemory;
  lastGiftTossAtMs?: number;
  now: number;
}

function buildDynamicOptions(input: DynamicOptionsInput): DiscreteOption[] {
  const options: DiscreteOption[] = [];
  const seenIds = new Set<string>();
  const pushIfAllowed = (opt: DiscreteOption) => {
    if (options.length >= MAX_JEV_OPTIONS) return;
    if (seenIds.has(opt.id)) return;
    if (!input.memory.isTabu(opt.id, input.now)) {
      seenIds.add(opt.id);
      options.push(opt);
    }
  };

  // 1. Acute Survival & Combat (highest priority, never truncated)
  const activeHostiles = input.hostiles.filter((h) => !h.is_neutral || h.distance <= 5.0);
  if (activeHostiles.length > 0) {
    const closest = activeHostiles[0]!;
    const hasCloseCreeper = activeHostiles.some((h) => h.name === "creeper" && h.distance < 8);
    pushIfAllowed({
      id: "flee_danger",
      label: `Sprint away from ${activeHostiles.length} hostile(s) (closest: ${closest.display_name ?? closest.name} ${closest.distance.toFixed(1)}m ${closest.relative_dir})`,
      tags: ["survival", "escape"],
      interruptible: true,
      preempt_hysteresis: hasCloseCreeper || input.health <= 10 || closest.distance <= 5,
    });
    const hasRangedBow = (input.inv["bow"] ?? 0) > 0 && (input.inv["arrow"] ?? 0) > 0;
    const rangedCreeper = hasRangedBow
      ? activeHostiles.find((h) => h.name === "creeper" && h.distance >= 4.0)
      : undefined;
    if (rangedCreeper && input.health >= 7) {
      pushIfAllowed({
        id: "attack:creeper",
        label: `Shoot nearest creeper (${rangedCreeper.distance.toFixed(1)}m ${rangedCreeper.relative_dir}) with bow and arrows`,
        tags: ["combat", "ranged"],
        interruptible: true,
        preempt_hysteresis: rangedCreeper.distance <= 12,
      });
    }
    const meleeTarget = activeHostiles.find((h) => h.name !== "creeper");
    if (meleeTarget && input.health >= 7) {
      pushIfAllowed({
        id: `attack:${meleeTarget.name}`,
        label: `Fight nearest ${meleeTarget.display_name ?? meleeTarget.name} (${meleeTarget.distance.toFixed(1)}m ${meleeTarget.relative_dir}) with best weapon & shield`,
        tags: ["combat"],
        interruptible: true,
        preempt_hysteresis: meleeTarget.distance <= 4.5,
      });
    }
  }

  if (input.bot.isSleeping && activeHostiles.length === 0) {
    pushIfAllowed({
      id: "hold_position",
      label: "Stay peacefully asleep in bed until morning or woken by a new order",
      tags: ["rest", "idle"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (input.mountedVehicle) {
    pushIfAllowed({
      id: "dismount",
      label: `Dismount from ${input.mountedVehicle}`,
      tags: ["movement", "vehicle"],
      interruptible: true,
      preempt_hysteresis: activeHostiles.length > 0,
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
      preempt_hysteresis: activeHostiles.length > 0,
    });
  }

  // 2. Social & Co-op Player Options (Follow, Protect, Shared Gaze, Dynamic Give)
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
      for (const share of pickDynamicShareableItems(input.inv, input.recentKeywords, 3)) {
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

  // 3. Dynamic World Interactions (`interact:<target>` — unified beds, chests, doors, switches, vehicles, NPCs!)
  const respawnLm = input.memory.getLandmark("respawn");
  let interactAdded = 0;
  for (const inter of input.interactables) {
    if (interactAdded >= 6) break;
    // Avoid spamming daytime bed interact if respawn is already confirmed right here.
    if (
      inter.category === "bed" &&
      !input.isNightOrDusk &&
      input.weather !== "thunder" &&
      respawnLm &&
      respawnLm.pos.distanceTo(input.pos) <= 12
    ) {
      continue;
    }
    // Skip redundant crafting_table/furnace interact when `craft:*`/`smelt:*` already handle them directly.
    if (inter.target === "crafting_table" || isFurnaceBlock(inter.target)) continue;

    let label = `Interact with nearby ${inter.target} (${inter.distance_m}m away)`;
    if (inter.category === "bed") {
      label =
        input.isNightOrDusk || input.weather === "thunder"
          ? `Sleep in nearby ${inter.target} (${inter.distance_m}m away) to pass night and set spawn`
          : `Touch nearby ${inter.target} (${inter.distance_m}m away) to set daytime respawn point`;
    } else if (inter.category === "container") {
      label =
        inter.known_items_count !== undefined
          ? `Open nearby ${inter.target} (${inter.distance_m}m away, last saw ${inter.known_items_count} item(s)) to inspect contents`
          : `Open nearby ${inter.target} (${inter.distance_m}m away) to inspect what is inside`;
    } else if (inter.category === "door") {
      label = `${inter.open ? "Close" : "Open"} nearby ${inter.target} (${inter.distance_m}m away, currently ${inter.open ? "open" : "closed"})`;
    } else if (inter.category === "vehicle") {
      label = `Mount nearby ${inter.target} (${inter.distance_m}m away)`;
    } else if (inter.category === "npc") {
      label = `Interact with ${inter.display_name ?? inter.target} (${inter.distance_m}m away)`;
    } else if (inter.category === "animal") {
      label = `Feed / interact with nearby ${inter.target} (${inter.distance_m}m away)`;
    }

    pushIfAllowed({
      id: `interact:${inter.target}`,
      label,
      tags: ["interact", inter.category],
      interruptible: true,
      preempt_hysteresis: false,
    });
    interactAdded += 1;
  }

  // 4. Unified Placement (`place:<item>` — replaces `place_torch` & `place_station:*`)
  if (input.lightLevel <= 7 && input.torches > 0) {
    pushIfAllowed({
      id: "place:torch",
      label: `Place a torch nearby (light=${input.lightLevel}, have ${input.torches}) to illuminate area`,
      tags: ["place", "lighting"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }
  const carriedBed = Object.keys(input.inv).find((n) => isBedBlock(n) && (input.inv[n] ?? 0) > 0);
  if (carriedBed && (input.nearbyBed === null || input.nearbyBed > 14)) {
    pushIfAllowed({
      id: `place:${carriedBed}`,
      label: `Place 2-block ${carriedBed} on clear flat ground nearby`,
      tags: ["place", "rest"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }
  for (const [station, dist] of [
    ["crafting_table", input.nearbyTable],
    ["furnace", input.nearbyFurnace],
    ["chest", input.nearbyChest],
  ] as const) {
    if ((input.inv[station] ?? 0) > 0 && (dist === null || dist > 14)) {
      pushIfAllowed({
        id: `place:${station}`,
        label: `Place carried ${station} on clear flat ground nearby`,
        tags: ["place", "station"],
        interruptible: true,
        preempt_hysteresis: false,
      });
    }
  }

  // 5. Loot, Blueprint, Crops, Mining, Hunting, Crafting, Smelting, Container Logistics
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

  if (input.bpProgress && input.bpProgress.readyToBuildNow) {
    pushIfAllowed({
      id: `build_next:${input.bpProgress.name}`,
      label: `Place next 4 blocks of '${input.bpProgress.name}' (${input.bpProgress.placed}/${input.bpProgress.total}, ${input.bpProgress.pctDone}% done)`,
      tags: ["build"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (input.matureCropsCount > 0) {
    pushIfAllowed({
      id: "farm_crops",
      label: `Harvest ${input.matureCropsCount} mature crop(s) nearby and immediately replant seeds`,
      tags: ["gather", "farming"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  for (const res of input.resources.slice(0, 5)) {
    pushIfAllowed({
      id: `mine:${res.name}`,
      label: `Harvest nearby ${res.name} (${res.distance_m}m away) with best tool`,
      tags: ["gather", isLogBlock(res.name) ? "wood" : "mining"],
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
      label: `Craft ${c.item} NOW (have ${c.haveCount}${c.needsTable ? ", uses crafting_table" : ""})`,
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

  // Dynamic container deposit/withdraw (zero hardcoded item whitelist).
  if (input.nearbyChest !== null && input.freeSlots <= 8) {
    const largest = Object.entries(input.inv)
      .filter(([name, cnt]) => cnt > 16 && name !== "torch" && name !== input.edible)
      .sort((a, b) => b[1] - a[1])[0];
    if (largest) {
      pushIfAllowed({
        id: `store:${largest[0]}`,
        label: `Store ${largest[0]} (${largest[1]}) into nearby container (${Math.round(input.nearbyChest)}m away, ${input.freeSlots} free slots)`,
        tags: ["storage"],
        interruptible: true,
        preempt_hysteresis: false,
      });
    }
  }
  const knownChests = input.memory.listKnownChests(input.now).filter((c) => c.pos.distanceTo(input.pos) <= 24);
  if (knownChests.length > 0) {
    const takeCandidates: Array<{ item: string; count: number; dist: number; score: number }> = [];
    for (const c of knownChests) {
      const dist = Math.round(c.pos.distanceTo(input.pos));
      for (const [item, count] of Object.entries(c.items)) {
        if (count <= 0) continue;
        const have = input.inv[item] ?? 0;
        let score = have === 0 ? 40 : have < 4 ? 20 : 0;
        for (const kw of input.recentKeywords) {
          if (kw.length >= 3 && item.includes(kw)) score += 100;
        }
        if (score > 0) takeCandidates.push({ item, count, dist, score });
      }
    }
    takeCandidates.sort((a, b) => b.score - a.score || a.dist - b.dist);
    const seenTake = new Set<string>();
    for (const tc of takeCandidates) {
      if (seenTake.size >= 2) break;
      if (seenTake.has(tc.item)) continue;
      seenTake.add(tc.item);
      pushIfAllowed({
        id: `take:${tc.item}`,
        label: `Withdraw ${tc.item} from remembered container (${tc.dist}m away, chest had ${tc.count})`,
        tags: ["storage", "supply"],
        interruptible: true,
        preempt_hysteresis: false,
      });
    }
  }

  // 6. Named Landmarks Travel
  const visiblePlayerNames = new Set(input.players.map((p) => `player_${p.username.toLowerCase()}`));
  for (const lm of input.memory.listLandmarks()) {
    if (visiblePlayerNames.has(lm.name)) continue;
    const dist = Math.round(lm.pos.distanceTo(input.pos));
    if (dist <= 4) continue;
    pushIfAllowed({
      id: `travel_to:${lm.name}`,
      label: `Travel safely to landmark '${lm.name}' (${lm.kind}, ${dist}m away${lm.note ? `: ${lm.note}` : ""})`,
      tags: ["movement", "travel"],
      interruptible: true,
      preempt_hysteresis: lm.kind === "shelter" && input.isNightOrDusk && activeHostiles.length > 0,
    });
    if (options.length >= MAX_JEV_OPTIONS - 5) break;
  }

  // 7. Spatially Spread Compass Scouting & Hold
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
