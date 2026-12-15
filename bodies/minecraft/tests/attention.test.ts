import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";

import { AttentionController } from "../src/action/attention.js";
import { normalizeAngle } from "../src/action/kinematics.js";
import type { SalientStimulus } from "../src/observation/record/store.js";

function makeBot(pos = new Vec3(0, 64, 0), yaw = 0, pitch = 0) {
  const entity = { position: pos.clone(), yaw, pitch };
  const bot = {
    entity,
    players: {
      Eric: {
        username: "Eric",
        entity: { id: 2, position: new Vec3(5, 64, 0), yaw: 0, pitch: 0, height: 1.8 },
      },
    },
    entities: {},
    blockAt: () => ({ name: "air", boundingBox: "empty" }),
    look: async (y: number, p: number) => {
      entity.yaw = y;
      entity.pitch = p;
    },
  } as unknown as Bot;
  return { bot, entity };
}

function makeStimulus(partial: Partial<SalientStimulus>): SalientStimulus {
  return {
    id: 1,
    kind: "sound",
    urgency: "alert",
    label: "creeper hiss",
    pos: new Vec3(6, 64, 0),
    atMs: 1_000,
    ...partial,
  };
}

describe("AttentionController 3-tier event-driven gaze", () => {
  it("glances immediately (<300ms) toward nearby speech and alert sounds in natural mode, then settles", () => {
    const { bot } = makeBot();
    const attention = new AttentionController();

    const accepted = attention.onStimulus(
      makeStimulus({ kind: "player_speech", urgency: "social", label: "Eric spoke", speaker: "Eric" }),
      bot,
      1_000,
    );
    expect(accepted).toBe(true);
    expect(attention.isInSpeechListeningBeat(1_200)).toBe(true);
    expect(attention.isInSpeechListeningBeat(2_000)).toBe(false);

    const glance = attention.resolveLook(bot, { step: null, isMoving: false, mode: "hold", nowMs: 1_050 });
    expect(glance.source).toBe("glance");
    // Eric is at +X => yaw ≈ -PI/2
    expect(Math.abs(normalizeAngle(glance.yaw - -Math.PI / 2))).toBeLessThan(0.1);

    // After duration expires, smoothly returns to calm rest without fidgeting.
    const rested = attention.resolveLook(bot, { step: null, isMoving: false, mode: "hold", nowMs: 3_500 });
    expect(rested.source).toBe("rest");
    expect(rested.idleMicroSway).toBe(true);
  });

  it("enforces per-source refractory cooldown so repeated noises do not cause head oscillation", () => {
    const { bot } = makeBot();
    const attention = new AttentionController();
    const doorSound = makeStimulus({ kind: "sound", urgency: "social", label: "door opened" });

    expect(attention.onStimulus(doorSound, bot, 1_000)).toBe(true);
    expect(attention.onStimulus(doorSound, bot, 2_500)).toBe(false); // inside 4.5s refractory window
    expect(attention.onStimulus(doorSound, bot, 6_000)).toBe(true); // accepted again after cooldown
  });

  it("respects ref-counted Tier 1 Action Lock and Tier 2 Explicit S1/S2 gaze intent", () => {
    const { bot } = makeBot();
    const attention = new AttentionController();

    const releaseOuter = attention.acquireActionLock();
    const releaseInner = attention.acquireActionLock();
    expect(attention.isActionLocked()).toBe(true);
    expect(attention.onStimulus(makeStimulus({}), bot, 1_000)).toBe(false);
    // Releasing inner lock (even twice) must NOT release outer lock.
    releaseInner();
    releaseInner();
    expect(attention.isActionLocked()).toBe(true);
    releaseOuter();
    expect(attention.isActionLocked()).toBe(false);

    attention.setExplicitGaze({ kind: "direction", yaw: Math.PI, pitch: 0 }, 1_100);
    expect(attention.onStimulus(makeStimulus({}), bot, 1_200)).toBe(false);
    const resolved = attention.resolveLook(bot, { step: null, isMoving: false, mode: "hold", nowMs: 1_250 });
    expect(resolved.source).toBe("explicit");
    expect(Math.abs(normalizeAngle(resolved.yaw - Math.PI))).toBeLessThan(0.01);
  });

  it("cuts off prolonged rear glances during forward locomotion so the bot does not crab-walk", () => {
    const { bot } = makeBot(new Vec3(0, 64, 0), 0, 0);
    const attention = new AttentionController();
    // Stimulus directly behind (+Z while walking -Z / North)
    attention.onStimulus(
      makeStimulus({ kind: "sound", urgency: "alert", label: "creeper hiss", pos: new Vec3(0, 64, 6) }),
      bot,
      1_000,
    );
    const stepNorth = new Vec3(0, 0, -5);
    const early = attention.resolveLook(bot, { step: stepNorth, isMoving: true, mode: "travel", nowMs: 1_300 });
    expect(early.source).toBe("glance");

    // After >950ms of forward walking, expires rear glance and returns to travel heading
    const later = attention.resolveLook(bot, { step: stepNorth, isMoving: true, mode: "travel", nowMs: 2_100 });
    expect(later.source).toBe("travel");
    expect(Math.abs(normalizeAngle(later.yaw - 0))).toBeLessThan(0.05);
  });
});
