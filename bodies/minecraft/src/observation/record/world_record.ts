/**
 * Observation Record (`observation/record/world_record.ts`) — Observed spatial facts across a
 * session: named landmarks (distinguished by `kind`), last-seen player locations, and inspected
 * container contents.
 *
 * Responsibility: Persist factual world records gathered from observation, actions (placed
 * stations), or Brain-pinned waypoints so projection and action modules can query them uniformly.
 * Non-responsibility: Does NOT store Cerebellum tabu/outcomes (`policy/cerebellum/option_history.ts`)
 * or unreachable block filters (`action/reachability.ts`).
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Vec3 } from "vec3";

export interface LandmarkRecord {
  name: string;
  pos: Vec3;
  kind: "spawn" | "shelter" | "waypoint" | "player_last_seen" | "death" | "station";
  note?: string;
  updatedAtMs: number;
}

export interface ContainerRecord {
  key: string;
  pos: Vec3;
  items: Record<string, number>;
  updatedAtMs: number;
}

const CONTAINER_CACHE_TTL_MS = 15 * 60_000;
const MAX_TRACKED_CONTAINERS = 16;

function formatBlockKey(position: Vec3): string {
  const floored = position.floored();
  return `${floored.x},${floored.y},${floored.z}`;
}

export class WorldRecord {
  private readonly landmarks = new Map<string, LandmarkRecord>();
  private readonly containers = new Map<string, ContainerRecord>();

  reset(): void {
    this.landmarks.clear();
    this.containers.clear();
  }

  setLandmark(
    name: string,
    position: Vec3,
    kind: LandmarkRecord["kind"],
    note?: string,
  ): LandmarkRecord {
    const key = normalizeLandmarkKey(name);
    const record: LandmarkRecord = {
      name: key,
      pos: position.floored(),
      kind,
      note,
      updatedAtMs: unixNowMs(),
    };
    this.landmarks.set(key, record);
    return record;
  }

  getLandmark(name: string): LandmarkRecord | undefined {
    return this.landmarks.get(normalizeLandmarkKey(name));
  }

  removeLandmark(name: string): boolean {
    return this.landmarks.delete(normalizeLandmarkKey(name));
  }

  listLandmarks(): LandmarkRecord[] {
    return [...this.landmarks.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  getShelterPos(): Vec3 | null {
    return this.landmarks.get("shelter")?.pos.clone() ?? null;
  }

  recordPlayerSeen(username: string, position: Vec3): void {
    this.setLandmark(`player_${username}`, position, "player_last_seen", `Last seen ${username}`);
  }

  recordPlayersSeen(players: ReadonlyArray<{ username: string; position: Vec3 }>): void {
    for (const player of players) {
      this.recordPlayerSeen(player.username, player.position);
    }
  }

  /**
   * Records observed item counts inside a container (chest, barrel, shulker box) at `position`.
   */
  recordContainerContents(position: Vec3, items: Record<string, number>): void {
    const floored = position.floored();
    const key = `${floored.x},${floored.y},${floored.z}`;
    this.containers.set(key, {
      key,
      pos: floored,
      items: { ...items },
      updatedAtMs: unixNowMs(),
    });
    if (this.containers.size > MAX_TRACKED_CONTAINERS) {
      const oldest = [...this.containers.values()].sort((a, b) => a.updatedAtMs - b.updatedAtMs)[0];
      if (oldest) this.containers.delete(oldest.key);
    }
  }

  getContainerAt(position: Vec3, nowMs = unixNowMs()): ContainerRecord | undefined {
    const key = formatBlockKey(position);
    const record = this.containers.get(key);
    if (!record) return undefined;
    if (nowMs - record.updatedAtMs > CONTAINER_CACHE_TTL_MS) {
      this.containers.delete(key);
      return undefined;
    }
    return record;
  }

  listKnownContainers(nowMs = unixNowMs()): ContainerRecord[] {
    const activeRecords: ContainerRecord[] = [];
    for (const [key, record] of this.containers.entries()) {
      if (nowMs - record.updatedAtMs > CONTAINER_CACHE_TTL_MS) {
        this.containers.delete(key);
      } else {
        activeRecords.push(record);
      }
    }
    return activeRecords.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  findContainerWithItem(
    itemName: string,
    origin: Vec3,
    maxDistance = 28,
  ): ContainerRecord | null {
    const matchingContainers = this.listKnownContainers()
      .filter(
        (container) =>
          (container.items[itemName] ?? 0) > 0 && container.pos.distanceTo(origin) <= maxDistance,
      )
      .sort((a, b) => a.pos.distanceTo(origin) - b.pos.distanceTo(origin));
    return matchingContainers[0] ?? null;
  }
}

export function normalizeLandmarkKey(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_\u4e00-\u9fff-]+/g, "_")
    .replaceAll(/^_+|_+$/g, "");
  return cleaned || "waypoint";
}
