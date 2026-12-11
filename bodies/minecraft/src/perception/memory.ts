/**
 * Layer 1 (`perception/memory.ts`) — Compact per-session spatial and episodic world memory.
 *
 * Tracks named landmarks (spawn, shelter, Brain-pinned waypoints, last-seen player positions,
 * death recovery coordinates, placed stations), a Container ledger for base supply logistics
 * (chests, barrels, shulker boxes), directive-revision-scoped action outcomes (with TTL),
 * short-term option failure tabu, and unreachable block coordinates.
 *
 * Pure state container with zero internal dependencies.
 */

import { unixNowMs } from "@omachine/body-sdk";
import { Vec3 } from "vec3";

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

export interface ActionOutcomeRecord {
  optionId: string;
  ok: boolean;
  detail: string;
  directiveRevision: number;
  timestampMs: number;
}

interface FailureTracker {
  consecutiveFailures: number;
  suppressedUntilMs: number;
}

const MAX_RECENT_OUTCOMES = 12;
const FAILURE_TABU_DURATION_MS = 20_000;
const DEFAULT_OUTCOME_TTL_MS = 35_000;
const CONTAINER_CACHE_TTL_MS = 15 * 60_000;
const MAX_TRACKED_CONTAINERS = 16;

function formatBlockKey(position: Vec3): string {
  const floored = position.floored();
  return `${floored.x},${floored.y},${floored.z}`;
}

export class WorldMemory {
  private readonly landmarks = new Map<string, LandmarkRecord>();
  private readonly containers = new Map<string, ContainerRecord>();
  private readonly recentOutcomes: ActionOutcomeRecord[] = [];
  private readonly optionFailures = new Map<string, FailureTracker>();
  private readonly unreachableBlocks = new Map<string, number>();

  reset(): void {
    this.landmarks.clear();
    this.containers.clear();
    this.recentOutcomes.length = 0;
    this.optionFailures.clear();
    this.unreachableBlocks.clear();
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

  recordOutcome(
    optionId: string,
    ok: boolean,
    detail: string,
    directiveRevision = 0,
    nowMs = unixNowMs(),
  ): void {
    this.recentOutcomes.push({ optionId, ok, detail, directiveRevision, timestampMs: nowMs });
    if (this.recentOutcomes.length > MAX_RECENT_OUTCOMES) {
      this.recentOutcomes.splice(0, this.recentOutcomes.length - MAX_RECENT_OUTCOMES);
    }

    if (ok) {
      this.optionFailures.delete(optionId);
      return;
    }

    const previous = this.optionFailures.get(optionId);
    const consecutiveFailures = (previous?.consecutiveFailures ?? 0) + 1;
    this.optionFailures.set(optionId, {
      consecutiveFailures,
      suppressedUntilMs: consecutiveFailures >= 2 ? nowMs + FAILURE_TABU_DURATION_MS : 0,
    });
  }

  isTabu(optionId: string, nowMs = unixNowMs()): boolean {
    const tracker = this.optionFailures.get(optionId);
    if (!tracker) return false;
    if (tracker.suppressedUntilMs <= nowMs) {
      if (tracker.suppressedUntilMs > 0) {
        this.optionFailures.delete(optionId);
      }
      return false;
    }
    return true;
  }

  clearTabu(): void {
    this.optionFailures.clear();
  }

  markBlockUnreachable(position: Vec3, ttlMs = 60_000, nowMs = unixNowMs()): void {
    this.unreachableBlocks.set(formatBlockKey(position), nowMs + ttlMs);
    if (this.unreachableBlocks.size > 64) {
      for (const [key, expiresAtMs] of this.unreachableBlocks.entries()) {
        if (expiresAtMs <= nowMs) this.unreachableBlocks.delete(key);
      }
    }
  }

  isBlockUnreachable(position: Vec3, nowMs = unixNowMs()): boolean {
    const key = formatBlockKey(position);
    const expiresAtMs = this.unreachableBlocks.get(key);
    if (expiresAtMs === undefined) return false;
    if (expiresAtMs <= nowMs) {
      this.unreachableBlocks.delete(key);
      return false;
    }
    return true;
  }

  clearUnreachableBlocks(): void {
    this.unreachableBlocks.clear();
  }

  /**
   * Returns recent outcomes scoped to `currentDirectiveRevision` (when > 0) and within `maxAgeMs`,
   * eliminating stale `subtask_succeeded` escalation loops across directives or old completions.
   */
  getRecentOutcomes(
    limit = 6,
    currentDirectiveRevision?: number,
    maxAgeMs = DEFAULT_OUTCOME_TTL_MS,
    nowMs = unixNowMs(),
  ): ActionOutcomeRecord[] {
    const filtered = this.recentOutcomes.filter((outcome) => {
      if (nowMs - outcome.timestampMs > maxAgeMs) return false;
      if (
        currentDirectiveRevision !== undefined &&
        currentDirectiveRevision > 0 &&
        outcome.directiveRevision !== currentDirectiveRevision
      ) {
        return false;
      }
      return true;
    });
    return filtered.slice(-limit);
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
