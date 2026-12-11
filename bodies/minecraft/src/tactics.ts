/**
 * Zero-stutter, interruptible System-1 tactical executor for `@omachine/body-minecraft`.
 *
 * Executes dynamic `DiscreteOption` IDs selected by TypeSafe Jev (`follow:*`, `protect:*`,
 * `give:*:*`, `travel_to:*`, `attack:*`, `flee_danger`, `eat:*`, `sleep:bed`, `place_torch`,
 * `equip_best_gear`, `gather_drops`, `mine:*`, `hunt:*`, `craft:*`, `smelt:*`, `build_next:*`,
 * `store_surplus_chest`, `explore:*`, `hold_position`).
 *
 * Continuous movement options (`follow:*`, `travel_to:*`) keep their live pathfinder goal
 * running across consecutive Jev ticks with zero braking/stutter, while remaining instantly
 * interruptible in <10 ms if Jev switches to combat, fleeing, or another option.
 */

import type { ActiveExecution } from "@omachine/body-sdk";
import { unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import type { BlueprintManager } from "./blueprint.js";
import {
  buildNaturalMovements,
  countInventoryItem,
  craftItemOnce,
  harvestAndReplantCrops,
  isDigSafe,
  placeBlockNear,
  placeStationNearby,
  REPLACEABLE_BLOCKS,
  smeltItemBurst,
} from "./crafting.js";
import type { WorldMemory } from "./memory.js";
import {
  findBestWeaponName,
  findNearestHostiles,
  isNaturalTreeLog,
  LOG_BLOCK_NAMES,
} from "./perception.js";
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
  onActionFinished: (optionId: string, ok: boolean, detail: string) => void;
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

function shouldAllowDigForOption(optionId: string): boolean {
  if (
    optionId.startsWith("travel_to:") ||
    optionId.startsWith("follow:") ||
    optionId.startsWith("look_with:") ||
    optionId.startsWith("explore:") ||
    optionId === "flee_danger"
  ) {
    return false;
  }
  return true;
}

export class MinecraftTactics {
  private runToken = 0;
  private reflexActive = false;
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
      this.state.activeOptionId.startsWith("look_with:");
    const stalled = !nonStalling && now - this.state.lastProgressAtMs > 12_000;
    return {
      action_id: this.state.activeOptionId,
      elapsed_ms: elapsedMs,
      interruptible: !this.state.activeOptionId.startsWith("eat:"),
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
   * Local 4 Hz spinal reflex preemption (lava, drowning, point-blank creeper).
   */
  runReflexPreempt(bot: Bot, label: string, fn: () => Promise<void>, onDone: () => void): void {
    if (this.reflexActive) return;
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

  executeOption(
    bot: Bot,
    optionId: string,
    axisChoices: Record<string, string>,
    directiveRevision: number,
    runtime: TacticalRuntime,
  ): void {
    if (this.reflexActive) return;

    const current = this.getActiveExecution(bot);
    // Zero-stutter continuation: if already running the exact same active option under the same
    // directive and not stalled, let it keep executing smoothly (including continuous `follow:*`,
    // `travel_to:*`, and 2.4s combat/evasion bursts) instead of cancelling and restarting every 400ms!
    if (
      this.state.activeOptionId === optionId &&
      this.state.directiveRevision === directiveRevision &&
      current &&
      !current.stalled
    ) {
      const prevPace = this.state.axisChoices["movement_pace"] ?? "normal";
      const nextPace = axisChoices["movement_pace"] ?? "normal";
      this.state.axisChoices = { ...axisChoices };
      if (prevPace !== nextPace) {
        const pfLive = (
          bot as unknown as { pathfinder?: { setMovements: (m: unknown) => void } }
        ).pathfinder;
        pfLive?.setMovements(
          buildNaturalMovements(bot, nextPace, { allowDig: shouldAllowDigForOption(optionId) }),
        );
      }
      if (optionId.startsWith("follow:")) {
        this.refreshFollowLook(bot, optionId.slice("follow:".length));
      } else if (optionId.startsWith("look_with:")) {
        this.refreshSharedGaze(bot, optionId.slice("look_with:".length));
      }
      return;
    }

    // Automatic pit/water unstuck recovery if stalled >12s inside a depressed hole.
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
      return;
    }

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
      buildNaturalMovements(bot, pace, { allowDig: shouldAllowDigForOption(optionId) }),
    );

    void this.dispatchOptionAsync(bot, token, optionId, runtime).catch((err) => {
      if (this.runToken === token) {
        this.state.activeOptionId = null;
        this.state.continuous = false;
        const detail = err instanceof Error ? err.message : String(err);
        runtime.onActionFinished(optionId, false, detail);
      }
    });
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
    runtime: TacticalRuntime,
  ): Promise<void> {
    const isStale = () => this.runToken !== token || !bot.entity;
    const finish = (ok: boolean, detail: string) => {
      if (this.runToken === token) {
        this.state.activeOptionId = null;
        this.state.continuous = false;
        runtime.onActionFinished(optionId, ok, detail);
      }
    };

    const pf = (
      bot as unknown as {
        pathfinder?: {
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

    // Wake up cleanly from bed if switching to an active task or emergency defense.
    if (bot.isSleeping && optionId !== "sleep:bed" && optionId !== "hold_position") {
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
      // Stays active continuously until Jev switches options or player disappears!
      return;
    }

    // 2b. Shared-gaze social presence: stand beside teammate and look where they are looking (`look_with:<username>`)
    if (optionId.startsWith("look_with:")) {
      const username = optionId.slice("look_with:".length);
      const pEnt = bot.players[username]?.entity;
      if (!pEnt) {
        finish(false, `Player '${username}' not visible`);
        return;
      }
      // Pick a shoulder-to-shoulder spot ~2.2m to the player's right so we don't block their view.
      const pYaw = typeof pEnt.yaw === "number" ? pEnt.yaw : 0;
      const pPitch = typeof pEnt.pitch === "number" ? pEnt.pitch : 0;
      const rx = Math.cos(pYaw);
      const rz = -Math.sin(pYaw);
      const sideSpot = pEnt.position.offset(rx * 2.2, 0, rz * 2.2);
      if (pf && bot.entity.position.distanceTo(pEnt.position) > 3.6) {
        await raceTimeout(
          pf.goto(new goals.GoalNear(sideSpot.x, sideSpot.y, sideSpot.z, 1.5)),
          7_000,
        ).catch(() => {});
      }
      if (isStale()) return;
      const freshPlayer = bot.players[username]?.entity ?? pEnt;
      const freshYaw = typeof freshPlayer.yaw === "number" ? freshPlayer.yaw : pYaw;
      const freshPitch = typeof freshPlayer.pitch === "number" ? freshPlayer.pitch : pPitch;
      await bot.look(freshYaw, freshPitch, false).catch(() => {});
      await friendlyCrouchNod(bot, isStale);
      runtime.onCue(`Standing beside ${username} sharing their view`);
      // Stay calmly beside the teammate matching their gaze continuously until Jev switches options!
      return;
    }

    // 3. Continuous interruptible landmark travel (`travel_to:<landmark>`) with chunk-safe relays
    if (optionId.startsWith("travel_to:")) {
      const name = optionId.slice("travel_to:".length);
      const lm = runtime.memory.getLandmark(name);
      if (!lm || !pf) {
        finish(false, `Landmark '${name}' not found`);
        return;
      }

      const detourAngles = [0, 0.61, -0.61, 1.13, -1.13]; // 0, ±35°, ±65°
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

    // 4. Protect player from nearest threatening hostile (`protect:<username>`)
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

    // 6. Flee danger (sustained escape until >16m separation or shelter reached)
    if (optionId === "flee_danger") {
      const hostiles = findNearestHostiles(bot, 20);
      if (hostiles.length === 0 || !pf) {
        finish(true, "Area clear");
        return;
      }
      const pos = bot.entity.position;
      const shelter = runtime.memory.getShelterPos();
      const closestEnt = bot.entities[hostiles[0]!.id];

      const pfMoves = pf as unknown as { setMovements?: (m: unknown) => void };
      pfMoves.setMovements?.(buildNaturalMovements(bot, "urgent", { allowDig: false }));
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
      const maxFleeMs = 4_500;
      while (!isStale() && unixNowMs() - startMs < maxFleeMs) {
        await sleep(250);
        if (unixNowMs() - startMs < 1_500) continue;
        const liveHostiles = findNearestHostiles(bot, 20);
        if (liveHostiles.length === 0 || liveHostiles[0]!.distance > 16) {
          break;
        }
        if (shelter && bot.entity.position.distanceTo(shelter) <= 2.5) {
          break;
        }
      }

      if (!isStale()) {
        bot.setControlState("sprint", false);
        pf.setGoal(null);
        const remaining = findNearestHostiles(bot, 20);
        const nearest = remaining[0];
        if (nearest && nearest.distance <= 10) {
          finish(true, `Still evading ${nearest.name} (${nearest.distance.toFixed(1)}m)`);
        } else {
          finish(true, `Evaded ${hostiles[0]!.name}`);
        }
      }
      return;
    }

    // 7. Give / toss item directly to a player (`give:<username>:<item_name>`)
    if (optionId.startsWith("give:")) {
      const parts = optionId.split(":");
      const username = parts[1] ?? "";
      const itemName = parts.slice(2).join(":");
      const pEnt = bot.players[username]?.entity;
      const item = bot.inventory.items().find((i) => i.name === itemName);
      if (!pEnt) {
        finish(false, `Player '${username}' not visible`);
        return;
      }
      if (!item) {
        finish(false, `No '${itemName}' in inventory`);
        return;
      }

      if (pf && bot.entity.position.distanceTo(pEnt.position) > 3.0) {
        await raceTimeout(
          pf.goto(new goals.GoalNear(pEnt.position.x, pEnt.position.y, pEnt.position.z, 2.3)),
          8_000,
        ).catch(() => {});
      }
      if (isStale()) return;

      const freshPlayer = bot.players[username]?.entity;
      if (!freshPlayer || bot.entity.position.distanceTo(freshPlayer.position) > 5.0) {
        finish(false, `Could not get close enough to ${username} to hand over ${itemName}`);
        return;
      }

      await bot.lookAt(freshPlayer.position.offset(0, 1.3, 0), true);
      const isSingleGear =
        itemName.endsWith("_pickaxe") ||
        itemName.endsWith("_sword") ||
        itemName.endsWith("_axe") ||
        itemName.endsWith("_helmet") ||
        itemName.endsWith("_chestplate") ||
        itemName.endsWith("_leggings") ||
        itemName.endsWith("_boots") ||
        itemName === "shield";
      const total = countInventoryItem(bot, itemName);
      const amount = isSingleGear ? 1 : Math.max(1, Math.min(8, Math.ceil(total / 2)));

      await bot.toss(item.type, null, amount);
      runtime.onGiftTossed?.();
      // Step back briefly so we don't accidentally re-vacuum the item we just handed to our teammate!
      bot.setControlState("back", true);
      await sleep(380);
      bot.setControlState("back", false);
      runtime.onCue(`Tossed ${amount}x ${itemName} to ${username}`);
      finish(true, `Gave ${amount}x ${itemName} to ${username}`);
      return;
    }

    // 8. Eat food (`eat:<food_name>`)
    if (optionId.startsWith("eat:")) {
      const foodName = optionId.slice("eat:".length);
      const item = bot.inventory.items().find((i) => i.name === foodName);
      if (!item) {
        finish(false, `Food '${foodName}' not found`);
        return;
      }
      await bot.equip(item, "hand");
      if (isStale()) return;
      await bot.consume();
      finish(true, `Ate ${foodName} (food=${Math.round(bot.food)}/20)`);
      return;
    }

    // 9. Sleep in nearby bed (`sleep:bed`)
    if (optionId === "sleep:bed") {
      const bed = bot.findBlock({ matching: (b) => b.name.endsWith("_bed"), maxDistance: 24 });
      if (!bed) {
        finish(false, "No bed found nearby");
        return;
      }
      if (pf && bot.entity.position.distanceTo(bed.position) > 2.5) {
        await raceTimeout(
          pf.goto(new goals.GoalNear(bed.position.x, bed.position.y, bed.position.z, 2)),
          9_000,
        ).catch(() => {});
      }
      if (isStale()) return;
      await bot.sleep(bed);
      runtime.memory.setLandmark("shelter", bed.position, "shelter", "Bed / spawn point");
      runtime.memory.setLandmark("respawn", bed.position, "shelter", "Bed respawn point");
      finish(true, "Slept in bed");
      return;
    }

    // 9b. Set respawn point by interacting with a bed during daytime (`set_spawn:bed`)
    if (optionId === "set_spawn:bed") {
      const bed = bot.findBlock({ matching: (b) => b.name.endsWith("_bed"), maxDistance: 24 });
      if (!bed) {
        finish(false, "No bed found nearby");
        return;
      }
      if (pf && bot.entity.position.distanceTo(bed.position) > 2.5) {
        await raceTimeout(
          pf.goto(new goals.GoalNear(bed.position.x, bed.position.y, bed.position.z, 2)),
          9_000,
        ).catch(() => {});
      }
      if (isStale()) return;
      await bot.activateBlock(bed);
      runtime.memory.setLandmark("shelter", bed.position, "shelter", "Bed / spawn point");
      runtime.memory.setLandmark("respawn", bed.position, "shelter", "Bed respawn point");
      finish(true, "Touched bed to set respawn point");
      return;
    }

    // 10. Place torch in dark area (`place_torch`)
    if (optionId === "place_torch") {
      if (countInventoryItem(bot, "torch") === 0) {
        finish(false, "No torches in inventory");
        return;
      }
      const feet = bot.entity.position.floored();
      const candidates = [
        feet,
        feet.offset(1, 0, 0),
        feet.offset(-1, 0, 0),
        feet.offset(0, 0, 1),
        feet.offset(0, 0, -1),
      ];
      for (const pos of candidates) {
        const cur = bot.blockAt(pos);
        const below = bot.blockAt(pos.offset(0, -1, 0));
        if (
          cur &&
          REPLACEABLE_BLOCKS.has(cur.name) &&
          below &&
          !REPLACEABLE_BLOCKS.has(below.name)
        ) {
          const placed = await placeBlockNear(bot, pos, "torch", isStale);
          if (placed) {
            finish(true, `Placed torch at (${pos.x},${pos.y},${pos.z})`);
            return;
          }
        }
      }
      finish(false, "No solid surface at feet for torch placement");
      return;
    }

    // 11. Equip best armor, shield, and weapon (`equip_best_gear`)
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

    // 12. Pick up nearby dropped items (`gather_drops`)
    if (optionId === "gather_drops") {
      const origin = bot.entity.position;
      const drop = Object.values(bot.entities)
        .filter((e) => e && e.name === "item" && e.position.distanceTo(origin) <= 14)
        .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin))[0];
      if (!drop || !pf) {
        finish(true, "No drops nearby");
        return;
      }
      await raceTimeout(
        pf.goto(new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.7)),
        6_000,
      ).catch(() => {});
      await sleep(250);
      finish(true, "Collected nearby drop");
      return;
    }

    // 13. Harvest visible natural block (`mine:<block_name>`)
    if (optionId.startsWith("mine:")) {
      const blockName = optionId.slice("mine:".length);
      const target = bot.findBlock({
        matching: (b) => b.name === blockName,
        useExtraInfo: (b) => !LOG_BLOCK_NAMES.has(b.name) || isNaturalTreeLog(bot, b.position),
        maxDistance: LOG_BLOCK_NAMES.has(blockName) ? 32 : 22,
      });
      if (!target) {
        finish(false, `No visible ${blockName} found`);
        return;
      }
      if (pf) {
        await raceTimeout(
          pf.goto(new goals.GoalNear(target.position.x, target.position.y, target.position.z, 2.2)),
          9_000,
        );
      }
      if (isStale()) return;
      const fresh = bot.blockAt(target.position);
      if (!fresh || fresh.name !== blockName) {
        finish(false, `${blockName} no longer present`);
        return;
      }
      await toolPlugin?.equipForBlock(fresh).catch(() => {});
      if (isStale()) return;
      await bot.dig(fresh);
      // Step onto the drop quickly so harvested block enters inventory.
      if (!isStale() && pf) {
        await raceTimeout(
          pf.goto(new goals.GoalNear(target.position.x, target.position.y, target.position.z, 0.8)),
          2_500,
        ).catch(() => {});
      }
      finish(true, `Harvested ${blockName}`);
      return;
    }

    // 13b. Harvest mature crops and replant seeds (`farm_crops`)
    if (optionId === "farm_crops") {
      const res = await harvestAndReplantCrops(bot, 4, isStale);
      finish(
        res.harvested > 0,
        `Harvested ${res.harvested} mature crop(s) and replanted ${res.replanted}`,
      );
      return;
    }

    // 13c. Place carried utility station (`place_station:bed|furnace|crafting_table|chest`)
    if (optionId.startsWith("place_station:")) {
      const station = optionId.slice("place_station:".length) as
        | "bed"
        | "furnace"
        | "crafting_table"
        | "chest";
      const placedPos = await placeStationNearby(bot, station, isStale);
      if (!placedPos) {
        finish(false, `Could not find clear flat ground to place ${station}`);
        return;
      }
      if (station === "bed") {
        runtime.memory.setLandmark("shelter", placedPos, "shelter", "Placed full 2-block bed");
      } else {
        runtime.memory.setLandmark(station, placedPos, "station", `Placed ${station}`);
      }
      runtime.onCue(`Placed ${station} at (${placedPos.x},${placedPos.y},${placedPos.z})`);
      finish(true, `Placed ${station} at (${placedPos.x},${placedPos.y},${placedPos.z})`);
      return;
    }

    // 13d. Safe stepped descent to stone when none is exposed on surface (`dig_to_stone`)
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
            finish(true, `Reached and harvested ${b.name} safely`);
            return;
          }
        }
      }
      // Auto-place a torch if digging made our feet dark.
      const feet = bot.entity.position.floored();
      const light = bot.blockAt(feet)?.light ?? 15;
      if (light <= 7 && countInventoryItem(bot, "torch") > 0 && !isStale()) {
        await placeBlockNear(bot, feet, "torch", isStale).catch(() => {});
      }
      finish(dug > 0, `Dug ${dug} safe stepped block(s) searching for stone`);
      return;
    }

    // 14. Hunt passive food animal (`hunt:<animal_name>`)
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

    // 15. Craft item (`craft:<item_name>`)
    if (optionId.startsWith("craft:")) {
      const itemName = optionId.slice("craft:".length);
      const batches = itemName.endsWith("_planks")
        ? 4
        : itemName === "stick" || itemName === "torch"
          ? 2
          : 1;
      const res = await craftItemOnce(bot, itemName, batches, isStale);
      finish(true, `Crafted ${itemName} (total=${res.total})`);
      return;
    }

    // 16. Smelt item (`smelt:<input_name>`)
    if (optionId.startsWith("smelt:")) {
      const inputName = optionId.slice("smelt:".length);
      const res = await smeltItemBurst(bot, inputName, 2, isStale);
      finish(true, `Smelted ${res.smelted}x ${inputName} -> ${res.output}`);
      return;
    }

    // 17. Incremental interruptible blueprint build (`build_next:<name>`)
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

    // 18. Store surplus items into nearby chest (`store_surplus_chest`)
    if (optionId === "store_surplus_chest") {
      const chestBlock = bot.findBlock({
        matching: (b) => b.name === "chest" || b.name === "barrel",
        maxDistance: 20,
      });
      if (!chestBlock) {
        finish(false, "No chest nearby");
        return;
      }
      if (pf) {
        await raceTimeout(
          pf.goto(new goals.GoalNear(chestBlock.position.x, chestBlock.position.y, chestBlock.position.z, 2)),
          8_000,
        );
      }
      if (isStale()) return;
      const chest = await bot.openContainer(chestBlock);
      let deposited = 0;
      const surplusAllow = new Set(["dirt", "cobblestone", "gravel", "sand", "rotten_flesh", "andesite", "diorite", "granite"]);
      try {
        for (const item of bot.inventory.items()) {
          if (surplusAllow.has(item.name) && item.count > 16) {
            await chest.deposit(item.type, null, item.count - 16).catch(() => {});
            deposited += item.count - 16;
          }
        }
        const snap: Record<string, number> = {};
        for (const ci of chest.containerItems()) {
          snap[ci.name] = (snap[ci.name] ?? 0) + ci.count;
        }
        runtime.memory.recordChestContents(chestBlock.position, snap);
      } finally {
        chest.close();
      }
      finish(true, `Deposited ${deposited} surplus block(s) into chest`);
      return;
    }

    // 18b. Fetch needed item from a remembered nearby chest (`fetch_from_chest:<item_name>`)
    if (optionId.startsWith("fetch_from_chest:")) {
      const itemName = optionId.slice("fetch_from_chest:".length);
      const rec = runtime.memory.findChestWithItem(itemName, bot.entity.position, 28);
      const chestBlock = rec
        ? bot.blockAt(rec.pos)
        : bot.findBlock({ matching: (b) => b.name === "chest" || b.name === "barrel", maxDistance: 20 });
      if (!chestBlock || (chestBlock.name !== "chest" && chestBlock.name !== "barrel")) {
        finish(false, `No chest found for '${itemName}'`);
        return;
      }
      if (pf) {
        await raceTimeout(
          pf.goto(new goals.GoalNear(chestBlock.position.x, chestBlock.position.y, chestBlock.position.z, 2)),
          8_000,
        );
      }
      if (isStale()) return;
      const chest = await bot.openContainer(chestBlock);
      let taken = 0;
      try {
        const match = chest.containerItems().find((i) => i.name === itemName);
        if (match) {
          const isTool = itemName.includes("pickaxe") || itemName.includes("sword") || itemName.includes("axe");
          const want = isTool ? 1 : Math.min(match.count, itemName.endsWith("_planks") || itemName === "cobblestone" ? 32 : 8);
          await chest.withdraw(match.type, null, want);
          taken = want;
        }
        const snap: Record<string, number> = {};
        for (const ci of chest.containerItems()) {
          snap[ci.name] = (snap[ci.name] ?? 0) + ci.count;
        }
        runtime.memory.recordChestContents(chestBlock.position, snap);
      } finally {
        chest.close();
      }
      finish(taken > 0, taken > 0 ? `Fetched ${taken}x ${itemName} from chest` : `Chest had no '${itemName}'`);
      return;
    }

    // 19. Compass scouting (`explore:<dir>`)
    if (optionId.startsWith("explore:")) {
      const dir = optionId.slice("explore:".length);
      const vec = COMPASS_VECTORS[dir] ?? [1, 0];
      const pos = bot.entity.position;
      const tx = Math.round(pos.x + vec[0] * 14);
      const tz = Math.round(pos.z + vec[1] * 14);
      if (pf) {
        await raceTimeout(pf.goto(new goals.GoalXZ(tx, tz)), 7_000).catch(() => {});
      }
      finish(true, `Scouted ${dir} toward (${tx},${tz})`);
      return;
    }

    finish(false, `Unknown option '${optionId}'`);
  }

  /**
   * Executes a crisp, responsive ~2.4s combat burst using auto-equipped weapon/armor/shield
   * and Java 1.9+ 620 ms full-damage swing pacing.
   */
  private async engageThreatBurst(
    bot: Bot,
    entityId: number,
    mobName: string,
    isStale: () => boolean,
    pf:
      | {
          setGoal: (g: unknown, dynamic?: boolean) => void;
        }
      | undefined,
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

    // Ranged bow engagement when carrying bow + arrows against creepers or distant skeletons!
    const bowItem = bot.inventory.items().find((i) => i.name === "bow");
    const hasArrows = countInventoryItem(bot, "arrow") > 0;
    const initialDist = ent.position.distanceTo(bot.entity.position);
    if (
      bowItem &&
      hasArrows &&
      ((mobName === "creeper" && initialDist >= 4.0 && initialDist <= 18) ||
        ((mobName === "skeleton" || mobName === "stray") && initialDist >= 6.0 && initialDist <= 18))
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

    // Never hug a creeper without a bow; step away instead!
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
        if (hasShield && (mobName === "skeleton" || mobName === "stray")) {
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

function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
