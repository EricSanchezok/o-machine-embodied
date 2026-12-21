/** Execute only the concrete operation selected from the originating perception. */
import type { Bot } from "mineflayer";
import { BodyArbiter } from "../../action/arbiter.js";
import { AmbientPresenceController } from "../../action/ambient.js";
import { AttentionController, type ExplicitGazeTarget } from "../../action/attention.js";
import type { UnreachableBlocks } from "../../action/reachability.js";
import type { BlueprintBuilder } from "../../action/skills/building/building.js";
import { executeBlueprintAdvance } from "../../action/skills/building/builder_runner.js";
import { escapeLava } from "../../action/skills/combat/survival.js";
import type { MotionControls } from "../../action/skills/mobility/movement_controls.js";
import { moveContinuously } from "../../action/skills/mobility/locomotion.js";
import { buildDoorAwareMovements } from "../../action/skills/primitives/navigation.js";
import { friendlyCrouchNod, friendlyWave } from "../../action/skills/social/social.js";
import { ActionAttempt, rejectAction, type SettleAttempt } from "../../action/evidence.js";
import { withTerrainAction } from "../../action/terrain.js";
import { executeAtomicAction } from "../../action/space.js";
import { nextFootstep } from "../../observation/read/footsteps.js";
import type { ObservationStore } from "../../observation/record/store.js";
import type { WorldRecord } from "../../observation/record/world_record.js";
import type { ActionChoice, GazeTarget, Target } from "../../projection/cerebellum_menu.js";
import { writesResources } from "../../action/resources.js";
import type { ActionOutcomeDisposition } from "../../shared/actions.js";
import { getPathfinderEx } from "../../shared/mineflayer_ext.js";
import { collectSelectedDrop } from "../../action/skills/mobility/collect.js";
import { changesMeleeHand, targetEntity } from "./preflight.js";
import { OptionHistory, type RetryScope } from "./option_history.js";

export interface CerebellumRuntime {
  worldRecord: WorldRecord;
  unreachable: UnreachableBlocks;
  store?: ObservationStore;
  blueprints?: BlueprintBuilder;
  reserve?: Record<string, number>;
  inventoryTargets?: Record<string, number>;
  protectedPartner?: string;
  allowAttacks?: boolean;
  allowContainerDemolition?: boolean;
  saveDesign?: () => void;
  duplicateReason?: (
    params: import("../../shared/actions.js").AtomicActionParams,
  ) => string | undefined;
  submit?: (
    params: import("../../shared/actions.js").AtomicActionParams,
    id: string,
    attempt: string,
  ) => SettleAttempt;
  matches: (target: Target) => boolean;
  canContinue?: (choice: ActionChoice) => boolean;
  onActionFinished: (
    optionId: string,
    ok: boolean,
    detail: string,
    directiveRevision: number,
    disposition: ActionOutcomeDisposition,
  ) => void;
  onCue: (text: string) => void;
  onGiftTossed?: () => void;
  onCombatSwing?: (targetPos: { x: number; y: number; z: number }) => void;
  onArrowShot?: (
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
  ) => void;
}

function isDirectionalGaze(target: GazeTarget): target is { direction: { yaw: number; pitch: number } } {
  return "direction" in target;
}

export class CerebellumExecutor {
  readonly arbiter: BodyArbiter;
  readonly history: OptionHistory;
  readonly attention: AttentionController;
  readonly ambient: AmbientPresenceController;
  private allowAmbientDrift = false;
  private hasDanger = false;
  private gazeSince = 0;
  private active?: { choice: ActionChoice; revision: number; selectedAtMs: number; steering: boolean };
  private changes: Array<{
    since: number;
    action: string;
    gait: string;
    gaze: string;
    spacing: string;
  }> = [];
  private axisChoices: Record<string, string> = {};

  constructor(
    arbiter = new BodyArbiter(),
    history = new OptionHistory(),
    attention = new AttentionController(),
    ambient = new AmbientPresenceController(),
  ) {
    this.arbiter = arbiter;
    this.history = history;
    this.attention = attention;
    this.ambient = ambient;
  }

  setAmbientContext(context: { allowAmbientDrift: boolean; hasDanger: boolean }): void {
    this.allowAmbientDrift = context.allowAmbientDrift;
    this.hasDanger = context.hasDanger;
    if (context.hasDanger || !context.allowAmbientDrift) {
      this.ambient.clearActive();
      if (context.hasDanger) this.attention.clearAmbientTarget();
    }
  }

  get activeChoice() {
    const choice = this.active?.choice;
    return choice?.id === this.arbiter.getActiveOptionId() ? choice : null;
  }

  get activeOperation() {
    return this.activeChoice?.operation;
  }

  getMovement(now = Date.now()) {
    const active = this.activeOperation;
    return {
      current: active ? this.axisChoices : null,
      gaze_age_ms: active && this.axisChoices.gaze ? now - this.gazeSince : undefined,
      recent: this.changes
        .map(({ since, ...state }) => ({ ...state, age_ms: now - since }))
        .filter((c, i, changes) => i === changes.length - 1 || c.age_ms <= 60000),
    };
  }

  private reset(): void {
    this.active = undefined;
    this.axisChoices = {};
    this.changes = [];
    this.ambient.reset();
    this.attention.reset();
  }

  releaseHold(bot: Bot | null): void {
    if (this.activeOperation?.kind !== "hold") return;
    this.reset();
    this.arbiter.releaseCerebellum(bot);
  }

  stop(bot: Bot | null): void {
    this.reset();
    this.arbiter.stopAll(bot, { closeWindow: true });
  }

  private toExplicitGaze(
    gazeId: string,
    target: GazeTarget | undefined,
    runtime: CerebellumRuntime,
  ): ExplicitGazeTarget {
    if (!gazeId || gazeId === "natural") return { kind: "natural" };
    if (gazeId === "keep") return { kind: "keep" };
    if (!target) return { kind: "natural" };
    if (isDirectionalGaze(target)) {
      return { kind: "direction", yaw: target.direction.yaw, pitch: target.direction.pitch };
    }
    if (!runtime.matches(target)) return { kind: "natural" };
    if (target.player || target.entity !== undefined) {
      return {
        kind: "entity",
        player: target.player,
        entityId: target.entity,
        shareView: gazeId.startsWith("with_"),
        fallbackPos: target.pos,
      };
    }
    return {
      kind: "point",
      pos: target.block ? target.pos.offset(0.5, 0.5, 0.5) : target.pos,
    };
  }

  private motion(): MotionControls {
    const { gait = "walk", spacing = "loose", gaze = "natural" } = this.axisChoices;
    return {
      gait,
      spacing,
      attention: this.attention,
      ambient: this.ambient,
      allowAmbientDrift: this.allowAmbientDrift && gaze === "natural" && !this.hasDanger,
      hasDanger: this.hasDanger,
    };
  }

  executeOption(
    bot: Bot,
    choice: ActionChoice,
    axes: Record<string, string>,
    directiveRevision: number,
    runtime: CerebellumRuntime,
    gaze?: GazeTarget,
  ): "executed" | "deferred" {
    if (
      this.arbiter.control.held ||
      this.arbiter.isReflexActive() ||
      this.arbiter.isBrainActionActive()
    )
      return "deferred";
    const execution = this.arbiter.getActiveExecution();
    const { id, operation } = choice;
    const previous = this.active;
    const current = this.activeChoice;
    const bound = current?.target;
    const same =
      execution?.action_id === id &&
      !execution.stalled &&
      previous?.revision === directiveRevision &&
      bound?.ref === choice.target?.ref &&
      bound?.recipient?.ref === choice.target?.recipient?.ref &&
      bound?.recipient?.name === choice.target?.recipient?.name &&
      (choice.target?.arrivalRange === undefined ||
        (bound?.arrivalRange === choice.target.arrivalRange && bound.pos.equals(choice.target.pos)));
    if (
      !same &&
      execution &&
      !execution.stalled &&
      (!execution.interruptible || changesMeleeHand(current, choice))
    )
      return "deferred";
    if (
      !same &&
      execution &&
      current?.operation.kind === "act" &&
      !previous?.steering &&
      !choice.urgent &&
      !execution.stalled &&
      (current.continuation?.length || execution.elapsed_ms < 2200)
    )
      return "deferred";
    if (
      !same &&
      execution &&
      current?.operation.kind === "move" &&
      current.operation.mode === "exit" &&
      operation.kind === "surface" &&
      execution.elapsed_ms < 1800
    )
      return "deferred";
    if (!same && this.history.blocks(id)) return "deferred";

    const now = Date.now();
    if (operation.kind === "move" || operation.kind === "hold") {
      const { gait = "walk", spacing = "loose", gaze: requestedGaze = "natural" } = axes;
      const previousGaze = this.axisChoices.gaze;
      if (previousGaze !== requestedGaze) this.gazeSince = now;
      this.attention.setExplicitGaze(this.toExplicitGaze(requestedGaze, gaze, runtime), now);
      const last = this.changes.at(-1);
      if (
        !same ||
        last?.gait !== gait ||
        last.spacing !== spacing ||
        last.gaze !== requestedGaze
      ) {
        this.changes.push({ since: now, action: id, gait, spacing, gaze: requestedGaze });
        if (this.changes.length > 12) this.changes.shift();
      }
      this.axisChoices = { gait, spacing, gaze: requestedGaze };
    } else {
      this.axisChoices = {};
    }
    if (same) {
      previous.selectedAtMs = now;
      return "executed";
    }
    if (operation.kind === "act") {
      const rejection =
        rejectAction(bot, operation.params, runtime.allowAttacks) ??
        runtime.duplicateReason?.(operation.params);
      if (rejection) {
        if (
          this.history.recordRejection(
            id,
            rejection,
            directiveRevision,
            now,
            choice.target?.ref ?? undefined,
          )
        )
          runtime.onActionFinished(id, false, rejection, directiveRevision, "blocked");
        return "deferred";
      }
    }
    this.history.admit(id);
    const selection = { choice, revision: directiveRevision, selectedAtMs: now, steering: false };
    this.active = selection;
    let retryScope: RetryScope | undefined = operation.kind === "act" &&
      (operation.params.action === "shoot" || operation.params.action === "melee")
        ? "encounter" : undefined;
    return this.arbiter.startCerebellumTask(
      bot,
      id,
      async ({ signal, isCancelled, markProgress, finish }) => {
        const target = choice.target;
        const stale = () => isCancelled() || (!!target && !runtime.matches(target));
        if (stale()) return finish(false, "The selected instance changed.", "benign");
        switch (operation.kind) {
          case "move":
          case "hold":
          case "surface": {
            const mode = operation.kind === "move" ? operation.mode : operation.kind;
            const move = () =>
              withTerrainAction(bot, { autonomous: true, cancelled: stale }, () =>
                moveContinuously(
                  bot,
                  mode,
                  () => {
                    if (stale()) return null;
                    const entity = target && targetEntity(bot, target);
                    if ((target?.player || target?.entity !== undefined) && !entity) return null;
                    return entity
                      ? {
                          pos: entity.position,
                          yaw: entity.yaw,
                          pitch: entity.pitch,
                          name: target?.player,
                          isSneaking: Boolean(
                            (entity as { crouching?: boolean }).crouching ||
                              (Number((entity as { metadata?: unknown[] }).metadata?.[0] ?? 0) &
                                0x02) !==
                                0,
                          ),
                          heldItem: (entity as { heldItem?: { name?: string } }).heldItem?.name ?? null,
                        }
                      : { pos: target?.pos ?? bot.entity.position, name: target?.player };
                  },
                  () => this.motion(),
                  isCancelled,
                  {
                    obstacles: runtime.store?.mobility.obstacles,
                    followStep:
                      mode === "follow" && target?.ref && runtime.store
                        ? () => nextFootstep(bot, runtime.store!, target.ref!)
                        : undefined,
                    continuousExplore: id.startsWith("explore:"),
                    arrivalRange: target?.arrivalRange,
                    clearOnCancel: false,
                  },
                ),
              );
            const result =
              mode === "collect" && target?.entity !== undefined
                ? await collectSelectedDrop(bot, bot.entities[target.entity], move, isCancelled)
                : await move();
            if (result.reason === "interrupted" || isCancelled()) {
              return finish(false, result.detail, "benign");
            }
            if (result.reason === "target_gone" || result.reason === "pickup_unconfirmed")
              return finish(false, result.detail, "benign");
            if (result.reason === "route_blocked") {
              retryScope =
                mode === "follow" || target?.arrivalRange !== undefined ? "assigned" : "incidental";
              if (mode === "collect") {
                if (target?.pos) runtime.unreachable?.mark(target.pos.floored(), 30_000);
                const liveDrop = target?.entity !== undefined ? bot.entities[target.entity] : undefined;
                if (liveDrop?.position) {
                  runtime.unreachable?.mark(liveDrop.position.floored(), 30_000);
                }
              }
              return finish(false, result.detail, "transient");
            }
            return finish(
              result.ok,
              result.detail,
              result.ok ? "ok" : "blocked",
            );
          }
          case "nod": {
            const releaseHeadLock = this.attention.acquireActionLock();
            try {
              await friendlyCrouchNod(bot, isCancelled);
            } finally {
              releaseHeadLock();
            }
            this.history.recordSocialEmote(Date.now());
            return finish(true, "Nodded.");
          }
          case "wave": {
            const releaseHeadLock = this.attention.acquireActionLock();
            try {
              await friendlyWave(bot, isCancelled, undefined, runtime.store);
            } finally {
              releaseHeadLock();
            }
            this.history.recordSocialEmote(Date.now());
            return finish(true, "Waved.");
          }
          case "escape": {
            const releaseHeadLock = this.attention.acquireActionLock();
            try {
              const escaped = await escapeLava(bot, isCancelled);
              return finish(escaped, escaped ? "Out of lava." : "Still in lava.");
            } finally {
              releaseHeadLock();
            }
          }
          case "build_advance": {
            const releaseHeadLock = this.attention.acquireActionLock();
            try {
              const bp = runtime.blueprints;
              const store = runtime.store;
              if (!bp || !store) {
                return finish(false, "No active blueprint manager or observation store.");
              }
              const outcome = await withTerrainAction(
                bot,
                { role: "blueprint", autonomous: true, cancelled: isCancelled },
                () =>
                  executeBlueprintAdvance(bot, {
                    blueprints: bp,
                    store,
                    unreachable: runtime.unreachable,
                    reserve: runtime.reserve,
                    allowContainerDemolition: runtime.allowContainerDemolition,
                    protectedCells: operation.protectedCells,
                    ...(operation.maxOps !== undefined ? { maxOps: operation.maxOps } : {}),
                    isCancelled,
                    markProgress,
                    onScaffoldChanged: () => {
                      bp.invalidateSurveyCache();
                      runtime.saveDesign?.();
                    },
                  }),
              );
              return finish(outcome.ok, outcome.summary);
            } finally {
              releaseHeadLock();
            }
          }
          case "act": {
            const releaseHeadLock = this.attention.acquireActionLock();
            try {
              getPathfinderEx(bot)?.setMovements?.(
                buildDoorAwareMovements(bot, "cautious", {
                  allowOpenClosedDoors: true,
                }),
              );
              const steps = [choice, ...(choice.continuation ?? [])];
              let completed = 0;
              for (const step of steps) {
                if (step.operation.kind !== "act") break;
                const params = step.operation.params;
                const attempt = new ActionAttempt(params, (operation, id) =>
                  runtime.submit?.(operation, step.id, id),
                );
                const revoked = () =>
                  isCancelled() || (!attempt.submitted && runtime.canContinue?.(step) === false);
                const changed = () =>
                  revoked() || (!attempt.submitted && !!step.target && !runtime.matches(step.target));
                // Container access checks both halves and the active window after opening.
                // The original menu reference is intentionally stricter than that check.
                const interrupted = params.action === "chest" ? revoked : changed;
                if (changed() || this.history.blocks(step.id))
                  return finish(
                    false,
                    changed()
                      ? `interrupted (${completed} confirmed). Recheck surroundings.`
                      : completed + " confirmed. Recheck the next target.",
                    "benign",
                  );
                const { outcome: result, effect } = await attempt.run(
                  () =>
                    executeAtomicAction(bot, params, {
                      ...runtime,
                      attemptId: attempt.id,
                      autonomous: true,
                      onSteeringStarted: () => {
                        // A nested movement cannot make a transfer or a sequence preemptible.
                        if (steps.length === 1 && !writesResources(params)) selection.steering = true;
                      },
                      lastSelectedAtMs: () => selection.selectedAtMs,
                      arrivalRange: step.target?.arrivalRange,
                      markProgress,
                      isCancelled: interrupted,
                      targetChanged: changed,
                      onSubmitted: (resolved, readProgress) => {
                        attempt.submit(interrupted, resolved, readProgress);
                        markProgress();
                      },
                    }),
                  signal,
                );
                if (isCancelled()) return;
                const confirmed = effect === "confirmed";
                if (confirmed) this.history.resolve(step.id, !!step.once);
                // Movement can complete without improving cover. Pace the step, never upgrade its outcome.
                if (params.action === "reposition" && result.data?.changed_position && !result.data.self_damage_observed) {
                  const prior = result.data.prior_exposure;
                  if (Array.isArray(prior)) this.history.recordReposition(bot.health, prior);
                }
                markProgress();
                if (!confirmed || steps.length === 1) {
                  return finish(
                    confirmed,
                    result.summary,
                    result.disposition ?? (confirmed ? "ok" : "blocked"),
                  );
                }
                completed++;
              }
              return finish(completed === steps.length, completed + " confirmed.");
            } finally {
              releaseHeadLock();
            }
          }
        }
      },
      {
        onFinished: (ok, detail, disposition) => {
          this.history.recordOutcome(
            id,
            ok,
            detail,
            directiveRevision,
            Date.now(),
            choice.target?.ref ?? undefined,
            disposition,
            retryScope,
          );
          runtime.onActionFinished(id, ok, detail, directiveRevision, disposition);
        },
      },
    );
  }
}
