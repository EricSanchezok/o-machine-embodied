/** One actuator owner. Async continuations must still own their original execution. */
import { type ActiveExecution, BodyControl, unixNowMs } from "@omachine/body-sdk";
import { cancelItemUse } from "./skills/primitives/item_use.js";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import {
  isNonInterruptibleOptionId,
  type ActionOutcomeDisposition,
} from "../shared/actions.js";
import { getPathfinderEx } from "../shared/mineflayer_ext.js";

const CANCEL_CLEANUP_MS = 1_500;

interface Execution {
  controller: AbortController;
  owner: "reflex" | "brain" | "cerebellum";
  actionId: string;
  startedAtMs: number;
  lastProgressAtMs: number;
  lastPosition: Vec3 | null;
}

export interface CerebellumTaskContext {
  signal: AbortSignal;
  isCancelled: () => boolean;
  markProgress: () => void;
  finish: (ok: boolean, detail: string, disposition?: ActionOutcomeDisposition) => void;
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
    cancelItemUse(bot);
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

function isExplicitWindowAction(actionId: string | null | undefined): boolean {
  return Boolean(
    actionId &&
      (actionId === "brain:window" ||
        actionId.startsWith("brain:window:") ||
        actionId.startsWith("window:")),
  );
}

export class BodyArbiter {
  private current: Execution | null = null;
  private activeReflexRelease: (() => void) | null = null;
  private brainLockHeld = false;
  private stopGeneration = 0;
  private readonly retired = new WeakSet<Bot>();
  private readonly brainQueue: Array<() => void> = [];
  lastInterruption: {
    control_revision: number;
    reason: string;
    interrupted_action: string | null;
    effects: "unconfirmed" | "none";
    outcome: string;
  } | null = null;

  constructor(
    readonly control = new BodyControl(),
    private readonly retireDriver: (bot: Bot) => void = (bot) => bot.quit?.("stalled action"),
    private readonly onExecutionStarted?: () => void,
  ) {}

  isReflexActive(): boolean {
    return this.current?.owner === "reflex";
  }

  isBrainActionActive(): boolean {
    return this.current?.owner === "brain" || this.brainLockHeld;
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
    const continuingExplicitWindowClick = isExplicitWindowAction(actionId);
    // Close any orphaned GUI window (chest, furnace, crafting, villager, enchanting, anvil, etc.)
    // when preempting unless the incoming action is explicitly operating on that open window.
    const closeWindow = Boolean(bot.currentWindow) && !continuingExplicitWindowClick;
    this.clearCurrent(bot, closeWindow);
    // `control.revision` tracks safety/authority boundary transitions (remote control, disconnect,
    // interlock, and reflex preemption) — NEVER Brain's own tool invocations, so same-turn
    // parallel Brain calls never self-sabotage with `Control changed`.
    if (owner === "reflex") this.control.invalidate();
    const now = unixNowMs();
    this.current = {
      controller: new AbortController(),
      owner,
      actionId,
      startedAtMs: now,
      lastProgressAtMs: now,
      lastPosition: bot.entity?.position.clone() ?? null,
    };
    this.onExecutionStarted?.();
    return this.current;
  }

  /** A policy handoff leaves any waiting Brain actions in their original order. */
  releaseCerebellum(bot: Bot | null): void {
    if (this.current?.owner === "cerebellum") this.clearCurrent(bot, false);
  }

  stopAll(bot: Bot | null, options: { closeWindow?: boolean } = {}): void {
    // A stop also invalidates pending callers, including those that never
    // acquired the lock. Normal ownership handoffs preserve the FIFO.
    this.stopGeneration++;
    this.clearCurrent(bot, options.closeWindow === true);
  }

  private clearCurrent(bot: Bot | null, closeWindow: boolean): void {
    const wasReflex = this.isReflexActive();
    const previousId = this.current?.actionId ?? null;
    if (wasReflex && this.lastInterruption) this.lastInterruption.outcome = "cancelled";
    if (this.current && this.current.owner === "reflex") this.control.invalidate();
    const previous = this.current;
    this.current = null;
    previous?.controller.abort();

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
      closeWindow ||
      (Boolean(bot?.currentWindow) && previousId !== null && !isExplicitWindowAction(previousId));
    clearActuators(bot, shouldCloseWindow);
  }

  startReflex(
    bot: Bot,
    reason: string,
    start: () => () => void,
  ): ((outcome: string) => void) | null {
    if (this.retired.has(bot) || this.isReflexActive() || !this.control.allowsLocalProtection || !bot.entity) return null;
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

  private describeBlockOrInterruptReason(
    bot: Bot,
    execution: Execution | null,
    externalCancelReason: (() => string | null) | undefined,
    stage: "start" | "interrupt",
  ): string {
    if (
      this.isReflexActive() ||
      (execution && this.lastInterruption?.interrupted_action === execution.actionId)
    ) {
      const reflex = this.lastInterruption?.reason ?? this.current?.actionId ?? "safety_reflex";
      return stage === "start"
        ? `Cannot start action while local safety reflex (${reflex}) is active; wait briefly and check surroundings.`
        : `Action interrupted by local safety reflex (${reflex}); check nearby threats and verify effect before retrying.`;
    }
    if (this.control.held) {
      return stage === "start"
        ? "Cannot start action because control is paused or on safety hold."
        : "Action interrupted because control was paused or placed on safety hold.";
    }
    if (!bot.entity) {
      return "Action interrupted because the avatar disconnected from the Minecraft server.";
    }
    const externalReason = externalCancelReason?.();
    if (externalReason) {
      return stage === "start" && !externalReason.toLowerCase().startsWith("cannot start")
        ? `Cannot start action: ${externalReason}`
        : externalReason;
    }
    if (execution && this.current && this.current !== execution) {
      return `Action interrupted by higher-priority action (${this.current.actionId}); check its effect before retrying.`;
    }
    return stage === "start"
      ? "Cannot start this action right now; check the current situation before retrying."
      : "Action interrupted before completion; check its effect before retrying.";
  }

  async runBrainAction<T>(
    bot: Bot,
    label: string,
    action: (isCancelled: () => boolean, markProgress: () => void, signal: AbortSignal) => Promise<T>,
    externalCancelReason?: () => string | null,
  ): Promise<T> {
    const generation = this.stopGeneration;
    const isBlocked = () =>
      generation !== this.stopGeneration ||
      this.retired.has(bot) ||
      this.control.held ||
      this.isReflexActive() ||
      Boolean(externalCancelReason?.());
    if (isBlocked()) {
      throw new Error(
        this.describeBlockOrInterruptReason(bot, null, externalCancelReason, "start"),
      );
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
            new Error(
              this.describeBlockOrInterruptReason(bot, null, externalCancelReason, "start"),
            ),
          );
        }, 25);
        this.brainQueue.push(wake);
      });
    }

    try {
      if (isBlocked() || this.current?.owner === "brain") {
        throw new Error(
          this.describeBlockOrInterruptReason(bot, null, externalCancelReason, "start"),
        );
      }
      const execution = this.begin(bot, "brain", `brain:${label}`);
      let cancelledAt: number | undefined;
      const isCancelled = () => {
        if (cancelledAt === undefined && (this.current !== execution || !bot.entity || isBlocked())) {
          cancelledAt = performance.now();
        }
        return cancelledAt !== undefined;
      };
      const markProgress = () => {
        if (this.current === execution) {
          execution.lastProgressAtMs = unixNowMs();
        }
      };
      // Cancellation is normally cooperative. A driver waiting on an event
      // that will never arrive must not keep the FIFO locked across reconnect.
      // Keep ownership through cleanup. Fence the old socket before handing off
      // if the driver ignores cancellation, never race two writers on it.
      let monitor: ReturnType<typeof setInterval> | undefined;
      const stalled = new Promise<never>((_, reject) => {
        monitor = setInterval(() => {
          if (!isCancelled() || cancelledAt === undefined || performance.now() - cancelledAt < CANCEL_CLEANUP_MS) return;
          this.retired.add(bot);
          try {
            this.retireDriver(bot);
          } catch (error) {
            reject(error);
            return;
          }
          reject(new Error(
            "Action interrupted. The previous connection stopped responding during cancellation. Check the connection and verify effects before retrying.",
          ));
        }, 50);
      });
      try {
        const result = await Promise.race([action(isCancelled, markProgress, execution.controller.signal), stalled]);
        if (isCancelled()) {
          throw new Error(
            this.describeBlockOrInterruptReason(bot, execution, externalCancelReason, "interrupt"),
          );
        }
        return result;
      } finally {
        clearInterval(monitor);
        if (this.current === execution) {
          const cancelled = Boolean(externalCancelReason?.());
          this.current = null;
          clearActuators(
            bot,
            cancelled && Boolean(bot.currentWindow) && !isExplicitWindowAction(execution.actionId),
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
    options: {
      onFinished: (ok: boolean, detail: string, disposition: ActionOutcomeDisposition) => void;
    },
  ): "executed" | "deferred" {
    if (this.retired.has(bot) || this.control.held || this.isReflexActive() || this.isBrainActionActive()) return "deferred";
    const action = this.begin(bot, "cerebellum", optionId);
    const isCancelled = () => this.current !== action || !bot.entity;
    const markProgress = () => {
      if (this.current === action) {
        action.lastProgressAtMs = unixNowMs();
      }
    };
    const finish = (
      ok: boolean,
      detail: string,
      disposition: ActionOutcomeDisposition = ok ? "ok" : "blocked",
    ) => {
      if (this.current !== action) return;
      this.current = null;
      clearActuators(bot, !ok && Boolean(bot.currentWindow) && !action.actionId.startsWith("window:"));
      options.onFinished(ok, detail, disposition);
    };
    void task({ signal: action.controller.signal, isCancelled, markProgress, finish }).catch((error) =>
      finish(false, error instanceof Error ? error.message : String(error), "blocked"),
    );
    return "executed";
  }
}
