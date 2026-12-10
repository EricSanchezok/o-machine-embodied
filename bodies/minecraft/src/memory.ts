/**
 * Compact per-session world memory for `@omachine/body-minecraft`.
 *
 * Tracks named landmarks (spawn, shelter, Brain-pinned waypoints, last-seen player positions,
 * death recovery coordinates, placed stations), a short-lived ChestLedger for base supply
 * logistics, recent System-1 action outcomes, and a short-term failure tabu so TypeSafe Jev
 * avoids repeating unreachable actions.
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
  timestampMs: number;
}

interface FailureTracker {
  consecutiveFailures: number;
  suppressedUntilMs: number;
}

const MAX_OUTCOMES = 8;
const TABU_DURATION_MS = 20_000;
const CHEST_TTL_MS = 10 * 60_000;
const MAX_CHESTS = 8;

export class WorldMemory {
  private readonly landmarks = new Map<string, LandmarkRecord>();
  private readonly chests = new Map<string, ChestRecord>();
  private readonly outcomes: ActionOutcomeRecord[] = [];
  private readonly failures = new Map<string, FailureTracker>();

  reset(): void {
    this.landmarks.clear();
    this.chests.clear();
    this.outcomes.length = 0;
    this.failures.clear();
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
   * Records observed item counts inside a chest/barrel at `pos` for team supply retrieval.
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

  recordOutcome(optionId: string, ok: boolean, detail: string): void {
    const now = unixNowMs();
    this.outcomes.push({ optionId, ok, detail, timestampMs: now });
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
      suppressedUntilMs: count >= 2 ? now + TABU_DURATION_MS : 0,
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

  getRecentOutcomes(limit = 6): ActionOutcomeRecord[] {
    return this.outcomes.slice(-limit);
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
