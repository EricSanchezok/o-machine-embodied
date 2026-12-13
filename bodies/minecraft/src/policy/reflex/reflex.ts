import type { Bot } from "mineflayer";
import type { BodyArbiter } from "../../action/arbiter.js";
import { startAscent } from "../../action/skills/navigation.js";
import { readBodyVolume, readBreathing } from "../../observation/read/self.js";
import type { ObservationStore } from "../../observation/record/store.js";
import { projectReflexInput } from "../../projection/reflex.js";

// ~2s oxygen margin before drowning damage starts, covering 1–8 block ascents and 1s drowning cadence.
const CRITICAL_AIR_TICKS = 40;
const MAX_SAMPLE_AGE_MS = 1_500;
const NO_PROGRESS_MS = 500;
const MAX_ASCENT_MS = 4_000;
const RETRY_COOLDOWN_MS = 1_500;

interface Ascent {
  started: number;
  progress: number;
  y: number;
  release: (outcome: string) => void;
}

/**
 * Minimal System-0 breathing reflex: exclusively prevents avoidable drowning when vertically
 * clear to surface air. Bounded cooldown after stalled ascent prevents infinite thruster fights
 * without permanently locking out retry after transient knockback or current.
 */
export class BreathingReflex {
  private ascent: Ascent | null = null;
  private retryBlockedUntilMs = 0;
  private correction: number;
  private waitingForAir: number | null = null;

  constructor(
    private readonly arbiter: BodyArbiter,
    private readonly store: ObservationStore,
  ) {
    this.correction = store.positionCorrection;
  }

  update(bot: Bot, now = Date.now()): void {
    const { arbiter, store } = this;
    if (this.ascent && !arbiter.isReflexActive()) this.ascent = null;
    if (this.correction !== store.positionCorrection || !bot.entity || bot.health <= 0) {
      this.correction = store.positionCorrection;
      this.ascent?.release("position_changed");
      this.ascent = null;
      this.retryBlockedUntilMs = 0;
      this.waitingForAir = null;
      return;
    }
    if (
      !arbiter.control.allowsLocalProtection ||
      (bot as Bot & { vehicle?: unknown }).vehicle ||
      bot.isSleeping
    ) {
      this.ascent?.release("cancelled");
      this.ascent = null;
      return;
    }
    const breathing = readBreathing(bot, store);
    const { airTicks, isSubmerged } = breathing;
    if (isSubmerged === false) {
      if (this.ascent) {
        this.ascent.release("surfaced");
        this.ascent = null;
        this.waitingForAir = airTicks;
      }
      if (this.waitingForAir !== null && airTicks !== null && airTicks > this.waitingForAir) {
        arbiter.markReflexRecovered();
        this.waitingForAir = null;
      }
      this.retryBlockedUntilMs = 0;
      return;
    }
    if (!this.ascent && (airTicks === null || airTicks > CRITICAL_AIR_TICKS || !isSubmerged)) {
      return;
    }

    const volume = readBodyVolume(bot);
    const input = projectReflexInput(breathing, volume, store, now);
    const fresh =
      input.airAgeMs !== null && input.airAgeMs >= 0 && input.airAgeMs <= MAX_SAMPLE_AGE_MS;
    if (!fresh || !input.submerged || input.clearance !== "clear" || !volume) {
      this.ascent?.release(input.clearance === "blocked" ? "blocked" : "unknown");
      this.ascent = null;
      if (input.clearance === "blocked") this.retryBlockedUntilMs = 0;
      return;
    }
    if (this.ascent) {
      const active = this.ascent;
      if (volume.y > active.y + 0.01) {
        active.y = volume.y;
        active.progress = now;
      }
      if (now - active.progress >= NO_PROGRESS_MS || now - active.started >= MAX_ASCENT_MS) {
        active.release("no_progress");
        this.ascent = null;
        this.retryBlockedUntilMs = now + RETRY_COOLDOWN_MS;
      }
      return;
    }
    // When actively drowning (`airTicks <= 0`), air no longer decreases further (`0 -> 0`),
    // so do not require `fallingAir === true` to trigger rescue.
    const activelyDrowning = airTicks !== null && airTicks <= 0;
    if (now < this.retryBlockedUntilMs || (!input.fallingAir && !activelyDrowning) || input.rising) {
      return;
    }
    const release = arbiter.startReflex(bot, "surface_air", () => startAscent(bot));
    if (release) {
      this.waitingForAir = null;
      this.ascent = { release, started: now, progress: now, y: volume.y };
    }
  }
}
