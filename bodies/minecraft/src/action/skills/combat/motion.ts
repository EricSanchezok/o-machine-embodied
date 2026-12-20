/** Motion within one combat action. The arbiter owns cancellation and releases
 * inputs across actions. This module switches between manual steps and routes. */
import type { Bot } from "mineflayer";
import pathfinderPkg, { type Move } from "mineflayer-pathfinder";
import type { Vec3 } from "vec3";

import { CREEPER_DEFUSE_DISTANCE } from "../../../knowledge/combat.js";
import { stepObstacle } from "../../../observation/read/clearance.js";
import {
  contactCost,
  eyeToHitboxDistance,
  meleeEye,
  meleeLine,
  type MeleeApproach,
} from "../../../observation/read/combat_geometry.js";
import { type LocalCombatStepDecision } from "../../../observation/read/combat_footwork.js";
import {
  countAdjacentDropEdges,
  evaluateTacticalPositions,
  hostilesToTacticalThreats,
  type TacticalPositionCandidate,
  type TacticalThreatInput,
} from "../../../observation/read/tactical_terrain.js";
import type { HostileInfo } from "../../../observation/read/threats.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { getPathfinderEx } from "../../../shared/mineflayer_ext.js";
import {
  buildDoorAwareMovements,
  LandingGoal,
  routeNodePosition,
  type MovementBuildOptions,
} from "../primitives/navigation.js";

const { goals } = pathfinderPkg;

export function tacticalGoal(origin: Vec3, candidates: readonly TacticalPositionCandidate[]) {
  const start = origin.floored();
  const exits = candidates.filter((c) => !c.needsStepUp && !c.pos.equals(start));
  return exits.length ? new LandingGoal(exits) : null;
}

export const COMBAT_MAX_DROP = 2;

export function combatMovementOptions(
  store: ObservationStore | undefined,
  threats: readonly TacticalThreatInput[],
): MovementBuildOptions {
  return {
    obstacles: store?.mobility.obstacles,
    maxDropDown: COMBAT_MAX_DROP,
    stepPenalty: threats.length ? (from, to) => contactCost(from, to, threats) : undefined,
  };
}

/**
 * Projects a target adjacent 3D cell onto Mineflayer's facing-relative WASD + jump controls so
 * the bot kites, steps up ledges, and avoids cliffs/pits/surrounds while keeping aim locked.
 */
function applyFootwork(bot: Bot, target: Vec3, stayInPlace: boolean, allowSprint = true): void {
  const position = bot.entity?.position;
  const allowed = position && !stayInPlace && !stepObstacle(bot, position, target);
  const onEdge = allowed && bot.entity.onGround && countAdjacentDropEdges(bot, position.floored()) > 0;
  const dx = allowed ? target.x - position.x : 0;
  const dz = allowed ? target.z - position.z : 0;
  const distance = Math.hypot(dx, dz);
  const yaw = Number.isFinite(bot.entity?.yaw) ? bot.entity.yaw : 0;
  const sin = Math.sin(yaw);
  const cos = Math.cos(yaw);
  const forward = distance < 0.25 ? 0 : (-dx * sin - dz * cos) / distance;
  const right = distance < 0.25 ? 0 : (dx * cos - dz * sin) / distance;

  bot.setControlState("sneak", !!onEdge && Math.floor(target.y) === Math.floor(position.y));
  bot.setControlState("forward", forward > 0.28);
  bot.setControlState("back", forward < -0.28);
  bot.setControlState("right", right > 0.28);
  bot.setControlState("left", right < -0.28);
  bot.setControlState("jump", !!allowed && Math.floor(target.y) > Math.floor(position.y));
  bot.setControlState("sprint", !onEdge && allowSprint && forward > 0.55 && (bot.food ?? 20) > 6);
}

type Opponent = Bot["entity"];

/** Follow the selected instance as it moves between cells. Finish only at a
 * usable opening. An occupied or screened cell inside reach is still a detour. */
class MeleeGoal extends goals.GoalFollow {
  constructor(
    private readonly bot: Bot,
    private readonly melee: MeleeApproach<Opponent>,
    private readonly current: () => boolean,
  ) {
    super(melee.target, 0);
  }

  override isValid() {
    return this.current();
  }

  override isEnd(node: Move) {
    const { bot, melee } = this;
    const eye = meleeEye(bot, routeNodePosition(bot, node));
    if (eyeToHitboxDistance(eye, melee.target) > melee.reach) return false;
    return meleeLine(bot, eye, melee).aim !== null;
  }
}

type Motion =
  | { kind: "step" }
  | { kind: "pursuit"; target: Opponent }
  | { kind: "withdrawal"; source: Opponent; until: number };

export class CombatMotion {
  private active: Motion | null = null;

  constructor(
    private readonly bot: Bot,
    private readonly store?: ObservationStore,
  ) {}

  stop() {
    if (!this.active) return;
    if (this.active.kind === "step") applyFootwork(this.bot, this.bot.entity.position, true);
    else getPathfinderEx(this.bot)?.setGoal?.(null);
    this.active = null;
  }

  step(decision: LocalCombatStepDecision, allowSprint = true) {
    this.stepTo(decision.cell.offset(0.5, 0, 0.5), decision.stayInPlace, allowSprint);
  }

  stepTo(target: Vec3, stay: boolean, allowSprint: boolean) {
    if (this.active?.kind !== "step") this.stop();
    this.active = { kind: "step" };
    applyFootwork(this.bot, target, stay, allowSprint);
  }

  pursue(melee: MeleeApproach<Opponent>, current: () => boolean) {
    if (this.active?.kind === "pursuit" && this.active.target === melee.target) return;
    this.stop();
    this.startRoute([], new MeleeGoal(this.bot, melee, current), true);
    this.active = { kind: "pursuit", target: melee.target };
  }

  isWithdrawing(now: number, source?: Opponent) {
    const active = this.active;
    return (
      active?.kind === "withdrawal" &&
      (!source || source === active.source) &&
      now < active.until &&
      this.bot.entities[active.source.id] === active.source &&
      active.source.isValid &&
      active.source.position.distanceTo(this.bot.entity.position) < CREEPER_DEFUSE_DISTANCE
    );
  }

  withdraw(source: Opponent, nearby: readonly HostileInfo[], now: number) {
    if (this.isWithdrawing(now, source)) return;
    this.stop();
    const origin = this.bot.entity.position;
    const threats = hostilesToTacticalThreats(nearby);
    const candidates = evaluateTacticalPositions(this.bot, origin, threats, {
      goalMode: "reposition",
      desiredDistance: CREEPER_DEFUSE_DISTANCE + 1.5,
      maxDropDown: COMBAT_MAX_DROP,
    });
    const goal = tacticalGoal(origin, candidates);
    if (!goal) return;
    this.startRoute(threats, goal, false);
    this.active = { kind: "withdrawal", source, until: now + 900 };
  }

  private startRoute(
    threats: readonly TacticalThreatInput[],
    goal: InstanceType<typeof goals.Goal>,
    dynamic: boolean,
  ) {
    // A moving target cannot certify a jump landing or authorize opening shelter doors.
    const moves = buildDoorAwareMovements(
      this.bot,
      "urgent",
      {
        ...combatMovementOptions(this.store, threats),
        allowOpenClosedDoors: false,
      },
      goal,
    );
    moves.allowParkour = false;
    const pathfinder = getPathfinderEx(this.bot);
    pathfinder?.setMovements?.(moves);
    pathfinder?.setGoal?.(goal, dynamic);
  }
}
