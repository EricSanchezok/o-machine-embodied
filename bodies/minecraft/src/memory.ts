/**
 * Compact per-session world memory for `@omachine/body-minecraft`.
 *
 * Tracks named landmarks (spawn, shelter, Brain-pinned waypoints, last-seen player positions,
 * death recovery coordinates, placed stations), a ChestLedger for base supply logistics,
 * directive-revision-scoped action outcomes (with TTL to prevent repeated escalation spam),
 * short-term option failure tabu, and unreachable block coordinates for multi-candidate skipping.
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

export interface ChestRecord {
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

const MAX_OUTCOMES = 12;
const TABU_DURATION_MS = 20_000;
const DEFAULT_OUTCOME_TTL_MS = 35_000;
const CHEST_TTL_MS = 15 * 60_000;
const MAX_CHESTS = 16;

export class WorldMemory {
  private readonly landmarks = new Map<string, LandmarkRecord>();
  private readonly chests = new Map<string, ChestRecord>();
  private readonly outcomes: ActionOutcomeRecord[] = [];
  private readonly failures = new Map<string, FailureTracker>();
  private readonly unreachableBlocks = new Map<string, number>();

  reset(): void {
    this.landmarks.clear();
    this.chests.clear();
    this.outcomes.length = 0;
    this.failures.clear();
    this.unreachableBlocks.clear();
  }

  setLandmark(
    name: string,
    pos: Vec3,
    kind: LandmarkRecord["kind"],
    note?: string,
  ): LandmarkRecord {
    const key = normalizeLandmarkKey(name);
    const rec: LandmarkRecord = {
      name: key,
      pos: pos.floored(),
      kind,
      note,
      updatedAtMs: unixNowMs(),
    };
    this.landmarks.set(key, rec);
    return rec;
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

  recordPlayerSeen(username: string, pos: Vec3): void {
    this.setLandmark(`player_${username}`, pos, "player_last_seen", `Last seen ${username}`);
  }

  /**
   * Records observed item counts inside a container at `pos` for team supply retrieval.
   */
  recordChestContents(pos: Vec3, items: Record<string, number>): void {
    const floored = pos.floored();
    const key = `${floored.x},${floored.y},${floored.z}`;
    this.chests.set(key, {
      key,
      pos: floored,
      items: { ...items },
      updatedAtMs: unixNowMs(),
    });
    if (this.chests.size > MAX_CHESTS) {
      const oldest = [...this.chests.values()].sort((a, b) => a.updatedAtMs - b.updatedAtMs)[0];
      if (oldest) this.chests.delete(oldest.key);
    }
  }

  getChestAt(pos: Vec3, nowMs = unixNowMs()): ChestRecord | undefined {
    const floored = pos.floored();
    const key = `${floored.x},${floored.y},${floored.z}`;
    const rec = this.chests.get(key);
    if (!rec) return undefined;
    if (nowMs - rec.updatedAtMs > CHEST_TTL_MS) {
      this.chests.delete(key);
      return undefined;
    }
    return rec;
  }

  listKnownChests(nowMs = unixNowMs()): ChestRecord[] {
    const active: ChestRecord[] = [];
    for (const [key, rec] of this.chests.entries()) {
      if (nowMs - rec.updatedAtMs > CHEST_TTL_MS) {
        this.chests.delete(key);
      } else {
        active.push(rec);
      }
    }
    return active.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  findChestWithItem(itemName: string, origin: Vec3, maxDist = 28): ChestRecord | null {
    const candidates = this.listKnownChests()
      .filter((c) => (c.items[itemName] ?? 0) > 0 && c.pos.distanceTo(origin) <= maxDist)
      .sort((a, b) => a.pos.distanceTo(origin) - b.pos.distanceTo(origin));
    return candidates[0] ?? null;
  }

  recordOutcome(
    optionId: string,
    ok: boolean,
    detail: string,
    directiveRevision = 0,
    nowMs = unixNowMs(),
  ): void {
    this.outcomes.push({ optionId, ok, detail, directiveRevision, timestampMs: nowMs });
    if (this.outcomes.length > MAX_OUTCOMES) {
      this.outcomes.splice(0, this.outcomes.length - MAX_OUTCOMES);
    }

    if (ok) {
      this.failures.delete(optionId);
      return;
    }

    const prev = this.failures.get(optionId);
    const count = (prev?.consecutiveFailures ?? 0) + 1;
    this.failures.set(optionId, {
      consecutiveFailures: count,
      suppressedUntilMs: count >= 2 ? nowMs + TABU_DURATION_MS : 0,
    });
  }

  isTabu(optionId: string, nowMs = unixNowMs()): boolean {
    const entry = this.failures.get(optionId);
    if (!entry) return false;
    if (entry.suppressedUntilMs <= nowMs) {
      if (entry.suppressedUntilMs > 0) {
        this.failures.delete(optionId);
      }
      return false;
    }
    return true;
  }

  clearTabu(): void {
    this.failures.clear();
  }

  markBlockUnreachable(pos: Vec3, ttlMs = 60_000, nowMs = unixNowMs()): void {
    const f = pos.floored();
    this.unreachableBlocks.set(`${f.x},${f.y},${f.z}`, nowMs + ttlMs);
    if (this.unreachableBlocks.size > 64) {
      for (const [k, exp] of this.unreachableBlocks.entries()) {
        if (exp <= nowMs) this.unreachableBlocks.delete(k);
      }
    }
  }

  isBlockUnreachable(pos: Vec3, nowMs = unixNowMs()): boolean {
    const f = pos.floored();
    const key = `${f.x},${f.y},${f.z}`;
    const exp = this.unreachableBlocks.get(key);
    if (exp === undefined) return false;
    if (exp <= nowMs) {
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
    const filtered = this.outcomes.filter((o) => {
      if (nowMs - o.timestampMs > maxAgeMs) return false;
      if (
        currentDirectiveRevision !== undefined &&
        currentDirectiveRevision > 0 &&
        o.directiveRevision !== currentDirectiveRevision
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
