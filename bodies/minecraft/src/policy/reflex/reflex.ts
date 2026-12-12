import type { Bot } from "mineflayer";
import type { BodyArbiter } from "../../action/arbiter.js";
import { startAscent } from "../../action/skills/navigation.js";
import { readBodyVolume, readBreathing } from "../../observation/read/self.js";
import type { ObservationStore } from "../../observation/record/store.js";
import { projectReflexInput } from "../../projection/reflex.js";

// Two local Paper worlds, ten loaded ascents. P95 cost 9 ticks + one 250 ms check.
const CRITICAL_AIR_TICKS = 14;
const MAX_SAMPLE_AGE_MS = 500;
const NO_PROGRESS_MS = 500;
const MAX_ASCENT_MS = 1_500;

interface Ascent {
  started: number;
  progress: number;
  y: number;
  release: (outcome: string) => void;
}

/** One attempt per exposure. A blocked exit must reopen before another attempt. */
export class BreathingReflex {
  private ascent: Ascent | null = null;
  private attempted = false;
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
      this.attempted = false;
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
        if (arbiter.lastInterruption?.outcome === "surfaced")
          arbiter.lastInterruption.outcome = "recovered";
        this.waitingForAir = null;
      }
      this.attempted = false;
      return;
    }
    if (!this.ascent && (airTicks === null || airTicks > CRITICAL_AIR_TICKS || !isSubmerged))
      return;

    const volume = readBodyVolume(bot);
    const input = projectReflexInput(breathing, volume, store, now);
    const fresh =
      input.airAgeMs !== null && input.airAgeMs >= 0 && input.airAgeMs <= MAX_SAMPLE_AGE_MS;
    if (!fresh || !input.submerged || input.clearance !== "clear" || !volume) {
      this.ascent?.release(input.clearance === "blocked" ? "blocked" : "unknown");
      this.ascent = null;
      if (input.clearance === "blocked") this.attempted = false;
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
      }
      return;
    }
    if (this.attempted || !input.fallingAir || input.rising) return;
    const release = arbiter.startReflex(bot, "surface_air", () => startAscent(bot));
    if (release) {
      this.attempted = true;
      this.waitingForAir = null;
      this.ascent = { release, started: now, progress: now, y: volume.y };
    }
  }
}
