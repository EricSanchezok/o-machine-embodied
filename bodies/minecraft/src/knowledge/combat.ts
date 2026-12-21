/**
 * `knowledge/combat.ts` — Pure static Minecraft Java 1.21.4 combat physics, discrete-tick
 * ballistic solver, incoming-projectile impact predictor, enchantment-aware weapon/armor
 * scoring, mob counter-tactics profiles, consumables, and dimension-safe fall cushions.
 *
 * Boundary: static game math & tables ONLY. Zero live world or bot block queries.
 */

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface ProjectilePhysicsSpec {
  initialSpeed: number;
  drag: number;
  gravity: number;
  maxTicks: number;
}

export const PROJECTILE_PHYSICS_1_21_4: Readonly<Record<string, ProjectilePhysicsSpec>> = {
  bow: { initialSpeed: 3.0, drag: 0.99, gravity: 0.05, maxTicks: 80 },
  crossbow: { initialSpeed: 3.15, drag: 0.99, gravity: 0.05, maxTicks: 80 },
  trident: { initialSpeed: 2.5, drag: 0.99, gravity: 0.05, maxTicks: 70 },
  arrow: { initialSpeed: 3.0, drag: 0.99, gravity: 0.05, maxTicks: 80 },
  spectral_arrow: { initialSpeed: 3.0, drag: 0.99, gravity: 0.05, maxTicks: 80 },
  fireball: { initialSpeed: 1.0, drag: 0.95, gravity: 0.0, maxTicks: 60 },
  small_fireball: { initialSpeed: 1.0, drag: 0.95, gravity: 0.0, maxTicks: 60 },
  breeze_wind_charge: { initialSpeed: 1.5, drag: 1.0, gravity: 0.0, maxTicks: 60 },
  wind_charge: { initialSpeed: 1.5, drag: 1.0, gravity: 0.0, maxTicks: 60 },
  wither_skull: { initialSpeed: 1.0, drag: 0.95, gravity: 0.0, maxTicks: 60 },
  potion: { initialSpeed: 0.5, drag: 0.99, gravity: 0.05, maxTicks: 40 },
};

/** Java 1.21.4 creeper safe fuse-reset radius (>7 blocks). */
export const CREEPER_DEFUSE_DISTANCE = 7.4;
export const CREEPER_BLAST_RADIUS = 6;
export const CREEPER_FUSE_TICKS = 30;
export const SHIELD_BRACE_LIMIT_MS = 650;
export const SHIELD_RAISE_TICKS = 5;

// The first active-hand report already accounts for a tick of the draw.
// Speed in blocks per tick for a mob-fired arrow.
const BOW_DRAW_TICKS = 20;
const ARCHER_ARROW_SPEED = 1.6;

export function bowReleaseInMs(elapsedMs: number, tickMs: number) {
  const remaining = (BOW_DRAW_TICKS - 1) * tickMs - elapsedMs;
  return elapsedMs >= 0 && remaining >= 0 ? Math.round(remaining) : undefined;
}

/** Budget one tick for sampling and one for applying the input. A short hold
 * covers the expected flight even after the active-hand flag clears. */
export function bowBraceWindow(
  releaseAtMs: number,
  distance: number,
  tickMs: number,
  roundTripMs: number,
) {
  const lead = (SHIELD_RAISE_TICKS + 2) * tickMs + Math.max(0, roundTripMs);
  const flight = Math.ceil(distance / ARCHER_ARROW_SPEED) * tickMs;
  const lowerAtMs = releaseAtMs + flight + tickMs;
  const raiseAtMs = Math.max(releaseAtMs - lead, lowerAtMs - SHIELD_BRACE_LIMIT_MS);
  return { raiseAtMs, releaseAtMs, lowerAtMs };
}

export interface BallisticSolution {
  yaw: number;
  pitch: number;
  flightTicks: number;
  aimPoint: Vec3Like;
  predictedTargetPos: Vec3Like;
  /** Sampled world-space points along the simulated discrete-tick arc for LOS / friendly-fire checks. */
  arcSamples: Vec3Like[];
  missDistance: number;
}

/**
 * Exact Java 1.21.4 discrete-tick projectile solver with moving-target lead interception.
 * Uses Mineflayer yaw/pitch conventions (`yaw = atan2(-dx, -dz)`, `pitch = atan2(dy, horiz)`).
 */
export function solveBallisticLead(options: {
  shooterEye: Vec3Like;
  targetPos: Vec3Like;
  targetHeight?: number;
  targetVel?: Vec3Like;
  shooterVel?: Vec3Like;
  weapon?: "bow" | "crossbow" | "trident";
  chargeRatio?: number;
  /** Optional horizontal lead damping (default `1.0`; use ~`0.55` for tightly circling aerial mobs). */
  leadDamping?: number;
}): BallisticSolution | null {
  const spec = PROJECTILE_PHYSICS_1_21_4[options.weapon ?? "bow"]!;
  const charge = Math.max(0.2, Math.min(1, options.chargeRatio ?? 1));
  const v0 = spec.initialSpeed * charge;
  const targetHeight = options.targetHeight ?? 1.8;
  // Mineflayer entity velocities are blocks/tick; clamp vertical noise from small steps.
  const tVel: Vec3Like = {
    x: clampNum(options.targetVel?.x ?? 0, -0.8, 0.8),
    y: clampNum(options.targetVel?.y ?? 0, -0.35, 0.35),
    z: clampNum(options.targetVel?.z ?? 0, -0.8, 0.8),
  };
  const sVel: Vec3Like = {
    x: clampNum(options.shooterVel?.x ?? 0, -0.5, 0.5),
    y: 0,
    z: clampNum(options.shooterVel?.z ?? 0, -0.5, 0.5),
  };

  // Minecraft spawns arrows 0.1 blocks below eye level.
  const origin: Vec3Like = {
    x: options.shooterEye.x,
    y: options.shooterEye.y - 0.1,
    z: options.shooterEye.z,
  };

  let flightTicks = Math.max(
    1,
    Math.min(
      spec.maxTicks,
      Math.hypot(
        options.targetPos.x - origin.x,
        options.targetPos.y + targetHeight * 0.58 - origin.y,
        options.targetPos.z - origin.z,
      ) / v0,
    ),
  );

  let bestPitch = 0;
  let bestYaw = 0;
  let bestMiss = Number.POSITIVE_INFINITY;
  let predicted: Vec3Like = {
    x: options.targetPos.x,
    y: options.targetPos.y + targetHeight * 0.58,
    z: options.targetPos.z,
  };

  // 5 outer iterations converge target lead and tick flight time cleanly; callers may damp
  // horizontal lead for tightly circling aerial mobs (phantoms) while keeping exact linear lead
  // for sprinting ground mobs.
  const leadScale = options.leadDamping ?? 1.0;
  for (let outer = 0; outer < 5; outer++) {
    const horizLeadTicks =
      leadScale < 1 ? Math.min(flightTicks, 5.5) * leadScale : flightTicks;
    predicted = {
      x: options.targetPos.x + tVel.x * horizLeadTicks,
      y: options.targetPos.y + targetHeight * 0.58 + tVel.y * Math.min(flightTicks, 8) * 0.5,
      z: options.targetPos.z + tVel.z * horizLeadTicks,
    };
    const dx = predicted.x - origin.x;
    const dz = predicted.z - origin.z;
    const horizDist = Math.hypot(dx, dz);
    if (horizDist < 0.25) {
      bestYaw = Math.atan2(-dx, -dz);
      bestPitch = Math.atan2(predicted.y - origin.y, Math.max(0.1, horizDist));
      flightTicks = 1;
      bestMiss = 0;
      break;
    }

    bestYaw = Math.atan2(-dx, -dz);
    const cosY = Math.cos(bestYaw);
    const sinY = Math.sin(bestYaw);

    // Bisect pitch in the flat-to-high-low-arc band (always prefer the faster direct low arc).
    const directPitch = Math.atan2(predicted.y - origin.y, horizDist);
    let lo = Math.max(-Math.PI / 2 + 0.05, directPitch - 0.15);
    let hi = Math.min(Math.PI / 2 - 0.05, directPitch + 0.85);
    let solvedTicks = flightTicks;

    const evalHeightError = (pitch: number): { dyErr: number; ticks: number; miss: number } => {
      let px = origin.x;
      let py = origin.y;
      let pz = origin.z;
      let vx = -sinY * Math.cos(pitch) * v0 + sVel.x;
      let vy = Math.sin(pitch) * v0 + sVel.y;
      let vz = -cosY * Math.cos(pitch) * v0 + sVel.z;
      let prevDistHoriz = 0;
      let prevPy = py;

      for (let t = 1; t <= spec.maxTicks; t++) {
        px += vx;
        py += vy;
        pz += vz;
        const traveledHoriz = Math.hypot(px - origin.x, pz - origin.z);
        if (traveledHoriz >= horizDist) {
          const frac =
            traveledHoriz > prevDistHoriz
              ? (horizDist - prevDistHoriz) / (traveledHoriz - prevDistHoriz)
              : 1;
          const interpY = prevPy + (py - prevPy) * frac;
          const exactT = t - 1 + frac;
          return {
            dyErr: interpY - predicted.y,
            ticks: exactT,
            miss: Math.abs(interpY - predicted.y),
          };
        }
        prevDistHoriz = traveledHoriz;
        prevPy = py;
        vx *= spec.drag;
        vy *= spec.drag;
        vz *= spec.drag;
        vy -= spec.gravity;
      }
      return {
        dyErr: py - predicted.y,
        ticks: spec.maxTicks,
        miss: Math.hypot(horizDist - prevDistHoriz, py - predicted.y),
      };
    };

    // Expand upper bound if long-range shot needs higher loft.
    if (evalHeightError(hi).dyErr < 0) {
      hi = Math.min(Math.PI / 2 - 0.05, Math.PI / 4 + 0.25);
    }
    if (evalHeightError(hi).dyErr < 0) {
      return null; // Out of physical range.
    }

    for (let iter = 0; iter < 16; iter++) {
      const mid = (lo + hi) * 0.5;
      const r = evalHeightError(mid);
      bestPitch = mid;
      solvedTicks = r.ticks;
      bestMiss = r.miss;
      if (r.dyErr < 0) lo = mid;
      else hi = mid;
      if (r.miss < 0.01) break;
    }

    flightTicks = solvedTicks;
  }

  // Generate discrete arc sample points for terrain obstruction & anti-friendly-fire validation.
  const arcSamples: Vec3Like[] = [];
  let px = origin.x;
  let py = origin.y;
  let pz = origin.z;
  let vx = -Math.sin(bestYaw) * Math.cos(bestPitch) * v0 + sVel.x;
  let vy = Math.sin(bestPitch) * v0 + sVel.y;
  let vz = -Math.cos(bestYaw) * Math.cos(bestPitch) * v0 + sVel.z;
  const sampleTicks = Math.min(spec.maxTicks, Math.max(2, Math.ceil(flightTicks)));
  for (let t = 1; t <= sampleTicks; t++) {
    px += vx;
    py += vy;
    pz += vz;
    if (t === sampleTicks || t % 2 === 0 || sampleTicks <= 6) {
      arcSamples.push({ x: px, y: py, z: pz });
    }
    vx *= spec.drag;
    vy *= spec.drag;
    vz *= spec.drag;
    vy -= spec.gravity;
  }

  // Synthesize a world aim point 12 blocks along (bestYaw, bestPitch) for `aimImmediate`.
  const aimPoint: Vec3Like = {
    x: options.shooterEye.x - Math.sin(bestYaw) * Math.cos(bestPitch) * 12,
    y: options.shooterEye.y + Math.sin(bestPitch) * 12,
    z: options.shooterEye.z - Math.cos(bestYaw) * Math.cos(bestPitch) * 12,
  };

  return {
    yaw: bestYaw,
    pitch: bestPitch,
    flightTicks,
    aimPoint,
    predictedTargetPos: predicted,
    arcSamples,
    missDistance: bestMiss,
  };
}

export interface ProjectileImpactPrediction {
  willHit: boolean;
  etaMs: number;
  closestDistance: number;
  impactPoint: Vec3Like;
  arcSamples: Vec3Like[];
}

/**
 * Simulates an airborne projectile forward up to 24 ticks (1.2s) under 1.21.4 drag/gravity to
 * determine whether it intersects a target bounding cylinder (`targetPos`, `targetHeight`, `radius`).
 */
export function predictProjectileImpact(options: {
  projectileName: string;
  pos: Vec3Like;
  vel: Vec3Like;
  targetPos: Vec3Like;
  targetHeight?: number;
  targetRadius?: number;
  maxTicks?: number;
}): ProjectileImpactPrediction {
  const speed = Math.hypot(options.vel.x, options.vel.y, options.vel.z);
  if (speed < 0.08) {
    return {
      willHit: false,
      etaMs: Number.POSITIVE_INFINITY,
      closestDistance: Number.POSITIVE_INFINITY,
      impactPoint: { ...options.pos },
      arcSamples: [],
    };
  }
  const spec = PROJECTILE_PHYSICS_1_21_4[options.projectileName] ?? {
    initialSpeed: 2.0,
    drag: 0.99,
    gravity: 0.05,
    maxTicks: 24,
  };
  const maxTicks = Math.min(options.maxTicks ?? 24, spec.maxTicks);
  const halfHeight = (options.targetHeight ?? 1.8) * 0.5;
  const centerY = options.targetPos.y + halfHeight;
  const hitRadius = options.targetRadius ?? 0.95;

  // Exclude outgoing projectiles (e.g., the bot's own freshly-fired bow arrow spawning at eye
  // height and moving away from the target center across any pitch or yaw, even after stepping 0.4m).
  const initDist = Math.hypot(
    options.pos.x - options.targetPos.x,
    options.pos.y - centerY,
    options.pos.z - options.targetPos.z,
  );
  if (initDist < 2.6) {
    const probeQuarter = Math.hypot(
      options.pos.x + options.vel.x * 0.25 - options.targetPos.x,
      options.pos.y + options.vel.y * 0.25 - centerY,
      options.pos.z + options.vel.z * 0.25 - options.targetPos.z,
    );
    const probeFull = Math.hypot(
      options.pos.x + options.vel.x - options.targetPos.x,
      options.pos.y + options.vel.y - centerY,
      options.pos.z + options.vel.z - options.targetPos.z,
    );
    if (probeQuarter >= initDist || probeFull >= initDist) {
      return {
        willHit: false,
        etaMs: Number.POSITIVE_INFINITY,
        closestDistance: initDist,
        impactPoint: { ...options.pos },
        arcSamples: [],
      };
    }
  }

  const arcSamples: Vec3Like[] = [];
  let px = options.pos.x;
  let py = options.pos.y;
  let pz = options.pos.z;
  let vx = options.vel.x;
  let vy = options.vel.y;
  let vz = options.vel.z;

  let closestDistance = Number.POSITIVE_INFINITY;
  let bestPoint: Vec3Like = { x: px, y: py, z: pz };

  for (let t = 1; t <= maxTicks; t++) {
    const prevX = px;
    const prevY = py;
    const prevZ = pz;
    px += vx;
    py += vy;
    pz += vz;

    // Sample midpoint + endpoint to avoid tunneling past a 0.6-wide player hitbox at 3 blocks/tick.
    for (const frac of [0.5, 1.0]) {
      const sx = prevX + (px - prevX) * frac;
      const sy = prevY + (py - prevY) * frac;
      const sz = prevZ + (pz - prevZ) * frac;
      const horiz = Math.hypot(sx - options.targetPos.x, sz - options.targetPos.z);
      const vertErr = Math.max(0, Math.abs(sy - centerY) - (halfHeight + 0.35));
      const dist = Math.hypot(horiz, vertErr);
      if (dist < closestDistance) {
        closestDistance = dist;
        bestPoint = { x: sx, y: sy, z: sz };
      }
      if (horiz <= hitRadius && vertErr <= 0.1) {
        return {
          willHit: true,
          etaMs: Math.round((t - 1 + frac) * 50),
          closestDistance: dist,
          impactPoint: bestPoint,
          arcSamples: [...arcSamples, bestPoint],
        };
      }
    }

    arcSamples.push({ x: px, y: py, z: pz });
    vx *= spec.drag;
    vy *= spec.drag;
    vz *= spec.drag;
    vy -= spec.gravity;
  }

  return {
    willHit: false,
    etaMs: Number.POSITIVE_INFINITY,
    closestDistance,
    impactPoint: bestPoint,
    arcSamples,
  };
}

export function isSword(weapon: string | null | undefined) {
  return weapon?.endsWith("_sword") === true;
}

/**
 * Returns realistic Minecraft Java 1.21.4 weapon attack cooldowns (ms) with a 1-tick server margin
 * so every strike deals full 100% charged damage (and full 1.5x crits).
 */
export function getWeaponAttackCooldownMs(weaponName: string | null | undefined): number {
  if (!weaponName) return 300;
  if (isSword(weaponName)) return 650;
  if (weaponName === "trident") return 940;
  if (weaponName === "mace") return 1_680;
  if (weaponName.endsWith("_axe")) {
    if (weaponName.startsWith("wooden_") || weaponName.startsWith("stone_")) return 1_280;
    if (weaponName.startsWith("iron_")) return 1_140;
    return 1_030;
  }
  if (weaponName.endsWith("_pickaxe")) return 860;
  if (weaponName.endsWith("_shovel")) return 1_020;
  return 420;
}

export function remainingMeleeCooldownMs(
  weaponName: string | undefined,
  lastSwingAt: number,
  nowMs: number,
) {
  return Math.max(0, lastSwingAt + getWeaponAttackCooldownMs(weaponName) - nowMs);
}

export interface EnchantmentInfo {
  name: string;
  level: number;
}

/**
 * Extracts normalized enchantment names/levels from either a Mineflayer Item (`item.enchants`),
 * a `readInventory` stack (`enchants: string[]` like `"sharpness 4"`), or raw 1.21.4 component data.
 */
function parseItemEnchants(item: {
  enchants?: ReadonlyArray<{ name: string; lvl?: number; level?: number } | string>;
}): EnchantmentInfo[] {
  const raw = item?.enchants;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const parsed: EnchantmentInfo[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      const match = entry.trim().toLowerCase().replace(/^minecraft:/, "").match(/^([a-z_]+)(?:\s+(\d+))?$/);
      if (match) {
        parsed.push({ name: match[1]!, level: match[2] ? Number.parseInt(match[2], 10) : 1 });
      }
    } else if (entry && typeof entry.name === "string") {
      parsed.push({
        name: entry.name.toLowerCase().replace(/^minecraft:/, ""),
        level: Number(entry.lvl ?? entry.level ?? 1) || 1,
      });
    }
  }
  return parsed;
}

const MELEE_BASE_DPS: Readonly<Record<string, number>> = {
  netherite_sword: 12.8,
  diamond_sword: 11.2,
  iron_sword: 9.6,
  trident: 9.9,
  netherite_axe: 10.0,
  diamond_axe: 9.0,
  stone_sword: 8.0,
  iron_axe: 8.1,
  golden_sword: 6.4,
  wooden_sword: 6.4,
  stone_axe: 7.2,
  wooden_axe: 5.6,
  golden_axe: 7.0,
  mace: 7.5,
};

const UNDEAD_MOBS = new Set([
  "zombie",
  "zombie_villager",
  "husk",
  "drowned",
  "skeleton",
  "stray",
  "bogged",
  "wither_skeleton",
  "phantom",
  "zombified_piglin",
  "zoglin",
  "wither",
]);

const ARTHROPOD_MOBS = new Set(["spider", "cave_spider", "silverfish", "endermite", "bee"]);

/**
 * Scores a melee weapon by true 1.21.4 DPS + enchantment bonuses (and optional target mob bonus).
 * Fixes legacy tier bugs where `wooden_sword` outranked `netherite_axe` or ignored Sharpness/Smite.
 */
export function scoreMeleeWeapon(
  item: {
    name: string;
    enchants?: ReadonlyArray<{ name: string; lvl?: number; level?: number } | string>;
  },
  targetMobName?: string,
): number {
  const base = MELEE_BASE_DPS[item.name];
  if (base === undefined) return 0;
  let score = base;
  const enchants = parseItemEnchants(item);
  for (const e of enchants) {
    if (e.name === "sharpness") score += 0.8 + e.level * 0.8;
    else if (e.name === "smite" && (!targetMobName || UNDEAD_MOBS.has(targetMobName))) {
      score += e.level * (targetMobName ? 2.2 : 0.6);
    } else if (
      e.name === "bane_of_arthropods" &&
      targetMobName &&
      ARTHROPOD_MOBS.has(targetMobName)
    ) {
      score += e.level * 2.2;
    } else if (e.name === "fire_aspect") score += e.level * 1.1;
    else if (e.name === "knockback") score += e.level * 0.6;
    else if (e.name === "sweeping_edge") score += e.level * 0.5;
    else if (e.name === "breach" || e.name === "density") score += e.level * 1.2;
  }
  return score;
}

/** Scores a ranged weapon (`bow`, `crossbow`, `trident` with loyalty). */
export function scoreRangedWeapon(item: {
  name: string;
  enchants?: ReadonlyArray<{ name: string; lvl?: number; level?: number } | string>;
}): number {
  let score = 0;
  if (item.name === "bow") score = 10;
  else if (item.name === "crossbow") score = 9.5;
  else if (item.name === "trident") score = 6;
  else return 0;
  for (const e of parseItemEnchants(item)) {
    if (e.name === "power") score += e.level * 2.0;
    else if (e.name === "flame") score += 1.5;
    else if (e.name === "punch") score += e.level * 0.8;
    else if (e.name === "infinity") score += 1.0;
    else if (e.name === "quick_charge") score += e.level * 1.2;
    else if (e.name === "multishot" || e.name === "piercing") score += e.level * 0.9;
    else if (e.name === "loyalty" && item.name === "trident") score += 5.0;
  }
  return score;
}

export type ArmorSlotKind = "head" | "torso" | "legs" | "feet";

const ARMOR_BASE_SCORE: Readonly<Record<string, { slot: ArmorSlotKind; score: number }>> = {
  netherite_helmet: { slot: "head", score: 12 },
  diamond_helmet: { slot: "head", score: 10 },
  turtle_helmet: { slot: "head", score: 7.5 },
  iron_helmet: { slot: "head", score: 7 },
  chainmail_helmet: { slot: "head", score: 5.5 },
  golden_helmet: { slot: "head", score: 5 },
  leather_helmet: { slot: "head", score: 3 },

  netherite_chestplate: { slot: "torso", score: 14 },
  diamond_chestplate: { slot: "torso", score: 12 },
  iron_chestplate: { slot: "torso", score: 9 },
  chainmail_chestplate: { slot: "torso", score: 7.5 },
  golden_chestplate: { slot: "torso", score: 6.5 },
  leather_chestplate: { slot: "torso", score: 4 },

  netherite_leggings: { slot: "legs", score: 13 },
  diamond_leggings: { slot: "legs", score: 11 },
  iron_leggings: { slot: "legs", score: 8.5 },
  chainmail_leggings: { slot: "legs", score: 7 },
  golden_leggings: { slot: "legs", score: 5.5 },
  leather_leggings: { slot: "legs", score: 3.5 },

  netherite_boots: { slot: "feet", score: 12 },
  diamond_boots: { slot: "feet", score: 10 },
  iron_boots: { slot: "feet", score: 7 },
  chainmail_boots: { slot: "feet", score: 5.5 },
  golden_boots: { slot: "feet", score: 5 },
  leather_boots: { slot: "feet", score: 3 },
};

export function getArmorSlotKind(itemName: string): ArmorSlotKind | null {
  return ARMOR_BASE_SCORE[itemName]?.slot ?? null;
}

export function scoreArmorPiece(item: {
  name: string;
  enchants?: ReadonlyArray<{ name: string; lvl?: number; level?: number } | string>;
}): { slot: ArmorSlotKind; score: number } | null {
  const base = ARMOR_BASE_SCORE[item.name];
  if (!base) return null;
  let score = base.score;
  for (const e of parseItemEnchants(item)) {
    if (e.name === "protection") score += e.level * 1.6;
    else if (e.name === "blast_protection" || e.name === "projectile_protection" || e.name === "fire_protection") {
      score += e.level * 0.9;
    } else if (e.name === "feather_falling") score += e.level * 0.8;
    else if (e.name === "thorns") score += e.level * 0.4;
    else if (e.name === "unbreaking" || e.name === "mending") score += 0.35;
  }
  return { slot: base.slot, score };
}

export interface MobCombatProfile {
  preferRanged: boolean;
  rangedMinDist: number;
  rangedMaxDist: number;
  allowArrows: boolean;
  aimHeightRatio: number;
  shieldAgainstAttacks: boolean;
  /** True when offhand shield safely blocks close melee/dive attacks (false for axe/warden/sonic). */
  meleeShieldRecommended: boolean;
  /** True for flying/hovering hostiles that require open sky or overhead cover awareness. */
  isAerial: boolean;
  axeBreaksShield: boolean;
  hitAndRunFuse: boolean;
  deflectFireballs: boolean;
  dangerWeight: number;
}

const DEFAULT_MELEE_PROFILE: MobCombatProfile = {
  preferRanged: false,
  rangedMinDist: 7,
  rangedMaxDist: 22,
  allowArrows: true,
  aimHeightRatio: 0.65,
  shieldAgainstAttacks: false,
  meleeShieldRecommended: true,
  isAerial: false,
  axeBreaksShield: false,
  hitAndRunFuse: false,
  deflectFireballs: false,
  dangerWeight: 1.0,
};

const MOB_COMBAT_PROFILES: Readonly<Record<string, Partial<MobCombatProfile>>> = {
  phantom: {
    preferRanged: true,
    rangedMinDist: 4.5,
    rangedMaxDist: 28,
    aimHeightRatio: 0.45,
    shieldAgainstAttacks: true,
    meleeShieldRecommended: true,
    isAerial: true,
    dangerWeight: 1.55,
  },
  creeper: {
    preferRanged: true,
    rangedMinDist: 4.5,
    rangedMaxDist: 24,
    shieldAgainstAttacks: true,
    meleeShieldRecommended: true,
    hitAndRunFuse: true,
    dangerWeight: 2.2,
  },
  skeleton: {
    preferRanged: true,
    rangedMinDist: 6.5,
    rangedMaxDist: 24,
    shieldAgainstAttacks: true,
    dangerWeight: 1.4,
  },
  stray: {
    preferRanged: true,
    rangedMinDist: 6.5,
    rangedMaxDist: 24,
    shieldAgainstAttacks: true,
    dangerWeight: 1.5,
  },
  bogged: {
    preferRanged: true,
    rangedMinDist: 6.5,
    rangedMaxDist: 24,
    shieldAgainstAttacks: true,
    dangerWeight: 1.6,
  },
  pillager: {
    preferRanged: true,
    rangedMinDist: 6.5,
    rangedMaxDist: 24,
    shieldAgainstAttacks: true,
    dangerWeight: 1.6,
  },
  vindicator: {
    preferRanged: true,
    rangedMinDist: 5.0,
    rangedMaxDist: 22,
    shieldAgainstAttacks: false,
    meleeShieldRecommended: false,
    axeBreaksShield: true,
    dangerWeight: 2.1,
  },
  piglin_brute: {
    preferRanged: true,
    rangedMinDist: 5.0,
    rangedMaxDist: 22,
    shieldAgainstAttacks: false,
    meleeShieldRecommended: false,
    axeBreaksShield: true,
    dangerWeight: 2.4,
  },
  enderman: {
    preferRanged: false,
    allowArrows: false,
    aimHeightRatio: 0.28, // Strictly aim at legs/feet; never lock onto eyes.
    dangerWeight: 1.8,
  },
  ghast: {
    preferRanged: true,
    rangedMinDist: 4.0,
    rangedMaxDist: 36,
    isAerial: true,
    deflectFireballs: true,
    dangerWeight: 1.9,
  },
  blaze: {
    preferRanged: true,
    rangedMinDist: 6.0,
    rangedMaxDist: 26,
    isAerial: true,
    shieldAgainstAttacks: true,
    dangerWeight: 1.7,
  },
  vex: {
    preferRanged: false,
    rangedMinDist: 5.5,
    rangedMaxDist: 18,
    aimHeightRatio: 0.5,
    isAerial: true,
    meleeShieldRecommended: true,
    dangerWeight: 1.85,
  },
  evoker: {
    preferRanged: true,
    rangedMinDist: 6.0,
    rangedMaxDist: 24,
    meleeShieldRecommended: false,
    dangerWeight: 2.0,
  },
  illusioner: {
    preferRanged: true,
    rangedMinDist: 6.5,
    rangedMaxDist: 24,
    shieldAgainstAttacks: true,
    dangerWeight: 1.7,
  },
  shulker: {
    preferRanged: true,
    rangedMinDist: 5.0,
    rangedMaxDist: 24,
    shieldAgainstAttacks: true,
    dangerWeight: 1.65,
  },
  guardian: {
    preferRanged: true,
    rangedMinDist: 5.0,
    rangedMaxDist: 22,
    meleeShieldRecommended: false,
    dangerWeight: 1.7,
  },
  elder_guardian: {
    preferRanged: true,
    rangedMinDist: 6.0,
    rangedMaxDist: 24,
    meleeShieldRecommended: false,
    dangerWeight: 2.3,
  },
  wither_skeleton: {
    preferRanged: true,
    rangedMinDist: 5.5,
    rangedMaxDist: 22,
    meleeShieldRecommended: true,
    dangerWeight: 2.0,
  },
  hoglin: {
    preferRanged: true,
    rangedMinDist: 5.5,
    rangedMaxDist: 22,
    meleeShieldRecommended: true,
    dangerWeight: 1.8,
  },
  zoglin: {
    preferRanged: true,
    rangedMinDist: 5.5,
    rangedMaxDist: 22,
    meleeShieldRecommended: true,
    dangerWeight: 1.9,
  },
  cave_spider: {
    preferRanged: true,
    rangedMinDist: 4.5,
    rangedMaxDist: 18,
    aimHeightRatio: 0.45,
    meleeShieldRecommended: true,
    dangerWeight: 1.45,
  },
  slime: {
    preferRanged: false,
    aimHeightRatio: 0.45,
    dangerWeight: 1.1,
  },
  magma_cube: {
    preferRanged: true,
    rangedMinDist: 5.0,
    rangedMaxDist: 20,
    aimHeightRatio: 0.45,
    dangerWeight: 1.45,
  },
  breeze: {
    preferRanged: false,
    allowArrows: false, // Breeze deflects projectiles back!
    shieldAgainstAttacks: true,
    dangerWeight: 1.4,
  },
  witch: {
    preferRanged: true,
    rangedMinDist: 5.0,
    rangedMaxDist: 22,
    meleeShieldRecommended: false,
    dangerWeight: 1.7,
  },
  warden: {
    preferRanged: true,
    rangedMinDist: 10.0,
    rangedMaxDist: 28,
    meleeShieldRecommended: false,
    axeBreaksShield: true,
    dangerWeight: 4.0,
  },
  ravager: {
    preferRanged: true,
    rangedMinDist: 6.0,
    rangedMaxDist: 24,
    shieldAgainstAttacks: true,
    meleeShieldRecommended: true,
    dangerWeight: 2.5,
  },
};

export function getMobCombatProfile(mobName: string, holdsAxe = false): MobCombatProfile {
  const override = MOB_COMBAT_PROFILES[mobName];
  const merged: MobCombatProfile = { ...DEFAULT_MELEE_PROFILE, ...override };
  if (holdsAxe) {
    merged.axeBreaksShield = true;
    merged.shieldAgainstAttacks = false;
    merged.meleeShieldRecommended = false;
  }
  return merged;
}

export function isAerialHostile(mobName: string): boolean {
  return getMobCombatProfile(mobName).isAerial;
}

/** Effects cleared cleanly by `milk_bucket`. */
export const NEGATIVE_STATUS_EFFECTS = new Set([
  "poison",
  "wither",
  "weakness",
  "mining_fatigue",
  "blindness",
  "darkness",
  "hunger",
  "slowness",
  "bad_omen",
  "levitation",
]);

/** Ordered safe fall-cushion items by dimension (never use water_bucket in the Nether). */
export function getFallCushionPriority(dimension: string | null | undefined): readonly string[] {
  const isNether = typeof dimension === "string" && dimension.includes("nether");
  if (isNether) {
    return ["powder_snow_bucket", "slime_block", "hay_block", "cobweb"];
  }
  return ["water_bucket", "powder_snow_bucket", "slime_block", "hay_block", "cobweb"];
}

function clampNum(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(lo, Math.min(hi, v));
}
