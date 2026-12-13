/**
 * Observation Record (`observation/record/world_record.ts`) — Observed spatial facts across a
 * session: named landmarks (distinguished by `kind`), bounded last-seen player locations, and
 * inspected container contents.
 *
 * Responsibility: Persist factual world records gathered from observation, actions (placed
 * stations), or Brain-pinned waypoints so projection and action modules can query them uniformly.
 * Non-responsibility: Does NOT store Cerebellum tabu/outcomes (`policy/cerebellum/option_history.ts`)
 * or unreachable block filters (`action/reachability.ts`).
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Vec3 } from "vec3";

const MAX_PLAYER_LANDMARKS = 64;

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
    this.landmarks.delete(key);
    this.landmarks.set(key, record);
    if (kind === "player_last_seen") {
      this.prunePlayerLandmarks();
    }
    return record;
  }

  private prunePlayerLandmarks(): void {
    const playerKeys: string[] = [];
    for (const [key, rec] of this.landmarks) {
      if (rec.kind === "player_last_seen") playerKeys.push(key);
    }
    while (playerKeys.length > MAX_PLAYER_LANDMARKS) {
      const oldest = playerKeys.shift();
      if (oldest) this.landmarks.delete(oldest);
    }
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

  forgetContainer(position: Vec3): void {
    this.containers.delete(formatBlockKey(position));
  }

  unloadColumn(x: number, z: number): void {
    for (const [key, { pos }] of this.containers) {
      if (Math.floor(pos.x / 16) === x && Math.floor(pos.z / 16) === z) this.containers.delete(key);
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
  }

  getContainerAt(position: Vec3): ContainerRecord | undefined {
    return this.containers.get(formatBlockKey(position));
  }

  listKnownContainers(): ContainerRecord[] {
    return [...this.containers.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  findContainerWithItem(itemName: string, origin: Vec3, maxDistance = 28): ContainerRecord | null {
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
