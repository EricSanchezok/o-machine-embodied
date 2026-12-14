/** One actuator owner. Async continuations must still own their original execution. */
import { type ActiveExecution, BodyControl, unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { isNonInterruptibleOptionId } from "../shared/actions.js";
import { getPathfinderEx } from "../shared/mineflayer_ext.js";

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

function clearActuators(bot: Bot | null, closeOrphanedWindow = false): void {
  if (!bot) return;
  try {
    // Only call `setGoal(null)` — calling `pathfinder.stop()` after `setGoal(null)` permanently
    // latches Mineflayer pathfinder's internal `stopPathing = true` until a non-null path completes!
    getPathfinderEx(bot)?.setGoal?.(null);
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
  private brainLockHeld = false;
  private readonly brainQueue: Array<() => void> = [];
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
      interruptible: action.owner === "cerebellum" && !isNonInterruptibleOptionId(id),
      stalled:
        action.owner === "cerebellum" && !stationary && now - action.lastProgressAtMs > 12_000,
    };
  }

  private begin(bot: Bot, owner: Execution["owner"], actionId: string): Execution {
    const continuingExplicitWindowClick = actionId.startsWith("window:");
    // Close any orphaned GUI window (chest, furnace, crafting, villager, enchanting, anvil, etc.)
    // when preempting unless the incoming action is explicitly operating on that open window.
    const closeWindow = Boolean(bot.currentWindow) && !continuingExplicitWindowClick;
    this.stopAll(bot, { closeWindow });
    // `control.revision` tracks safety/authority boundary transitions (remote control, disconnect,
    // interlock, and reflex preemption) — NEVER Brain's own tool invocations, so same-turn
    // parallel Brain calls never self-sabotage with `Control changed`.
    if (owner === "reflex") this.control.invalidate();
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
    if (this.current && this.current.owner === "reflex") this.control.invalidate();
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
      options.closeWindow === true ||
      (Boolean(bot?.currentWindow) && previousId !== null && !previousId.startsWith("window:"));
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
    const isBlocked = () =>
      this.control.held || this.isReflexActive() || Boolean(externalCancelled?.());
    if (isBlocked()) {
      throw new Error("Cannot start this action now. Check the current situation before retrying.");
    }

    // Cancel-aware FIFO Brain action queue: concurrent same-turn physical `act` calls execute
    // sequentially in arrival order without colliding or self-sabotaging `control.revision`.
    let acquiredLock = false;
    if (!this.brainLockHeld) {
      this.brainLockHeld = true;
      acquiredLock = true;
    } else {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const wake = () => {
          if (settled) return;
          settled = true;
          clearInterval(poll);
          acquiredLock = true;
          resolve();
        };
        const poll = setInterval(() => {
          if (settled || !isBlocked()) return;
          settled = true;
          clearInterval(poll);
          const idx = this.brainQueue.indexOf(wake);
          if (idx >= 0) this.brainQueue.splice(idx, 1);
          reject(
            new Error("Cannot start this action now. Check the current situation before retrying."),
          );
        }, 25);
        this.brainQueue.push(wake);
      });
    }

    try {
      if (isBlocked() || this.isBrainActionActive()) {
        throw new Error(
          "Cannot start this action now. Check the current situation before retrying.",
        );
      }
      const execution = this.begin(bot, "brain", `brain:${label}`);
      const isCancelled = () =>
        this.current !== execution || !bot.entity || Boolean(externalCancelled?.());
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
          clearActuators(
            bot,
            cancelled && Boolean(bot.currentWindow) && !execution.actionId.startsWith("brain:window"),
          );
        }
      }
    } finally {
      if (acquiredLock) {
        const nextWake = this.brainQueue.shift();
        if (nextWake) {
          // Hand off lock ownership directly to the next queued FIFO waiter.
          nextWake();
        } else {
          this.brainLockHeld = false;
        }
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
      clearActuators(bot, !ok && Boolean(bot.currentWindow) && !action.actionId.startsWith("window:"));
      options.onFinished(ok, detail);
    };
    void task({ isCancelled, markProgress, finish }).catch((error) =>
      finish(false, error instanceof Error ? error.message : String(error)),
    );
    return "executed";
  }
}
