import type { Bot } from "mineflayer";
import { executeFallCushion } from "../../action/skills/combat/cushion.js";
import { withTerrainAction } from "../../action/terrain.js";
import type { BodyArbiter } from "../../action/arbiter.js";
import { hasItemUse } from "../../action/skills/primitives/item_use.js";
import { startAscent, startImminentShieldBrace } from "../../action/skills/combat/survival.js";
import { SHIELD_BRACE_LIMIT_MS } from "../../knowledge/combat.js";
import { readBodyVolume, readBreathing } from "../../observation/read/self.js";
import type { ObservationStore } from "../../observation/record/store.js";
import {
  projectFallCushionInput,
  projectImminentImpactBraceInput,
  projectReflexInput,
} from "../../projection/reflex.js";
import { getEntityPhysicsFlags, getMountedVehicle } from "../../shared/mineflayer_ext.js";

// ~2s oxygen margin before drowning damage starts, covering 1–8 block ascents and 1s drowning cadence.
const CRITICAL_AIR_TICKS = 40;
const MAX_SAMPLE_AGE_MS = 1_500;
const NO_PROGRESS_MS = 500;
const MAX_ASCENT_MS = 4_000;
const RETRY_COOLDOWN_MS = 1_500;
const FALL_CUSHION_COOLDOWN_MS = 1_200;
const SHIELD_BRACE_COOLDOWN_MS = 900;

interface Ascent {
  started: number;
  progress: number;
  y: number;
  release: (outcome: string) => void;
}

interface ActiveBrace {
  release: (outcome: string) => void;
  expiresAtMs: number;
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
      getMountedVehicle(bot) ||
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

/**
 * Bounded System-0 Local Protection Coordinator (Decision 1A):
 * Strictly restricts local preemption to 3 pure-physics millisecond life-preservation reflexes
 * that a 300ms-RTT remote controller physically cannot beat:
 * 1. `FallCushionReflex`: A high fall with a reachable landing face and an available cushion.
 * 2. `ImminentImpactBraceReflex`: Predicted impact in range, with a bounded offhand shield hold.
 * 3. `BreathingReflex`: Imminent drowning with clear vertical ascent.
 *
 * Zero routing, attacking, or tactical lock-in; strictly respects `allowsLocalProtection`.
 */
export class LocalProtectionCoordinator {
  private readonly breathing: BreathingReflex;
  private fallPeakY: number | null = null;
  private fallCushionCooldownUntilMs = 0;
  private fallSaveInFlight = false;
  private activeBrace: ActiveBrace | null = null;
  private braceCooldownUntilMs = 0;
  private lastBraceReason: string | null = null;

  constructor(
    private readonly arbiter: BodyArbiter,
    private readonly store: ObservationStore,
  ) {
    this.breathing = new BreathingReflex(arbiter, store);
  }

  update(bot: Bot, now = Date.now()): void {
    const { arbiter, store } = this;
    const entity = bot.entity;

    // Track airborne fall apex cleanly for exact drop-height estimation.
    if (!entity || entity.onGround || getEntityPhysicsFlags(entity).isInWater || bot.health <= 0) {
      this.fallPeakY = null;
    } else {
      const y = entity.position.y;
      if (this.fallPeakY === null || y > this.fallPeakY) {
        this.fallPeakY = y;
      }
    }

    // Release expired shield brace cleanly.
    if (this.activeBrace) {
      if (!arbiter.isReflexActive() || !arbiter.control.allowsLocalProtection || !entity || bot.health <= 0) {
        this.activeBrace.release("cancelled");
        this.activeBrace = null;
      } else if (now >= this.activeBrace.expiresAtMs) {
        this.activeBrace.release("braced");
        this.activeBrace = null;
        this.braceCooldownUntilMs = now + SHIELD_BRACE_COOLDOWN_MS;
      } else {
        return;
      }
    }

    if (!entity || bot.health <= 0 || !arbiter.control.allowsLocalProtection) {
      this.breathing.update(bot, now);
      return;
    }

    // 1. Lethal High-Fall MLG Cushion Reflex (highest urgency).
    if (!this.fallSaveInFlight && !arbiter.isReflexActive() && now >= this.fallCushionCooldownUntilMs) {
      const fallInput = projectFallCushionInput(bot, this.fallPeakY);
      if (fallInput.triggered) {
        let cancelled = false;
        const release = arbiter.startReflex(bot, "mlg_fall_cushion", () => () => {
          cancelled = true;
        });
        if (release) {
          this.fallSaveInFlight = true;
          this.fallCushionCooldownUntilMs = now + FALL_CUSHION_COOLDOWN_MS;
          const stopped = () => cancelled || !arbiter.control.allowsLocalProtection;
          void withTerrainAction(bot, { role: "cushion", cancelled: stopped }, () =>
            executeFallCushion(bot, fallInput.itemName, stopped),
          )
            .catch(() => false)
            .then((observed) => {
              this.fallSaveInFlight = false;
              if (!cancelled) release(observed ? "cushion_observed" : "unconfirmed");
            });
          return;
        }
      }
    }

    // 2. Imminent Blast / Projectile Millisecond Shield Brace Reflex (<=650ms, zero movement hijack).
    //    Lethal creeper blasts bypass a prior non-creeper brace cooldown (e.g. arrow -> creeper),
    //    while the same creeper blast still honors the post-brace release window cleanly.
    if (!this.fallSaveInFlight && !arbiter.isReflexActive() && !hasItemUse(bot)) {
      const braceInput = projectImminentImpactBraceInput(bot, store, now);
      const cooldownOk =
        now >= this.braceCooldownUntilMs ||
        (braceInput.reason === "creeper_blast" && this.lastBraceReason !== "creeper_blast");
      if (braceInput.triggered && braceInput.facePos && cooldownOk) {
        const facePos = braceInput.facePos;
        const holdMs = Math.min(SHIELD_BRACE_LIMIT_MS, Math.max(300, braceInput.holdMs ?? 550));
        const release = arbiter.startReflex(bot, `shield_brace:${braceInput.reason ?? "impact"}`, () =>
          startImminentShieldBrace(bot, facePos),
        );
        if (release) {
          this.lastBraceReason = braceInput.reason ?? "impact";
          this.activeBrace = { release, expiresAtMs: now + holdMs };
          return;
        }
      }
    }

    // 3. Drowning Ascent Reflex.
    if (!this.fallSaveInFlight) {
      this.breathing.update(bot, now);
    }
  }
}
