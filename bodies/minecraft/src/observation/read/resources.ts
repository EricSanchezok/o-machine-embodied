/**
 * Observation Read (`observation/read/resources.ts`) — Client-chunk omniscience resource radar.
 *
 * Scans loaded chunks & tracked entities for all generalized resource sources:
 * 1. Connected 3D ore veins (with 6-face lava/water/exposure safety annotations),
 * 2. Connected trunks (material and shape only),
 * 3. Stationary fluid sources (`level === 0` water / lava / powder_snow) with safe solid ledges,
 * 4. Huntable / extractable mobs (filtering named pets, tamed/leashed/baby animals, villagers,
 *    iron golems, and passive animals enclosed in small player fence pens).
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import {
  HAZARD_BLOCK_NAMES,
  isAirBlock,
  isFluidSourceBlock,
  isLogBlock,
} from "../../knowledge/blocks.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import {
  resolveMobTargetsForItemOrEntity,
  resolveResourceRoutes,
  type ResourceSourceRoute,
} from "../../knowledge/resources.js";
import { describeRelativeOffset, formatBlockKey } from "../../shared/coords.js";
import { inspectAnimalProtectionMeta } from "../decode/entities.js";
import type { ObservationStore } from "../record/store.js";
import { readCarriedItems } from "./inventory.js";
import { scanMatchingBlockNamesFast } from "./chunk_scanner.js";

const PASSIVE_PROTECTABLE_MOBS = new Set([
  "cow",
  "mooshroom",
  "pig",
  "sheep",
  "chicken",
  "rabbit",
  "goat",
  "horse",
  "donkey",
  "mule",
  "llama",
  "camel",
  "fox",
  "panda",
  "bee",
  "turtle",
  "sniffer",
  "armadillo",
  "axolotl",
]);

const NEVER_HUNT_ENTITIES = new Set([
  "villager",
  "wandering_trader",
  "iron_golem",
  "snow_golem",
  "allay",
  "cat",
  "wolf",
  "parrot",
  "horse",
  "donkey",
  "mule",
  "camel",
  "dolphin",
  "axolotl",
  "sniffer",
  "player",
  "armor_stand",
]);

const CARDINAL_6: readonly [number, number, number][] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

export interface OreVeinCluster {
  block: string;
  count: number;
  anchor: { x: number; y: number; z: number };
  anchor_ref?: string | null;
  positions: Vec3[];
  distance_m: number;
  bearing: string | null;
  dy: number;
  exposed: boolean;
  has_lava_hazard: boolean;
  has_water_hazard: boolean;
}

export interface TrunkCluster {
  block: string;
  base: { x: number; y: number; z: number };
  top_y: number;
  log_count: number;
  footprint_width: 1 | 2;
  positions: Vec3[];
  distance_m: number;
  bearing: string | null;
  dy: number;
}

/** A location narrows a request. Losing it must not select another resource. */
export function selectCluster<T extends { positions: Vec3[] }>(clusters: readonly T[], cell?: Vec3) {
  return cell
    ? clusters.find((cluster) => cluster.positions.some((pos) => pos.equals(cell)))
    : clusters[0];
}

export interface FluidSourceCandidate {
  fluid: string;
  pos: { x: number; y: number; z: number };
  stand_pos: { x: number; y: number; z: number };
  distance_m: number;
  bearing: string | null;
  dy: number;
}

export interface HuntablePreyCandidate {
  entity_id: number;
  name: string;
  pos: { x: number; y: number; z: number };
  distance_m: number;
  bearing: string | null;
  dy: number;
  extract_item?: string;
}

export interface ResourceRadarSummary {
  query: string;
  routes: ResourceSourceRoute[];
  veins: OreVeinCluster[];
  trees: TrunkCluster[];
  fluids: FluidSourceCandidate[];
  prey: HuntablePreyCandidate[];
  hints: string[];
}

function toCoordObj(v: Vec3): { x: number; y: number; z: number } {
  return { x: v.x, y: v.y, z: v.z };
}

function isSafeStandPosition(bot: Bot, standPos: Vec3): boolean {
  const below = bot.blockAt(standPos.offset(0, -1, 0));
  const feet = bot.blockAt(standPos);
  const head = bot.blockAt(standPos.offset(0, 1, 0));
  if (!below || !feet || !head) return false;
  if (below.boundingBox !== "block" || HAZARD_BLOCK_NAMES.has(below.name)) return false;
  if (feet.boundingBox !== "empty" || HAZARD_BLOCK_NAMES.has(feet.name)) return false;
  if (head.boundingBox !== "empty" || HAZARD_BLOCK_NAMES.has(head.name)) return false;
  if (feet.name === "water" || feet.name === "lava" || head.name === "water" || head.name === "lava") {
    return false;
  }
  return true;
}

/**
 * Checks whether a passive animal stands inside a small player-built fence/wall pen (at least
 * 3 distinct perimeter directions blocked by fences, fence gates, or walls within 5 blocks).
 */
export function isAnimalEnclosedInPen(bot: Bot, pos: Vec3): boolean {
  const base = pos.floored();
  const isPenBarrier = (name: string | undefined): boolean =>
    Boolean(
      name &&
        (name.endsWith("_fence") ||
          name.endsWith("_fence_gate") ||
          name.endsWith("_wall") ||
          name === "iron_bars"),
    );

  let fencedDirs = 0;
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    let found = false;
    for (let step = 1; step <= 6 && !found; step++) {
      for (const dy of [0, 1, -1]) {
        const blk = bot.blockAt(base.offset(dx * step, dy, dz * step));
        if (isPenBarrier(blk?.name)) {
          found = true;
          break;
        }
      }
    }
    if (found) fencedDirs++;
  }
  return fencedDirs >= 3;
}

/**
 * Scans loaded chunks for connected 3D veins of `blockNames`, annotating exposure and 6-face
 * lava/water hazards.
 */
export function scanOreVeins(
  bot: Bot,
  blockNames: readonly string[],
  options: { maxDistance?: number; maxVeins?: number; excludeCoords?: ReadonlySet<string> } = {},
): OreVeinCluster[] {
  if (!bot.entity || blockNames.length === 0) return [];
  const registry = getMinecraftRegistry(bot);
  const targetIds = blockNames
    .map((n) => (registry.blocksByName[n] as { id?: number } | undefined)?.id)
    .filter((id): id is number => typeof id === "number");
  if (targetIds.length === 0) return [];

  const maxDistance = Math.min(96, Math.max(8, options.maxDistance ?? 48));
  const maxVeins = options.maxVeins ?? 10;
  const origin = bot.entity.position;
  const maxResults = Math.min(256, maxVeins * 24);
  const fastHits = scanMatchingBlockNamesFast(bot, new Set(blockNames), {
    maxDistance,
    maxResults,
  });
  const raw =
    fastHits !== null
      ? fastHits.map((h) => h.pos)
      : bot.findBlocks({
          matching: targetIds,
          maxDistance,
          count: maxResults,
        });
  if (raw.length === 0) return [];

  const pointMap = new Map<string, { pos: Vec3; name: string }>();
  for (const p of raw) {
    const key = formatBlockKey(p);
    if (options.excludeCoords?.has(key)) continue;
    const blk = bot.blockAt(p);
    if (!blk || !blockNames.includes(blk.name)) continue;
    pointMap.set(key, { pos: p.floored(), name: blk.name });
  }

  const visited = new Set<string>();
  const veins: OreVeinCluster[] = [];

  for (const [startKey, startEntry] of pointMap.entries()) {
    if (visited.has(startKey)) continue;
    const queue = [startEntry];
    visited.add(startKey);
    const members: Vec3[] = [];
    let exposed = false;
    let hasLava = false;
    let hasWater = false;

    while (queue.length > 0 && members.length < 48) {
      const cur = queue.shift()!;
      members.push(cur.pos);

      for (const [dx, dy, dz] of CARDINAL_6) {
        const nbPos = cur.pos.offset(dx, dy, dz);
        const nb = bot.blockAt(nbPos);
        if (!nb) continue;
        if (isAirBlock(nb.name)) exposed = true;
        if (nb.name === "lava") hasLava = true;
        if (nb.name === "water") hasWater = true;
      }

      // 26-connectivity joins diagonal ore blocks into one vein cleanly.
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            if (dx === 0 && dy === 0 && dz === 0) continue;
            const nPos = cur.pos.offset(dx, dy, dz);
            const nKey = formatBlockKey(nPos);
            if (visited.has(nKey)) continue;
            const found = pointMap.get(nKey);
            if (found) {
              visited.add(nKey);
              queue.push(found);
            }
          }
        }
      }
    }

    members.sort((a, b) => a.distanceTo(origin) - b.distanceTo(origin));
    const anchor = members[0]!;
    const rel = describeRelativeOffset(origin, anchor);
    veins.push({
      block: startEntry.name,
      count: members.length,
      anchor: toCoordObj(anchor),
      positions: members,
      distance_m: Number(anchor.distanceTo(origin).toFixed(1)),
      bearing: rel.bearing,
      dy: rel.dy,
      exposed,
      has_lava_hazard: hasLava,
      has_water_hazard: hasWater,
    });
  }

  // Prefer same-level reachable veins over distant deep caves, penalizing lava hazards.
  veins.sort((a, b) => {
    const dyA = Math.abs(a.anchor.y - origin.y);
    const dyB = Math.abs(b.anchor.y - origin.y);
    const scoreA = a.distance_m + dyA * 1.6 + (a.has_lava_hazard ? 8 : 0) - (a.exposed ? 3 : 0);
    const scoreB = b.distance_m + dyB * 1.6 + (b.has_lava_hazard ? 8 : 0) - (b.exposed ? 3 : 0);
    return scoreA - scoreB;
  });
  return veins.slice(0, maxVeins);
}

const VEIN_CACHE_TTL_MS = 2_500;
const VEIN_CACHE_MAX_MOVE_M = 4.0;

/**
 * Cached 48m deep ore-vein radar for zero-stall 5 Hz Cerebellum menu projection and mining.
 * Uses `scanMatchingBlockNamesFast` on real chunks and refreshes live mined blocks in O(veins).
 */
export function scanOreVeinsCached(
  bot: Bot,
  store: ObservationStore | undefined,
  blockNames: readonly string[],
  options: { maxDistance?: number; maxVeins?: number; excludeCoords?: ReadonlySet<string> } = {},
): OreVeinCluster[] {
  if (!bot.entity || blockNames.length === 0) return [];
  const targetSig = [...new Set(blockNames)].sort().join(",");
  const nowMs = Date.now();
  const here = bot.entity.position;
  const prev = store?.veinScanCache;

  if (
    store &&
    store.connection > 0 &&
    prev &&
    prev.connection === store.connection &&
    prev.world === store.world &&
    prev.targetSig === targetSig &&
    prev.origin.distanceTo(here) < VEIN_CACHE_MAX_MOVE_M &&
    nowMs - prev.atMs <= VEIN_CACHE_TTL_MS &&
    (prev.localBlockVersion === store.localBlockVersion || nowMs - prev.atMs < 350)
  ) {
    const allowedSet = new Set(blockNames);
    const liveVeins: OreVeinCluster[] = [];
    for (const v of prev.veins as OreVeinCluster[]) {
      const remaining = v.positions.filter((p) => {
        if (options.excludeCoords?.has(formatBlockKey(p))) return false;
        const b = bot.blockAt(p);
        return Boolean(b && allowedSet.has(b.name));
      });
      if (remaining.length === 0) continue;
      remaining.sort((a, b) => a.distanceTo(here) - b.distanceTo(here));
      const anchor = remaining[0]!;
      const rel = describeRelativeOffset(here, anchor);
      liveVeins.push({
        ...v,
        count: remaining.length,
        anchor: toCoordObj(anchor),
        anchor_ref: store.blockRef(anchor),
        positions: remaining,
        distance_m: Number(anchor.distanceTo(here).toFixed(1)),
        bearing: rel.bearing,
        dy: rel.dy,
      });
    }
    return liveVeins.slice(0, options.maxVeins ?? 10);
  }

  const veins = scanOreVeins(bot, blockNames, options).map((v) => ({
    ...v,
    anchor_ref: store ? store.blockRef(new Vec3(v.anchor.x, v.anchor.y, v.anchor.z)) : null,
  }));
  if (store && store.connection > 0) {
    store.veinScanCache = {
      connection: store.connection,
      world: store.world,
      targetSig,
      localBlockVersion: store.localBlockVersion,
      origin: here.clone(),
      atMs: nowMs,
      veins,
    };
  }
  return veins;
}

/**
 * Group connected logs by species. This observation alone cannot establish origin or ownership.
 */
export function scanTrunks(
  bot: Bot,
  logNames?: readonly string[],
  options: { maxDistance?: number; maxTrees?: number; excludeCoords?: ReadonlySet<string> } = {},
): TrunkCluster[] {
  if (!bot.entity) return [];
  const registry = getMinecraftRegistry(bot);
  const targetNames =
    logNames && logNames.length > 0
      ? logNames
      : Object.keys(registry.blocksByName).filter((n) => isLogBlock(n));
  const targetIds = targetNames
    .map((n) => (registry.blocksByName[n] as { id?: number } | undefined)?.id)
    .filter((id): id is number => typeof id === "number");
  if (targetIds.length === 0) return [];

  const maxDistance = Math.min(64, Math.max(8, options.maxDistance ?? 40));
  const maxTrees = options.maxTrees ?? 8;
  const origin = bot.entity.position;
  const raw = bot.findBlocks({ matching: targetIds, maxDistance, count: 256 });
  if (raw.length === 0) return [];

  const visited = new Set<string>();
  const trees: TrunkCluster[] = [];

  // Sort candidate logs bottom-up so each cluster anchors at the trunk base.
  const sorted = raw.map((p) => p.floored()).sort((a, b) => a.y - b.y || a.distanceTo(origin) - b.distanceTo(origin));

  for (const seed of sorted) {
    const seedKey = formatBlockKey(seed);
    if (visited.has(seedKey) || options.excludeCoords?.has(seedKey)) continue;
    const seedBlk = bot.blockAt(seed);
    if (!seedBlk || !isLogBlock(seedBlk.name)) continue;

    // BFS connected logs of the same wood species (up to 96 logs for a 2x2 giant spruce).
    const logType = seedBlk.name;
    const queue = [seed];
    visited.add(seedKey);
    const logs: Vec3[] = [];

    while (queue.length > 0 && logs.length < 96) {
      const cur = queue.shift()!;
      logs.push(cur);

      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            if (dx === 0 && dy === 0 && dz === 0) continue;
            const nPos = cur.offset(dx, dy, dz);
            const nKey = formatBlockKey(nPos);
            if (visited.has(nKey) || options.excludeCoords?.has(nKey)) continue;
            const nBlk = bot.blockAt(nPos);
            if (nBlk && nBlk.name === logType) {
              visited.add(nKey);
              queue.push(nPos);
            }
          }
        }
      }
    }

    if (logs.length === 0) continue;

    let minY = Infinity;
    let maxY = -Infinity;
    const baseXZ = new Set<string>();
    for (const p of logs) {
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    for (const p of logs) {
      if (p.y === minY) baseXZ.add(`${p.x},${p.z}`);
    }
    const baseCandidates = logs.filter((p) => p.y === minY).sort((a, b) => a.distanceTo(origin) - b.distanceTo(origin));
    const base = baseCandidates[0]!;
    logs.sort((a, b) => a.y - b.y || a.distanceTo(origin) - b.distanceTo(origin));

    const treeRel = describeRelativeOffset(origin, base);
    trees.push({
      block: logType,
      base: toCoordObj(base),
      top_y: maxY,
      log_count: logs.length,
      footprint_width: baseXZ.size >= 4 ? 2 : 1,
      positions: logs,
      distance_m: Number(base.distanceTo(origin).toFixed(1)),
      bearing: treeRel.bearing,
      dy: treeRel.dy,
    });
  }

  trees.sort((a, b) => a.distance_m - b.distance_m);
  return trees.slice(0, maxTrees);
}

/**
 * Finds the best safe solid standing ledge within scoop reach (`1.2m..3.8m`) of a stationary
 * fluid source block (`level === 0` or `powder_snow`).
 */
export function findSafeFluidStandPos(bot: Bot, sourcePos: Vec3): Vec3 | null {
  if (!bot.entity) return null;
  const origin = bot.entity.position;
  let best: { pos: Vec3; score: number } | null = null;
  for (let dx = -3; dx <= 3; dx++) {
    for (let dz = -3; dz <= 3; dz++) {
      if (dx === 0 && dz === 0) continue;
      for (let dy = -1; dy <= 2; dy++) {
        const cand = sourcePos.offset(dx, dy, dz);
        const eyeDist = cand.offset(0.5, 1.62, 0.5).distanceTo(sourcePos.offset(0.5, 0.5, 0.5));
        if (eyeDist < 1.25 || eyeDist > 4.1) continue;
        if (!isSafeStandPosition(bot, cand)) continue;
        // Prefer standing level with or slightly above a lava pool so the bot never steps in.
        const heightBonus = dy >= 0 && dy <= 1 ? -0.6 : 0.4;
        const score = cand.distanceTo(origin) + heightBonus;
        if (!best || score < best.score) {
          best = { pos: cand, score };
        }
      }
    }
  }
  return best?.pos ?? null;
}

/**
 * Scans loaded chunks for stationary fluid source blocks (`level === 0` water/lava or `powder_snow`)
 * that have an accessible, non-hazardous solid standing ledge nearby.
 */
export function scanFluidSources(
  bot: Bot,
  fluidName: "water" | "lava" | "powder_snow",
  options: { maxDistance?: number; maxResults?: number } = {},
): FluidSourceCandidate[] {
  if (!bot.entity) return [];
  const registry = getMinecraftRegistry(bot);
  const blockDef = registry.blocksByName[fluidName] as { id?: number } | undefined;
  if (!blockDef || typeof blockDef.id !== "number") return [];

  const maxDistance = Math.min(64, Math.max(8, options.maxDistance ?? 40));
  const maxResults = options.maxResults ?? 8;
  const origin = bot.entity.position;
  const raw = bot.findBlocks({
    matching: [blockDef.id],
    maxDistance,
    count: 160,
  });

  const candidates: FluidSourceCandidate[] = [];
  const seenCluster = new Set<string>();
  const sorted = raw.map((p) => p.floored()).sort((a, b) => a.distanceTo(origin) - b.distanceTo(origin));

  for (const pos of sorted) {
    if (candidates.length >= maxResults) break;
    const blk = bot.blockAt(pos);
    if (!blk || blk.name !== fluidName || !isFluidSourceBlock(blk)) continue;
    // De-duplicate dense pool tiles by 2x2 grid so we return diverse pool vantage points.
    const cellBucket = `${pos.x >> 1},${pos.y},${pos.z >> 1}`;
    if (seenCluster.has(cellBucket)) continue;
    const standPos = findSafeFluidStandPos(bot, pos);
    if (!standPos) continue;
    seenCluster.add(cellBucket);
    const fluidRel = describeRelativeOffset(origin, pos);
    candidates.push({
      fluid: fluidName,
      pos: toCoordObj(pos),
      stand_pos: toCoordObj(standPos),
      distance_m: Number(pos.distanceTo(origin).toFixed(1)),
      bearing: fluidRel.bearing,
      dy: fluidRel.dy,
    });
  }

  return candidates;
}

/** The protocol preflight and the action must agree on tool use versus attack. */
export function readHuntMethod(bot: Bot, target: string) {
  const { entityNames, extractItem, isDropQuery } = resolveMobTargetsForItemOrEntity(target);
  const tool = extractItem
    ? readCarriedItems(bot).find((item) => item.name === extractItem)
    : undefined;
  const requiresTool =
    !!extractItem && !resolveResourceRoutes(target).some((route) => route.kind === "hunt_mob");
  return {
    entityNames,
    isDropQuery,
    tool,
    missingTool: requiresTool && !tool ? extractItem : undefined,
  };
}

/** Selection by id, by species and final submission all use the same protection rules. */
export function isHuntablePrey(bot: Bot, entity: Bot["entity"], nonLethal = false): boolean {
  const name = entity.name?.toLowerCase();
  if (!name || !entity.isValid || entity === bot.entity || entity.type === "player" ||
      entity.username || NEVER_HUNT_ENTITIES.has(name)) return false;

  const meta = inspectAnimalProtectionMeta(entity);
  if (meta.isBaby) return false;
  if (nonLethal) return true;
  if (meta.hasCustomName || meta.isTamed || meta.isLeashed) return false;
  return !PASSIVE_PROTECTABLE_MOBS.has(name) || !isAnimalEnclosedInPen(bot, entity.position);
}

/**
 * Scans tracked entities for huntable or extractable prey matching `entityNames`, strictly
 * excluding named pets, tamed/leashed/baby animals, villagers, iron golems, and passive animals
 * enclosed in small player fence pens.
 */
export function scanHuntablePrey(
  bot: Bot,
  entityNames: readonly string[],
  options: { maxDistance?: number; maxResults?: number; extractItem?: string; allowNonLethalProtected?: boolean } = {},
): HuntablePreyCandidate[] {
  if (!bot.entity || entityNames.length === 0) return [];
  const origin = bot.entity.position;
  const maxDistance = Math.min(96, Math.max(8, options.maxDistance ?? 48));
  const maxResults = options.maxResults ?? 10;
  const targetSet = new Set(entityNames.map((n) => n.toLowerCase()));
  const candidates: HuntablePreyCandidate[] = [];

  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity || !entity.isValid || entity === bot.entity) continue;
    const name = entity.name?.toLowerCase() ?? "";
    if (!targetSet.has(name)) continue;
    const dist = entity.position.distanceTo(origin);
    if (dist > maxDistance) continue;

    if (!isHuntablePrey(bot, entity, options.allowNonLethalProtected)) continue;

    const preyRel = describeRelativeOffset(origin, entity.position);
    candidates.push({
      entity_id: entity.id,
      name,
      pos: {
        x: Math.floor(entity.position.x),
        y: Math.floor(entity.position.y),
        z: Math.floor(entity.position.z),
      },
      distance_m: Number(dist.toFixed(1)),
      bearing: preyRel.bearing,
      dy: preyRel.dy,
      ...(options.extractItem ? { extract_item: options.extractItem } : {}),
    });
  }

  candidates.sort((a, b) => a.distance_m - b.distance_m);
  return candidates.slice(0, maxResults);
}

/**
 * High-level unified radar entry point for `query(kind="resources", query=...)`.
 */
export function scanResourcesForQuery(
  bot: Bot,
  rawQuery: string,
  options: { maxDistance?: number; excludeCoords?: ReadonlySet<string> } = {},
): ResourceRadarSummary {
  const clean = rawQuery.trim().toLowerCase().replace(/^minecraft:/, "");
  const routes = clean ? [...resolveResourceRoutes(clean)] : [];
  const maxDistance = options.maxDistance ?? 48;

  const oreBlocks: string[] = [];
  const treeBlocks: string[] = [];
  const fluidNames: Array<"water" | "lava" | "powder_snow"> = [];
  const mobNames: string[] = [];
  let extractItem: string | undefined;

  for (const route of routes) {
    if (route.kind === "mine_vein" || route.kind === "mine_special" || route.kind === "mine_surface") {
      oreBlocks.push(route.sourceName);
    } else if (route.kind === "mine_tree") {
      treeBlocks.push(route.sourceName);
    } else if (
      route.kind === "scoop_fluid" &&
      (route.sourceName === "water" || route.sourceName === "lava" || route.sourceName === "powder_snow")
    ) {
      fluidNames.push(route.sourceName);
    } else if (route.kind === "hunt_mob" || route.kind === "entity_extract") {
      mobNames.push(route.sourceName);
      if (route.kind === "entity_extract" && route.requiredItem) {
        extractItem = route.requiredItem;
      }
    }
  }

  // Also allow querying a mob name directly (e.g. query="skeleton" or "cow").
  if (mobNames.length === 0 && clean) {
    const resolved = resolveMobTargetsForItemOrEntity(clean);
    if (!resolved.isDropQuery) {
      // Only treat as mob query if matching entity exists or no block matches.
      const registry = getMinecraftRegistry(bot);
      if (!registry.blocksByName[clean] && registry.entitiesByName?.[clean]) {
        mobNames.push(clean);
      }
    }
  }

  const veins =
    oreBlocks.length > 0
      ? scanOreVeins(bot, [...new Set(oreBlocks)], { maxDistance, excludeCoords: options.excludeCoords })
      : [];
  const trees =
    treeBlocks.length > 0
      ? scanTrunks(bot, [...new Set(treeBlocks)], { maxDistance, excludeCoords: options.excludeCoords })
      : [];
  const fluids = [...new Set(fluidNames)].flatMap((f) =>
    scanFluidSources(bot, f, { maxDistance, maxResults: 5 }),
  );
  const prey =
    mobNames.length > 0
      ? scanHuntablePrey(bot, [...new Set(mobNames)], {
          maxDistance,
          extractItem,
          allowNonLethalProtected: Boolean(extractItem),
        })
      : [];

  const hints: string[] = [];
  const currentDim = String(bot.game?.dimension ?? "").toLowerCase().replace(/^minecraft:/, "");
  const currentY = Math.floor(bot.entity?.position?.y ?? 64);

  if (veins.length === 0 && trees.length === 0 && fluids.length === 0 && prey.length === 0) {
    for (const r of routes) {
      if (r.dimensionHint && currentDim && r.dimensionHint !== currentDim) {
        hints.push(`'${clean}' spawns in '${r.dimensionHint}', not '${currentDim}'.`);
      } else if (r.optimalYRange && (currentY < r.optimalYRange[0] - 12 || currentY > r.optimalYRange[1] + 12)) {
        hints.push(
          `'${r.sourceName}' generates best between Y=${r.optimalYRange[0]}..${r.optimalYRange[1]} (you are at Y=${currentY}).`,
        );
      }
      if (r.note) hints.push(r.note);
    }
    if (hints.length === 0 && clean) {
      hints.push(`No '${clean}' sources observed within ${maxDistance}m of current loaded chunks.`);
    }
  }

  return {
    query: clean,
    routes,
    veins,
    trees,
    fluids,
    prey,
    hints: [...new Set(hints)],
  };
}
