/**
 * Transitional Stage-2 remainder of `perception/memory.ts`.
 *
 * Extends `observation/record/world_record.ts` (`WorldRecord`) while holding only:
 * - `UnreachableBlocks` state (moving to `action/reachability.ts` in Stage 4)
 * - `OptionHistory` tabu & recent action outcomes (moving to `policy/cerebellum/option_history.ts`
 *   in Stage 5, after which this file is deleted).
 */

import { unixNowMs } from "@omachine/body-sdk";
import type { Vec3 } from "vec3";

import { WorldRecord } from "../observation/record/world_record.js";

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

function formatBlockKey(position: Vec3): string {
  const floored = position.floored();
  return `${floored.x},${floored.y},${floored.z}`;
}

export class WorldMemory extends WorldRecord {
  private readonly recentOutcomes: ActionOutcomeRecord[] = [];
  private readonly optionFailures = new Map<string, FailureTracker>();
  private readonly unreachableBlocks = new Map<string, number>();

  override reset(): void {
    super.reset();
    this.recentOutcomes.length = 0;
    this.optionFailures.clear();
    this.unreachableBlocks.clear();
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
