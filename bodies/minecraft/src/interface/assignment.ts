import type { TerrainGrants } from "../action/terrain_grants.js";
import type { BodyProjectionContext } from "@omachine/body-sdk";
import {
  evaluateActiveDanger,
  isActiveHazard,
  type ConnectedWorldSnapshot,
} from "../observation/read/snapshot.js";
import type { ActionChoice, Operation } from "../projection/cerebellum_menu.js";
import { isSurvivalOptionId, type BlueprintProgress } from "../shared/actions.js";
import { companionExposure } from "../observation/read/companion.js";
import type { ContactReview } from "../observation/record/combat_telemetry.js";
import { EncounterProgress } from "./encounter_progress.js";
import { FollowProgress } from "./follow_progress.js";
import {
  assistsPartner,
  companionLimit,
  followingPartner,
  sharedTravelPartner,
  normalizeActivity,
  STATIONARY_TOLERANCE,
  type ActivityParams,
} from "../shared/activity.js";
import type { AtomicActionParams } from "../shared/actions.js";
import { formatBlockKey, measureDestination } from "../shared/coords.js";

type Phase = "working" | "arrived" | "guarding" | "returning" | "assisting" | "complete";
type Agreement = BodyProjectionContext & { params: ActivityParams };

export interface Milestone {
  evidence: string;
  terminal: boolean;
}

/** One current task. A cancellation is a revision barrier, never a suspended task stack. */
export class Assignment {
  private agreement?: Agreement;
  private phase: Phase = "working";
  private lastResult?: Milestone;
  private follow?: FollowProgress;
  private encounters = new EncounterProgress();
  private farthestFromPost = 0;
  private limit?: string;
  private reportedLimit?: string;
  private cancelledThrough = -1;
  private transferred = 0;
  private readonly outgoing = new Set<string>();

  constructor(private readonly combat: ContactReview) {}

  get projection() {
    const params = this.agreement?.params;
    if (!this.agreement || !params || (!params.transfer && !this.outgoing.size)) return this.agreement;
    return {
      ...this.agreement,
      outgoingMaterials: this.outgoing,
      params: params.transfer
        ? { ...params, count: Math.max(0, (params.count ?? 0) - this.transferred) }
        : params,
    };
  }

  recordTransfer(
    params: ActivityParams,
    operation: AtomicActionParams,
    quantities: Record<string, number>,
    resources: string[],
  ) {
    if (params !== this.agreement?.params) return false;
    const { action, mode } = operation;
    const sent = action === "give" || action === "drop" || (action === "chest" && mode === "store");
    if (sent) {
      for (const key of resources) {
        if (key.startsWith("inventory:")) this.outgoing.add(key.slice("inventory:".length));
      }
    }
    if (
      !params.transfer ||
      !params.target ||
      !params.material ||
      action !== "chest" ||
      mode !== params.transfer ||
      !resources.includes("block:" + formatBlockKey(params.target))
    )
      return sent;
    this.transferred += quantities[params.material] ?? 0;
    return true;
  }

  get current() {
    return this.agreement;
  }
  get activeParams() {
    return this.agreement && this.accepts(this.agreement) && !this.completed
      ? this.agreement.params
      : undefined;
  }

  get protectedPartner() {
    const params = this.activeParams;
    return params && assistsPartner(params) ? params.partner : undefined;
  }

  progress(grants?: TerrainGrants) {
    const state = this.state;
    if (!state) return;
    const params = this.activeParams;
    const summary = params && grants?.summary(params);
    const active = summary?.grants.filter((grant) => grant.active);
    const terrain =
      summary && (active?.length || summary.gaps.length)
        ? { grants: active, gaps: summary.gaps }
        : undefined;
    return {
      ...state, active: Boolean(params), terrain,
      ...(this.encounters.latest && { last_encounter: this.encounters.latest }),
    };
  }

  get revision() {
    return this.agreement?.directive_revision ?? this.cancelledThrough;
  }
  get currentPhase() {
    return this.phase;
  }

  get completed() {
    return this.phase === "complete";
  }
  get state() {
    return (
      this.agreement && {
        revision: this.revision,
        ...(this.agreement.params.allow_attacks === false && { allow_attacks: false }),
        ...(this.limit && { limit: this.limit }),
        ...(this.agreement.params.partner && {
          partner: this.agreement.params.partner,
          protection: this.agreement.params.protection,
          allowed: this.agreement.params.allowed,
        }),
        phase: this.phase,
        transfer: this.agreement.params.transfer
          ? {
              direction: this.agreement.params.transfer,
              material: this.agreement.params.material,
              target: this.agreement.params.target,
              requested: this.agreement.params.count,
              verified: this.transferred,
            }
          : undefined,
        outgoing: this.outgoing.size ? [...this.outgoing] : undefined,
        result: this.lastResult,
        anchor:
          this.agreement.params.activity === "guard" ? this.agreement.params.destination : undefined,
      }
    );
  }

  accept(context: BodyProjectionContext, grants?: TerrainGrants): boolean {
    if (context.directive_revision <= this.revision) return false;
    const ongoing = this.activeParams;
    this.transferred = 0;
    this.outgoing.clear();
    const params = normalizeActivity(context.params);
    const previous =
      ongoing && ongoing.protection !== "self"
        ? (this.follow?.partner ??
          followingPartner(ongoing) ??
          (assistsPartner(ongoing) ? ongoing.partner : undefined))
        : undefined;
    this.limit = companionLimit(params, { previous });
    if (
      !ongoing ||
      params.partner !== ongoing.partner ||
      (assistsPartner(params) && !this.limit) ||
      params.protection === "self"
    ) {
      this.reportedLimit = undefined;
    }
    this.follow = undefined;
    this.farthestFromPost = 0;
    this.encounters = new EncounterProgress();
    this.agreement = { ...context, params };
    this.phase = "working";
    this.lastResult = undefined;
    if (this.activeParams) grants?.accept(this.activeParams, ongoing);
    return true;
  }

  cancel(revision = this.revision): void {
    this.cancelledThrough = Math.max(this.revision, revision);
    this.agreement = undefined;
    this.encounters = new EncounterProgress();
    this.limit = undefined;
    this.follow = undefined;
    this.farthestFromPost = 0;
    this.reportedLimit = undefined;
    this.lastResult = undefined;
    this.phase = "working";
  }

  /** A new transport has an independent revision sequence. */
  reset(): void {
    this.cancel();
    this.cancelledThrough = -1;
  }

  accepts(agreement: BodyProjectionContext, nowMs = Date.now()) {
    return agreement === this.agreement && (agreement.expires_at_ms ?? Infinity) > nowMs;
  }

  permits(choice: ActionChoice) {
    if (isSurvivalOptionId(choice.id) || choice.protection) return true;
    if (this.completed) return false;
    if (choice.operation?.kind !== "act") return true;
    const { action, mode, items, target, count } = choice.operation.params;
    if (action !== "chest" || mode === "inspect" || mode === "audit") return true;
    if (
      (mode === "take" || mode === "restock") &&
      [target, ...Object.keys(items ?? {})].some((name) => name && this.outgoing.has(name))
    )
      return false;
    const params = this.agreement?.params;
    return (
      !params?.transfer ||
      (mode === params.transfer &&
        target === params.material &&
        (count ?? 1) <= (params.count ?? 0) - this.transferred)
    );
  }

  /** An actual follow establishes joint travel, never permission to intervene.
   * A recipient name or nearby player alone establishes neither. */
  private trackEscort(params: ActivityParams, operation?: Operation) {
    if (this.follow) return;
    const movingWith =
      operation?.kind === "move" && operation.mode === "follow" ? operation.target.player : undefined;
    const partner = sharedTravelPartner(params, movingWith);
    if (!partner) return;
    this.follow = new FollowProgress(partner);
    if (movingWith === partner && !this.limit) {
      this.limit = companionLimit(params, { following: partner });
    }
  }

  interruptPause(): void {
    this.follow?.interruptPause();
  }

  private transition(phase: Phase, evidence: string): Milestone {
    this.phase = phase;
    this.lastResult = { evidence, terminal: this.completed };
    return this.lastResult;
  }

  confirmed(choice: ActionChoice, detail: string): Milestone | undefined {
    if (
      !this.agreement ||
      this.completed ||
      !choice.primary ||
      !this.agreement.params.once ||
      this.agreement.params.until ||
      this.agreement.params.transfer ||
      // Ending a route cannot confirm a landing. Inspect the current world.
      (this.agreement.params.destination && choice.target?.arrivalRange !== undefined)
    )
      return;
    return this.transition("complete", detail);
  }

  observe(
    snapshot: ConnectedWorldSnapshot,
    plan: BlueprintProgress | null,
    context: {
      operation?: Operation;
      canAdvance?: boolean;
      danger?: ReturnType<typeof evaluateActiveDanger>;
    } = {},
  ): Milestone | undefined {
    const params = this.agreement?.params;
    if (!params || this.completed) return;
    // A busy actuator suspends milestones, not the observations that inform them.
    const { operation, canAdvance = true, danger = evaluateActiveDanger(snapshot) } = context;
    this.trackEscort(params, operation);
    const partnerAtRisk = Boolean(companionExposure(snapshot, params.partner));
    const canPause = canAdvance && !danger.hasDanger && !partnerAtRisk;
    const pause = this.follow?.observe(snapshot, this.combat, canPause);
    const outcome = this.encounters.observe(
      snapshot, this.combat, params.partner, danger.hasCombatRisk || partnerAtRisk, canAdvance,
    );
    if (!canAdvance) return;
    const progress = this.advance(snapshot, plan, params, { pause, partnerAtRisk, hasDanger: danger.hasDanger });
    if (!outcome || params.quiet || progress?.terminal) return progress;
    return { evidence: progress ? progress.evidence + ". " + outcome : outcome, terminal: false };
  }

  private advance(
    snapshot: ConnectedWorldSnapshot,
    plan: BlueprintProgress | null,
    params: ActivityParams,
    observed: { pause?: string; partnerAtRisk: boolean; hasDanger: boolean },
  ): Milestone | undefined {
    const { pause, partnerAtRisk, hasDanger } = observed;
    const { activity, until } = params;
    if (
      activity === "guard" &&
      !params.destination &&
      snapshot.controls.grounded &&
      !snapshot.mobility?.mounted &&
      !snapshot.hazards.some(isActiveHazard) &&
      snapshot.mobility?.landing?.supported !== false
    )
      params.destination = snapshot.position.clone();
    const approach = measureDestination(params, snapshot);
    if (activity === "guard") {
      const assisting = assistsPartner(params) && partnerAtRisk;
      if (approach?.verified && approach.distance > approach.radius + STATIONARY_TOLERANCE) {
        this.farthestFromPost = Math.max(this.farthestFromPost, approach.distance);
      }
      this.phase = !approach
        ? "working"
        : assisting
          ? "assisting"
          : !approach.reached
            ? "returning"
            : "guarding";
      if (this.phase !== "guarding") this.lastResult = undefined;
    }
    const facts: string[] = [];
    const arrival = approach?.reached
      ? `${approach.distance.toFixed(1)} blocks from the destination` +
        (snapshot.resolvedDestination
          ? ` (ground-snapped from y=${snapshot.resolvedDestination.snappedFromY})`
          : "")
      : "";
    let satisfied = true;
    const oneTrip = params.once && params.destination && !activity && !until;
    if (until?.distance !== undefined || activity === "travel" || oneTrip) {
      if (arrival) facts.push(arrival);
      else satisfied = false;
    }
    for (const [name, minimum] of Object.entries(until?.inventory ?? {})) {
      const count = snapshot.inventoryCounts[name] ?? 0;
      if (count < minimum) satisfied = false;
      else facts.push(name + " ×" + count);
    }
    if (until?.built) {
      if (
        !plan?.complete ||
        plan.revision !== params.build_revision ||
        plan.unknown > 0 ||
        plan.scaffoldCount > 0
      )
        satisfied = false;
      else facts.push("revision " + plan.revision + " matches all " + plan.total + " cells");
    }
    if (params.transfer) {
      if (!params.count || this.transferred < params.count) satisfied = false;
      else facts.push(`${params.transfer} ${this.transferred} ${params.material} verified`);
    }
    const work = params.build_revision !== undefined || params.material;
    if (satisfied && facts.length && (params.transfer || until || !work))
      return this.transition("complete", facts.join(", "));
    if (arrival && activity !== "guard" && this.phase !== "arrived")
      return this.transition("arrived", "Reached the work area, " + arrival);
    if (this.limit && !params.quiet && this.reportedLimit !== this.limit) {
      this.reportedLimit = this.limit;
      return this.transition(this.phase, this.limit);
    }
    // A pause invites a review. It cannot describe the remainder of a continuing trip.
    if (pause) return { evidence: pause, terminal: false };
    if (
      this.phase === "guarding" &&
      this.farthestFromPost > 0 &&
      approach?.reached &&
      snapshot.controls.grounded &&
      !snapshot.mobility?.mounted &&
      !hasDanger
    ) {
      const result = this.transition(
        "guarding",
        `Within range of the guard post at ${formatBlockKey(approach.goal)}. ` +
          `Distance to post decreased from ${this.farthestFromPost.toFixed(1)} to ${approach.distance.toFixed(1)} blocks`,
      );
      this.farthestFromPost = 0;
      if (!params.quiet) return result;
    }
  }
}
