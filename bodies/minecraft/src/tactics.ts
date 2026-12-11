/**
 * Zero-stutter, interruptible System-1 tactical executor + Brain-Cerebellum coordination
 * layer for `@omachine/body-minecraft` v0.5.
 *
 * Key guarantees:
 * 1. Brain `act` execution lock (`runBrainAction`): cleanly halts any prior Jev tactic,
 *    defers concurrent Jev overwrites while Brain executes a short precision atomic step,
 *    and STILL yields immediately to System-0 life-saving spinal reflexes!
 * 2. Immediate `directive_revision` preemption: a new Brain directive unconditionally
 *    interrupts stale in-progress actions so Brain and Cerebellum never fight.
 * 3. Same-revision active-dig protection: avoids self-cancelling mid-`bot.dig` due to minor
 *    per-tick Jev jitter.
 * 4. Global `canDig = false` door-aware movement: walking never tunnels through walls/floors.
 */

import type { ActiveExecution } from "@omachine/body-sdk";
import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { executeAtomicAction } from "./actions.js";
import type { BlueprintManager } from "./blueprint.js";
import {
  countInventoryItem,
  harvestAndReplantCrops,
  isDigSafe,
  placeBlockNear,
  REPLACEABLE_BLOCKS,
} from "./crafting.js";
import { syncInventoryWithServer } from "./inventory_sync.js";
import type { WorldMemory } from "./memory.js";
import { buildDoorAwareMovements, navigateToGoal } from "./navigation.js";
import { findBestWeaponName, findNearestHostiles } from "./perception.js";
import { equipBestArmorAndShield } from "./reflex.js";

const { goals } = pathfinderPkg;

const COMPASS_VECTORS: Record<string, [number, number]> = {
  N: [0, -1],
  NE: [0.707, -0.707],
  E: [1, 0],
  SE: [0.707, 0.707],
  S: [0, 1],
  SW: [-0.707, 0.707],
  W: [-1, 0],
  NW: [-0.707, -0.707],
};

export interface TacticalRuntime {
  memory: WorldMemory;
  blueprints: BlueprintManager;
  onActionFinished: (optionId: string, ok: boolean, detail: string, directiveRevision: number) => void;
  onCue: (text: string) => void;
  onGiftTossed?: () => void;
  onCombatSwing?: (targetPos: { x: number; y: number; z: number }) => void;
  onArrowShot?: (
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
  ) => void;
}

interface TacticalState {
  activeOptionId: string | null;
  startedAtMs: number;
  lastProgressAtMs: number;
  lastPos: Vec3 | null;
  axisChoices: Record<string, string>;
  directiveRevision: number;
  continuous: boolean;
}

export interface TravelRelayTarget {
  isFinal: boolean;
  x: number;
  y: number;
  z: number;
}

/**
 * Computes a chunk-safe local relay waypoint for long-distance travel so pathfinder A*
 * always solves inside loaded chunks instead of stalling against unloaded chunk borders.
 */
export function computeTravelRelayTarget(
  current: Vec3,
  target: Vec3,
  relayDistance = 38,
  angleOffsetRad = 0,
): TravelRelayTarget {
  const dx = target.x - current.x;
  const dz = target.z - current.z;
  const horiz = Math.hypot(dx, dz);
  if (horiz <= 48) {
    return {
      isFinal: true,
      x: Math.round(target.x),
      y: Math.round(target.y),
      z: Math.round(target.z),
    };
  }
  const ux = dx / horiz;
  const uz = dz / horiz;
  const cos = Math.cos(angleOffsetRad);
  const sin = Math.sin(angleOffsetRad);
  const rx = ux * cos - uz * sin;
  const rz = ux * sin + uz * cos;
  return {
    isFinal: false,
    x: Math.round(current.x + rx * relayDistance),
    y: Math.round(current.y),
    z: Math.round(current.z + rz * relayDistance),
  };
}

function shouldAllowOpenClosedDoorsForOption(optionId: string): boolean {
  if (optionId === "hold_position" || optionId === "flee_danger") {
    return false;
  }
  return true;
}

export class MinecraftTactics {
  private runToken = 0;
  private reflexActive = false;
  private brainActionActive = false;
  private brainActionLabel: string | null = null;
  private followGlance: {
    target: string;
    glanceUntilMs: number;
    nextCasualAtMs: number;
  } | null = null;
  private state: TacticalState = {
    activeOptionId: null,
    startedAtMs: 0,
    lastProgressAtMs: 0,
    lastPos: null,
    axisChoices: {},
    directiveRevision: 0,
    continuous: false,
  };

  isReflexActive(): boolean {
    return this.reflexActive;
  }

  isBrainActionActive(): boolean {
    return this.brainActionActive;
  }

  getActiveExecution(bot: Bot | null): ActiveExecution | null {
    if (!this.state.activeOptionId || !bot?.entity) return null;
    const now = unixNowMs();
    const pos = bot.entity.position;
    if (!this.state.lastPos || pos.distanceTo(this.state.lastPos) > 0.5) {
      this.state.lastPos = pos.clone();
      this.state.lastProgressAtMs = now;
    }
    const elapsedMs = Math.max(0, now - this.state.startedAtMs);
    const nonStalling =
      this.state.activeOptionId === "hold_position" ||
      this.state.activeOptionId.startsWith("follow:") ||
      this.state.activeOptionId.startsWith("look_with:") ||
      this.brainActionActive;
    const stalled = !nonStalling && now - this.state.lastProgressAtMs > 12_000;
    return {
      action_id: this.state.activeOptionId,
      elapsed_ms: elapsedMs,
      interruptible: !this.state.activeOptionId.startsWith("eat:") && !this.brainActionActive,
      stalled,
    };
  }

  getLastAxisChoices(): Record<string, string> {
    return { ...this.state.axisChoices };
  }

  stopAll(bot: Bot | null): void {
    this.runToken += 1;
    this.state.activeOptionId = null;
    this.state.continuous = false;
    this.followGlance = null;
    if (!bot) return;
    try {
      (bot as unknown as { pathfinder?: { stop: () => void; setGoal: (g: unknown) => void } })
        .pathfinder?.setGoal(null);
      (bot as unknown as { pathfinder?: { stop: () => void } }).pathfinder?.stop();
    } catch {
      // ignore
    }
    try {
      (bot as unknown as { pvp?: { stop: () => void } }).pvp?.stop();
    } catch {
      // ignore
    }
    try {
      bot.stopDigging();
    } catch {
      // ignore
    }
    try {
      bot.deactivateItem();
    } catch {
      // ignore
    }
    try {
      bot.clearControlStates();
    } catch {
      // ignore
    }
  }

  /**
   * Executes a System-2 Brain precision `act(...)` call under a clean coordination lock:
   * - Cleanly cancels any active Jev tactic so Brain and Cerebellum never fight over control;
   * - Defers incoming Jev `executeOption` calls until the short atomic step finishes;
   * - Still yields immediately to System-0 life-saving spinal reflexes!
   */
  async runBrainAction<T>(
    bot: Bot,
    label: string,
    fn: (isCancelled: () => boolean) => Promise<T>,
    externalCancelled?: () => boolean,
  ): Promise<T> {
    if (this.reflexActive) {
      throw new Error("Local safety reflex is currently active; retry once safe.");
    }
    this.stopAll(bot);
    this.brainActionActive = true;
    this.brainActionLabel = label;
    const token = ++this.runToken;
    const now = unixNowMs();
    this.state = {
      activeOptionId: `brain:${label}`,
      startedAtMs: now,
      lastProgressAtMs: now,
      lastPos: bot.entity ? bot.entity.position.clone() : null,
      axisChoices: this.state.axisChoices,
      directiveRevision: this.state.directiveRevision,
      continuous: false,
    };

    const isCancelled = () =>
      this.runToken !== token ||
      this.reflexActive ||
      !bot.entity ||
      Boolean(externalCancelled?.());

    try {
      return await fn(isCancelled);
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
   * Local 4 Hz spinal reflex preemption (lava, drowning, point-blank creeper/vulnerable melee).
   * Highest priority: preempts both System-1 Jev tactics AND System-2 Brain `act` immediately.
   */
  runReflexPreempt(bot: Bot, label: string, fn: () => Promise<void>, onDone: () => void): void {
    if (this.reflexActive) return;
    this.brainActionActive = false;
    this.brainActionLabel = null;
    this.stopAll(bot);
    this.reflexActive = true;
    const token = ++this.runToken;
    this.state = {
      activeOptionId: label,
      startedAtMs: unixNowMs(),
      lastProgressAtMs: unixNowMs(),
      lastPos: bot.entity ? bot.entity.position.clone() : null,
      axisChoices: this.state.axisChoices,
      directiveRevision: this.state.directiveRevision,
      continuous: false,
    };
    void fn()
      .catch(() => {})
      .finally(() => {
        this.reflexActive = false;
        if (this.runToken === token) {
          this.state.activeOptionId = null;
        }
        onDone();
      });
  }

  /**
   * Dispatches a System-1 Jev option. Returns `"deferred"` when a System-2 `act` or System-0
   * reflex holds the body lock so the caller can acknowledge cleanly without fighting.
   */
  executeOption(
    bot: Bot,
    optionId: string,
    axisChoices: Record<string, string>,
    directiveRevision: number,
    runtime: TacticalRuntime,
  ): "executed" | "deferred" {
    if (this.reflexActive || this.brainActionActive) {
      return "deferred";
    }

    const current = this.getActiveExecution(bot);
    const sameRevision = this.state.directiveRevision === directiveRevision;

    // 1. Zero-stutter continuation on exact same option under same directive.
    if (sameRevision && this.state.activeOptionId === optionId && current && !current.stalled) {
      const prevPace = this.state.axisChoices["movement_pace"] ?? "normal";
      const nextPace = axisChoices["movement_pace"] ?? "normal";
      this.state.axisChoices = { ...axisChoices };
      if (prevPace !== nextPace) {
        const pfLive = (
          bot as unknown as { pathfinder?: { setMovements: (m: unknown) => void } }
        ).pathfinder;
        pfLive?.setMovements(
          buildDoorAwareMovements(bot, nextPace, {
            allowOpenClosedDoors: shouldAllowOpenClosedDoorsForOption(optionId),
            allowDig: false,
          }),
        );
      }
      if (optionId.startsWith("follow:")) {
        this.refreshFollowLook(bot, optionId.slice("follow:".length));
      } else if (optionId.startsWith("look_with:")) {
        this.refreshSharedGaze(bot, optionId.slice("look_with:".length));
      }
      return "executed";
    }

    // 2. Same-revision atomic-action protection: don't abort an in-progress dig/craft/place/interact
    // due to minor Jev jitter unless switching to urgent combat/survival/follow or a new directive arrives!
    const isUrgentPreempt =
      optionId === "flee_danger" ||
      optionId.startsWith("protect:") ||
      optionId.startsWith("attack:") ||
      optionId.startsWith("eat:") ||
      optionId === "hold_position";
    const activeIsShortAtomic =
      Boolean(this.state.activeOptionId) &&
      (this.state.activeOptionId!.startsWith("mine:") ||
        this.state.activeOptionId!.startsWith("craft:") ||
        this.state.activeOptionId!.startsWith("place:") ||
        this.state.activeOptionId!.startsWith("interact:") ||
        this.state.activeOptionId!.startsWith("give:") ||
        this.state.activeOptionId!.startsWith("store:") ||
        this.state.activeOptionId!.startsWith("take:"));
    if (
      sameRevision &&
      activeIsShortAtomic &&
      !isUrgentPreempt &&
      current &&
      current.elapsed_ms < 8_000 &&
      !current.stalled
    ) {
      return "deferred";
    }

    // 3. Automatic pit/water unstuck recovery if stalled >12s inside a depressed hole.
    if (
      current &&
      current.stalled &&
      !optionId.startsWith("eat:") &&
      optionId !== "hold_position" &&
      isStuckInPitOrWater(bot)
    ) {
      this.stopAll(bot);
      const escapeToken = ++this.runToken;
      void tryUnstuckFromPit(bot, () => this.runToken !== escapeToken || !bot.entity)
        .then((escaped) => {
          if (escaped) runtime.onCue("Climbed out of a pit/water hole automatically");
        })
        .catch(() => {});
      return "executed";
    }

    // 4. Unconditional clean preemption (covers brand-new directive_revision immediately!).
    this.stopAll(bot);
    const token = ++this.runToken;
    const now = unixNowMs();
    const isContinuous =
      optionId.startsWith("follow:") ||
      optionId.startsWith("look_with:") ||
      optionId.startsWith("travel_to:");
    this.state = {
      activeOptionId: optionId,
      startedAtMs: now,
      lastProgressAtMs: now,
      lastPos: bot.entity ? bot.entity.position.clone() : null,
      axisChoices: { ...axisChoices },
      directiveRevision,
      continuous: isContinuous,
    };

    const pace = axisChoices["movement_pace"] ?? "normal";
    const pf = (
      bot as unknown as {
        pathfinder?: {
          setMovements: (m: unknown) => void;
          setGoal: (g: unknown, dynamic?: boolean) => void;
          goto: (g: unknown) => Promise<void>;
        };
      }
    ).pathfinder;
    pf?.setMovements(
      buildDoorAwareMovements(bot, pace, {
        allowOpenClosedDoors: shouldAllowOpenClosedDoorsForOption(optionId),
        allowDig: false,
      }),
    );

    void this.dispatchOptionAsync(bot, token, optionId, directiveRevision, runtime).catch((err) => {
      if (this.runToken === token) {
        this.state.activeOptionId = null;
        this.state.continuous = false;
        const detail = err instanceof Error ? err.message : String(err);
        runtime.onActionFinished(optionId, false, detail, directiveRevision);
      }
    });
    return "executed";
  }

  /**
   * Natural companion gaze while following: brief friendly glance on approach (1.8s),
   * then relax gaze instead of locking onto the player's face every tick.
   */
  refreshFollowLook(bot: Bot, username: string, nowMs = unixNowMs()): void {
    const p = bot.players[username]?.entity;
    if (!p || !bot.entity) return;
    const dist = bot.entity.position.distanceTo(p.position);
    if (dist > 4.2) {
      if (this.followGlance?.target === username) {
        this.followGlance = null;
      }
      return;
    }

    if (!this.followGlance || this.followGlance.target !== username) {
      this.followGlance = {
        target: username,
        glanceUntilMs: nowMs + 1_800,
        nextCasualAtMs: nowMs + 8_500,
      };
      void bot.lookAt(p.position.offset(0, 1.5, 0), false).catch(() => {});
      return;
    }

    if (nowMs <= this.followGlance.glanceUntilMs) {
      void bot.lookAt(p.position.offset(0, 1.5, 0), false).catch(() => {});
      return;
    }

    if (nowMs >= this.followGlance.nextCasualAtMs) {
      this.followGlance.glanceUntilMs = nowMs + 700;
      this.followGlance.nextCasualAtMs = nowMs + 8_500;
      void bot.lookAt(p.position.offset(0, 1.5, 0), false).catch(() => {});
    }
  }

  private refreshSharedGaze(bot: Bot, username: string): void {
    const p = bot.players[username]?.entity;
    if (!p || !bot.entity) return;
    const pYaw = typeof p.yaw === "number" ? p.yaw : 0;
    const pPitch = typeof p.pitch === "number" ? p.pitch : 0;
    void bot.look(pYaw, pPitch, false).catch(() => {});
  }

  private async dispatchOptionAsync(
    bot: Bot,
    token: number,
    optionId: string,
    directiveRevision: number,
    runtime: TacticalRuntime,
  ): Promise<void> {
    const isStale = () => this.runToken !== token || !bot.entity;
    const finish = (ok: boolean, detail: string) => {
      if (this.runToken === token) {
        this.state.activeOptionId = null;
        this.state.continuous = false;
        runtime.onActionFinished(optionId, ok, detail, directiveRevision);
      }
    };

    const pf = (
      bot as unknown as {
        pathfinder?: {
          setMovements: (m: unknown) => void;
          setGoal: (g: unknown, dynamic?: boolean) => void;
          goto: (g: unknown) => Promise<void>;
        };
      }
    ).pathfinder;
    const toolPlugin = (
      bot as unknown as {
        tool?: { equipForBlock: (b: unknown) => Promise<void> };
      }
    ).tool;

    // Wake up cleanly from bed if switching to an active task.
    if (bot.isSleeping && !optionId.startsWith("interact:") && optionId !== "hold_position") {
      await bot.wake().catch(() => {});
    }

    // 1. Hold position
    if (optionId === "hold_position") {
      bot.clearControlStates();
      return;
    }

    // 2. Continuous smooth player follow (`follow:<username>`)
    if (optionId.startsWith("follow:")) {
      const username = optionId.slice("follow:".length);
      const targetEnt = bot.players[username]?.entity;
      if (!targetEnt || !pf) {
        finish(false, `Player '${username}' not currently visible`);
        return;
      }
      pf.setGoal(new goals.GoalFollow(targetEnt, 2.8), true);
      this.refreshFollowLook(bot, username);
      return;
    }

    // 2b. Shared-gaze social presence (`look_with:<username>`)
    if (optionId.startsWith("look_with:")) {
      const username = optionId.slice("look_with:".length);
      const pEnt = bot.players[username]?.entity;
      if (!pEnt) {
        finish(false, `Player '${username}' not visible`);
        return;
      }
      const pYaw = typeof pEnt.yaw === "number" ? pEnt.yaw : 0;
      const pPitch = typeof pEnt.pitch === "number" ? pEnt.pitch : 0;
      const rx = Math.cos(pYaw);
      const rz = -Math.sin(pYaw);
      const sideSpot = pEnt.position.offset(rx * 2.2, 0, rz * 2.2);
      if (bot.entity.position.distanceTo(pEnt.position) > 3.6) {
        await navigateToGoal(bot, new goals.GoalNear(sideSpot.x, sideSpot.y, sideSpot.z, 1.5), {
          timeoutMs: 7_000,
          isCancelled: isStale,
        });
      }
      if (isStale()) return;
      const freshPlayer = bot.players[username]?.entity ?? pEnt;
      const freshYaw = typeof freshPlayer.yaw === "number" ? freshPlayer.yaw : pYaw;
      const freshPitch = typeof freshPlayer.pitch === "number" ? freshPlayer.pitch : pPitch;
      await bot.look(freshYaw, freshPitch, false).catch(() => {});
      await friendlyCrouchNod(bot, isStale);
      runtime.onCue(`Standing beside ${username} sharing their view`);
      return;
    }

    // 3. Continuous interruptible landmark travel (`travel_to:<landmark>`)
    if (optionId.startsWith("travel_to:")) {
      const name = optionId.slice("travel_to:".length);
      const lm = runtime.memory.getLandmark(name);
      if (!lm || !pf) {
        finish(false, `Landmark '${name}' not found`);
        return;
      }

      const detourAngles = [0, 0.61, -0.61, 1.13, -1.13];
      let detourIdx = 0;
      let lastCheckPos = bot.entity.position.clone();
      let lastCheckMs = unixNowMs();

      const applyRelayGoal = () => {
        const relay = computeTravelRelayTarget(
          bot.entity.position,
          lm.pos,
          38,
          detourAngles[detourIdx % detourAngles.length] ?? 0,
        );
        if (relay.isFinal) {
          pf.setGoal(new goals.GoalNear(lm.pos.x, lm.pos.y, lm.pos.z, 2), true);
        } else {
          pf.setGoal(new goals.GoalXZ(relay.x, relay.z), true);
        }
        return relay;
      };

      let activeRelay = applyRelayGoal();
      while (!isStale()) {
        const me = bot.entity.position;
        const distToFinal = Math.hypot(me.x - lm.pos.x, me.z - lm.pos.z);
        if (distToFinal <= 3.2 && Math.abs(me.y - lm.pos.y) <= 5) {
          pf.setGoal(null);
          finish(true, `Arrived at '${name}' (${lm.pos.x},${lm.pos.y},${lm.pos.z})`);
          return;
        }

        if (!activeRelay.isFinal) {
          const distToRelay = Math.hypot(me.x - activeRelay.x, me.z - activeRelay.z);
          if (distToRelay <= 12) {
            detourIdx = 0;
            activeRelay = applyRelayGoal();
            lastCheckPos = me.clone();
            lastCheckMs = unixNowMs();
          }
        }

        const now = unixNowMs();
        if (now - lastCheckMs >= 5_000) {
          const movedHoriz = Math.hypot(me.x - lastCheckPos.x, me.z - lastCheckPos.z);
          lastCheckPos = me.clone();
          lastCheckMs = now;
          if (movedHoriz < 2.0 && !activeRelay.isFinal) {
            detourIdx = (detourIdx + 1) % detourAngles.length;
            activeRelay = applyRelayGoal();
          }
        }

        await sleep(300);
      }
      return;
    }

    // 4. Protect player (`protect:<username>`)
    if (optionId.startsWith("protect:")) {
      const username = optionId.slice("protect:".length);
      const pEnt = bot.players[username]?.entity;
      const hostiles = findNearestHostiles(bot, 22);
      const threat = pEnt
        ? hostiles.sort((a, b) => a.pos.distanceTo(pEnt.position) - b.pos.distanceTo(pEnt.position))[0]
        : hostiles[0];
      if (!threat) {
        finish(true, `No immediate threat near ${username}`);
        return;
      }
      await this.engageThreatBurst(bot, threat.id, threat.name, isStale, pf, runtime);
      finish(true, `Engaged ${threat.name} to protect ${username}`);
      return;
    }

    // 5. Attack hostile mob (`attack:<mob_name>`)
    if (optionId.startsWith("attack:")) {
      const mobName = optionId.slice("attack:".length);
      const hostiles = findNearestHostiles(bot, 20);
      const threat = hostiles.find((h) => h.name === mobName) ?? hostiles[0];
      if (!threat) {
        finish(true, `No ${mobName} in range`);
        return;
      }
      await this.engageThreatBurst(bot, threat.id, threat.name, isStale, pf, runtime);
      finish(true, `Engaged ${threat.name}`);
      return;
    }

    // 6. Flee danger (`flee_danger`)
    if (optionId === "flee_danger") {
      const hostiles = findNearestHostiles(bot, 20);
      if (hostiles.length === 0 || !pf) {
        finish(true, "Area clear");
        return;
      }
      const pos = bot.entity.position;
      const shelter = runtime.memory.getShelterPos();
      const closestEnt = bot.entities[hostiles[0]!.id];

      pf.setMovements(buildDoorAwareMovements(bot, "urgent", { allowOpenClosedDoors: false, allowDig: false }));
      bot.setControlState("sprint", true);
      if (shelter && pos.distanceTo(shelter) < 32 && pos.distanceTo(shelter) > 2.5) {
        pf.setGoal(new goals.GoalNear(shelter.x, shelter.y, shelter.z, 1), true);
      } else if (closestEnt) {
        pf.setGoal(new goals.GoalInvert(new goals.GoalFollow(closestEnt, 18)), true);
      } else {
        const threat = hostiles[0]!.pos;
        const dx = pos.x - threat.x;
        const dz = pos.z - threat.z;
        const len = Math.hypot(dx, dz) || 1;
        pf.setGoal(
          new goals.GoalXZ(Math.round(pos.x + (dx / len) * 18), Math.round(pos.z + (dz / len) * 18)),
          true,
        );
      }

      const startMs = unixNowMs();
      while (!isStale() && unixNowMs() - startMs < 4_500) {
        await sleep(250);
        if (unixNowMs() - startMs < 1_500) continue;
        const liveHostiles = findNearestHostiles(bot, 20);
        if (liveHostiles.length === 0 || liveHostiles[0]!.distance > 16) break;
        if (shelter && bot.entity.position.distanceTo(shelter) <= 2.5) break;
      }

      if (!isStale()) {
        bot.setControlState("sprint", false);
        pf.setGoal(null);
        const remaining = findNearestHostiles(bot, 20);
        const nearest = remaining[0];
        finish(
          true,
          nearest && nearest.distance <= 10
            ? `Still evading ${nearest.name} (${nearest.distance.toFixed(1)}m)`
            : `Evaded ${hostiles[0]!.name}`,
        );
      }
      return;
    }

    // 7. Orthogonal atomic actions delegated directly to shared `actions.ts` engine!
    const sharedCtx = {
      memory: runtime.memory,
      isCancelled: isStale,
      onCue: runtime.onCue,
      onGiftTossed: runtime.onGiftTossed,
    };

    if (optionId === "dismount") {
      const res = await executeAtomicAction(bot, { action: "dismount" }, sharedCtx);
      finish(res.ok, res.summary);
      return;
    }

    if (optionId.startsWith("interact:")) {
      const target = optionId.slice("interact:".length);
      const res = await executeAtomicAction(bot, { action: "interact", target }, sharedCtx);
      finish(res.ok, res.summary);
      return;
    }

    if (optionId.startsWith("place:")) {
      const target = optionId.slice("place:".length);
      const res = await executeAtomicAction(bot, { action: "place", target }, sharedCtx);
      finish(res.ok, res.summary);
      return;
    }

    if (optionId.startsWith("give:")) {
      const parts = optionId.split(":");
      const player = parts[1] ?? "";
      const target = parts.slice(2).join(":");
      const res = await executeAtomicAction(bot, { action: "give", player, target }, sharedCtx);
      finish(res.ok, res.summary);
      return;
    }

    if (optionId.startsWith("eat:")) {
      const target = optionId.slice("eat:".length);
      const res = await executeAtomicAction(bot, { action: "use", target }, sharedCtx);
      finish(res.ok, res.summary);
      return;
    }

    if (optionId.startsWith("mine:")) {
      const target = optionId.slice("mine:".length);
      const res = await executeAtomicAction(bot, { action: "mine", target, count: 1 }, sharedCtx);
      finish(res.ok, res.summary);
      return;
    }

    if (optionId.startsWith("craft:")) {
      const target = optionId.slice("craft:".length);
      const batches = target.endsWith("_planks") ? 4 : target === "stick" || target === "torch" ? 2 : 1;
      const res = await executeAtomicAction(bot, { action: "craft", target, count: batches }, sharedCtx);
      finish(res.ok, res.summary);
      return;
    }

    if (optionId.startsWith("smelt:")) {
      const target = optionId.slice("smelt:".length);
      const res = await executeAtomicAction(bot, { action: "smelt", target, count: 2 }, sharedCtx);
      finish(res.ok, res.summary);
      return;
    }

    if (optionId.startsWith("store:")) {
      const target = optionId.slice("store:".length);
      const have = countInventoryItem(bot, target);
      const qty = Math.max(1, have - 16);
      const res = await executeAtomicAction(
        bot,
        { action: "chest", mode: "store", target, count: qty },
        sharedCtx,
      );
      finish(res.ok, res.summary);
      return;
    }

    if (optionId.startsWith("take:")) {
      const target = optionId.slice("take:".length);
      const isTool =
        target.endsWith("_pickaxe") ||
        target.endsWith("_sword") ||
        target.endsWith("_axe") ||
        target === "shield";
      const res = await executeAtomicAction(
        bot,
        { action: "chest", mode: "take", target, count: isTool ? 1 : 8 },
        sharedCtx,
      );
      finish(res.ok, res.summary);
      return;
    }

    // 8. Equip best armor, shield, and weapon (`equip_best_gear`)
    if (optionId === "equip_best_gear") {
      const equipped = await equipBestArmorAndShield(bot);
      const weaponName = findBestWeaponName(bot);
      if (weaponName) {
        const w = bot.inventory.items().find((i) => i.name === weaponName);
        if (w) await bot.equip(w, "hand").catch(() => {});
      }
      finish(true, `Equipped gear: ${equipped.join(", ") || weaponName || "already optimal"}`);
      return;
    }

    // 9. Pick up nearby dropped items (`gather_drops`)
    if (optionId === "gather_drops") {
      const origin = bot.entity.position;
      const drop = Object.values(bot.entities)
        .filter((e) => e && e.name === "item" && e.position.distanceTo(origin) <= 14)
        .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin))[0];
      if (!drop) {
        finish(true, "No drops nearby");
        return;
      }
      await navigateToGoal(bot, new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.7), {
        timeoutMs: 6_000,
        isCancelled: isStale,
      });
      await sleep(220);
      await syncInventoryWithServer(bot);
      finish(true, "Collected nearby drop");
      return;
    }

    // 10. Harvest mature crops and replant (`farm_crops`)
    if (optionId === "farm_crops") {
      const res = await harvestAndReplantCrops(bot, 4, isStale);
      finish(
        res.harvested > 0,
        `Harvested ${res.harvested} mature crop(s) and replanted ${res.replanted}`,
      );
      return;
    }

    // 11. Safe stepped descent to stone (`dig_to_stone`)
    if (optionId === "dig_to_stone") {
      const base = bot.entity.position.floored();
      const fx = Math.round(-Math.sin(bot.entity.yaw)) || 1;
      const fz = Math.round(-Math.cos(bot.entity.yaw));
      let dug = 0;
      for (let step = 1; step <= 3 && !isStale(); step++) {
        const targets = [
          base.offset(fx * step, 1 - step, fz * step),
          base.offset(fx * step, -step, fz * step),
        ];
        for (const tp of targets) {
          if (isStale()) break;
          const b = bot.blockAt(tp);
          if (!b || REPLACEABLE_BLOCKS.has(b.name) || b.name === "bedrock") continue;
          if (!isDigSafe(bot, tp)) {
            finish(false, `Stopped digging at (${tp.x},${tp.y},${tp.z}) due to lava/falling block hazard`);
            return;
          }
          await toolPlugin?.equipForBlock(b).catch(() => {});
          await bot.dig(b).catch(() => {});
          dug += 1;
          if (b.name === "stone" || b.name === "deepslate" || b.name.endsWith("_ore")) {
            await syncInventoryWithServer(bot);
            finish(true, `Reached and harvested ${b.name} safely`);
            return;
          }
        }
      }
      const feet = bot.entity.position.floored();
      const light = bot.blockAt(feet)?.light ?? 15;
      if (light <= 7 && countInventoryItem(bot, "torch") > 0 && !isStale()) {
        await placeBlockNear(bot, feet, "torch", isStale).catch(() => {});
      }
      await syncInventoryWithServer(bot);
      finish(dug > 0, `Dug ${dug} safe stepped block(s) searching for stone`);
      return;
    }

    // 12. Hunt passive animal (`hunt:<animal_name>`)
    if (optionId.startsWith("hunt:")) {
      const animalName = optionId.slice("hunt:".length);
      const ent = bot.nearestEntity(
        (e) => e.name === animalName && e.position.distanceTo(bot.entity.position) <= 22,
      );
      if (!ent) {
        finish(false, `No ${animalName} nearby`);
        return;
      }
      await this.engageThreatBurst(bot, ent.id, animalName, isStale, pf, runtime);
      finish(true, `Hunted ${animalName}`);
      return;
    }

    // 13. Incremental interruptible blueprint build (`build_next:<name>`)
    if (optionId.startsWith("build_next:")) {
      const res = await runtime.blueprints.placeNextBatch(bot, 4, isStale);
      if (res.progress.complete) {
        if (
          res.progress.kind === "starter_house" ||
          res.progress.kind === "shelter_box" ||
          res.progress.kind === "watchtower"
        ) {
          runtime.memory.setLandmark(
            "shelter",
            new Vec3(res.progress.origin.x, res.progress.origin.y + 1, res.progress.origin.z),
            "shelter",
            `Completed ${res.progress.name}`,
          );
        }
        runtime.onCue(`Completed blueprint '${res.progress.name}' (${res.progress.placed}/${res.progress.total} blocks)!`);
        await friendlyCrouchNod(bot, isStale);
      }
      finish(
        res.placedInBurst > 0 || res.progress.complete,
        `Built +${res.placedInBurst} blocks of '${res.progress.name}' (${res.progress.placed}/${res.progress.total}, ${res.progress.pctDone}%)`,
      );
      return;
    }

    // 14. Compass scouting (`explore:<dir>`)
    if (optionId.startsWith("explore:")) {
      const dir = optionId.slice("explore:".length);
      const vec = COMPASS_VECTORS[dir] ?? [1, 0];
      const pos = bot.entity.position;
      const tx = Math.round(pos.x + vec[0] * 14);
      const tz = Math.round(pos.z + vec[1] * 14);
      await navigateToGoal(bot, new goals.GoalXZ(tx, tz), {
        timeoutMs: 7_000,
        isCancelled: isStale,
      });
      finish(true, `Scouted ${dir} toward (${tx},${tz})`);
      return;
    }

    finish(false, `Unknown option '${optionId}'`);
  }

  private async engageThreatBurst(
    bot: Bot,
    entityId: number,
    mobName: string,
    isStale: () => boolean,
    pf: { setGoal: (g: unknown, dynamic?: boolean) => void } | undefined,
    runtime?: TacticalRuntime,
  ): Promise<void> {
    await equipBestArmorAndShield(bot);
    const weaponName = findBestWeaponName(bot);
    if (weaponName) {
      const weapon = bot.inventory.items().find((i) => i.name === weaponName);
      if (weapon) await bot.equip(weapon, "hand").catch(() => {});
    }
    if (isStale()) return;

    const ent = bot.entities[entityId];
    if (!ent) return;

    const bowItem = bot.inventory.items().find((i) => i.name === "bow");
    const hasArrows = countInventoryItem(bot, "arrow") > 0;
    const initialDist = ent.position.distanceTo(bot.entity.position);
    if (
      bowItem &&
      hasArrows &&
      ((mobName === "creeper" && initialDist >= 4.0 && initialDist <= 18) ||
        ((mobName === "skeleton" || mobName === "stray" || mobName === "bogged") && initialDist >= 6.0 && initialDist <= 18))
    ) {
      await bot.equip(bowItem, "hand").catch(() => {});
      const aimTarget = ent.position.offset(
        0,
        (ent.height ?? 1.8) * 0.72 + Math.min(1.6, 0.015 * initialDist * initialDist),
        0,
      );
      await bot.lookAt(aimTarget, true).catch(() => {});
      bot.activateItem();
      await sleep(920);
      if (!isStale()) {
        const latestEnt = bot.entities[entityId];
        let shotDest = aimTarget;
        if (latestEnt && latestEnt.isValid) {
          const d = latestEnt.position.distanceTo(bot.entity.position);
          shotDest = latestEnt.position.offset(
            0,
            (latestEnt.height ?? 1.8) * 0.72 + Math.min(1.6, 0.015 * d * d),
            0,
          );
          await bot.lookAt(shotDest, true).catch(() => {});
        }
        bot.deactivateItem();
        runtime?.onArrowShot?.(
          {
            x: bot.entity.position.x,
            y: bot.entity.position.y + 1.48,
            z: bot.entity.position.z,
          },
          { x: shotDest.x, y: shotDest.y, z: shotDest.z },
        );
      }
      return;
    }

    if (mobName === "creeper") {
      if (pf) {
        bot.setControlState("sprint", true);
        pf.setGoal(new goals.GoalInvert(new goals.GoalFollow(ent, 11)), true);
        await sleep(1_500);
        pf.setGoal(null);
        bot.setControlState("sprint", false);
      }
      return;
    }

    const hasShield = bot.inventory.slots[45]?.name === "shield";
    if (pf) {
      pf.setGoal(new goals.GoalFollow(ent, 2.2), true);
    }

    const deadline = Date.now() + 2_400;
    while (!isStale() && Date.now() < deadline) {
      const liveEnt = bot.entities[entityId];
      if (!liveEnt || !liveEnt.isValid) break;
      const d = liveEnt.position.distanceTo(bot.entity.position);
      if (d <= 3.4) {
        if (hasShield) {
          try {
            bot.deactivateItem();
          } catch {
            // ignore
          }
        }
        await bot.lookAt(liveEnt.position.offset(0, (liveEnt.height ?? 1.8) * 0.75, 0), true);
        bot.attack(liveEnt);
        runtime?.onCombatSwing?.({
          x: liveEnt.position.x,
          y: liveEnt.position.y + (liveEnt.height ?? 1.8) * 0.55,
          z: liveEnt.position.z,
        });
        if (hasShield && (mobName === "skeleton" || mobName === "stray" || mobName === "bogged")) {
          try {
            bot.activateItem(true);
          } catch {
            // ignore
          }
        }
        await sleep(620);
      } else {
        await sleep(200);
      }
    }

    if (hasShield) {
      try {
        bot.deactivateItem();
      } catch {
        // ignore
      }
    }
    pf?.setGoal(null);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function friendlyCrouchNod(bot: Bot, isStale: () => boolean): Promise<void> {
  if (isStale()) return;
  try {
    bot.setControlState("sneak", true);
    await sleep(170);
    bot.setControlState("sneak", false);
  } catch {
    // ignore
  }
}

function isStuckInPitOrWater(bot: Bot): boolean {
  if (!bot.entity) return false;
  if ((bot.entity as unknown as { isInWater?: boolean }).isInWater) return true;
  const feet = bot.entity.position.floored();
  let blockedSides = 0;
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    const b = bot.blockAt(feet.offset(dx, 0, dz));
    if (b && b.boundingBox === "block") blockedSides += 1;
  }
  return blockedSides >= 3;
}

async function tryUnstuckFromPit(bot: Bot, isStale: () => boolean): Promise<boolean> {
  if (!bot.entity || isStale()) return false;
  if ((bot.entity as unknown as { isInWater?: boolean }).isInWater) {
    bot.setControlState("jump", true);
    bot.setControlState("forward", true);
    await sleep(1_200);
    bot.setControlState("jump", false);
    bot.setControlState("forward", false);
    return true;
  }
  const pillarBlock = bot.inventory
    .items()
    .find((i) => i.name === "dirt" || i.name === "cobblestone" || i.name.endsWith("_planks"));
  if (!pillarBlock) return false;
  const below = bot.blockAt(bot.entity.position.floored().offset(0, -1, 0));
  if (!below || REPLACEABLE_BLOCKS.has(below.name)) return false;
  await bot.equip(pillarBlock, "hand").catch(() => {});
  bot.setControlState("jump", true);
  await sleep(220);
  try {
    await bot.placeBlock(below, new Vec3(0, 1, 0));
  } catch {
    // ignore
  }
  await sleep(180);
  bot.setControlState("jump", false);
  return true;
}
