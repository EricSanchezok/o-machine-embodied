import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import type { ObservationStore } from "../record/store.js";
import { readInventory } from "./inventory.js";
import { publicEvidence } from "../decode/evidence.js";

export function eyeHeight(bot: Bot) {
  const player = bot.entity as Bot["entity"] & { eyeHeight?: number };
  const index = bot.registry?.entitiesByName?.player?.metadataKeys?.indexOf("pose") ?? -1;
  const pose: unknown = player.metadata?.[index];
  if (pose === 3 || pose === 1 || pose === 4) return 0.4;
  if (pose === 2) return 0.2;
  if (pose === 5) return 1.27;
  return player.eyeHeight ?? 1.62;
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
      food: bot.food,
      saturation: bot.foodSaturation,
      experience: bot.experience,
      attributes: entity.attributes,
      effects: entity.effects,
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
