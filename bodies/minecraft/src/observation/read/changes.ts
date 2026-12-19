import { Vec3 } from "vec3";
import type { ObservationStore } from "../record/store.js";
import { searchRegion, type Region } from "./spatial.js";

// Link to observations already visible to the player. Keep chat and document contents
// out of receipts, and never attribute concurrent server traffic to a particular action.
const INTERACTIVE_SURFACES = [
  "open_book", "open_window", "open_horse_window", "open_sign_entity",
  "set_title_text", "set_title_subtitle", "action_bar",
] as const;

export function watchVisibleChanges(store: ObservationStore) {
  const { revision, world, connection } = store;
  return () => {
    if (world !== store.world || connection !== store.connection) return [];
    return INTERACTIVE_SURFACES.flatMap(kind => {
      const last = store.channels.get(kind);
      if (!last || last.revision <= revision || !store.history.has(last.revision)) return [];
      return [{
        revision: last.revision,
        read: { kind: "changes", query: kind, since_revision: last.revision - 1, limit: 1 },
      }];
    });
  };
}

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
    if (kind === "multi_block_change") {
      const section = data.chunkCoordinates as
        | { x?: number; y?: number; z?: number }
        | undefined;
      if (
        section &&
        typeof section.x === "number" &&
        typeof section.y === "number" &&
        typeof section.z === "number"
      ) {
        const baseX = section.x * 16;
        const baseY = section.y * 16;
        const baseZ = section.z * 16;
        const records = Array.isArray(data.records) ? data.records : [];
        if (records.length > 0) {
          return records.some((entry) => {
            if (typeof entry === "number" || typeof entry === "bigint" || typeof entry === "string") {
              try {
                const low = Number(BigInt(entry) & 0xfffn);
                const lx = (low >> 8) & 0xf;
                const lz = (low >> 4) & 0xf;
                const ly = low & 0xf;
                return within({ x: baseX + lx, y: baseY + ly, z: baseZ + lz });
              } catch {
                return false;
              }
            }
            if (entry && typeof entry === "object") {
              const rec = entry as {
                x?: number;
                y?: number;
                z?: number;
                horizontalPos?: number;
              };
              if (typeof rec.x === "number" && typeof rec.y === "number" && typeof rec.z === "number") {
                return within(rec);
              }
              if (typeof rec.horizontalPos === "number" && typeof rec.y === "number") {
                const lx = (rec.horizontalPos >> 4) & 0xf;
                const lz = rec.horizontalPos & 0xf;
                return within({ x: baseX + lx, y: rec.y, z: baseZ + lz });
              }
            }
            return false;
          });
        }
        return (
          baseX < region.max.x &&
          baseX + 16 > region.min.x &&
          baseY < region.max.y &&
          baseY + 16 > region.min.y &&
          baseZ < region.max.z &&
          baseZ + 16 > region.min.z
        );
      }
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
