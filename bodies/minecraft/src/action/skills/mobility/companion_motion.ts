import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { FOLLOW_DISTANCE, inFollowRange } from "../../../shared/activity.js";
import { getWeatherState } from "../../../shared/mineflayer_ext.js";
import {
  evaluateCompanionEqs,
  isConfinedSpace,
  isNearDoorwayOrChoke,
  isPredictiveCollisionImminent,
  type PartnerSpatialState,
} from "../../eqs.js";
import { normalizeAngle } from "../../kinematics.js";
import type { MotionControls } from "./movement_controls.js";
import { canWalkBetween, canWalkDirectly } from "../../../observation/read/clearance.js";

/**
 * Computes lateral/trailing world offset relative to a companion facing `yaw`
 * (Mineflayer: forward = `(-sin(yaw), -cos(yaw))`, right = `(+cos(yaw), -sin(yaw))`,
 * left = `(-cos(yaw), +sin(yaw))`).
 */
export function companionOffset(yaw: number, spacing: string): Vec3 {
  const lateral = spacing === "left" ? -2.4 : spacing === "right" ? 2.4 : 0;
  const behind = spacing === "trail" ? 2.9 : spacing === "loose" ? 3.8 : 0.6;
  return new Vec3(
    lateral * Math.cos(yaw) + behind * Math.sin(yaw),
    0,
    -lateral * Math.sin(yaw) + behind * Math.cos(yaw),
  );
}

type Leader = Pick<PartnerSpatialState, "pos" | "pitch" | "heldItem" | "isSneaking"> & { yaw?: number };
interface FollowStep {
  delta: Vec3;
  gait: string;
  purpose: "rejoin" | "accompany" | "yield" | "ambient";
  crouch?: boolean;
}

/** Evaluate both the current position and a proposed pause by the same rule. */
function companionContact(bot: Bot, here: Vec3, partner: Vec3, loose: boolean) {
  const delta = partner.minus(here);
  const horizontal = Math.hypot(delta.x, delta.z);
  const confined = isConfinedSpace(bot, here);
  const comfort = confined ? (loose ? 3.4 : 2.7) : loose ? 9.5 : FOLLOW_DISTANCE;
  const direct = horizontal < 0.05 ? Math.abs(delta.y) < 0.6 : canWalkDirectly(bot, delta, here);
  const separated = !inFollowRange(here, partner, comfort) || (!direct && horizontal > 1.1);
  return { delta, horizontal, confined, direct, separated };
}

/** Only local, reachable spacing is a social choice. When separated, the
 * route planner needs a real contact point, never an extrapolation across a wall. */
export class CompanionMotion {
  private lastPosition?: Vec3;
  private lastMoved = 0;
  private velocity = new Vec3(0, 0, 0);
  private heading?: number;
  private crowdedSince?: number;
  private catchingUp = false;
  private spot: Vec3 | null = null;
  private yielding = false;
  private reconsiderAt = 0;

  cancelYield(now: number) {
    this.yielding = false;
    this.spot = null;
    this.reconsiderAt = now + 2500;
  }

  private track(leader: Leader, now: number): PartnerSpatialState {
    const change = leader.pos.minus(this.lastPosition ?? leader.pos);
    if (!this.lastPosition || change.norm() > 4) {
      this.lastPosition = leader.pos.clone();
      this.lastMoved = now;
      this.velocity = new Vec3(0, 0, 0);
      this.heading = leader.yaw ?? 0;
      this.spot = null;
    } else if (Math.hypot(change.x, change.z) > 0.14) {
      const dt = Math.max(0.05, (now - this.lastMoved) / 1000);
      const direction = Math.atan2(-change.x, -change.z);
      const previous = this.heading ?? direction;
      this.heading = previous + normalizeAngle(direction - previous) * 0.3;
      const velocity = new Vec3(change.x / dt, 0, change.z / dt);
      this.velocity = this.velocity.scaled(0.55).plus(velocity.scaled(0.45));
      this.lastPosition = leader.pos.clone();
      this.lastMoved = now;
    } else if (now - this.lastMoved > 250) {
      this.velocity = this.velocity.scaled(0.6);
    }
    return {
      ...leader,
      yaw: leader.yaw ?? this.heading ?? 0,
      velocity: this.velocity,
      isMoving: now - this.lastMoved < 450 && this.velocity.norm() > 0.1,
    };
  }

  step(
    bot: Bot,
    leader: Leader,
    settings: MotionControls,
    now: number,
    followStep?: () => Vec3 | undefined,
  ): FollowStep {
    const partner = this.track(leader, now);
    const here = bot.entity.position;
    const loose = settings.spacing === "loose";
    const { delta, horizontal, confined, direct, separated } = companionContact(bot, here, partner.pos, loose);
    if (horizontal > 9.5) this.catchingUp = true;
    if (horizontal < 4.8) this.catchingUp = false;
    const gait = this.catchingUp && settings.gait === "walk" ? "run" : settings.gait;
    const idle = new Vec3(0, 0, 0);
    const move = (towards: Vec3, purpose: FollowStep["purpose"] = "accompany"): FollowStep => {
      settings.ambient?.clearActive(now);
      settings.attention.clearAmbientTarget();
      return { delta: towards, purpose, gait };
    };

    if (separated || (confined && partner.isMoving && horizontal > 2.2)) {
      this.spot = null;
      this.yielding = false;
      this.crowdedSince = undefined;
      this.reconsiderAt = now;
      const join = direct ? undefined : followStep?.();
      return move(join ? join.minus(here) : delta, "rejoin");
    }

    const keepsContact = (at: Vec3) => !companionContact(bot, at, partner.pos, loose).separated;
    const canYield = (at: Vec3) => canWalkBetween(bot, here, at) && keepsContact(at);
    const heading = this.heading ?? partner.yaw;
    const crossing = isPredictiveCollisionImminent(here, partner.pos, this.velocity).imminent;
    if (horizontal < 1.05 && !crossing) {
      this.crowdedSince ??= now;
      if (now - this.crowdedSince < 350) return move(idle);
      const side = new Vec3(-Math.cos(heading), 0, Math.sin(heading)).scaled(1.1);
      const free = [side, side.scaled(-1)].find((offset) => canYield(here.plus(offset)));
      return move(free ?? idle, "yield");
    }
    this.crowdedSince = undefined;

    const weather = getWeatherState(bot);
    const raining = weather.isRaining || weather.rainState > 0 || weather.thunderState > 0;
    if (now >= this.reconsiderAt) {
      const dimension = String(bot.game?.dimension ?? "overworld").toLowerCase();
      const spot = evaluateCompanionEqs(bot, {
        partner,
        spacing: settings.spacing,
        committedSpot: this.spot,
        isRaining: raining,
        isOverworld: !dimension.includes("nether") && !dimension.includes("end"),
      });
      this.spot = spot?.pos ?? null;
      this.yielding = !!spot?.currentBlocked;
      this.reconsiderAt = now + 350;
    }
    const spot = this.spot;
    if (
      spot &&
      spot.distanceTo(here) > 0.8 &&
      (crossing || this.yielding || isNearDoorwayOrChoke(bot, here.floored())) &&
      canYield(spot)
    ) {
      return move(spot.minus(here), "yield");
    }
    if (partner.isMoving && !confined) {
      const projected = partner.pos
        .plus(this.velocity.scaled(0.6))
        .plus(companionOffset(heading, settings.spacing));
      return move((spot ?? projected).minus(here));
    }
    if (settings.attention.isInSpeechListeningBeat(now)) return move(idle);
    if (settings.ambient && (now - this.lastMoved >= 3500 || raining)) {
      const ambient = settings.ambient.update({
        bot,
        mode: "follow",
        keepsContact,
        anchorPos: here,
        partner,
        allowAmbientDrift: Boolean(settings.allowAmbientDrift),
        hasDanger: Boolean(settings.hasDanger),
        gazeIsNatural: settings.attention.getExplicitGaze().kind === "natural",
        nowMs: now,
      });
      settings.attention.setAmbientTarget(ambient.lookTarget);
      return {
        delta: ambient.moveTo?.minus(here) ?? idle,
        gait,
        purpose: "ambient",
        crouch: ambient.crouchHold,
      };
    }
    return move(idle);
  }
}
