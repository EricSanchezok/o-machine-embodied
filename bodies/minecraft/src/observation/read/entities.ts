import type { Bot } from "mineflayer";
import type { ObservationStore } from "../record/store.js";
import { publicEvidence } from "../decode/evidence.js";
import {
  decodeAnimalMetadata,
  decodeDroppedItem,
  decodeEntityDisplayedItem,
  decodeVillagerMetadata,
  extractEntityDisplayName,
} from "../decode/entities.js";
import { getAnimalHusbandrySpec } from "../../knowledge/agriculture.js";
import { extractItemRichInfo } from "../decode/items.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { isHostileMob, isVehicleOrMount } from "../../knowledge/entities.js";
import { describeRelativeOffset } from "../../shared/coords.js";
import { readSight } from "./sight.js";
import { searchRegion, type Region } from "./spatial.js";

function parseListedFlag(profile: object): boolean | null {
  if (!("listed" in profile)) return null;
  const flag = (profile as { listed?: unknown }).listed;
  if (flag === true || flag === 1) return true;
  if (flag === false || flag === 0) return false;
  return null;
}

export function listedPlayerNames(bot: Bot) {
  const names = new Map<string, string>();
  for (const [key, profile] of Object.entries(bot.players ?? {})) {
    const name = profile.username || key;
    if (name.trim() && parseListedFlag(profile) === true) {
      names.set(profile.uuid || name, name);
    }
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

export function readPlayers(bot: Bot, store: ObservationStore) {
  const seen = new Map<string, Record<string, unknown>>();
  const selfPos = bot.entity?.position ?? null;
  for (const [key, profile] of Object.entries(bot.players ?? {})) {
    const name = profile.username || key;
    const uuid = profile.uuid;
    const entity = profile.entity;
    const known = store.worldRecord.getLandmark("player_" + name);
    const tracked = entity && entity === bot.entities[entity.id] && (!uuid || uuid === entity.uuid);
    const listed = parseListedFlag(profile);
    const current = tracked ? entity.position : null;
    const isSelf = name === bot.username;
    const rel = !isSelf && selfPos && current ? describeRelativeOffset(selfPos, current) : null;
    seen.set(uuid || name, {
      uuid,
      username: name,
      self: isSelf,
      listed,
      tracked: Boolean(tracked),
      display_name: profile.displayName?.toString(),
      game_mode: profile.gamemode,
      latency_ms: profile.ping,
      entity_id: tracked ? entity.id : null,
      ref: tracked ? store.entityRef(entity.id, entity.uuid) : null,
      pos: current ? { x: current.x, y: current.y, z: current.z } : null,
      ...(!isSelf && selfPos && current
        ? {
            distance_m: Number(current.distanceTo(selfPos).toFixed(1)),
            ...(rel?.bearing ? { bearing: rel.bearing } : {}),
            dy: rel?.dy ?? 0,
          }
        : {}),
      last_seen: known
        ? { pos: known.pos.clone(), at: new Date(known.updatedAtMs).toISOString() }
        : null,
      team: bot.teamMap?.[name]?.name ?? null,
    });
  }
  return [...seen.values()];
}

export function readEntities(
  bot: Bot,
  store: ObservationStore,
  params: Region & { query?: string; ref?: string; detail?: boolean },
) {
  const region = searchRegion(params, bot.entity.position);
  const { min, max, origin } = region;
  const query = params.query?.trim().toLowerCase();
  const registry = getMinecraftRegistry(bot);
  const serverRegistries = store.getServerItemRegistries();
  const result = [];
  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity === bot.entity || !entity.position) continue;
    const p = entity.position;
    const ref = store.entityRef(entity.id, entity.uuid);
    if (params.ref) {
      if (ref !== params.ref) continue;
    } else if (
      p.x < min.x ||
      p.y < min.y ||
      p.z < min.z ||
      p.x >= max.x ||
      p.y >= max.y ||
      p.z >= max.z ||
      !region.contains(p)
    )
      continue;
    const name = entity.name ?? entity.username ?? "unknown";
    const displayName = extractEntityDisplayName(entity);
    let dropped;
    if (name === "item") {
      try {
        dropped = extractItemRichInfo(decodeDroppedItem(entity), registry, Infinity, serverRegistries) ??
          { unknown_reason: "unrecognized_stack" };
      } catch {
        dropped = { unknown_reason: "unrecognized_stack" };
      }
    }
    const displayedItem = decodeEntityDisplayedItem(entity, registry, serverRegistries);
    const villagerMeta = decodeVillagerMetadata(entity, registry);
    const animalMeta =
      !villagerMeta && getAnimalHusbandrySpec(name) ? decodeAnimalMetadata(entity, registry) : null;
    if (
      query &&
      ![
        name,
        entity.username,
        displayName,
        villagerMeta?.profession_name,
        villagerMeta?.level_name,
        JSON.stringify(dropped),
        JSON.stringify(displayedItem),
      ]
        .join(" ")
        .toLowerCase()
        .includes(query)
    )
      continue;
    const category =
      entity.type === "player"
        ? "player"
        : name === "item"
          ? "dropped_item"
          : name === "item_frame" || name === "glow_item_frame"
            ? "item_frame"
            : name.endsWith("_display") || name === "armor_stand"
              ? "label_or_display"
              : isHostileMob(bot, name)
                ? "hostile"
                : isVehicleOrMount(bot, name)
                  ? "vehicle_or_mount"
                  : (entity.type ?? "unknown");
    const details =
      params.ref || params.detail
        ? {
            sight: params.ref
              ? readSight(bot, p.offset(0, (entity.height ?? 0) / 2, 0), false)
              : undefined,
            velocity: entity.velocity,
            width: entity.width,
            height: entity.height,
            yaw_rad: entity.yaw,
            pitch_rad: entity.pitch,
            equipment: entity.equipment?.map((item) =>
              extractItemRichInfo(item, registry, Infinity, serverRegistries),
            ),
            metadata: entity.metadata,
            effects: store.effectClock.describe(entity.effects),
            attributes: (entity as { attributes?: unknown }).attributes,
            passengers: entity.passengers?.map((p) => p.id),
            vehicle: entity.vehicle?.id,
          }
        : {};
    const rel = describeRelativeOffset(origin, p);
    const row = {
      id: entity.id,
      ref,
      uuid: entity.uuid,
      name: entity.username ?? name,
      type: entity.type,
      category,
      display_name: displayName,
      pos: { x: p.x, y: p.y, z: p.z },
      distance_m: p.distanceTo(origin),
      ...(rel.bearing ? { bearing: rel.bearing } : {}),
      dy: rel.dy,
      dropped_item: dropped,
      ...(displayedItem ? { displayed_item: displayedItem } : {}),
      ...(villagerMeta ? { villager: villagerMeta } : {}),
      ...(animalMeta ? { animal: animalMeta } : {}),
      ...details,
    };
    result.push(publicEvidence(row, store.redactor) as typeof row);
  }
  return result.sort((a, b) => a.distance_m - b.distance_m || a.id - b.id);
}
