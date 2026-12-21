import type { Effect } from "mineflayer";

type ClockSample = { age: number; atMs: number };

export type EffectTiming = {
  reported_ticks?: number;
  indefinite?: true;
  estimated_remaining_ticks?: number;
  estimate_at_ms?: number;
};

/** Each server update installs a fresh effect object, even for an identical renewal.
 * World age advances independently of daylight and need not track wall time. */
export class EffectClock {
  private sample?: ClockSample;
  private origins = new WeakMap<Effect, ClockSample>();

  reset() {
    this.sample = undefined;
    this.origins = new WeakMap();
  }

  synchronize(age: number | undefined, atMs: number) {
    if (age === undefined || !Number.isSafeInteger(age) || age < 0) {
      this.reset();
      return;
    }
    if (this.sample && age < this.sample.age) this.reset();
    this.sample = { age, atMs };
  }

  observe(effect: Effect, atMs: number) {
    if (this.sample) this.origins.set(effect, { age: this.sample.age, atMs });
  }

  timing(effect: Effect): EffectTiming {
    const ticks = effect.duration;
    if (ticks === -1) return { reported_ticks: ticks, indefinite: true };
    if (!Number.isSafeInteger(ticks) || ticks < 0) return {};
    const origin = this.origins.get(effect);
    if (origin === undefined || !this.sample) return { reported_ticks: ticks };
    return {
      reported_ticks: ticks,
      estimated_remaining_ticks: Math.max(0, ticks - (this.sample.age - origin.age)),
      estimate_at_ms: Math.max(this.sample.atMs, origin.atMs),
    };
  }

  describe(effects: Effect[] | Record<string, Effect> | undefined) {
    if (!effects) return;
    const describe = (effect: Effect) => effect && { ...effect, ...this.timing(effect) };
    // The client declares an array but sends a dictionary on several versions.
    if (Array.isArray(effects)) return effects.map(describe);
    return Object.fromEntries(Object.entries(effects).map(([key, effect]) => [key, describe(effect)]));
  }
}
