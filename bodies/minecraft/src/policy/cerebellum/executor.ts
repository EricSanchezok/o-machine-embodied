/** Execute only the concrete operation selected from the originating perception. */
import type { Bot } from "mineflayer";
import { BodyArbiter } from "../../action/arbiter.js";
import type { UnreachableBlocks } from "../../action/reachability.js";
import { engageHostileBurst } from "../../action/skills/combat.js";
import { moveContinuously, type MotionControls } from "../../action/skills/locomotion.js";
import { buildDoorAwareMovements, escapeLava } from "../../action/skills/navigation.js";
import { friendlyCrouchNod } from "../../action/skills/social.js";
import { executeAtomicAction } from "../../action/space.js";
import type { ActionChoice, Target } from "../../projection/cerebellum_menu.js";
import type { WorldRecord } from "../../observation/record/world_record.js";
import { OptionHistory } from "./option_history.js";

export interface CerebellumRuntime {
  worldRecord: WorldRecord;
  unreachable: UnreachableBlocks;
  submit?: (
    params: import("../../shared/actions.js").AtomicActionParams,
    id: string,
  ) => (confirmed: boolean, summary: string) => void;
  matches: (target: Target) => boolean;
  canContinue?: (choice: ActionChoice) => boolean;
  onActionFinished: (
    optionId: string,
    ok: boolean,
    detail: string,
    directiveRevision: number,
  ) => void;
  onCue: (text: string) => void;
  onGiftTossed?: () => void;
  onCombatSwing?: (targetPos: { x: number; y: number; z: number }) => void;
  onArrowShot?: (
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
  ) => void;
}

export class CerebellumExecutor {
  readonly arbiter: BodyArbiter;
  readonly history: OptionHistory;
  private gaze?: Target;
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

  constructor(arbiter = new BodyArbiter(), history = new OptionHistory()) {
    this.arbiter = arbiter;
    this.history = history;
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
    this.gaze = undefined;
    this.axisChoices = {};
    this.changes = [];
    this.arbiter.stopAll(bot);
  }

  private motion(bot: Bot, runtime: CerebellumRuntime): MotionControls {
    const { gait = "walk", spacing = "trail", gaze = "path" } = this.axisChoices;
    let look: MotionControls["look"] = gaze === "keep" ? "keep" : "path";
    const target = this.gaze;
    if (target && runtime.matches(target)) {
      const entity = target.player
        ? bot.players[target.player]?.entity
        : target.entity !== undefined
          ? bot.entities[target.entity]
          : null;
      if (entity)
        look = gaze.startsWith("with_")
          ? { yaw: entity.yaw, pitch: entity.pitch }
          : entity.position.offset(0, entity.height * 0.88, 0);
      else look = target.block ? target.pos.offset(0.5, 0.5, 0.5) : target.pos;
    }
    return { gait, spacing, look };
  }

  executeOption(
    bot: Bot,
    choice: ActionChoice,
    axes: Record<string, string>,
    directiveRevision: number,
    runtime: CerebellumRuntime,
    gaze?: Target,
  ): "executed" | "deferred" {
    if (
      this.arbiter.control.held ||
      this.arbiter.isReflexActive() ||
      this.arbiter.isBrainActionActive()
    )
      return "deferred";
    const execution = this.arbiter.getActiveExecution();
    const { id, operation } = choice;
    const same =
      execution?.action_id === id &&
      !execution.stalled &&
      this.active?.target?.ref === choice.target?.ref;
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
    if (operation.kind === "move" || operation.kind === "hold") {
      const { gait = "walk", spacing = "trail", gaze: attention = "path" } = axes;
      if (this.axisChoices.gaze !== attention) this.gazeSince = Date.now();
      const last = this.changes.at(-1);
      if (!same || last?.gait !== gait || last.spacing !== spacing || last.gaze !== attention) {
        this.changes.push({ since: Date.now(), action: id, gait, spacing, gaze: attention });
        if (this.changes.length > 12) this.changes.shift();
      }
      this.axisChoices = { gait, spacing, gaze: attention };
      this.gaze = gaze;
    } else this.axisChoices = {};
    if (same) return "executed";
    this.active = choice;
    return this.arbiter.startCerebellumTask(
      bot,
      id,
      async ({ isCancelled, finish }) => {
        const target = choice.target;
        let submitted = false;
        const stale = () => isCancelled() || (!submitted && !!target && !runtime.matches(target));
        if (stale()) return finish(false, "The selected instance changed.");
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
                  ? { pos: entity.position, yaw: entity.yaw }
                  : { pos: target?.pos ?? bot.entity.position };
              },
              () => this.motion(bot, runtime),
              isCancelled,
            );
            return finish(result.ok, result.detail);
          }
          case "nod":
            await friendlyCrouchNod(bot, isCancelled);
            return finish(true, "Nodded.");
          case "escape": {
            const escaped = await escapeLava(bot, isCancelled);
            return finish(escaped, escaped ? "Out of lava." : "Still in lava.");
          }
          case "defend":
            await engageHostileBurst(bot, {
              entityId: operation.entity,
              mobName: operation.name,
              isCancelled: stale,
              callbacks: runtime,
            });
            return finish(true, "Defensive movement ended. Recheck nearby threats.");
          case "act": {
            bot.pathfinder?.setMovements(
              buildDoorAwareMovements(bot, "cautious", {
                allowOpenClosedDoors: false,
                allowDig: false,
              }) as unknown as Parameters<typeof bot.pathfinder.setMovements>[0],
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
                return finish(false, completed + " confirmed. Recheck the next target.");
              let receipt: ((confirmed: boolean, summary: string) => void) | undefined;
              const result = await executeAtomicAction(bot, params, {
                ...runtime,
                isCancelled: params.action === "chest" ? isCancelled : changed,
                targetChanged: changed,
                onSubmitted: () => {
                  receipt ??= runtime.submit?.(params, step.id);
                  submitted = true;
                  this.history.markPending(
                    step.id,
                    step.id + " submitted. Inspect before repeating.",
                  );
                },
              });
              if (isCancelled()) return;
              receipt?.(result.ok && params.action !== "give", result.summary);
              if (result.ok && params.action !== "give")
                this.history.resolve(step.id, !!step.once, step.finishAssignment);
              if (params.action === "give" && submitted)
                this.history.markPending(step.id, result.summary);
              if (!result.ok || steps.length === 1) return finish(result.ok, result.summary);
              completed++;
            }
            return finish(completed === steps.length, completed + " confirmed.");
          }
        }
      },
      {
        onFinished: (ok, detail) => {
          this.history.recordOutcome(
            id,
            ok,
            detail,
            directiveRevision,
            Date.now(),
            choice.target?.ref ?? undefined,
          );
          runtime.onActionFinished(id, ok, detail, directiveRevision);
        },
      },
    );
  }
}
