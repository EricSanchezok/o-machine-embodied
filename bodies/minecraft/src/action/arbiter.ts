/**
 * Action (`action/arbiter.ts`) — Single execution arbiter enforcing strict priority across the
 * three policy layers:
 *   System-0 Reflex (`runReflex`) > System-2 Brain (`runBrainAction`) > System-1 Cerebellum (`startCerebellumTask`).
 *
 * Responsibility: Hold the single active execution lock, cancel superseded tasks cleanly on
 * preemption or `stopAll`, track active execution elapsed time & stall detection, and defer
 * System-1 tasks whenever System-0 or System-2 owns the body.
 * Non-responsibility: Does NOT parse option IDs (`policy/cerebellum/executor.ts`), decide what
 * action to take (`policy/*`), or implement motor skills (`action/skills/*`).
 */

import { type ActiveExecution, unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

interface ArbiterState {
  activeOptionId: string | null;
  startedAtMs: number;
  lastProgressAtMs: number;
  lastPosition: Vec3 | null;
  continuous: boolean;
}

export interface CerebellumTaskContext {
  isCancelled: () => boolean;
  finish: (ok: boolean, detail: string) => void;
}

export class BodyArbiter {
  private runToken = 0;
  private reflexActive = false;
  private brainActionActive = false;
  private brainActionLabel: string | null = null;
  private state: ArbiterState = {
    activeOptionId: null,
    startedAtMs: 0,
    lastProgressAtMs: 0,
    lastPosition: null,
    continuous: false,
  };

  isReflexActive(): boolean {
    return this.reflexActive;
  }

  isBrainActionActive(): boolean {
    return this.brainActionActive;
  }

  getActiveOptionId(): string | null {
    return this.state.activeOptionId;
  }

  getActiveExecution(bot: Bot | null): ActiveExecution | null {
    if (!this.state.activeOptionId || !bot?.entity) return null;
    const nowMs = unixNowMs();
    const botPosition = bot.entity.position;
    if (!this.state.lastPosition || botPosition.distanceTo(this.state.lastPosition) > 0.5) {
      this.state.lastPosition = botPosition.clone();
      this.state.lastProgressAtMs = nowMs;
    }
    const elapsedMs = Math.max(0, nowMs - this.state.startedAtMs);
    const exemptFromStall =
      this.state.activeOptionId === "hold_position" ||
      this.state.activeOptionId.startsWith("follow:") ||
      this.state.activeOptionId.startsWith("look_with:") ||
      this.brainActionActive;
    const stalled = !exemptFromStall && nowMs - this.state.lastProgressAtMs > 12_000;
    return {
      action_id: this.state.activeOptionId,
      elapsed_ms: elapsedMs,
      interruptible: !this.state.activeOptionId.startsWith("eat:") && !this.brainActionActive,
      stalled,
    };
  }

  stopAll(bot: Bot | null): void {
    this.runToken += 1;
    this.state.activeOptionId = null;
    this.state.continuous = false;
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

  /**
   * Highest-priority System-0 reflex preemption: cancels both System-1 and System-2 immediately.
   */
  runReflex(
    bot: Bot,
    label: string,
    action: () => Promise<void>,
    onDone?: () => void,
  ): boolean {
    if (this.reflexActive) return false;
    this.brainActionActive = false;
    this.brainActionLabel = null;
    this.stopAll(bot);
    this.reflexActive = true;
    const token = ++this.runToken;
    const nowMs = unixNowMs();
    this.state = {
      activeOptionId: label,
      startedAtMs: nowMs,
      lastProgressAtMs: nowMs,
      lastPosition: bot.entity ? bot.entity.position.clone() : null,
      continuous: false,
    };
    void action()
      .catch(() => {})
      .finally(() => {
        this.reflexActive = false;
        if (this.runToken === token) {
          this.state.activeOptionId = null;
        }
        onDone?.();
      });
    return true;
  }

  /**
   * Executes a System-2 Brain precision `act(...)` call under an exclusive lock so Brain and
   * Cerebellum never fight over control, while still yielding immediately to System-0 reflexes.
   */
  async runBrainAction<T>(
    bot: Bot,
    label: string,
    action: (isCancelled: () => boolean) => Promise<T>,
    externalCancelled?: () => boolean,
  ): Promise<T> {
    if (this.reflexActive) {
      throw new Error("Local safety reflex is currently active; retry once safe.");
    }
    this.stopAll(bot);
    this.brainActionActive = true;
    this.brainActionLabel = label;
    const token = ++this.runToken;
    const nowMs = unixNowMs();
    this.state = {
      activeOptionId: `brain:${label}`,
      startedAtMs: nowMs,
      lastProgressAtMs: nowMs,
      lastPosition: bot.entity ? bot.entity.position.clone() : null,
      continuous: false,
    };

    const isCancelled = () =>
      this.runToken !== token ||
      this.reflexActive ||
      !bot.entity ||
      Boolean(externalCancelled?.());

    try {
      return await action(isCancelled);
    } finally {
      if (this.runToken === token) {
        this.state.activeOptionId = null;
        this.state.continuous = false;
      }
      if (this.brainActionLabel === label) {
        this.brainActionActive = false;
        this.brainActionLabel = null;
      }
    }
  }

  /**
   * Starts a System-1 Cerebellum task, returning `"deferred"` if System-0 reflex or System-2
   * Brain currently holds the body lock.
   */
  startCerebellumTask(
    bot: Bot,
    optionId: string,
    task: (context: CerebellumTaskContext) => Promise<void>,
    options: {
      continuous?: boolean;
      onFinished: (ok: boolean, detail: string) => void;
    },
  ): "executed" | "deferred" {
    if (this.reflexActive || this.brainActionActive) {
      return "deferred";
    }
    this.stopAll(bot);
    const token = ++this.runToken;
    const nowMs = unixNowMs();
    this.state = {
      activeOptionId: optionId,
      startedAtMs: nowMs,
      lastProgressAtMs: nowMs,
      lastPosition: bot.entity ? bot.entity.position.clone() : null,
      continuous: Boolean(options.continuous),
    };

    const isCancelled = () => this.runToken !== token || !bot.entity;
    const finish = (ok: boolean, detail: string) => {
      if (this.runToken === token) {
        this.state.activeOptionId = null;
        this.state.continuous = false;
        options.onFinished(ok, detail);
      }
    };

    void task({ isCancelled, finish }).catch((error) => {
      if (this.runToken === token) {
        this.state.activeOptionId = null;
        this.state.continuous = false;
        const detail = error instanceof Error ? error.message : String(error);
        options.onFinished(false, detail);
      }
    });
    return "executed";
  }

  /**
   * Runs an untracked recovery maneuver (e.g. pit/water escape) while keeping `activeOptionId`
   * cleared, yielding if System-0 or System-2 is currently active.
   */
  runRecoveryManeuver(
    bot: Bot,
    maneuver: (isCancelled: () => boolean) => Promise<void>,
  ): "executed" | "deferred" {
    if (this.reflexActive || this.brainActionActive) {
      return "deferred";
    }
    this.stopAll(bot);
    const token = ++this.runToken;
    void maneuver(() => this.runToken !== token || !bot.entity).catch(() => {});
    return "executed";
  }
}
