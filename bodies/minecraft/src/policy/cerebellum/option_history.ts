/** Short-term S1 progress and failures. World writes and task completion live outside policy. */

import { type BodyProjectionContext, type DiscreteOption, unixNowMs } from "@omachine/body-sdk";

import { distanceBetween, measureDestination, type DestinationObservation } from "../../shared/coords.js";
import type { Operation } from "../../projection/cerebellum_menu.js";
import { exposedToAvatar } from "../../observation/read/threats.js";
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

export type RetryScope = "assigned" | "incidental" | "encounter";

interface FailureTracker {
  rejection?: string;
  progress?: string;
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

interface ActivityObservation {
  revision: number;
  params?: BodyProjectionContext["params"];
  blueprint: BlueprintProgress | null;
  operation?: Operation;
  actionId?: string;
  canTrackPause: boolean;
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
const DESTINATION_HOLD_MS = 15_000;
const DESTINATION_HOLD_RADIUS = 0.4;
const NO_PROGRESS_TABU_DURATION_MS = 30_000;
const SOCIAL_EMOTE_COOLDOWN_MS = 30_000;
const REPOSITION_COOLDOWN_MS = 3_500;
const DEFAULT_OUTCOME_TTL_MS = 35_000;

/** Ignore clock noise and unrelated pickups when judging a route or goal. */
export function computeProgressDigest(
  snapshot: ConnectedWorldSnapshot,
  blueprintProgress: BlueprintProgress | null,
  params?: BodyProjectionContext["params"],
): string {
  const bx = Math.floor(snapshot.position.x);
  const by = Math.floor(snapshot.position.y);
  const bz = Math.floor(snapshot.position.z);
  const relevant = new Set(Object.keys((params?.until as { inventory?: object })?.inventory ?? {}));
  if (typeof params?.material === "string") relevant.add(params.material);
  const inv = [...relevant].sort().map((key) => key + "=" + (snapshot.inventoryCounts[key] ?? 0));
  const companion =
    typeof params?.partner === "string" &&
    snapshot.players.find((player) => player.username === params.partner);
  const contact = companion
    ? [
        companion.ref,
        Math.floor(companion.pos.x / 2),
        Math.floor(companion.pos.y),
        Math.floor(companion.pos.z / 2),
      ]
    : [];
  const risk = snapshot.hostiles
    .slice(0, 4)
    .map((h) =>
      [h.ref ?? h.id, h.access, Math.floor(h.distance / 3), h.is_swelling, h.targeting_player].join("/"),
    );
  const bp = blueprintProgress
    ? `${blueprintProgress.revision}:${blueprintProgress.placed}:${blueprintProgress.scaffoldCount}`
    : "-";
  return [
    bx,
    by,
    bz,
    bp,
    inv,
    contact,
    risk,
    snapshot.health,
    snapshot.hazards,
    snapshot.blockedCompassDirs,
  ].join("|");
}

export class OptionHistory {
  private readonly completed = new Set<string>();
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
  private lastReposition?: { at: number; health: number; exposure: Set<string> };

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
    this.lastReposition = undefined;
    this.completed.clear();
  }

  /** Starting a walk does not prove a step. Preserve the position sample
   * across short starts, and report an outstanding stall only at rest. */
  observeActivity(snapshot: ConnectedWorldSnapshot, activity: ActivityObservation) {
    const { revision, params, blueprint, operation, actionId, canTrackPause } = activity;
    this.observeProgress(computeProgressDigest(snapshot, blueprint, params));
    const holding = !actionId || actionId === "hold_position";
    const approaching =
      operation?.kind === "move" &&
      operation.mode === "travel" &&
      operation.target.arrivalRange !== undefined;
    const destinationPause = this.observeDestinationHold(
      canTrackPause && (holding || approaching) ? params ?? null : null,
      snapshot,
      revision,
    );
    const alert = canTrackPause && holding && this.takeStallAlert(revision, snapshot.nowMs)
      ? this.getActiveStallNotice(revision, snapshot.nowMs)
      : undefined;
    return { destinationPause, alert };
  }

  observeProgress(digest: string): void {
    if (digest && digest !== this.lastProgressDigest) {
      for (const [key, failure] of this.optionFailures)
        if (failure.progress !== undefined) this.optionFailures.delete(key);
      this.lastProgressDigest = digest;
      this.stallNotice = null;
    }
  }

  /** Return the current evidence even after the one notification was sent.
   * A pause can outlive a failed walk without another action finishing. */
  observeDestinationHold(
    params: BodyProjectionContext["params"] | null,
    snapshot: DestinationObservation & Pick<ConnectedWorldSnapshot, "connection" | "world" | "nowMs">,
    revision: number,
  ): string | undefined {
    const approach = params && measureDestination(params, snapshot);
    this.heldDestination = undefined;
    if (
      !approach ||
      approach.reached ||
      (Array.isArray(params?.allowed) && !params.allowed.includes("travel"))
    ) {
      this.waiting = undefined;
      return;
    }
    const { position, world, connection, nowMs } = snapshot;
    if (approach.gap) {
      this.waiting = undefined;
      this.heldDestination = {
        summary: approach.gap,
        directiveRevision: revision,
        expiresAtMs: nowMs + 5000,
      };
      return approach.gap;
    }
    const { goal, radius, distance } = approach;
    const key = [connection, world, revision, goal.x, goal.y, goal.z, radius].join(",");
    if (this.waiting?.key !== key || distanceBetween(position, this.waiting.position) > DESTINATION_HOLD_RADIUS) {
      this.waiting = { key, since: nowMs, position: { ...position } };
      return;
    }
    if (nowMs - this.waiting.since < DESTINATION_HOLD_MS) return;
    const missing = !approach.verified
      ? "The destination or passenger position is unverified"
      : !approach.stable
        ? "Still missing stable footing or a settled ride"
        : snapshot.destinationSeparated
          ? "A floor separates you from the destination"
          : `Arrival requires ${radius} blocks or less`;
    // A crossed threshold changes the decision. Another second alone does not.
    const pause = `Still within ${DESTINATION_HOLD_RADIUS} blocks of the same spot after ${DESTINATION_HOLD_MS / 1000}s, ${distance.toFixed(2)} blocks from (${goal.x}, ${goal.y}, ${goal.z}). ${missing}.`;
    this.heldDestination = {
      summary: pause + " Inspect the approach or choose an intermediate waypoint.",
      directiveRevision: revision,
      expiresAtMs: nowMs + 5_000,
    };
    return pause;
  }

  /** Signal once per observed state, without interrupting the player's current action. */
  takeStallAlert(directiveRevision: number, nowMs = unixNowMs()): boolean {
    if (
      directiveRevision <= 0 ||
      !this.lastProgressDigest ||
      !this.getActiveStallNotice(directiveRevision, nowMs) ||
      this.reportedDigest === this.lastProgressDigest ||
      nowMs - this.lastReportAtMs < NO_PROGRESS_LOOP_WINDOW_MS
    )
      return false;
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

  recordReposition(health: number, exposure: string[], nowMs = unixNowMs()): void {
    this.lastReposition = { at: nowMs, health, exposure: new Set(exposure) };
  }

  /** Pace a completed step only while the avatar faces the same danger. */
  isRepositionCoolingDown(view: Pick<ConnectedWorldSnapshot, "health" | "nowMs" | "hostiles" | "recentDamageTaken">): boolean {
    const step = this.lastReposition;
    if (!step || view.nowMs < step.at || view.nowMs - step.at >= REPOSITION_COOLDOWN_MS) return false;
    if (view.health === null || view.health < step.health - 0.5) return false;
    if (view.recentDamageTaken?.some(hit => hit.at_ms >= step.at)) return false;
    return !view.hostiles.some(h =>
      (!h.is_neutral || h.is_provoked) && exposedToAvatar(h) && (!h.ref || !step.exposure.has(h.ref)),
    );
  }

  resolve(key: string, once: boolean): void {
    if (once && !isSurvivalOptionId(key)) this.completed.add(key);
  }

  blocks(key: string): boolean {
    return this.completed.has(key);
  }

  /** Reject once per unchanged precondition, not once per menu or network retry. */
  recordRejection(id: string, reason: string, revision: number, nowMs: number, ref?: string): boolean {
    const last = this.optionFailures.get(id);
    if (last?.rejection === reason && last.targetRef === ref) return false;
    this.recordOutcome(id, false, reason, revision, nowMs, ref, "blocked");
    this.optionFailures.set(id, {
      targetRef: ref,
      rejection: reason,
      consecutiveFailures: 1,
      suppressedUntilMs: Infinity,
    });
    this.stallNotice = {
      summary: reason,
      directiveRevision: revision,
      expiresAtMs: nowMs + FAILURE_TABU_DURATION_MS,
    };
    return true;
  }

  admit(id: string): void {
    const previous = this.optionFailures.get(id);
    if (!previous?.rejection) return;
    this.optionFailures.delete(id);
    if (this.stallNotice?.summary === previous.rejection) this.stallNotice = null;
  }

  recordOutcome(
    optionId: string,
    ok: boolean,
    detail: string,
    directiveRevision = 0,
    nowMs = unixNowMs(),
    targetRef?: string,
    disposition?: ActionOutcomeDisposition,
    scope?: RetryScope,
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

    // Changing danger affects retry timing, never the authority to fight.
    const reactive = scope === "encounter" || isSurvivalOptionId(optionId);
    if (ok) {
      this.optionFailures.delete(optionId);
      const isSocialGesture = optionId === "wave" || optionId === "nod";
      if (!reactive && !isSocialGesture && this.lastProgressDigest) {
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
    if (resolvedDisposition === "benign") {
      return;
    }

    const previous = this.optionFailures.get(optionId);
    const consecutiveFailures =
      (previous?.targetRef === targetRef ? (previous?.consecutiveFailures ?? 0) : 0) + 1;
    const assignedRoute = scope === "assigned";
    const route = assignedRoute || scope === "incidental";
    const tabuThreshold = route ? 1 : reactive ? 3 : 2;
    const tabuDurationMs =
      reactive || assignedRoute
        ? REPOSITION_COOLDOWN_MS
        : route
          ? EXPLORE_BLOCKED_TABU_DURATION_MS
          : FAILURE_TABU_DURATION_MS;
    if (assignedRoute && directiveRevision > 0) {
      // The planner has already exhausted distinct approaches. One report is
      // sufficient. A moved companion or changed exit can reopen this route.
      this.stallNotice = {
        summary: detail,
        directiveRevision,
        expiresAtMs: nowMs + FAILURE_TABU_DURATION_MS,
      };
    } else if (consecutiveFailures >= Math.max(tabuThreshold, 2) && directiveRevision > 0) {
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
      progress: reactive || assignedRoute ? this.lastProgressDigest : undefined,
      targetRef,
      suppressedUntilMs: consecutiveFailures >= tabuThreshold ? nowMs + tabuDurationMs : 0,
    });
  }

  isTabu(optionId: string, nowMs = unixNowMs(), targetRef?: string): boolean {
    const tracker = this.optionFailures.get(optionId);
    if (!tracker) return false;
    if (tracker.progress !== undefined && tracker.progress !== this.lastProgressDigest) {
      this.optionFailures.delete(optionId);
      return false;
    }
    if (tracker.targetRef !== undefined && targetRef !== undefined && tracker.targetRef !== targetRef) {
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
    this.lastReposition = undefined;
    this.waiting = undefined;
    this.heldDestination = undefined;
    this.reportedDigest = undefined;
    this.lastReportAtMs = -Infinity;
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
 * `projection/cerebellum_menu.ts`. Survival backoff ends on new danger or after a short retry interval.
 */
export function filterTabuOptions(
  candidates: readonly DiscreteOption[],
  history: OptionHistory,
  nowMs = unixNowMs(),
): DiscreteOption[] {
  return candidates.filter((option) => !history.isTabu(option.id, nowMs, option.target_ref));
}
