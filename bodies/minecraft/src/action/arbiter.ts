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
  finish: (ok: boolean, detail: string) => void;
}

export class BodyArbiter {
  private current: Execution | null = null;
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
    const stationary =
      id === "hold_position" || id.startsWith("follow:") || id.startsWith("look_with:");
    return {
      action_id: id,
      elapsed_ms: now - action.startedAtMs,
      interruptible: action.owner === "cerebellum" && !id.startsWith("eat:"),
      stalled:
        action.owner === "cerebellum" && !stationary && now - action.lastProgressAtMs > 12_000,
    };
  }

  private begin(bot: Bot, owner: Execution["owner"], actionId: string): Execution {
    this.stopAll(bot);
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

  stopAll(bot: Bot | null): void {
    if (this.isReflexActive() && this.lastInterruption) this.lastInterruption.outcome = "cancelled";
    if (this.current && this.current.owner !== "cerebellum") this.control.invalidate();
    this.current = null;
    if (!bot) return;
    try {
      const pathfinder = (
        bot as unknown as { pathfinder?: { stop: () => void; setGoal: (goal: unknown) => void } }
      ).pathfinder;
      pathfinder?.setGoal(null);
      pathfinder?.stop();
    } catch {
      // Ignore stop errors during disconnect.
    }
    try {
      (bot as unknown as { pvp?: { stop: () => void } }).pvp?.stop();
    } catch {
      // Ignore pvp stop errors.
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
    return (outcome) => {
      if (this.current !== action) return;
      this.current = null;
      this.control.invalidate();
      if (this.lastInterruption) this.lastInterruption.outcome = outcome;
      release();
    };
  }

  async runBrainAction<T>(
    bot: Bot,
    label: string,
    action: (isCancelled: () => boolean) => Promise<T>,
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
    try {
      const result = await action(isCancelled);
      if (isCancelled()) throw new Error("Action interrupted. Check its effect before retrying.");
      return result;
    } finally {
      if (this.current === execution) {
        if (externalCancelled?.()) this.stopAll(bot);
        else {
          this.current = null;
          this.control.invalidate();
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
    const finish = (ok: boolean, detail: string) => {
      if (this.current !== action) return;
      this.current = null;
      options.onFinished(ok, detail);
    };
    void task({ isCancelled, finish }).catch((error) =>
      finish(false, error instanceof Error ? error.message : String(error)),
    );
    return "executed";
  }
}
