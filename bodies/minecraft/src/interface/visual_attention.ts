import type { BinaryMediaAttachment, BodySessionHandle } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import { vector } from "../observation/read/visual_geometry.js";
import { eyeHeight } from "../observation/read/self.js";
import { readLookCandidates } from "../observation/read/sight.js";
import type { ConnectedWorldSnapshot } from "../observation/read/snapshot.js";
import type { ObservationStore } from "../observation/record/store.js";
import type { ViewerHandle } from "../observation/view/viewer.js";
import type { CapturedVisionFrame, MinecraftVisionCapturer } from "../observation/view/vision.js";

type Sample = Pick<
  ConnectedWorldSnapshot,
  | "position"
  | "viewAngles"
  | "lightLevel"
  | "weather"
  | "timePhase"
  | "biome"
  | "players"
  | "nowMs"
  | "steadyViewMs"
  | "sequence"
>;

function sample(s: Sample, bot: Bot, store: ObservationStore) {
  const {
    position,
    viewAngles: { yaw, pitch },
    lightLevel,
    weather,
    timePhase,
    biome,
  } = s;
  const center = readLookCandidates(bot, store, position.offset(0, eyeHeight(bot), 0), yaw, pitch, {
    excludeEntityId: bot.entity.id,
    limit: 1,
  })[0];
  const others = s.players.slice(0, 4).map((p) => [p.ref, p.rawYaw, p.rawPitch] as const);
  return { position, yaw, pitch, lightLevel, weather, timePhase, biome, center, others };
}

function changes(a: ReturnType<typeof sample> | undefined, b: ReturnType<typeof sample>): string[] {
  if (!a) return ["new_view"];
  const changed = [];
  if (a.position.distanceTo(b.position) >= 4) changed.push("position");
  if (Math.cos(a.yaw - b.yaw) < 0.86 || Math.abs(a.pitch - b.pitch) > 0.4) changed.push("direction");
  if (a.biome !== b.biome) changed.push("terrain");
  if (
    a.timePhase !== b.timePhase ||
    a.weather !== b.weather ||
    (a.lightLevel != null && b.lightLevel != null && Math.abs(a.lightLevel - b.lightLevel) >= 4)
  )
    changed.push("lighting");
  if (a.center?.ref !== b.center?.ref || a.center?.name !== b.center?.name) changed.push("center");
  if (
    a.others.length !== b.others.length ||
    b.others.some(
      ([id, yaw, pitch]) =>
        !a.others.some(([old, y, p]) => old === id && Math.cos(yaw - y) > 0.84 && Math.abs(pitch - p) < 0.45),
    )
  )
    changed.push("nearby_gaze");
  return changed;
}

/** Publication never waits for Chromium. A pending glance may be used by one later
 * perception only when the pose, control scope, camera and session still match. */
export class VisualAttention {
  private anchor?: ReturnType<typeof sample>;
  private cue?: { changed: string[]; observed_at_ms: number };
  private sampledAt = -Infinity;
  private lastGlance = -Infinity;
  private ready?: CapturedVisionFrame;
  private pending = false;
  private epoch = 0;

  constructor(private readonly automatic = false) {}

  reset() {
    this.epoch++;
    this.anchor = this.cue = this.ready = undefined;
    this.pending = false;
    this.sampledAt = this.lastGlance = -Infinity;
  }

  recent(now: number) {
    return this.cue && now - this.cue.observed_at_ms < 8000 ? this.cue : undefined;
  }

  update(
    s: Sample,
    bot: Bot,
    store: ObservationStore,
    camera: MinecraftVisionCapturer,
    viewer: ViewerHandle,
    session: BodySessionHandle,
    interrupted: boolean,
  ): BinaryMediaAttachment[] {
    if (interrupted) {
      if (this.pending || this.ready) this.reset();
      return [];
    }
    if (s.nowMs - this.sampledAt >= 750 && (s.steadyViewMs ?? 500) >= 350) {
      this.sampledAt = s.nowMs;
      const next = sample(s, bot, store);
      const changed = changes(this.anchor, next);
      if (changed.length) {
        this.anchor = next;
        this.cue = { changed, observed_at_ms: s.nowMs };
      }
    }
    if (!this.automatic || !session.negotiatedStreams.includes("pov_first_person")) return [];
    if (
      !this.pending &&
      this.cue &&
      this.cue.observed_at_ms > this.lastGlance &&
      this.recent(s.nowMs) &&
      s.nowMs - this.lastGlance >= 6000
    ) {
      const epoch = this.epoch;
      const location = store.mobility.transit.revision;
      this.lastGlance = s.nowMs;
      this.pending = true;
      void camera
        .captureStreams(bot, viewer, ["pov_first_person"], undefined, 1500, {
          resolution: "glance",
          observation: [store.connection, store.world, location, store.revision].join("/"),
        })
        .then(([frame]) => {
          if (epoch === this.epoch && store.mobility.transit.revision === location) this.ready = frame;
        })
        .catch(() => {})
        .finally(() => {
          if (epoch === this.epoch) this.pending = false;
        });
    }
    const frame = this.ready;
    this.ready = undefined;
    const eye = frame?.eye;
    if (
      !frame ||
      !eye ||
      s.nowMs - eye.capturedAtMs > 1500 ||
      Math.cos(s.viewAngles.yaw - eye.yaw) < 0.995 ||
      Math.abs(s.viewAngles.pitch - eye.pitch) > 0.1 ||
      s.position.offset(0, eyeHeight(bot), 0).distanceTo(vector(eye.eyePos)) > 0.35
    )
      return [];
    return [
      {
        frameId: "glance_" + s.sequence + "_" + eye.capturedAtMs,
        streamId: frame.streamId,
        sequence: s.sequence,
        timestampMs: eye.capturedAtMs,
        mime: "image/jpeg",
        payload: frame.jpeg,
        width: frame.width,
        height: frame.height,
      },
    ];
  }
}
