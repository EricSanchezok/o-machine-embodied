/**
 * Projects live Mineflayer world state into compact `om-body/0-alpha` `BodyPerceptionFrame`s
 * with physically valid `DiscreteOption[]`, read-only `cues[]`, and strict secret redaction.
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

import type { SecretRedactor } from "./auth.js";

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
  "iron_ore",
  "copper_ore",
  "deepslate_coal_ore",
  "deepslate_iron_ore",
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

export const EDIBLE_FOOD_NAMES = new Set([
  "cooked_beef",
  "cooked_porkchop",
  "cooked_mutton",
  "cooked_chicken",
  "cooked_salmon",
  "cooked_cod",
  "bread",
  "baked_potato",
  "golden_carrot",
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

export interface ChatCueRecord {
  text: string;
  timestampMs: number;
}

export interface PerceptionContext {
  sequence: number;
  bot: Bot | null;
  serverLabel: string | null;
  shelterPos: Vec3 | null;
  activeExecution: ActiveExecution | null;
  recentChat: readonly ChatCueRecord[];
  redactor: SecretRedactor;
}

export function summarizeInventory(bot: Bot): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of bot.inventory.items()) {
    counts[item.name] = (counts[item.name] ?? 0) + item.count;
  }
  return counts;
}

export function hasPickaxe(inv: Record<string, number>): boolean {
  return Object.keys(inv).some((k) => k.endsWith("_pickaxe"));
}

export function findEdibleFood(bot: Bot): string | null {
  for (const name of EDIBLE_FOOD_NAMES) {
    if (bot.inventory.items().some((i) => i.name === name)) {
      return name;
    }
  }
  return null;
}

export function findNearestHostiles(
  bot: Bot,
  maxDistance = 18,
): Array<{ name: string; id: number; distance: number; pos: Vec3 }> {
  if (!bot.entity) return [];
  const origin = bot.entity.position;
  const hostiles: Array<{ name: string; id: number; distance: number; pos: Vec3 }> = [];
  for (const ent of Object.values(bot.entities)) {
    if (!ent || ent === bot.entity || !ent.name) continue;
    if (!HOSTILE_MOB_NAMES.has(ent.name)) continue;
    const dist = ent.position.distanceTo(origin);
    if (dist <= maxDistance) {
      hostiles.push({ name: ent.name, id: ent.id, distance: dist, pos: ent.position.clone() });
    }
  }
  hostiles.sort((a, b) => a.distance - b.distance);
  return hostiles;
}

export function findNearbyDrops(bot: Bot, maxDistance = 14): number {
  if (!bot.entity) return 0;
  const origin = bot.entity.position;
  let count = 0;
  for (const ent of Object.values(bot.entities)) {
    if (!ent || ent === bot.entity) continue;
    if (ent.name === "item" && ent.position.distanceTo(origin) <= maxDistance) {
      count += 1;
    }
  }
  return count;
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
  const timeOfDay = bot.time?.timeOfDay ?? 0;
  const isNight = timeOfDay >= 12_500 && timeOfDay <= 23_500;
  const timeLabel = isNight ? "night" : "day";

  const inv = summarizeInventory(bot);
  const topInv = Object.entries(inv)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

  const hostiles = findNearestHostiles(bot, 18);
  const dropsCount = findNearbyDrops(bot, 14);
  const edible = findEdibleFood(bot);

  const nearestLog = bot.findBlock({
    matching: (b) => LOG_BLOCK_NAMES.has(b.name),
    maxDistance: 36,
  });
  const nearestStone = bot.findBlock({
    matching: (b) => STONE_AND_ORE_NAMES.has(b.name),
    maxDistance: 24,
  });

  const options: DiscreteOption[] = [];

  if (nearestLog) {
    const d = Math.round(nearestLog.position.distanceTo(pos));
    options.push({
      id: "chop_nearest_tree",
      label: `Chop nearby ${nearestLog.name} (${d}m away)`,
      tags: ["gather", "wood"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (nearestStone && hasPickaxe(inv)) {
    const d = Math.round(nearestStone.position.distanceTo(pos));
    options.push({
      id: "mine_nearest_stone",
      label: `Mine nearby ${nearestStone.name} with pickaxe (${d}m away)`,
      tags: ["gather", "mining"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (dropsCount > 0) {
    options.push({
      id: "gather_drops",
      label: `Pick up ${dropsCount} dropped item(s) nearby`,
      tags: ["gather", "loot"],
      interruptible: true,
      preempt_hysteresis: false,
    });
  }

  if (edible && (food < 18 || health < 16)) {
    options.push({
      id: "eat_food",
      label: `Eat ${edible} (hp=${health}/20, food=${food}/20)`,
      tags: ["survival", "heal"],
      interruptible: false,
      preempt_hysteresis: health <= 12 || food <= 8,
    });
  }

  if (hostiles.length > 0) {
    const closest = hostiles[0]!;
    const dist = closest.distance.toFixed(1);
    const hasCreeper = hostiles.some((h) => h.name === "creeper" && h.distance < 8);
    options.push({
      id: "flee_danger",
      label: `Sprint away from ${hostiles.length} hostile mob(s) (closest: ${closest.name} ${dist}m)`,
      tags: ["survival", "escape"],
      interruptible: true,
      preempt_hysteresis: hasCreeper || health <= 10 || closest.distance <= 5,
    });
    if (health >= 8 && closest.name !== "creeper") {
      options.push({
        id: "engage_hostile",
        label: `Fight nearest ${closest.name} (${dist}m away) with best weapon`,
        tags: ["combat"],
        interruptible: true,
        preempt_hysteresis: closest.distance <= 4,
      });
    }
  }

  if (ctx.shelterPos && pos.distanceTo(ctx.shelterPos) > 3.0) {
    const d = Math.round(pos.distanceTo(ctx.shelterPos));
    options.push({
      id: "retreat_to_shelter",
      label: `Move inside built shelter at (${Math.round(ctx.shelterPos.x)}, ${Math.round(ctx.shelterPos.y)}, ${Math.round(ctx.shelterPos.z)}) (${d}m away)`,
      tags: ["survival", "shelter"],
      interruptible: true,
      preempt_hysteresis: isNight && (hostiles.length > 0 || health <= 12),
    });
  }

  options.push({
    id: "explore_nearby",
    label: "Explore 12 blocks outward to scout resources or flat terrain",
    tags: ["explore"],
    interruptible: true,
    preempt_hysteresis: false,
  });

  options.push({
    id: "hold_position",
    label: "Stop moving and hold current position safely",
    tags: ["idle"],
    interruptible: true,
    preempt_hysteresis: false,
  });

  const cues: SensoryCue[] = ctx.recentChat
    .filter((c) => now - c.timestampMs <= 20_000)
    .slice(-5)
    .map((c) => ({
      source: "minecraft_chat",
      text: ctx.redactor.scrub(c.text),
      age_ms: Math.max(0, now - c.timestampMs),
    }));

  const hostileSummary =
    hostiles.length > 0
      ? `HOSTILES: ${hostiles
          .slice(0, 3)
          .map((h) => `${h.name}@${h.distance.toFixed(1)}m`)
          .join(", ")}`
      : "no nearby hostiles";

  const resourceSummary = [
    nearestLog ? `${nearestLog.name}@${Math.round(nearestLog.position.distanceTo(pos))}m` : null,
    nearestStone ? `${nearestStone.name}@${Math.round(nearestStone.position.distanceTo(pos))}m` : null,
    dropsCount > 0 ? `drops=${dropsCount}` : null,
  ]
    .filter(Boolean)
    .join(", ");

  const summaryText = ctx.redactor.scrub(
    `Minecraft (${ctx.serverLabel ?? "connected"}) ${timeLabel}(t=${timeOfDay}) | pos=(${rx},${ry},${rz}) hp=${health}/20 food=${food}/20 | ${hostileSummary} | nearby: ${resourceSummary || "open terrain"} | inv: ${topInv || "empty"}${ctx.shelterPos ? ` | shelter=(${Math.round(ctx.shelterPos.x)},${Math.round(ctx.shelterPos.y)},${Math.round(ctx.shelterPos.z)})` : ""}`,
  );

  return {
    sequence: ctx.sequence,
    timestamp_ms: now,
    summary_text: summaryText,
    state: {
      connected: true,
      server: ctx.serverLabel,
      username: bot.username,
      pos: { x: rx, y: ry, z: rz },
      health,
      food,
      time_of_day: timeOfDay,
      is_night: isNight,
      shelter_pos: ctx.shelterPos
        ? {
            x: Math.round(ctx.shelterPos.x),
            y: Math.round(ctx.shelterPos.y),
            z: Math.round(ctx.shelterPos.z),
          }
        : null,
      nearby_hostiles: hostiles.slice(0, 5).map((h) => ({
        name: h.name,
        distance: Number(h.distance.toFixed(1)),
      })),
      inventory: inv,
      active_option: ctx.activeExecution?.action_id ?? null,
    },
    tensors: [],
    frames: [],
    cues,
    active_execution: ctx.activeExecution ?? undefined,
    options,
  };
}
