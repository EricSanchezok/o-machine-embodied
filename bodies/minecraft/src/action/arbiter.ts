/** One actuator owner. Async continuations must still own their original execution. */
import { type ActiveExecution, BodyControl, unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

interface Execution {
  owner: "reflex" | "brain" | "cerebellum";
  actionId: string;
  startedAtMs: number;
  lastProgressAtMs: number;
  lastPosition: Vec3 | null;
}

export interface CerebellumTaskContext {
  isCancelled: () => boolean;
  markProgress: () => void;
  finish: (ok: boolean, detail: string) => void;
}

function isWindowOwningAction(actionId: string): boolean {
  return (
    actionId.startsWith("craft:") ||
    actionId.startsWith("smelt:") ||
    actionId.startsWith("check:") ||
    actionId.startsWith("collect_output:") ||
    actionId.startsWith("inspect:") ||
    actionId.startsWith("store:") ||
    actionId.startsWith("take:") ||
    actionId.startsWith("brain:craft") ||
    actionId.startsWith("brain:smelt") ||
    actionId.startsWith("brain:chest")
  );
}

function clearActuators(bot: Bot | null, closeOrphanedWindow = false): void {
  if (!bot) return;
  try {
    // Only call `setGoal(null)` — calling `pathfinder.stop()` after `setGoal(null)` permanently
    // latches Mineflayer pathfinder's internal `stopPathing = true` until a non-null path completes!
    const pathfinder = (
      bot as unknown as { pathfinder?: { setGoal: (goal: unknown) => void } }
    ).pathfinder;
    pathfinder?.setGoal(null);
  } catch {
    // Ignore stop errors during disconnect.
  }
  try {
    bot.stopDigging();
  } catch {
    // Ignore when not digging.
  }
  try {
    bot.deactivateItem();
  } catch {
    // Ignore when no item active.
  }
  try {
    bot.clearControlStates();
  } catch {
    // Ignore during disconnect.
  }
  if (closeOrphanedWindow && bot.currentWindow) {
    try {
      bot.closeWindow(bot.currentWindow);
    } catch {
      // Ignore already-closed window errors.
    }
  }
}

export class BodyArbiter {
  private current: Execution | null = null;
  private activeReflexRelease: (() => void) | null = null;
  lastInterruption: {
    control_revision: number;
    reason: string;
    interrupted_action: string | null;
    effects: "unconfirmed" | "none";
    outcome: string;
  } | null = null;

  constructor(readonly control = new BodyControl()) {}

  isReflexActive(): boolean {
    return this.current?.owner === "reflex";
  }

  isBrainActionActive(): boolean {
    return this.current?.owner === "brain";
  }

  getActiveOptionId(): string | null {
    return this.current?.actionId ?? null;
  }

  markProgress(): void {
    if (this.current) {
      this.current.lastProgressAtMs = unixNowMs();
    }
  }

  markReflexRecovered(): void {
    if (this.lastInterruption?.outcome === "surfaced") {
      this.lastInterruption.outcome = "recovered";
    }
  }

  recordMovement(bot: Bot): void {
    const action = this.current;
    if (!action || !bot.entity) return;
    const { position } = bot.entity;
    if (!action.lastPosition || position.distanceTo(action.lastPosition) > 0.5) {
      action.lastPosition = position.clone();
      action.lastProgressAtMs = unixNowMs();
    }
  }

  getActiveExecution(): ActiveExecution | null {
    const action = this.current;
    if (!action) return null;
    const now = unixNowMs();
    const id = action.actionId;
    const stationary = id === "hold_position" || id.startsWith("follow:");
    return {
      action_id: id,
      elapsed_ms: now - action.startedAtMs,
      interruptible: action.owner === "cerebellum" && !id.startsWith("eat:"),
      stalled:
        action.owner === "cerebellum" && !stationary && now - action.lastProgressAtMs > 12_000,
    };
  }

  private begin(bot: Bot, owner: Execution["owner"], actionId: string): Execution {
    const previousId = this.current?.actionId ?? null;
    const closeWindow = previousId !== null && isWindowOwningAction(previousId);
    this.stopAll(bot, { closeWindow });
    if (owner !== "cerebellum") this.control.invalidate();
    const now = unixNowMs();
    this.current = {
      owner,
      actionId,
      startedAtMs: now,
      lastProgressAtMs: now,
      lastPosition: bot.entity?.position.clone() ?? null,
    };
    return this.current;
  }

  stopAll(bot: Bot | null, options: { closeWindow?: boolean } = {}): void {
    const wasReflex = this.isReflexActive();
    const previousId = this.current?.actionId ?? null;
    if (wasReflex && this.lastInterruption) this.lastInterruption.outcome = "cancelled";
    if (this.current && this.current.owner !== "cerebellum") this.control.invalidate();
    this.current = null;

    const releaseReflex = this.activeReflexRelease;
    this.activeReflexRelease = null;
    if (releaseReflex) {
      try {
        releaseReflex();
      } catch {
        // Ignore release errors during stop.
      }
    }

    const shouldCloseWindow =
      options.closeWindow === true || (previousId !== null && isWindowOwningAction(previousId));
    clearActuators(bot, shouldCloseWindow);
  }

  startReflex(
    bot: Bot,
    reason: string,
    start: () => () => void,
  ): ((outcome: string) => void) | null {
    if (this.isReflexActive() || !this.control.allowsLocalProtection || !bot.entity) return null;
    const interrupted = this.getActiveOptionId();
    const action = this.begin(bot, "reflex", reason);
    this.lastInterruption = {
      control_revision: this.control.revision,
      reason,
      interrupted_action: interrupted,
      effects: interrupted ? "unconfirmed" : "none",
      outcome: "active",
    };
    let release: () => void;
    try {
      release = start();
    } catch (error) {
      this.stopAll(bot);
      throw error;
    }
    this.activeReflexRelease = release;
    return (outcome) => {
      if (this.current !== action) return;
      this.current = null;
      this.activeReflexRelease = null;
      this.control.invalidate();
      if (this.lastInterruption) this.lastInterruption.outcome = outcome;
      try {
        release();
      } catch {
        // Ignore release errors.
      }
    };
  }

  async runBrainAction<T>(
    bot: Bot,
    label: string,
    action: (isCancelled: () => boolean, markProgress: () => void) => Promise<T>,
    externalCancelled?: () => boolean,
  ): Promise<T> {
    if (
      this.control.held ||
      this.isReflexActive() ||
      this.isBrainActionActive() ||
      externalCancelled?.()
    ) {
      throw new Error("Cannot start this action now. Check the current situation before retrying.");
    }
    const execution = this.begin(bot, "brain", `brain:${label}`);
    const isCancelled = () => this.current !== execution || !bot.entity || !!externalCancelled?.();
    const markProgress = () => {
      if (this.current === execution) {
        execution.lastProgressAtMs = unixNowMs();
      }
    };
    try {
      const result = await action(isCancelled, markProgress);
      if (isCancelled()) throw new Error("Action interrupted. Check its effect before retrying.");
      return result;
    } finally {
      if (this.current === execution) {
        const cancelled = Boolean(externalCancelled?.());
        this.current = null;
        this.control.invalidate();
        clearActuators(bot, cancelled && isWindowOwningAction(execution.actionId));
      }
    }
  }

  startCerebellumTask(
    bot: Bot,
    optionId: string,
    task: (context: CerebellumTaskContext) => Promise<void>,
    options: { onFinished: (ok: boolean, detail: string) => void },
  ): "executed" | "deferred" {
    if (this.control.held || this.isReflexActive() || this.isBrainActionActive()) return "deferred";
    const action = this.begin(bot, "cerebellum", optionId);
    const isCancelled = () => this.current !== action || !bot.entity;
    const markProgress = () => {
      if (this.current === action) {
        action.lastProgressAtMs = unixNowMs();
      }
    };
    const finish = (ok: boolean, detail: string) => {
      if (this.current !== action) return;
      this.current = null;
      clearActuators(bot, !ok && isWindowOwningAction(action.actionId));
      options.onFinished(ok, detail);
    };
    void task({ isCancelled, markProgress, finish }).catch((error) =>
      finish(false, error instanceof Error ? error.message : String(error)),
    );
    return "executed";
  }
}
