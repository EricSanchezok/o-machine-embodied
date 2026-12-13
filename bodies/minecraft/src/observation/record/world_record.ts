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
  kind: "spawn" | "shelter" | "waypoint" | "player_last_seen" | "death" | "station" | "portal";
  note?: string;
  updatedAtMs: number;
}

export interface PortalLinkRecord {
  id: string;
  kind: "nether" | "end";
  overworldPos: Vec3 | null;
  netherPos: Vec3 | null;
  endPos: Vec3 | null;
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
  private readonly portalLinks = new Map<string, PortalLinkRecord>();

  reset(preservePortalLinks = false): void {
    this.landmarks.clear();
    this.containers.clear();
    if (!preservePortalLinks) {
      this.portalLinks.clear();
    }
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

  /**
   * Records a paired cross-dimension portal link (Overworld <-> Nether 8:1 or End) so Brain and
   * macro navigation remember linked fast-travel corridors across dimensions.
   */
  recordPortalCrossing(
    fromDimension: string,
    fromPos: Vec3,
    toDimension: string,
    toPos: Vec3,
  ): PortalLinkRecord {
    const norm = (d: string) =>
      d.toLowerCase().includes("nether")
        ? "nether"
        : d.toLowerCase().includes("end")
          ? "end"
          : "overworld";
    const fromDim = norm(fromDimension);
    const toDim = norm(toDimension);
    const kind: "nether" | "end" = fromDim === "end" || toDim === "end" ? "end" : "nether";
    const ow = fromDim === "overworld" ? fromPos.floored() : toDim === "overworld" ? toPos.floored() : null;
    const ne = fromDim === "nether" ? fromPos.floored() : toDim === "nether" ? toPos.floored() : null;
    const en = fromDim === "end" ? fromPos.floored() : toDim === "end" ? toPos.floored() : null;

    // Update existing link if within 16m on either side.
    for (const link of this.portalLinks.values()) {
      if (link.kind !== kind) continue;
      const owMatch = ow && link.overworldPos && link.overworldPos.distanceTo(ow) <= 16;
      const neMatch = ne && link.netherPos && link.netherPos.distanceTo(ne) <= 16;
      const enMatch = en && link.endPos && link.endPos.distanceTo(en) <= 16;
      if (owMatch || neMatch || enMatch) {
        if (ow) link.overworldPos = ow;
        if (ne) link.netherPos = ne;
        if (en) link.endPos = en;
        link.updatedAtMs = unixNowMs();
        return link;
      }
    }

    const anchor = ow ?? ne ?? en ?? toPos.floored();
    const id = `${kind}_${anchor.x}_${anchor.y}_${anchor.z}`;
    const record: PortalLinkRecord = {
      id,
      kind,
      overworldPos: ow,
      netherPos: ne,
      endPos: en,
      updatedAtMs: unixNowMs(),
    };
    this.portalLinks.set(id, record);
    return record;
  }

  listPortalLinks(): PortalLinkRecord[] {
    return [...this.portalLinks.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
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
