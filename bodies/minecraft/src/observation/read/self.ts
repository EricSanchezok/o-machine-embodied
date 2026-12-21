import { canSteer, passengerStatus } from "./passenger.js";
import type { Bot, Effect } from "mineflayer";
import type { EffectClock, EffectTiming } from "../record/effect_clock.js";
import { foodRegenConditions } from "../../knowledge/items.js";
import { isAirBlock } from "../../knowledge/blocks.js";
import type { Vec3 } from "vec3";
import {
  getEntityMaxHealth,
  getEntityPhysicsFlags,
  getMountedVehicle,
} from "../../shared/mineflayer_ext.js";
import {
  decodeMountMetadataFlags,
  getElytraRemainingDurability,
  getVehicleControlProfile,
  isBoatItemName,
  isSafeElytraFirework,
  isSoftEntrapmentBlock,
  isSuffocatingHeadBlock,
  type VehicleControlKind,
} from "../../knowledge/mobility.js";
import type { ObservationStore } from "../record/store.js";
import { readFootContact } from "./clearance.js";
import { readInventory } from "./inventory.js";
import { publicEvidence } from "../decode/evidence.js";

export function eyeHeight(bot: Bot) {
  const player = bot.entity as Bot["entity"] & { eyeHeight?: number };
  const index = bot.registry?.entitiesByName?.player?.metadataKeys?.indexOf("pose") ?? -1;
  const pose: unknown = player?.metadata?.[index];
  if (pose === 3 || pose === 1 || pose === 4) return 0.4;
  if (pose === 2) return 0.2;
  if (pose === 5) return 1.27;
  const height = player?.eyeHeight;
  if (typeof height === "number" && Number.isFinite(height) && height > 0.2 && height < 2.5)
    return height;
  return bot.controlState?.sneak ? 1.27 : 1.62;
}

const WATER_LIKE_BLOCKS = new Set([
  "water",
  "bubble_column",
  "kelp",
  "kelp_plant",
  "seagrass",
  "tall_seagrass",
]);

function waterSurface(bot: Bot, position: Vec3) {
  const block = bot.blockAt(position);
  if (!block) return null;
  const properties = block.getProperties?.();
  if (!properties?.waterlogged && !WATER_LIKE_BLOCKS.has(block.name)) return false;
  const level = Number(properties?.level ?? 0);
  const height = (8 - (level >= 8 ? 0 : level)) / 9;
  const above = bot.blockAt(position.offset(0, 1, 0));
  const surface = Math.floor(position.y) + height;
  if (!above) return position.y < surface ? surface : null;
  return WATER_LIKE_BLOCKS.has(above.name) || above.getProperties?.().waterlogged === true
    ? Math.floor(position.y) + 1
    : surface;
}

/** Attribute air to this entity only. Liquid contact and eye immersion are independent. */
export function readBreathing(bot: Bot, store: ObservationStore) {
  const position = bot.entity.position;
  const air = store.air?.ticks;
  const eye = position.offset(0, eyeHeight(bot), 0);
  const surface = waterSurface(bot, eye);
  const feet = waterSurface(bot, position);
  return {
    surface,
    airTicks: typeof air === "number" ? air : null,
    oxygen: typeof air === "number" ? Math.max(0, Math.min(20, Math.round(air / 15))) : null,
    isSubmerged: surface === null ? null : surface !== false && eye.y < surface,
    feetInWater: feet === null ? null : feet !== false && position.y < feet,
    eye,
  };
}

/** Detached cells intersecting the current body and the vertical ascent column above it. */
export function readBodyVolume(bot: Bot, maxExtraUp = 8) {
  const { position, width, height } = bot.entity;
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    width > 2 ||
    height > 3 ||
    !position.toArray().every(Number.isFinite)
  )
    return null;
  const radius = width / 2;
  const cells = [];
  const minY = Math.floor(position.y);
  const maxY = Math.floor(position.y + Math.max(height, 1.8)) + Math.max(1, maxExtraUp);
  for (let x = Math.floor(position.x - radius); x < position.x + radius; ++x) {
    for (let z = Math.floor(position.z - radius); z < position.z + radius; ++z) {
      for (let y = minY; y <= maxY; ++y) {
        const point = position.floored().set(x, y, z);
        const block = bot.blockAt(point);
        cells.push({
          x,
          y,
          z,
          name: block?.name ?? null,
          shapes: block?.shapes?.map((shape) => [...shape]) ?? null,
          waterlogged: block?.getProperties?.().waterlogged === true,
        });
      }
    }
  }
  return { x: position.x, y: position.y, z: position.z, radius, height, cells };
}

export function readSelf(bot: Bot, store: ObservationStore) {
  const entity = bot.entity as Bot["entity"] & {
    headYaw?: number;
    attributes?: unknown;
    isInWater?: boolean;
    isInLava?: boolean;
    isCollidedHorizontally?: boolean;
    isCollidedVertically?: boolean;
  };
  const breathing = readBreathing(bot, store);
  const maxHealth = getEntityMaxHealth(bot);
  const foodRegen = foodRegenConditions(bot.health, maxHealth, bot.food, bot.foodSaturation);
  const metadata = Object.fromEntries(
    (bot.registry?.entitiesByName?.player?.metadataKeys ?? []).flatMap((key, index) => {
      const value = entity.metadata?.[index];
      return value === undefined ? [] : [[key, value]];
    }),
  );
  const foot = bot.blockAt(entity.position);
  const head = bot.blockAt(breathing.eye);
  return publicEvidence(
    {
      username: bot.username,
      id: entity.id,
      uuid: entity.uuid,
      instance: store.trackedEntities.get(entity.id),
      ref: store.entityRef(entity.id, entity.uuid),
      pos: entity.position,
      velocity: entity.velocity,
      eye: breathing.eye,
      yaw_rad: entity.yaw,
      pitch_rad: entity.pitch,
      head_yaw_rad: entity.headYaw,
      width: entity.width,
      height: entity.height,
      on_ground: entity.onGround,
      contact_water: entity.isInWater ?? null,
      contact_lava: entity.isInLava ?? null,
      feet_in_water: breathing.feetInWater,
      eyes_in_water: breathing.isSubmerged,
      feet_block: foot?.name ?? null,
      eye_block: head?.name ?? null,
      air_ticks: breathing.airTicks,
      oxygen: breathing.oxygen,
      air_updated_at_ms: store.air?.observedAtMs ?? null,
      air_revision: store.air?.revision ?? null,
      air_source: breathing.airTicks === null ? "not_received" : "self_entity_metadata",
      health: bot.health,
      max_health: maxHealth,
      ...(foodRegen && { food_regen: foodRegen }),
      food: bot.food,
      saturation: bot.foodSaturation,
      experience: bot.experience,
      attributes: entity.attributes,
      effects: store.effectClock.describe(entity.effects),
      metadata,
      game_mode: bot.game?.gameMode,
      dimension: bot.game?.dimension,
      selected_slot: bot.quickBarSlot,
      vehicle: (bot as { vehicle?: { id: number } }).vehicle?.id ?? null,
      held_item: readInventory(bot, store.inventory).held?.name ?? null,
      using_item: bot.usingHeldItem,
      sleeping: bot.isSleeping,
      digging: bot.targetDigBlock?.position ?? null,
      control_input: { ...bot.controlState },
      horizontal_collision: entity.isCollidedHorizontally,
      vertical_collision: entity.isCollidedVertically,
    },
    store.redactor,
  ) as Record<string, unknown>;
}

export interface DecodedStatusEffect extends EffectTiming {
  name: string;
  amplifier: number;
  duration_s: number;
}

/** First solid face below the live feet. Never infer a landing across
 * unloaded terrain, an occupied cell or an existing cushion. */
export function readCushionSupport(bot: Bot) {
  const feet = bot.entity?.position.floored();
  if (!feet) return null;
  for (let down = 0; down <= 10; down++) {
    const block = bot.blockAt(feet.offset(0, -down, 0));
    if (!block) return null;
    if (isAirBlock(block.name)) continue;
    if (block.boundingBox !== "block" || block.name === "slime_block" || block.name === "powder_snow")
      return null;
    return block;
  }
  return null;
}

export interface SelfCombatVitals {
  absorption: number;
  on_fire: boolean;
  freezing: boolean;
  ticks_frozen: number;
  using_item: boolean;
  active_effects: DecodedStatusEffect[];
}

/**
 * Decodes active status effects, absorption hearts, on-fire/freezing metadata, and item-use state
 * directly from live Mineflayer self entity metadata + registry without extra polling.
 */
export function readSelfCombatVitals(bot: Bot, clock?: EffectClock): SelfCombatVitals {
  const entity = bot.entity;
  const metaKeys = bot.registry?.entitiesByName?.player?.metadataKeys ?? [];
  const meta = entity?.metadata ?? [];
  const sharedFlagsIdx = metaKeys.indexOf("shared_flags");
  const absorptionIdx = metaKeys.indexOf("player_absorption");
  const frozenIdx = metaKeys.indexOf("ticks_frozen");
  const sharedFlags = sharedFlagsIdx >= 0 ? Number(meta[sharedFlagsIdx] ?? 0) : 0;
  const absorption = absorptionIdx >= 0 ? Number(meta[absorptionIdx] ?? 0) : 0;
  const ticksFrozen = frozenIdx >= 0 ? Number(meta[frozenIdx] ?? 0) : 0;

  const effectsRegistry = (
    bot.registry as {
      effects?: Record<number, { name?: string } | undefined>;
    }
  )?.effects;
  const rawEffects: Record<string, Effect | undefined> | Effect[] = entity?.effects ?? {};
  const active_effects: DecodedStatusEffect[] = [];
  for (const [key, eff] of Object.entries(rawEffects)) {
    if (!eff) continue;
    const id = typeof eff.id === "number" ? eff.id : Number(key);
    const rawName = effectsRegistry?.[id]?.name ?? `effect_${id}`;
    // Normalize camelCase / PascalCase registry names (e.g. `FireResistance` -> `fire_resistance`).
    const normalizedName = rawName
      .replace(/^minecraft:/, "")
      .replace(/([a-z])([A-Z])/g, "$1_$2")
      .toLowerCase();
    active_effects.push({
      name: normalizedName,
      amplifier: Number(eff.amplifier ?? 0),
      duration_s: Math.max(0, Math.round(Number(eff.duration ?? 0) / 20)),
      ...clock?.timing(eff),
    });
  }

  return {
    absorption: Number.isFinite(absorption) ? Number(absorption.toFixed(1)) : 0,
    on_fire: (sharedFlags & 0x01) !== 0,
    freezing: ticksFrozen > 0,
    ticks_frozen: ticksFrozen,
    using_item: Boolean(bot.usingHeldItem),
    active_effects,
  };
}

type Transit = ObservationStore["mobility"]["transit"];

export interface SelfMobilityState {
  landing?: ReturnType<Transit["landing"]>;
  journey?: Transit["journey"];
  mounted: {
    entity_id: number;
    name: string;
    kind: VehicleControlKind;
    tamed: boolean;
    saddled: boolean;
    can_jump: boolean;
    control: "observe" | "steerable";
  } | null;
  elytra: {
    equipped: boolean;
    in_inventory: boolean;
    remaining_durability: number;
    flying: boolean;
  };
  safe_fireworks_count: number;
  ender_pearls_count: number;
  ender_pearl_cooldown_ms: number;
  carried_boats: string[];
  crossing?: import("./terrain_graph.js").ForwardWaterCrossing;
  site?: { danger: "observed" | "unknown" | "none_seen"; companion?: "observed" | "unknown" };
  suffocating_or_trapped: {
    blocked: boolean;
    block_name: string | null;
    pos: Vec3 | null;
  };
}

/**
 * Reads complete Substrate B mobility state from live Mineflayer entity metadata, decoded 1.21.4
 * item components, and surrounding hitbox blocks with zero extra network calls.
 */
export function readSelfMobilityState(bot: Bot, store: ObservationStore): SelfMobilityState {
  const inv = readInventory(bot, store.inventory, store.getServerItemRegistries());
  const rawVehicle = getMountedVehicle(bot);

  let mounted: SelfMobilityState["mounted"] = null;
  if (rawVehicle && typeof rawVehicle.id === "number") {
    const vName = rawVehicle.name ?? "mount";
    const profile = getVehicleControlProfile(vName);
    const metaKeys = (
      bot.registry?.entitiesByName as Record<string, { metadataKeys?: string[] } | undefined>
    )?.[vName]?.metadataKeys;
    const flags = decodeMountMetadataFlags(vName, rawVehicle.metadata, metaKeys);
    mounted = {
      entity_id: rawVehicle.id,
      name: vName,
      kind: profile.kind,
      tamed: flags.tamed,
      saddled: flags.saddled,
      can_jump: profile.canJump,
      control: canSteer(bot, store, rawVehicle) ? "steerable" : "observe",
    };
  }

  const torsoItem = inv.slots[6] ?? null;
  const carriedElytra = inv.carried.find((i) => i.name === "elytra") ?? null;
  const bestElytra = torsoItem?.name === "elytra" ? torsoItem : carriedElytra;
  const elytra = {
    equipped: torsoItem?.name === "elytra",
    in_inventory: torsoItem?.name === "elytra" || carriedElytra !== null,
    remaining_durability: getElytraRemainingDurability(bestElytra),
    flying: getEntityPhysicsFlags(bot.entity).elytraFlying,
  };

  let safeFireworksCount = 0;
  let enderPearlsCount = 0;
  const carriedBoatsSet = new Set<string>();
  for (const stack of inv.carried) {
    if (stack.name === "firework_rocket" && isSafeElytraFirework(stack)) {
      safeFireworksCount += stack.count;
    } else if (stack.name === "ender_pearl") {
      enderPearlsCount += stack.count;
    } else if (isBoatItemName(stack.name)) {
      carriedBoatsSet.add(stack.name);
    }
  }
  if (inv.offhand?.name === "firework_rocket" && isSafeElytraFirework(inv.offhand)) {
    safeFireworksCount += inv.offhand.count;
  } else if (inv.offhand?.name === "ender_pearl") {
    enderPearlsCount += inv.offhand.count;
  }

  // L2 Suffocation / Entanglement check on own head and feet cells.
  let blocked = false;
  let blockName: string | null = null;
  let blockPos: Vec3 | null = null;
  if (bot.entity) {
    const feetPos = bot.entity.position.floored();
    const headPos = bot.entity.position.offset(0, eyeHeight(bot), 0).floored();
    const headBlk = bot.blockAt(headPos);
    const feetBlk = bot.blockAt(feetPos);
    if (headBlk && isSuffocatingHeadBlock(headBlk.name, headBlk.boundingBox)) {
      blocked = true;
      blockName = headBlk.name;
      blockPos = headPos;
    } else if (feetBlk && isSoftEntrapmentBlock(feetBlk.name)) {
      blocked = true;
      blockName = feetBlk.name;
      blockPos = feetPos;
    }
  }

  const transit = store.mobility.transit;
  const contact = readFootContact(bot);
  return {
    landing: transit.landing(contact !== undefined, Boolean(bot.entity?.onGround && contact)),
    journey: passengerStatus(bot, store),
    mounted,
    elytra,
    safe_fireworks_count: safeFireworksCount,
    ender_pearls_count: enderPearlsCount,
    ender_pearl_cooldown_ms: store.combat.getItemCooldownRemainingMs("ender_pearl"),
    carried_boats: [...carriedBoatsSet],
    suffocating_or_trapped: {
      blocked,
      block_name: blockName,
      pos: blockPos,
    },
  };
}
