/**
 * Policy — System-1 Cerebellum (`policy/cerebellum/option_history.ts`) — Directive-revision-scoped
 * option outcomes, survival-preserving tabu suppression, and assignment completion checks.
 *
 * Responsibility: Track recent Cerebellum option execution results, suppress repeatedly failing
 * non-survival options for 20 s (`isTabu` / `filterTabuOptions`), NEVER block or tabu survival
 * options (`reposition`, `retreat`, `eat`, `escape_lava`, `surface`, `exit:*`, `hold_position`), and
 * evaluate assignment completion (`finishIfObserved`).
 * Non-responsibility: Does NOT store factual world records (`observation/record/world_record.ts`)
 * or unreachable block coordinates (`action/reachability.ts`), and does NOT generate candidate
 * menus (`projection/cerebellum_menu.ts`).
 */

import { type BodyProjectionContext, type DiscreteOption, unixNowMs } from "@omachine/body-sdk";

import { distanceBetween, measureDestination } from "../../shared/coords.js";
import type { ConnectedWorldSnapshot } from "../../observation/read/snapshot.js";
import {
  isSurvivalOptionId,
  type ActionOutcomeDisposition,
  type BlueprintProgress,
} from "../../shared/actions.js";

export { isSurvivalOptionId };

export interface ActionOutcomeRecord {
  optionId: string;
  ok: boolean;
  detail: string;
  directiveRevision: number;
  timestampMs: number;
  disposition?: ActionOutcomeDisposition;
}

interface FailureTracker {
  consecutiveFailures: number;
  suppressedUntilMs: number;
  targetRef?: string;
}

interface OkProgressEntry {
  optionId: string;
  digest: string;
  directiveRevision: number;
  timestampMs: number;
}

interface StallNotice {
  summary: string;
  directiveRevision: number;
  expiresAtMs: number;
}

const MAX_RECENT_OUTCOMES = 12;
const FAILURE_TABU_DURATION_MS = 35_000;
const EXPLORE_BLOCKED_TABU_DURATION_MS = 25_000;
const NO_PROGRESS_LOOP_THRESHOLD = 5;
const NO_PROGRESS_LOOP_WINDOW_MS = 45_000;
const NO_PROGRESS_TABU_DURATION_MS = 30_000;
const SOCIAL_EMOTE_COOLDOWN_MS = 30_000;
const REPOSITION_COOLDOWN_MS = 3_500;
const DEFAULT_OUTCOME_TTL_MS = 35_000;

/**
 * Pure compact digest of observable goal-relevant progress (coarse 3x2x3 position bucket,
 * inventory counts, and completed blueprint cells) for universal zero-progress loop detection.
 */
export function computeProgressDigest(
  snapshot: ConnectedWorldSnapshot,
  blueprintProgress: BlueprintProgress | null,
): string {
  const bx = Math.floor(snapshot.position.x / 3);
  const by = Math.floor(snapshot.position.y / 2);
  const bz = Math.floor(snapshot.position.z / 3);
  const inv = Object.entries(snapshot.inventoryCounts)
    .filter(([, count]) => count > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => `${name}:${count}`)
    .join(",");
  const bp = blueprintProgress
    ? `${blueprintProgress.revision}:${blueprintProgress.placed}:${blueprintProgress.scaffoldCount}`
    : "-";
  return `${bx},${by},${bz}|${bp}|${inv}`;
}

export class OptionHistory {
  private finished = false;
  private readonly completed = new Set<string>();
  private readonly pending = new Map<string, { detail: string; submittedAtMs: number }>();
  private readonly recentOutcomes: ActionOutcomeRecord[] = [];
  private readonly optionFailures = new Map<string, FailureTracker>();
  private readonly okProgressLog: OkProgressEntry[] = [];
  private lastProgressDigest = "";
  private stallNotice: StallNotice | null = null;
  private waiting?: { key: string; since: number; position: { x: number; y: number; z: number } };
  private heldDestination?: StallNotice;
  private reportedDigest: string | undefined;
  private lastReportAtMs = -Infinity;
  private lastSocialEmoteAtMs = 0;
  private lastRepositionAtMs = 0;
  private lastRepositionHealth: number | null = null;

  reset(): void {
    this.waiting = undefined;
    this.heldDestination = undefined;
    this.recentOutcomes.length = 0;
    this.optionFailures.clear();
    this.okProgressLog.length = 0;
    this.lastProgressDigest = "";
    this.stallNotice = null;
    this.reportedDigest = undefined;
    this.lastReportAtMs = -Infinity;
    this.lastSocialEmoteAtMs = 0;
    this.lastRepositionAtMs = 0;
    this.lastRepositionHealth = null;
    this.finished = false;
    this.completed.clear();
    this.pending.clear();
  }

  observeProgress(digest: string): void {
    if (digest && digest !== this.lastProgressDigest) {
      this.lastProgressDigest = digest;
      this.stallNotice = null;
    }
  }

  /** An accepted hold can outlive a route failure and never emit an action completion. */
  observeDestinationHold(
    params: BodyProjectionContext["params"] | null,
    snapshot: Pick<ConnectedWorldSnapshot, "position" | "resolvedDestination" | "connection" | "world" | "nowMs">,
    revision: number,
  ): void {
    const approach = params && measureDestination(params, snapshot);
    this.heldDestination = undefined;
    if (!approach || approach.reached || this.finished ||
        (Array.isArray(params?.allowed) && !params.allowed.includes("travel"))) {
      this.waiting = undefined;
      return;
    }
    const { position, world, connection, nowMs } = snapshot;
    const { goal, radius, distance } = approach;
    const key = [connection, world, revision, goal.x, goal.y, goal.z, radius].join(",");
    if (this.waiting?.key !== key || distanceBetween(position, this.waiting.position) > 0.4) {
      this.waiting = { key, since: nowMs, position: { ...position } };
      return;
    }
    const elapsed = nowMs - this.waiting.since;
    if (elapsed < 20_000) return;
    const summary = `Holding position for ${Math.floor(elapsed / 1000)}s, still ${distance.toFixed(2)} blocks from (${goal.x}, ${goal.y}, ${goal.z}). Arrival requires ${radius} or less. Inspect the approach or choose an intermediate waypoint.`;
    this.heldDestination = { summary, directiveRevision: revision, expiresAtMs: nowMs + 5_000 };
  }

  /** Signal once per observed state, without interrupting the player's current action. */
  takeStallAlert(directiveRevision: number, nowMs = unixNowMs()): boolean {
    if (directiveRevision <= 0 || this.finished || !this.lastProgressDigest ||
        !this.getActiveStallNotice(directiveRevision, nowMs) ||
        this.reportedDigest === this.lastProgressDigest ||
        nowMs - this.lastReportAtMs < NO_PROGRESS_LOOP_WINDOW_MS) return false;
    this.reportedDigest = this.lastProgressDigest;
    this.lastReportAtMs = nowMs;
    return true;
  }

  getActiveStallNotice(directiveRevision: number, nowMs = unixNowMs()): string | undefined {
    if (this.heldDestination?.directiveRevision === directiveRevision &&
        this.heldDestination.expiresAtMs > nowMs) return this.heldDestination.summary;
    if (!this.stallNotice) return undefined;
    if (
      this.stallNotice.expiresAtMs <= nowMs ||
      (directiveRevision > 0 && this.stallNotice.directiveRevision !== directiveRevision)
    ) {
      this.stallNotice = null;
      return undefined;
    }
    return this.stallNotice.summary;
  }

  /**
   * Returns the active stall notice only if it has NOT already been pushed to the Brain via
   * `takeStallAlert` / `activity_stalled` for the current observed state — preventing duplicate
   * `activity_stalled` + `topics.stalled` wakeups for the exact same stall.
   */
  getUnreportedStallNotice(directiveRevision: number, nowMs = unixNowMs()): string | undefined {
    const active = this.getActiveStallNotice(directiveRevision, nowMs);
    if (!active) return undefined;
    if (this.lastProgressDigest && this.reportedDigest === this.lastProgressDigest) {
      return undefined;
    }
    return active;
  }

  recordSocialEmote(nowMs = unixNowMs()): void {
    this.lastSocialEmoteAtMs = nowMs;
  }

  resetSocialEmoteCooldown(): void {
    this.lastSocialEmoteAtMs = 0;
  }

  isSocialEmoteCoolingDown(nowMs = unixNowMs()): boolean {
    return this.lastSocialEmoteAtMs > 0 && nowMs - this.lastSocialEmoteAtMs < SOCIAL_EMOTE_COOLDOWN_MS;
  }

  recordReposition(health: number | null, nowMs = unixNowMs()): void {
    this.lastRepositionAtMs = nowMs;
    this.lastRepositionHealth = health;
  }

  isRepositionCoolingDown(currentHealth: number | null, nowMs = unixNowMs()): boolean {
    if (this.lastRepositionAtMs <= 0) return false;
    if (nowMs - this.lastRepositionAtMs >= REPOSITION_COOLDOWN_MS) return false;
    if (
      currentHealth !== null &&
      this.lastRepositionHealth !== null &&
      currentHealth < this.lastRepositionHealth - 0.5
    ) {
      return false;
    }
    return true;
  }

  markPending(key: string, detail: string, nowMs = unixNowMs()): void {
    if (isSurvivalOptionId(key)) return;
    this.pending.set(key, { detail, submittedAtMs: nowMs });
  }

  clearPending(key: string): void {
    this.pending.delete(key);
  }

  resolve(key: string, once: boolean, finishAssignment = false): void {
    if (finishAssignment) this.finished = true;
    this.pending.delete(key);
    if (once && !isSurvivalOptionId(key)) this.completed.add(key);
  }

  finishIfObserved(
    params: BodyProjectionContext["params"],
    snapshot: ConnectedWorldSnapshot,
    plan: BlueprintProgress | null,
  ): string | undefined {
    if (this.finished || !params.until) return;
    const until = params.until as {
      inventory?: Record<string, number>;
      distance?: number;
      built?: boolean;
    };
    const facts: string[] = [];
    for (const [name, minimum] of Object.entries(until.inventory ?? {})) {
      const count = snapshot.inventoryCounts[name] ?? 0;
      if (count < minimum) return;
      facts.push(name + " ×" + count);
    }
    if (until.distance !== undefined) {
      const approach = measureDestination(params, snapshot);
      if (!approach?.reached) return;
      const { goal, distance } = approach;
      const snapped = snapshot.resolvedDestination;
      facts.push(
        snapped
          ? `${distance.toFixed(1)} blocks from destination (${Math.floor(goal.x)},${Math.floor(goal.y)},${Math.floor(goal.z)}; ground-snapped from y=${snapped.snappedFromY})`
          : `${distance.toFixed(1)} blocks from the destination`,
      );
    }
    if (until.built) {
      if (
        !plan?.complete ||
        plan.revision !== params.build_revision ||
        plan.unknown > 0 ||
        plan.scaffoldCount > 0
      )
        return;
      facts.push("revision " + plan.revision + " matches all " + plan.total + " cells");
    }
    if (!facts.length) return;
    this.finished = true;
    return facts.join(", ");
  }

  pendingEffects() {
    return Array.from(this.pending, ([optionId, effect]) => ({ optionId, ...effect }));
  }

  blocks(key: string): boolean {
    if (isSurvivalOptionId(key)) return false;
    return this.finished || this.completed.has(key) || this.pending.has(key);
  }

  recordOutcome(
    optionId: string,
    ok: boolean,
    detail: string,
    directiveRevision = 0,
    nowMs = unixNowMs(),
    targetRef?: string,
    disposition?: ActionOutcomeDisposition,
  ): void {
    const resolvedDisposition: ActionOutcomeDisposition = disposition ?? (ok ? "ok" : "blocked");
    this.recentOutcomes.push({
      optionId,
      ok,
      detail,
      directiveRevision,
      timestampMs: nowMs,
      disposition: resolvedDisposition,
    });
    if (this.recentOutcomes.length > MAX_RECENT_OUTCOMES) {
      this.recentOutcomes.splice(0, this.recentOutcomes.length - MAX_RECENT_OUTCOMES);
    }

    if (ok || isSurvivalOptionId(optionId)) {
      this.optionFailures.delete(optionId);
      const isSocialGesture = optionId === "wave" || optionId === "nod";
      if (ok && !isSurvivalOptionId(optionId) && !isSocialGesture && this.lastProgressDigest) {
        this.okProgressLog.push({
          optionId,
          digest: this.lastProgressDigest,
          directiveRevision,
          timestampMs: nowMs,
        });
        if (this.okProgressLog.length > MAX_RECENT_OUTCOMES) {
          this.okProgressLog.splice(0, this.okProgressLog.length - MAX_RECENT_OUTCOMES);
        }
        if (this.okProgressLog.length >= NO_PROGRESS_LOOP_THRESHOLD) {
          const tail = this.okProgressLog.slice(-NO_PROGRESS_LOOP_THRESHOLD);
          const first = tail[0]!;
          const sameWindow = nowMs - first.timestampMs <= NO_PROGRESS_LOOP_WINDOW_MS;
          const sameRev = tail.every((e) => e.directiveRevision === directiveRevision);
          const sameDigest = tail.every((e) => e.digest === first.digest);
          const distinctIds = new Set(tail.map((e) => e.optionId));
          if (sameWindow && sameRev && sameDigest && distinctIds.size <= 2) {
            for (const loopId of distinctIds) {
              this.optionFailures.set(loopId, {
                consecutiveFailures: 2,
                suppressedUntilMs: nowMs + NO_PROGRESS_TABU_DURATION_MS,
              });
            }
            const summaryIds = [...distinctIds].join(" / ");
            this.stallNotice = {
              summary: `Autonomous actions repeated ${NO_PROGRESS_LOOP_THRESHOLD} times without measurable progress (${summaryIds}). Reassess the approach or inspect surroundings.`,
              directiveRevision,
              expiresAtMs: nowMs + NO_PROGRESS_TABU_DURATION_MS,
            };
            this.okProgressLog.length = 0;
          }
        }
      }
      return;
    }
    // Benign outcomes (already satisfied, target naturally gone, clean interruption) are not failures.
    if (resolvedDisposition === "benign" || detail.toLowerCase().includes("interrupted")) {
      return;
    }

    const previous = this.optionFailures.get(optionId);
    const consecutiveFailures =
      (previous?.targetRef === targetRef ? (previous?.consecutiveFailures ?? 0) : 0) + 1;
    const isBlockedTransientMove =
      (optionId.startsWith("explore:") || optionId.startsWith("collect:")) &&
      detail.toLowerCase().includes("route blocked");
    const tabuThreshold = isBlockedTransientMove ? 1 : 2;
    const tabuDurationMs = isBlockedTransientMove
      ? EXPLORE_BLOCKED_TABU_DURATION_MS
      : FAILURE_TABU_DURATION_MS;
    if (consecutiveFailures >= 2 && directiveRevision > 0) {
      const compactReason = detail.trim().slice(0, 140);
      this.stallNotice = {
        summary: compactReason
          ? `Repeated failure of ${optionId} (${compactReason}). Check recent outcomes, surroundings and available resources before retrying.`
          : `Repeated failure of ${optionId}. Check recent outcomes, surroundings and available resources before retrying.`,
        directiveRevision,
        expiresAtMs: nowMs + tabuDurationMs,
      };
    }
    this.optionFailures.set(optionId, {
      consecutiveFailures,
      targetRef,
      suppressedUntilMs: consecutiveFailures >= tabuThreshold ? nowMs + tabuDurationMs : 0,
    });
  }

  isTabu(optionId: string, nowMs = unixNowMs(), targetRef?: string): boolean {
    if (isSurvivalOptionId(optionId)) return false;
    const tracker = this.optionFailures.get(optionId);
    if (!tracker) return false;
    if (
      tracker.targetRef !== undefined &&
      targetRef !== undefined &&
      tracker.targetRef !== targetRef
    ) {
      return false;
    }
    if (tracker.suppressedUntilMs <= nowMs) {
      if (tracker.suppressedUntilMs > 0) {
        this.optionFailures.delete(optionId);
      }
      return false;
    }
    return true;
  }

  beginAssignment(): void {
    this.waiting = undefined;
    this.heldDestination = undefined;
    this.reportedDigest = undefined;
    this.finished = false;
    this.completed.clear();
    this.optionFailures.clear();
    this.okProgressLog.length = 0;
    this.stallNotice = null;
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

/**
 * Applies System-1 failure tabu suppression to candidate discrete options projected by
 * `projection/cerebellum_menu.ts`. Survival options are never suppressed.
 */
export function filterTabuOptions(
  candidates: readonly DiscreteOption[],
  history: OptionHistory,
  nowMs = unixNowMs(),
): DiscreteOption[] {
  return candidates.filter((option) => !history.isTabu(option.id, nowMs, option.target_ref));
}
