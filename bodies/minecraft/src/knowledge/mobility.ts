/**
 * `knowledge/mobility.ts` — Pure static Java 1.21.4 mobility, vehicle/mount physics,
 * Ender Pearl discrete-tick ballistics, Elytra flight guidance, 3D climbable/entrapment
 * block taxonomies, and Overworld <-> Nether 8:1 coordinate projection.
 *
 * Boundary: Static game knowledge only. NEVER calls live world queries (`bot.blockAt`, etc.).
 */

import { isBuiltBlockName, isProtectedClearBlock } from "./blocks.js";

export type VehicleControlKind =
  | "boat"
  | "horse_like"
  | "strider"
  | "pig"
  | "minecart"
  | "passenger_only";

export interface VehicleControlProfile {
  kind: VehicleControlKind;
  requiresSaddle: boolean;
  requiresTame: boolean;
  boostItem: string | null;
  maxWaterSpeed: number;
  maxLandSpeed: number;
  maxIceSpeed: number;
  canJump: boolean;
  isChestVariant: boolean;
}

export interface DecodedMountFlags {
  tamed: boolean;
  saddled: boolean;
  chested: boolean;
  boostTime: number;
  suffocating: boolean;
}

/** True for all 18 Java 1.21.4 boat/raft entity names (e.g. `oak_boat`, `bamboo_raft`, `pale_oak_chest_boat`). */
export function isBoatEntityName(name: string | null | undefined): boolean {
  if (!name) return false;
  return (
    name === "boat" ||
    name === "chest_boat" ||
    name.endsWith("_boat") ||
    name.endsWith("_chest_boat") ||
    name.endsWith("_raft") ||
    name.endsWith("_chest_raft")
  );
}

/** True for any carryable Java 1.21.4 boat or raft inventory item. */
export function isBoatItemName(name: string | null | undefined): boolean {
  return isBoatEntityName(name);
}

/** True for rideable rail minecarts (`minecart`, `chest_minecart`, etc.). */
export function isMinecartEntityName(name: string | null | undefined): boolean {
  if (!name) return false;
  return name === "minecart" || name.endsWith("_minecart");
}

/** Classifies a rideable entity's 1.21.4 physics and control contract. */
export function getVehicleControlProfile(entityName: string | null | undefined): VehicleControlProfile {
  const name = (entityName ?? "").toLowerCase();
  if (isBoatEntityName(name)) {
    return {
      kind: "boat",
      requiresSaddle: false,
      requiresTame: false,
      boostItem: null,
      maxWaterSpeed: 0.39, // Vanilla water cruise ~7.8 b/s (stays safely inside Paper anti-cheat envelope)
      maxLandSpeed: 0.08,
      maxIceSpeed: 0.92,
      canJump: false,
      isChestVariant: name.includes("chest_"),
    };
  }
  if (name === "horse" || name === "donkey" || name === "mule" || name === "camel") {
    return {
      kind: "horse_like",
      requiresSaddle: true,
      requiresTame: true,
      boostItem: null,
      maxWaterSpeed: 0.14,
      maxLandSpeed: 0.42, // ~8.4 b/s safe median horse speed
      maxIceSpeed: 0.42,
      canJump: true,
      isChestVariant: name === "donkey" || name === "mule",
    };
  }
  if (name === "strider") {
    return {
      kind: "strider",
      requiresSaddle: true,
      requiresTame: false,
      boostItem: "warped_fungus_on_a_stick",
      maxWaterSpeed: 0.12,
      maxLandSpeed: 0.24,
      maxIceSpeed: 0.24,
      canJump: false,
      isChestVariant: false,
    };
  }
  if (name === "pig") {
    return {
      kind: "pig",
      requiresSaddle: true,
      requiresTame: false,
      boostItem: "carrot_on_a_stick",
      maxWaterSpeed: 0.1,
      maxLandSpeed: 0.22,
      maxIceSpeed: 0.22,
      canJump: false,
      isChestVariant: false,
    };
  }
  if (name === "minecart") {
    return {
      kind: "minecart",
      requiresSaddle: false,
      requiresTame: false,
      boostItem: null,
      maxWaterSpeed: 0.05,
      maxLandSpeed: 0.4,
      maxIceSpeed: 0.4,
      canJump: false,
      isChestVariant: false,
    };
  }
  return {
    kind: "passenger_only",
    requiresSaddle: false,
    requiresTame: false,
    boostItem: null,
    maxWaterSpeed: 0,
    maxLandSpeed: 0,
    maxIceSpeed: 0,
    canJump: false,
    isChestVariant: false,
  };
}

/**
 * Decodes exact Java 1.21.4 tame/saddle/chest/boost metadata from an entity's `metadata` array
 * using its registry `metadataKeys` (e.g. `AbstractHorse.flags` 0x02=tamed, 0x04=saddled;
 * `strider`/`pig` boolean `saddle`).
 */
export function decodeMountMetadataFlags(
  entityName: string,
  metadata: ReadonlyArray<unknown> | undefined,
  metadataKeys: ReadonlyArray<string> | undefined,
): DecodedMountFlags {
  const profile = getVehicleControlProfile(entityName);
  const out: DecodedMountFlags = {
    tamed: !profile.requiresTame,
    saddled: !profile.requiresSaddle,
    chested: false,
    boostTime: 0,
    suffocating: false,
  };
  if (!Array.isArray(metadata) || !Array.isArray(metadataKeys) || metadataKeys.length === 0) {
    return out;
  }

  const readField = (field: string): unknown => {
    const idx = metadataKeys.indexOf(field);
    return idx >= 0 ? metadata[idx] : undefined;
  };

  if (profile.kind === "horse_like") {
    const flags = readField("flags");
    if (typeof flags === "number") {
      out.tamed = (flags & 0x02) !== 0;
      out.saddled = (flags & 0x04) !== 0;
    }
    const chest = readField("chest");
    if (typeof chest === "boolean") out.chested = chest;
  } else if (profile.kind === "strider" || profile.kind === "pig") {
    const saddle = readField("saddle");
    if (typeof saddle === "boolean") out.saddled = saddle;
    const boostTime = readField("boost_time");
    if (typeof boostTime === "number") out.boostTime = boostTime;
    const suffocating = readField("suffocating");
    if (typeof suffocating === "boolean") out.suffocating = suffocating;
  }
  return out;
}

/** Blocks supporting vertical climbing or buoyancy lift in Java 1.21.4. */
export const CLIMBABLE_BLOCK_NAMES = new Set([
  "ladder",
  "vine",
  "twisting_vines",
  "twisting_vines_plant",
  "weeping_vines",
  "weeping_vines_plant",
  "cave_vines",
  "cave_vines_plant",
  "scaffolding",
]);

export const ICE_SLIPPERY_BLOCK_NAMES = new Set(["ice", "packed_ice", "blue_ice", "frosted_ice"]);

const RAIL_BLOCK_NAMES = new Set([
  "rail",
  "powered_rail",
  "detector_rail",
  "activator_rail",
]);

export const PORTAL_BLOCK_NAMES = new Set(["nether_portal", "end_portal", "end_gateway"]);

/**
 * L2 Suffocation / Entanglement soft blocks: if the avatar's own head or feet collide inside
 * these natural blocks (e.g. falling gravel cave-in, dense tree canopy, cobweb, powder snow),
 * immediate 1-2 block self-rescue is unconditionally safe.
 */
const SOFT_ENTRAPMENT_BLOCK_NAMES = new Set([
  "gravel",
  "sand",
  "red_sand",
  "suspicious_sand",
  "suspicious_gravel",
  "powder_snow",
  "cobweb",
  "snow",
  "snow_block",
]);

export function isSoftEntrapmentBlock(blockName: string | null | undefined): boolean {
  if (!blockName) return false;
  return SOFT_ENTRAPMENT_BLOCK_NAMES.has(blockName) || blockName.endsWith("_leaves");
}

const NON_SUFFOCATING_PARTIAL_EXACT = new Set([
  "iron_bars",
  "chain",
  "ladder",
  "scaffolding",
  "chest",
  "trapped_chest",
  "ender_chest",
  "barrel",
  "lantern",
  "soul_lantern",
  "torch",
  "soul_torch",
  "redstone_torch",
  "lever",
  "glass",
  "tinted_glass",
  "ice",
  "packed_ice",
  "blue_ice",
  "frosted_ice",
  "slime_block",
  "honey_block",
  "bamboo",
  "bell",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "grindstone",
  "stonecutter",
  "lectern",
  "composter",
  "cauldron",
  "water_cauldron",
  "lava_cauldron",
  "powder_snow_cauldron",
  "hopper",
  "brewing_stand",
  "enchanting_table",
  "campfire",
  "soul_campfire",
  "farmland",
  "dirt_path",
  "soul_sand",
  "daylight_detector",
  "end_rod",
  "lightning_rod",
  "flower_pot",
  "cake",
  "beacon",
  "conduit",
  "decorated_pot",
]);

const NON_SUFFOCATING_PARTIAL_SUFFIXES: readonly string[] = [
  "_door",
  "_trapdoor",
  "_stairs",
  "_slab",
  "_fence",
  "_fence_gate",
  "_wall",
  "_pane",
  "_sign",
  "_hanging_sign",
  "_carpet",
  "_bed",
  "_button",
  "_pressure_plate",
  "_stained_glass",
  "_glass_pane",
  "_banner",
  "_head",
  "_skull",
  "_candle",
  "_anvil",
  "_amethyst_bud",
  "_amethyst_cluster",
];

/**
 * True when `blockName` at the avatar's head cell actually causes Minecraft suffocation or
 * entanglement — explicitly excluding doors, stairs, slabs, fences, panes, glass, and partial
 * blocks that Mineflayer reports with `boundingBox === "block"` but NEVER suffocate a player.
 * Shared 1:1 by `observation/read/self.ts` and `action/skills/mobility/entrapment.ts`.
 */
export function isSuffocatingHeadBlock(
  blockName: string | null | undefined,
  boundingBox?: string | null,
): boolean {
  if (!blockName) return false;
  if (isSoftEntrapmentBlock(blockName)) return true;
  if (boundingBox !== "block") return false;
  if (NON_SUFFOCATING_PARTIAL_EXACT.has(blockName)) return false;
  if (NON_SUFFOCATING_PARTIAL_SUFFIXES.some((s) => blockName.endsWith(s))) return false;
  return true;
}

const RAW_NATURAL_TERRAIN_EXACT = new Set([
  "stone",
  "deepslate",
  "dirt",
  "coarse_dirt",
  "rooted_dirt",
  "grass_block",
  "podzol",
  "mycelium",
  "mud",
  "clay",
  "gravel",
  "sand",
  "red_sand",
  "sandstone",
  "red_sandstone",
  "terracotta",
  "tuff",
  "calcite",
  "dripstone_block",
  "granite",
  "diorite",
  "andesite",
  "netherrack",
  "crimson_nylium",
  "warped_nylium",
  "basalt",
  "smooth_basalt",
  "blackstone",
  "soul_sand",
  "soul_soil",
  "snow",
  "snow_block",
  "powder_snow",
  "ice",
  "packed_ice",
  "blue_ice",
  "end_stone",
  "cobweb",
  "moss_block",
  "sculk",
]);

/**
 * L3 Sealed-Cavity natural cave/nether terrain classifier: strictly disjoint from `isBuiltBlockName`
 * and `isProtectedClearBlock` so topological zero-exit cave escape can safely dig a 1x2 staircase
 * out of natural caves/Nether pockets while NEVER auto-breaking planks, bricks, glass, doors,
 * containers, beds, or redstone.
 */
export function isRawNaturalTerrainBlock(blockName: string | null | undefined): boolean {
  if (!blockName) return false;
  if (isBuiltBlockName(blockName) || isProtectedClearBlock(blockName)) return false;
  if (RAW_NATURAL_TERRAIN_EXACT.has(blockName)) return true;
  if (blockName.endsWith("_leaves") || blockName.endsWith("_terracotta")) return true;
  return false;
}

const NEVER_TUNNEL_SPECIAL_BLOCKS = new Set([
  "budding_amethyst",
  "spawner",
  "trial_spawner",
  "vault",
  "reinforced_deepslate",
  "bedrock",
  "barrier",
  "end_portal_frame",
  "end_portal",
  "nether_portal",
]);

/**
 * Blocks a 3D subterranean mining tunnel may safely excavate: natural rock/soil/terracotta strata
 * plus minable ores/geode shells — strictly excluding player-built blocks, protected containers/
 * stations, spawners, budding amethyst, and undiggable bedrock.
 */
export function isMineTunnelDiggableBlock(blockName: string | null | undefined): boolean {
  if (!blockName || NEVER_TUNNEL_SPECIAL_BLOCKS.has(blockName)) return false;
  if (isBuiltBlockName(blockName) || isProtectedClearBlock(blockName)) return false;
  if (isRawNaturalTerrainBlock(blockName)) return true;
  return (
    blockName.endsWith("_ore") ||
    blockName === "ancient_debris" ||
    blockName === "amethyst_block" ||
    blockName === "calcite" ||
    blockName === "smooth_basalt" ||
    blockName === "raw_iron_block" ||
    blockName === "raw_copper_block" ||
    blockName === "raw_gold_block"
  );
}

/** Gravity-affected ceiling blocks that can collapse on top of a staircase digger. */
export const FALLING_GRAVITY_BLOCKS = new Set([
  "sand",
  "red_sand",
  "gravel",
  "suspicious_sand",
  "suspicious_gravel",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "pointed_dripstone",
]);

/** Preferred disposable materials for temporary pillaring/bridging (`scaffolding` breaks in 1 tick!). */
const TEMPORARY_TRAVERSAL_MATERIALS: readonly string[] = [
  "scaffolding",
  "dirt",
  "netherrack",
  "coarse_dirt",
  "cobblestone",
  "cobbled_deepslate",
  "sandstone",
  "terracotta",
  "stone",
  "andesite",
  "diorite",
  "granite",
  "tuff",
  "blackstone",
  "basalt",
  "end_stone",
];

/** Non-flammable, non-gravity solid blocks safe for subterranean lava/ravine bridging. */
export const SOLID_BRIDGE_MATERIALS: readonly string[] = [
  "cobblestone",
  "cobbled_deepslate",
  "stone",
  "deepslate",
  "terracotta",
  "andesite",
  "diorite",
  "granite",
  "tuff",
  "netherrack",
  "blackstone",
  "basalt",
  "sandstone",
  "red_sandstone",
  "dirt",
  "coarse_dirt",
  "end_stone",
];

/** Selects the best non-flammable, non-gravity solid block for subterranean bridging (respecting `reserve`). */
export function getBestSolidBridgeMaterial(
  counts: Readonly<Record<string, number>>,
  reserve?: Readonly<Record<string, number>>,
): string | null {
  for (const name of SOLID_BRIDGE_MATERIALS) {
    const avail = (counts[name] ?? 0) - (reserve?.[name] ?? 0);
    if (avail > 0) return name;
  }
  return null;
}

/** Selects the highest-priority disposable traversal block present in `counts` (respecting `reserve`). */
export function getBestTemporaryTraversalMaterial(
  counts: Readonly<Record<string, number>>,
  reserve?: Readonly<Record<string, number>>,
): string | null {
  for (const name of TEMPORARY_TRAVERSAL_MATERIALS) {
    const avail = (counts[name] ?? 0) - (reserve?.[name] ?? 0);
    if (avail > 0) return name;
  }
  return null;
}

// =============================================================================
// Java 1.21.4 Discrete-Tick Ender Pearl Ballistics (`v0 = 1.5, drag = 0.99, g = -0.03`)
// =============================================================================

export interface EnderPearlSolution {
  yaw: number;
  pitch: number;
  flightTicks: number;
  missDistance: number;
  predictedLanding: { x: number; y: number; z: number };
  arcSamples: Array<{ x: number; y: number; z: number }>;
}

const PEARL_INITIAL_SPEED = 1.5;
const PEARL_DRAG = 0.99;
const PEARL_GRAVITY = 0.03;

function simulatePearlArc(
  shooterEye: { x: number; y: number; z: number },
  yaw: number,
  pitch: number,
  target: { x: number; y: number; z: number },
  maxTicks = 95,
): {
  bestDist: number;
  bestTick: number;
  bestPoint: { x: number; y: number; z: number };
  samples: Array<{ x: number; y: number; z: number }>;
} {
  const cosP = Math.cos(pitch);
  let vx = -Math.sin(yaw) * cosP * PEARL_INITIAL_SPEED;
  let vy = Math.sin(pitch) * PEARL_INITIAL_SPEED;
  let vz = -Math.cos(yaw) * cosP * PEARL_INITIAL_SPEED;
  let x = shooterEye.x;
  let y = shooterEye.y;
  let z = shooterEye.z;

  let bestDist = Number.POSITIVE_INFINITY;
  let bestTick = 0;
  let bestPoint = { x, y, z };
  const rawSamples: Array<{ x: number; y: number; z: number }> = [];

  for (let tick = 1; tick <= maxTicks; tick++) {
    x += vx;
    y += vy;
    z += vz;
    rawSamples.push({ x, y, z });
    const dist = Math.hypot(x - target.x, y - target.y, z - target.z);
    if (dist < bestDist) {
      bestDist = dist;
      bestTick = tick;
      bestPoint = { x, y, z };
    }
    if (y < target.y - 6 && vy < 0) break;
    vx *= PEARL_DRAG;
    vy = vy * PEARL_DRAG - PEARL_GRAVITY;
    vz *= PEARL_DRAG;
  }

  return {
    bestDist,
    bestTick,
    bestPoint,
    samples: rawSamples.slice(0, Math.max(1, bestTick)),
  };
}

/**
 * Solves exact Java 1.21.4 discrete-tick Ender Pearl aim `(yaw, pitch)` to land on `targetPos`.
 * Prefers the flatter, faster lower-arc solution when unobstructed, and automatically elevates
 * to a clear high lobbed arc when `isPointBlocked` reports a cliff lip or obstacle on the low arc.
 */
export function solveEnderPearlTrajectory(input: {
  shooterEye: { x: number; y: number; z: number };
  targetPos: { x: number; y: number; z: number };
  isPointBlocked?: (pt: { x: number; y: number; z: number }) => boolean;
}): EnderPearlSolution | null {
  const dx = input.targetPos.x - input.shooterEye.x;
  const dy = input.targetPos.y - input.shooterEye.y;
  const dz = input.targetPos.z - input.shooterEye.z;
  const horiz = Math.hypot(dx, dz);
  if (horiz < 3.5 || horiz > 54) return null;

  const yaw = Math.atan2(-dx, -dz);
  const directPitch = Math.atan2(dy, horiz);

  const isArcClear = (samples: ReadonlyArray<{ x: number; y: number; z: number }>): boolean => {
    if (!input.isPointBlocked) return true;
    // Check interior trajectory samples (skipping launch eye and final landing cell).
    for (let i = 1; i < Math.max(1, samples.length - 1); i++) {
      const pt = samples[i]!;
      const distToTarget = Math.hypot(
        pt.x - input.targetPos.x,
        pt.y - input.targetPos.y,
        pt.z - input.targetPos.z,
      );
      if (distToTarget <= 1.25) break;
      if (input.isPointBlocked(pt)) return false;
    }
    return true;
  };

  const candidates: EnderPearlSolution[] = [];
  const minPitch = Math.max(-1.15, directPitch - 0.15);
  const maxPitch = Math.min(1.42, Math.max(directPitch + 1.05, 1.32));

  // Coarse 1.5-degree sweep across BOTH low and high arcs!
  for (let p = minPitch; p <= maxPitch; p += 0.025) {
    const sim = simulatePearlArc(input.shooterEye, yaw, p, input.targetPos);
    if (sim.bestDist <= 2.2) {
      candidates.push({
        yaw,
        pitch: p,
        flightTicks: sim.bestTick,
        missDistance: sim.bestDist,
        predictedLanding: sim.bestPoint,
        arcSamples: sim.samples,
      });
    }
  }
  if (candidates.length === 0) return null;

  // Cluster into distinct local minima (typically low fast arc and high lobbed arc), refine each.
  const refinedAll: EnderPearlSolution[] = [];
  for (const cand of candidates) {
    // Refine locally around each distinct pitch neighborhood (>= 0.12 rad apart).
    if (refinedAll.some((r) => Math.abs(r.pitch - cand.pitch) < 0.12)) continue;
    let refined = cand;
    for (let delta = -0.04; delta <= 0.04; delta += 0.004) {
      const p = Math.max(-Math.PI / 2 + 0.05, Math.min(Math.PI / 2 - 0.05, cand.pitch + delta));
      const sim = simulatePearlArc(input.shooterEye, yaw, p, input.targetPos);
      if (sim.bestDist < refined.missDistance) {
        refined = {
          yaw,
          pitch: p,
          flightTicks: sim.bestTick,
          missDistance: sim.bestDist,
          predictedLanding: sim.bestPoint,
          arcSamples: sim.samples,
        };
      }
    }
    if (refined.missDistance <= 1.25) {
      refinedAll.push(refined);
    }
  }
  if (refinedAll.length === 0) return null;

  // Prefer the fastest unobstructed arc; if none clear obstacles, return null when obstacle check supplied.
  refinedAll.sort((a, b) => a.flightTicks - b.flightTicks);
  for (const sol of refinedAll) {
    if (isArcClear(sol.arcSamples)) return sol;
  }
  return input.isPointBlocked ? null : refinedAll[0]!;
}

// =============================================================================
// Java 1.21.4 Elytra Flight Control & Firework Safety
// =============================================================================

export const ELYTRA_MAX_DURABILITY = 432;
export const ELYTRA_MIN_TAKEOFF_DURABILITY = 21;
export const ELYTRA_ABORT_DURABILITY = 12;

/**
 * Returns remaining usable durability points for an Elytra item (`0..432`).
 * Supports both raw Mineflayer items (`maxDurability`/`durabilityUsed`) and decoded `ItemRichInfo`.
 */
export function getElytraRemainingDurability(
  item:
    | {
        name?: string;
        maxDurability?: number;
        durabilityUsed?: number;
        durability_pct?: number;
        componentMap?: Map<string, { type?: string; data?: unknown }>;
        components?: Array<{ type?: string; data?: unknown }> | Record<string, unknown>;
      }
    | null
    | undefined,
): number {
  if (!item || item.name !== "elytra") return 0;
  const max =
    typeof item.maxDurability === "number" && item.maxDurability > 0
      ? item.maxDurability
      : ELYTRA_MAX_DURABILITY;
  if (typeof item.durabilityUsed === "number") {
    return Math.max(0, max - item.durabilityUsed);
  }
  const compDamage =
    item.componentMap?.get("damage")?.data ??
    (Array.isArray(item.components)
      ? item.components.find((c) => c?.type === "damage")?.data
      : item.components && typeof item.components === "object"
        ? (item.components as Record<string, unknown>)["damage"]
        : undefined);
  if (typeof compDamage === "number" && Number.isFinite(compDamage)) {
    return Math.max(0, max - compDamage);
  }
  if (typeof item.durability_pct === "number") {
    return Math.max(0, Math.round((item.durability_pct / 100) * ELYTRA_MAX_DURABILITY));
  }
  return ELYTRA_MAX_DURABILITY;
}

/**
 * Strictly validates that a `firework_rocket` has ZERO explosive stars (`has_explosions === false`),
 * preventing lethal mid-air self-damage during Elytra boosts.
 */
export function isSafeElytraFirework(
  item:
    | {
        name?: string;
        firework?: { flight_duration: number; has_explosions: boolean };
        componentMap?: Map<string, { type?: string; data?: unknown }>;
        components?:
          | Record<string, unknown>
          | Array<{ type?: string; data?: unknown }>;
        nbt?: { value?: { Fireworks?: { value?: { Explosions?: { value?: { value?: unknown[] } } } } } };
      }
    | null
    | undefined,
  richInfo?: { firework?: { flight_duration: number; has_explosions: boolean } } | null,
): boolean {
  if (!item || item.name !== "firework_rocket") return false;
  if (richInfo?.firework) {
    return !richInfo.firework.has_explosions;
  }
  if (item.firework) {
    return !item.firework.has_explosions;
  }
  const arrayComp = Array.isArray(item.components)
    ? (item.components.find((c) => c?.type === "fireworks")?.data as Record<string, unknown> | undefined)
    : undefined;
  const recordComp =
    !Array.isArray(item.components) && item.components
      ? (item.components["fireworks"] as Record<string, unknown> | undefined)
      : undefined;
  const rawComp =
    (item.componentMap?.get("fireworks")?.data as Record<string, unknown> | undefined) ??
    arrayComp ??
    recordComp;
  if (rawComp && typeof rawComp === "object") {
    const explosions = rawComp["explosions"];
    if (Array.isArray(explosions) && explosions.length > 0) return false;
  }
  const legacyExpl = item.nbt?.value?.Fireworks?.value?.Explosions?.value?.value;
  if (Array.isArray(legacyExpl) && legacyExpl.length > 0) return false;
  return true;
}

export interface ElytraGuidanceInput {
  pos: { x: number; y: number; z: number };
  vel: { x: number; y: number; z: number };
  target: { x: number; y: number; z: number };
  groundYBelow: number;
  forwardObstacleDistance: number | null;
  remainingDurability: number;
  hasSafeFireworks: boolean;
  msSinceLastBoost: number;
}

export interface ElytraGuidanceOutput {
  phase: "climb" | "cruise" | "pull_up" | "spiral_land" | "emergency_land";
  yaw: number;
  pitch: number;
  shouldBoost: boolean;
}

/**
 * Pure closed-loop Elytra flight guidance law:
 * - Pulls up immediately on forward terrain obstacle (`<= 14m`).
 * - Enters low-durability emergency landing when `remainingDurability <= 12`.
 * - Enters gentle spiral deceleration within `24m` of destination to touch down at `< 0.45 b/tick` (0 HP damage).
 * - Cruises at optimal `-0.07 rad` glide ratio and fires clean firework boosts only when speed/altitude drop.
 */
export function computeElytraGuidance(input: ElytraGuidanceInput): ElytraGuidanceOutput {
  const dx = input.target.x - input.pos.x;
  const dz = input.target.z - input.pos.z;
  const horizDist = Math.hypot(dx, dz);
  const directYaw = Math.atan2(-dx, -dz);
  const horizSpeed = Math.hypot(input.vel.x, input.vel.z);
  const agl = input.pos.y - input.groundYBelow;
  const cruiseFloorY = Math.max(input.groundYBelow + 18, input.target.y + 14);

  if (input.remainingDurability <= ELYTRA_ABORT_DURABILITY) {
    return {
      phase: "emergency_land",
      yaw: directYaw + (horizSpeed > 0.5 ? 0.55 : 0),
      pitch: horizSpeed > 0.6 ? 0.28 : -0.08,
      shouldBoost: false,
    };
  }

  if (input.forwardObstacleDistance !== null && input.forwardObstacleDistance <= 14) {
    return {
      phase: "pull_up",
      yaw: directYaw + 0.35,
      pitch: 0.48, // Pitch UP strongly to clear cliff/tree!
      shouldBoost: input.hasSafeFireworks && input.msSinceLastBoost >= 1_200 && horizSpeed < 1.1,
    };
  }

  if (horizDist <= 34) {
    // Spiral deceleration flare: circle tightly above pad to bleed altitude safely, then flare <=4m for 0-HP touchdown.
    const spiralYaw = horizDist > 9 ? directYaw + 0.65 : directYaw + 1.25;
    const flarePitch =
      agl <= 4.5 && horizSpeed > 0.42
        ? 0.34 // Final landing flare slows horizontal impact speed to 0 HP damage!
        : agl > 8
          ? -0.32
          : -0.14;
    return {
      phase: "spiral_land",
      yaw: spiralYaw,
      pitch: flarePitch,
      shouldBoost: false,
    };
  }

  if (input.pos.y < cruiseFloorY) {
    return {
      phase: "climb",
      yaw: directYaw,
      pitch: 0.38, // Pitch up +22 deg for steep climb!
      shouldBoost: input.hasSafeFireworks && input.msSinceLastBoost >= 1_350,
    };
  }

  const needBoost =
    input.hasSafeFireworks &&
    input.msSinceLastBoost >= 1_800 &&
    (horizSpeed < 0.85 || input.vel.y < -0.35);

  return {
    phase: "cruise",
    yaw: directYaw,
    pitch: needBoost ? 0.12 : -0.07, // Optimal ~4 deg nose-down glide ratio
    shouldBoost: needBoost,
  };
}

// =============================================================================
// Overworld <-> Nether 8:1 Coordinate Projection
// =============================================================================

function normalizeDimensionKey(dimension: string | null | undefined): "overworld" | "the_nether" | "the_end" | "other" {
  const lower = String(dimension ?? "overworld").toLowerCase();
  if (lower.includes("nether")) return "the_nether";
  if (lower.includes("end")) return "the_end";
  if (lower.includes("overworld") || lower === "world" || lower === "") return "overworld";
  return "other";
}

/** Projects equivalent portal link coordinates between Overworld and Nether using Minecraft's exact 8:1 scale. */
export function projectCrossDimensionCoords(
  pos: { x: number; y: number; z: number },
  fromDimension: string | null | undefined,
  toDimension: string | null | undefined,
): { x: number; y: number; z: number } | null {
  const from = normalizeDimensionKey(fromDimension);
  const to = normalizeDimensionKey(toDimension);
  if (from === "overworld" && to === "the_nether") {
    return {
      x: Math.round(pos.x / 8),
      y: Math.max(32, Math.min(120, Math.round(pos.y))),
      z: Math.round(pos.z / 8),
    };
  }
  if (from === "the_nether" && to === "overworld") {
    return {
      x: Math.round(pos.x * 8),
      y: Math.max(62, Math.min(256, Math.round(pos.y))),
      z: Math.round(pos.z * 8),
    };
  }
  return null;
}
