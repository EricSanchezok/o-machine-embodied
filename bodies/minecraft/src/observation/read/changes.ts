import { Vec3 } from "vec3";
import type { ObservationStore } from "../record/store.js";
import { searchRegion, type Region } from "./spatial.js";

/** A spatial filter applies only to facts located in the current world instance. */
export function readChanges(
  store: ObservationStore,
  since: number | undefined,
  filter: Region & { query?: string; ref?: string },
  position: Vec3,
) {
  const history = store.history.read(since);
  const region =
    filter.shape || filter.radius || filter.center ? searchRegion(filter, position) : null;
  const query = filter.query?.toLowerCase();
  let unlocated = 0;
  const within = (coords: unknown) => {
    if (!region || !coords || typeof coords !== "object") return false;
    const { x, y, z } = coords as Record<string, unknown>;
    if (typeof x !== "number" || typeof y !== "number" || typeof z !== "number") return false;
    const { min, max } = region;
    return (
      x >= min.x &&
      x < max.x &&
      y >= min.y &&
      y < max.y &&
      z >= min.z &&
      z < max.z &&
      region.contains(new Vec3(x, y, z))
    );
  };
  const events = history.events.filter(({ kind, data }) => {
    if (query && !kind.includes(query)) return false;
    const removed = Array.isArray(data.removed) ? data.removed : [];
    if (
      filter.ref &&
      data.ref !== filter.ref &&
      data.previous_ref !== filter.ref &&
      !removed.some((row) => row.ref === filter.ref)
    )
      return false;
    if (!region) return true;
    if (data.world !== store.world) return false;
    if (removed.length)
      return removed.some((row) => (!filter.ref || row.ref === filter.ref) && within(row.pos));
    if (["map_chunk", "unload_chunk", "update_light", "chunk_biomes"].includes(kind)) {
      const columns = Array.isArray(data.columns)
        ? data.columns.map((value) => value.position)
        : [{ x: data.chunkX ?? data.x, z: data.chunkZ ?? data.z }];
      return columns.some(
        ({ x, z }) =>
          x * 16 < region.max.x &&
          x * 16 + 16 > region.min.x &&
          z * 16 < region.max.z &&
          z * 16 + 16 > region.min.z,
      );
    }
    // Raw map-pixel, border and chunk coordinates do not describe block positions.
    const coords =
      data.pos ??
      data.location ??
      data.last_tracked_pos ??
      ([
        "spawn_entity",
        "spawn_entity_experience_orb",
        "world_particles",
        "entity_teleport",
        "sync_entity_position",
        "explosion",
        "position",
      ].includes(kind)
        ? data
        : null);
    if (!coords) {
      unlocated++;
      return false;
    }
    return within(coords);
  });
  return { ...history, events, unlocated };
}
