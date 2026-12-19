/** Execute only the concrete operation selected from the originating perception. */
import type { Bot } from "mineflayer";
import { BodyArbiter } from "../../action/arbiter.js";
import { AmbientPresenceController } from "../../action/ambient.js";
import { AttentionController, type ExplicitGazeTarget } from "../../action/attention.js";
import type { UnreachableBlocks } from "../../action/reachability.js";
import type { BlueprintBuilder } from "../../action/skills/building/building.js";
import { executeBlueprintAdvance } from "../../action/skills/building/builder_runner.js";
import { escapeLava } from "../../action/skills/combat/survival.js";
import { moveContinuously, type MotionControls } from "../../action/skills/mobility/locomotion.js";
import { buildDoorAwareMovements } from "../../action/skills/primitives/navigation.js";
import { friendlyCrouchNod, friendlyWave } from "../../action/skills/social/social.js";
import { actionEffect, rejectAction, type SettleAttempt } from "../../action/evidence.js";
import { executeAtomicAction } from "../../action/space.js";
import type { ObservationStore } from "../../observation/record/store.js";
import type { WorldRecord } from "../../observation/record/world_record.js";
import type { ActionChoice, GazeTarget, Target } from "../../projection/cerebellum_menu.js";
import {
  NON_LOCKING_ACTION_SET,
  type ActionOutcomeDisposition,
} from "../../shared/actions.js";
import { getPathfinderEx } from "../../shared/mineflayer_ext.js";
import { delay } from "../../shared/timing.js";
import { OptionHistory } from "./option_history.js";

export interface CerebellumRuntime {
  worldRecord: WorldRecord;
  unreachable: UnreachableBlocks;
  store?: ObservationStore;
  blueprints?: BlueprintBuilder;
  reserve?: Record<string, number>;
  allowContainerDemolition?: boolean;
  saveDesign?: () => void;
  duplicateReason?: (
    params: import("../../shared/actions.js").AtomicActionParams,
  ) => string | undefined;
  submit?: (
    params: import("../../shared/actions.js").AtomicActionParams,
    id: string,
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
  private active?: ActionChoice;
  private changes: Array<{
    since: number;
    action: string;
    gait: string;
    gaze: string;
    spacing: string;
  }> = [];
  private axisChoices: Record<string, string> = {};
  private directiveRevision = 0;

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

  getDirectiveRevision(): number {
    return this.directiveRevision;
  }

  advanceDirectiveRevision(
    revision: number,
    unreachable?: UnreachableBlocks,
  ): "stale" | "advanced" | "same" {
    if (revision < this.directiveRevision) {
      return "stale";
    }
    if (revision > this.directiveRevision) {
      this.history.beginAssignment();
      this.ambient.clearActive();
      this.attention.clearAmbientTarget();
      unreachable?.clear();
      this.directiveRevision = revision;
      return "advanced";
    }
    return "same";
  }

  updateDirectiveRevisionOnStop(revision: number): void {
    if (revision > this.directiveRevision) {
      this.directiveRevision = revision;
    }
  }

  /** Resets directive revision epoch when the O-Machine transport disconnects (server restart/reload). */
  resetDirectiveRevision(): void {
    this.directiveRevision = 0;
  }

  isActing(): boolean {
    return (
      this.active?.operation.kind === "act" && this.active.id === this.arbiter.getActiveOptionId()
    );
  }

  getMovement(now = Date.now()) {
    const active = this.active && this.active.id === this.arbiter.getActiveOptionId();
    return {
      current: active ? this.axisChoices : null,
      gaze_age_ms: active && this.axisChoices.gaze ? now - this.gazeSince : undefined,
      recent: this.changes
        .map(({ since, ...state }) => ({ ...state, age_ms: now - since }))
        .filter((c, i, changes) => i === changes.length - 1 || c.age_ms <= 60000),
    };
  }

  stop(bot: Bot | null): void {
    this.active = undefined;
    this.axisChoices = {};
    this.changes = [];
    this.ambient.reset();
    this.attention.reset();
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
    if (operation.kind === "act") {
      const rejection =
        rejectAction(bot, operation.params) ?? runtime.duplicateReason?.(operation.params);
      if (rejection) {
        runtime.onActionFinished(id, false, rejection, directiveRevision, "blocked");
        return "deferred";
      }
    }
    const same =
      execution?.action_id === id &&
      !execution.stalled &&
      this.active?.target?.ref === choice.target?.ref &&
      (choice.target?.arrivalRange === undefined ||
        (this.active?.target?.arrivalRange === choice.target.arrivalRange &&
          this.active.target.pos.equals(choice.target.pos)));
    if (
      !same &&
      execution &&
      this.active?.operation.kind === "act" &&
      !choice.urgent &&
      !execution.stalled &&
      (this.active.continuation?.length || execution.elapsed_ms < 2200)
    )
      return "deferred";
    if (
      !same &&
      execution &&
      this.active?.operation.kind === "move" &&
      this.active.operation.mode === "exit" &&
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
    if (same) return "executed";
    this.active = choice;
    return this.arbiter.startCerebellumTask(
      bot,
      id,
      async ({ isCancelled, markProgress, finish }) => {
        const target = choice.target;
        let submitted = false;
        const stale = () => isCancelled() || (!submitted && !!target && !runtime.matches(target));
        if (stale()) return finish(false, "The selected instance changed.", "benign");
        switch (operation.kind) {
          case "move":
          case "hold":
          case "surface": {
            const mode = operation.kind === "move" ? operation.mode : operation.kind;
            const result = await moveContinuously(
              bot,
              mode,
              () => {
                if (stale()) return null;
                const entity = target?.player
                  ? bot.players[target.player]?.entity
                  : target?.entity !== undefined
                    ? bot.entities[target.entity]
                    : null;
                return entity
                  ? {
                      pos: entity.position,
                      yaw: entity.yaw,
                      pitch: entity.pitch,
                      name: target?.player,
                      isSneaking: Boolean(
                        (entity as { crouching?: boolean }).crouching ||
                          ((Number((entity as { metadata?: unknown[] }).metadata?.[0] ?? 0) & 0x02) !== 0),
                      ),
                      heldItem:
                        (entity as { heldItem?: { name?: string } }).heldItem?.name ?? null,
                    }
                  : { pos: target?.pos ?? bot.entity.position, name: target?.player };
              },
              () => this.motion(),
              isCancelled,
              {
                continuousExplore: id.startsWith("explore:"),
                arrivalRange: target?.arrivalRange,
                clearOnCancel: false,
              },
            );
            if (result.reason === "interrupted" || isCancelled()) {
              return finish(false, result.detail, "benign");
            }
            if (result.reason === "target_gone") {
              return finish(
                false,
                mode === "collect" ? "Drop already collected or gone." : result.detail,
                "benign",
              );
            }
            if (result.ok && mode === "collect" && target?.entity !== undefined) {
              // Give the server pickup magnet up to 180ms (exiting immediately once absorbed).
              // If the drop still lingers within reach (full inventory or clipped behind a fence),
              // mark its cell unreachable for 25s so System-1 does not loop on it 5 times.
              for (
                let attempt = 0;
                attempt < 3 && !isCancelled() && bot.entities[target.entity]?.isValid;
                attempt++
              ) {
                await delay(60);
              }
              if (isCancelled()) return;
              const lingering = bot.entities[target.entity];
              if (lingering?.isValid) {
                runtime.unreachable?.mark(lingering.position.floored(), 25_000);
                return finish(
                  false,
                  "Reached the drop but could not pick it up (inventory full or obstructed).",
                  "transient",
                );
              }
              return finish(true, "Collected the drop.", "ok");
            }
            if (result.reason === "route_blocked") {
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
              const outcome = await executeBlueprintAdvance(bot, {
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
              });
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
                  allowDig: false,
                }),
              );
              const steps = [choice, ...(choice.continuation ?? [])];
              let completed = 0;
              for (const step of steps) {
                if (step.operation.kind !== "act") break;
                const params = step.operation.params;
                submitted = false;
                const changed = () =>
                  isCancelled() ||
                  (!submitted &&
                    ((!!step.target && !runtime.matches(step.target)) ||
                      runtime.canContinue?.(step) === false));
                if (changed() || this.history.blocks(step.id))
                  return finish(
                    false,
                    changed()
                      ? `interrupted (${completed} confirmed). Recheck surroundings.`
                      : completed + " confirmed. Recheck the next target.",
                    "benign",
                  );
                let receipt: SettleAttempt | undefined;
                let receiptSettled = false;
                let result: Awaited<ReturnType<typeof executeAtomicAction>>;
                try {
                  result = await executeAtomicAction(bot, params, {
                    ...runtime,
                    arrivalRange: step.target?.arrivalRange,
                    markProgress,
                    isCancelled: params.action === "chest" ? isCancelled : changed,
                    targetChanged: changed,
                    allowContainerDemolition: runtime.allowContainerDemolition,
                    onTemporaryBlockPlaced: (tempPos) => {
                      runtime.blueprints?.recordScaffoldCell(tempPos);
                      runtime.saveDesign?.();
                    },
                    onSubmitted: () => {
                      markProgress();
                      receipt ??= runtime.submit?.(params, step.id);
                      submitted = true;
                      if (!NON_LOCKING_ACTION_SET.has(params.action)) {
                        this.history.markPending(
                          step.id,
                          step.id + " submitted. Inspect before repeating.",
                        );
                      }
                    },
                  });
                } catch (error) {
                  if (receipt && !receiptSettled) {
                    receiptSettled = true;
                    receipt(
                      false,
                      error instanceof Error ? error.message : String(error),
                      "unknown",
                    );
                  }
                  this.history.clearPending(step.id);
                  throw error;
                }
                if (isCancelled()) {
                  if (receipt && !receiptSettled) {
                    receiptSettled = true;
                    receipt(false, "interrupted", "unknown");
                  }
                  this.history.clearPending(step.id);
                  return;
                }
                const effect = actionEffect(params, result, submitted);
                const confirmed = effect === "confirmed";
                if (receipt && !receiptSettled) {
                  receiptSettled = true;
                  receipt(confirmed, result.summary, effect);
                }
                if (confirmed) {
                  this.history.resolve(step.id, !!step.once, step.finishAssignment);
                  if (step.id === "reposition") {
                    this.history.recordReposition(
                      typeof bot.health === "number" ? bot.health : null,
                      Date.now(),
                    );
                  }
                } else {
                  // Never permanently lock out a future retry once execution completes.
                  this.history.clearPending(step.id);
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
          );
          runtime.onActionFinished(id, ok, detail, directiveRevision, disposition);
        },
      },
    );
  }
}
