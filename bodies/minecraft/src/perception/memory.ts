/**
 * Transitional Stage-4 remainder of `perception/memory.ts`.
 *
 * Holds ONLY Cerebellum option tabu & recent action outcomes (`OptionHistory` moving to
 * `policy/cerebellum/option_history.ts` in Stage 5, after which this file is deleted).
 * Unreachable block tracking now lives in `action/reachability.ts`.
 */

import { unixNowMs } from "@omachine/body-sdk";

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

export class WorldMemory extends WorldRecord {
  private readonly recentOutcomes: ActionOutcomeRecord[] = [];
  private readonly optionFailures = new Map<string, FailureTracker>();

  override reset(): void {
    super.reset();
    this.recentOutcomes.length = 0;
    this.optionFailures.clear();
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
