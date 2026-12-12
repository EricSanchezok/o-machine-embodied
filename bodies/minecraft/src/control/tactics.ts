/**
 * Layer 3 (`control/tactics.ts`) — System-1 Cerebellum scheduler and Brain/Cerebellum/Reflex
 * coordination lock for `@omachine/body-minecraft`.
 *
 * Manages execution arbitration:
 * - System-0 reflexes preempt everything immediately (`runReflexPreempt`).
 * - System-2 Brain precision `act(...)` runs under an exclusive lock (`runBrainAction`) so
 *   Cerebellum never fights mid-step, while still yielding immediately to System-0.
 * - System-1 discrete options (`executeOption`) delegate all physical execution downward to
 *   Layer 2 (`motor/*`).
 *
 * Imports ONLY Layer 0–2 (`protocol/`, `perception/`, `motor/`). Never imports `runtime/`
 * or `control/reflex.ts`.
 */

import { type ActiveExecution, unixNowMs } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { executeAtomicAction } from "../motor/actions.js";
import { digSteppedStoneShaft, harvestAndReplantCrops } from "../motor/blocks.js";
import type { BlueprintManager } from "../motor/blueprint.js";
import { engageHostileBurst, retreatFromThreats } from "../motor/combat.js";
import { equipBestArmorAndShield } from "../motor/items.js";
import {
  buildDoorAwareMovements,
  computeChunkSafeTravelRelay,
  isStuckInPitOrWater,
  navigateToGoal,
  tryEscapePitOrWater,
} from "../motor/navigation.js";
import { syncInventoryWithServer } from "../observation/ingest/inventory_resync.js";
import {
  countInventoryItem,
  findBestWeaponName,
  findNearestHostiles,
} from "../observation/read/sensors.js";
import type { WorldMemory } from "../perception/memory.js";

const { goals } = pathfinderPkg;

const COMPASS_UNIT_VECTORS: Record<string, [number, number]> = {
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
  onActionFinished: (
    optionId: string,
    ok: boolean,
    detail: string,
    directiveRevision: number,
  ) => void;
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
  lastPosition: Vec3 | null;
  axisChoices: Record<string, string>;
  directiveRevision: number;
  continuous: boolean;
}

function shouldAllowOpenClosedDoorsForOption(optionId: string): boolean {
  return optionId !== "hold_position" && optionId !== "flee_danger";
}

export class MinecraftTactics {
  private runToken = 0;
  private reflexActive = false;
  private brainActionActive = false;
  private brainActionLabel: string | null = null;
  private followGlance: {
    targetUsername: string;
    glanceUntilMs: number;
    nextCasualGlanceMs: number;
  } | null = null;
  private state: TacticalState = {
    activeOptionId: null,
    startedAtMs: 0,
    lastProgressAtMs: 0,
    lastPosition: null,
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
    const nowMs = unixNowMs();
    const botPosition = bot.entity.position;
    if (!this.state.lastPosition || botPosition.distanceTo(this.state.lastPosition) > 0.5) {
      this.state.lastPosition = botPosition.clone();
      this.state.lastProgressAtMs = nowMs;
    }
    const elapsedMs = Math.max(0, nowMs - this.state.startedAtMs);
    const exemptFromStall =
      this.state.activeOptionId === "hold_position" ||
      this.state.activeOptionId.startsWith("follow:") ||
      this.state.activeOptionId.startsWith("look_with:") ||
      this.brainActionActive;
    const stalled = !exemptFromStall && nowMs - this.state.lastProgressAtMs > 12_000;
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
      const pathfinder = (
        bot as unknown as { pathfinder?: { stop: () => void; setGoal: (goal: unknown) => void } }
      ).pathfinder;
      pathfinder?.setGoal(null);
      pathfinder?.stop();
    } catch {
      // Ignore stop errors during disconnect.
    }
    try {
      (bot as unknown as { pvp?: { stop: () => void } }).pvp?.stop();
    } catch {
      // Ignore pvp stop errors.
    }
    try {
      bot.stopDigging();
    } catch {
      // Ignore when not digging.
    }
    try {
      bot.deactivateItem();
    } catch {
      // Ignore when no item active.
    }
    try {
      bot.clearControlStates();
    } catch {
      // Ignore during disconnect.
    }
  }

  /**
   * Executes a System-2 Brain precision `act(...)` call under an exclusive lock so Brain and
   * Cerebellum never fight over control, while still yielding immediately to System-0 reflexes.
   */
  async runBrainAction<T>(
    bot: Bot,
    label: string,
    action: (isCancelled: () => boolean) => Promise<T>,
    externalCancelled?: () => boolean,
  ): Promise<T> {
    if (this.reflexActive) {
      throw new Error("Local safety reflex is currently active; retry once safe.");
    }
    this.stopAll(bot);
    this.brainActionActive = true;
    this.brainActionLabel = label;
    const token = ++this.runToken;
    const nowMs = unixNowMs();
    this.state = {
      activeOptionId: `brain:${label}`,
      startedAtMs: nowMs,
      lastProgressAtMs: nowMs,
      lastPosition: bot.entity ? bot.entity.position.clone() : null,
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
      return await action(isCancelled);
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
   * Highest-priority System-0 reflex preemption: cancels both System-1 and System-2 immediately.
   */
  runReflexPreempt(bot: Bot, label: string, action: () => Promise<void>, onDone: () => void): void {
    if (this.reflexActive) return;
    this.brainActionActive = false;
    this.brainActionLabel = null;
    this.stopAll(bot);
    this.reflexActive = true;
    const token = ++this.runToken;
    const nowMs = unixNowMs();
    this.state = {
      activeOptionId: label,
      startedAtMs: nowMs,
      lastProgressAtMs: nowMs,
      lastPosition: bot.entity ? bot.entity.position.clone() : null,
      axisChoices: this.state.axisChoices,
      directiveRevision: this.state.directiveRevision,
      continuous: false,
    };
    void action()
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
   * Dispatches a System-1 Jev option. Returns `"deferred"` when System-2 `act` or System-0 reflex
   * holds the body lock so the caller acknowledges cleanly without fighting.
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

    const activeExecution = this.getActiveExecution(bot);
    const sameDirective = this.state.directiveRevision === directiveRevision;

    // 1. Zero-stutter continuation on exact same option under same directive.
    if (
      sameDirective &&
      this.state.activeOptionId === optionId &&
      activeExecution &&
      !activeExecution.stalled
    ) {
      const previousPace = this.state.axisChoices["movement_pace"] ?? "normal";
      const nextPace = axisChoices["movement_pace"] ?? "normal";
      this.state.axisChoices = { ...axisChoices };
      if (previousPace !== nextPace) {
        const pathfinder = (
          bot as unknown as { pathfinder?: { setMovements: (movements: unknown) => void } }
        ).pathfinder;
        pathfinder?.setMovements(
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

    // 2. Same-revision short atomic protection against minor Jev jitter.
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
      sameDirective &&
      activeIsShortAtomic &&
      !isUrgentPreempt &&
      activeExecution &&
      activeExecution.elapsed_ms < 8_000 &&
      !activeExecution.stalled
    ) {
      return "deferred";
    }

    // 3. Automatic pit/water escape if stalled > 12s inside a depressed hole.
    if (
      activeExecution &&
      activeExecution.stalled &&
      !optionId.startsWith("eat:") &&
      optionId !== "hold_position" &&
      isStuckInPitOrWater(bot)
    ) {
      this.stopAll(bot);
      const escapeToken = ++this.runToken;
      void tryEscapePitOrWater(bot, () => this.runToken !== escapeToken || !bot.entity)
        .then((escaped) => {
          if (escaped) runtime.onCue("Climbed out of a pit/water hole automatically");
        })
        .catch(() => {});
      return "executed";
    }

    // 4. Clean preemption for new option or new directive revision.
    this.stopAll(bot);
    const token = ++this.runToken;
    const nowMs = unixNowMs();
    const isContinuous =
      optionId.startsWith("follow:") ||
      optionId.startsWith("look_with:") ||
      optionId.startsWith("travel_to:");
    this.state = {
      activeOptionId: optionId,
      startedAtMs: nowMs,
      lastProgressAtMs: nowMs,
      lastPosition: bot.entity ? bot.entity.position.clone() : null,
      axisChoices: { ...axisChoices },
      directiveRevision,
      continuous: isContinuous,
    };

    const pace = axisChoices["movement_pace"] ?? "normal";
    const pathfinder = (
      bot as unknown as {
        pathfinder?: {
          setMovements: (movements: unknown) => void;
          setGoal: (goal: unknown, dynamic?: boolean) => void;
          goto: (goal: unknown) => Promise<void>;
        };
      }
    ).pathfinder;
    pathfinder?.setMovements(
      buildDoorAwareMovements(bot, pace, {
        allowOpenClosedDoors: shouldAllowOpenClosedDoorsForOption(optionId),
        allowDig: false,
      }),
    );

    void this.dispatchOptionAsync(bot, token, optionId, directiveRevision, runtime).catch(
      (error) => {
        if (this.runToken === token) {
          this.state.activeOptionId = null;
          this.state.continuous = false;
          const detail = error instanceof Error ? error.message : String(error);
          runtime.onActionFinished(optionId, false, detail, directiveRevision);
        }
      },
    );
    return "executed";
  }

  /**
   * Natural companion gaze while following: brief friendly glance on approach (1.8s),
   * then relax gaze instead of locking onto the player's face every tick.
   */
  refreshFollowLook(bot: Bot, username: string, nowMs = unixNowMs()): void {
    const playerEntity = bot.players[username]?.entity;
    if (!playerEntity || !bot.entity) return;
    const distance = bot.entity.position.distanceTo(playerEntity.position);
    if (distance > 4.2) {
      if (this.followGlance?.targetUsername === username) {
        this.followGlance = null;
      }
      return;
    }

    if (!this.followGlance || this.followGlance.targetUsername !== username) {
      this.followGlance = {
        targetUsername: username,
        glanceUntilMs: nowMs + 1_800,
        nextCasualGlanceMs: nowMs + 8_500,
      };
      void bot.lookAt(playerEntity.position.offset(0, 1.5, 0), false).catch(() => {});
      return;
    }

    if (nowMs <= this.followGlance.glanceUntilMs) {
      void bot.lookAt(playerEntity.position.offset(0, 1.5, 0), false).catch(() => {});
      return;
    }

    if (nowMs >= this.followGlance.nextCasualGlanceMs) {
      this.followGlance.glanceUntilMs = nowMs + 700;
      this.followGlance.nextCasualGlanceMs = nowMs + 8_500;
      void bot.lookAt(playerEntity.position.offset(0, 1.5, 0), false).catch(() => {});
    }
  }

  private refreshSharedGaze(bot: Bot, username: string): void {
    const playerEntity = bot.players[username]?.entity;
    if (!playerEntity || !bot.entity) return;
    const yaw = typeof playerEntity.yaw === "number" ? playerEntity.yaw : 0;
    const pitch = typeof playerEntity.pitch === "number" ? playerEntity.pitch : 0;
    void bot.look(yaw, pitch, false).catch(() => {});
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

    const pathfinder = (
      bot as unknown as {
        pathfinder?: {
          setGoal: (goal: unknown, dynamic?: boolean) => void;
        };
      }
    ).pathfinder;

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
      const playerEntity = bot.players[username]?.entity;
      if (!playerEntity || !pathfinder) {
        finish(false, `Player '${username}' not currently visible`);
        return;
      }
      pathfinder.setGoal(new goals.GoalFollow(playerEntity, 2.8), true);
      this.refreshFollowLook(bot, username);
      return;
    }

    // 2b. Shared-gaze social presence (`look_with:<username>`)
    if (optionId.startsWith("look_with:")) {
      const username = optionId.slice("look_with:".length);
      const playerEntity = bot.players[username]?.entity;
      if (!playerEntity) {
        finish(false, `Player '${username}' not visible`);
        return;
      }
      const playerYaw = typeof playerEntity.yaw === "number" ? playerEntity.yaw : 0;
      const playerPitch = typeof playerEntity.pitch === "number" ? playerEntity.pitch : 0;
      const sideSpot = playerEntity.position.offset(
        Math.cos(playerYaw) * 2.2,
        0,
        -Math.sin(playerYaw) * 2.2,
      );
      if (bot.entity.position.distanceTo(playerEntity.position) > 3.6) {
        await navigateToGoal(bot, new goals.GoalNear(sideSpot.x, sideSpot.y, sideSpot.z, 1.5), {
          timeoutMs: 7_000,
          isCancelled: isStale,
        });
      }
      if (isStale()) return;
      const latestPlayer = bot.players[username]?.entity ?? playerEntity;
      await bot
        .look(
          typeof latestPlayer.yaw === "number" ? latestPlayer.yaw : playerYaw,
          typeof latestPlayer.pitch === "number" ? latestPlayer.pitch : playerPitch,
          false,
        )
        .catch(() => {});
      await friendlyCrouchNod(bot, isStale);
      runtime.onCue(`Standing beside ${username} sharing their view`);
      return;
    }

    // 3. Continuous interruptible landmark travel (`travel_to:<landmark>`)
    if (optionId.startsWith("travel_to:")) {
      const landmarkName = optionId.slice("travel_to:".length);
      const landmark = runtime.memory.getLandmark(landmarkName);
      if (!landmark || !pathfinder) {
        finish(false, `Landmark '${landmarkName}' not found`);
        return;
      }

      const detourAngles = [0, 0.61, -0.61, 1.13, -1.13];
      let detourIndex = 0;
      let lastCheckpointPos = bot.entity.position.clone();
      let lastCheckpointMs = unixNowMs();

      const applyRelayGoal = () => {
        const relay = computeChunkSafeTravelRelay(
          bot.entity.position,
          landmark.pos,
          38,
          detourAngles[detourIndex % detourAngles.length] ?? 0,
        );
        if (relay.isFinal) {
          pathfinder.setGoal(
            new goals.GoalNear(landmark.pos.x, landmark.pos.y, landmark.pos.z, 2),
            true,
          );
        } else {
          pathfinder.setGoal(new goals.GoalXZ(relay.x, relay.z), true);
        }
        return relay;
      };

      let activeRelay = applyRelayGoal();
      while (!isStale()) {
        const botPosition = bot.entity.position;
        const distanceToFinal = Math.hypot(
          botPosition.x - landmark.pos.x,
          botPosition.z - landmark.pos.z,
        );
        if (distanceToFinal <= 3.2 && Math.abs(botPosition.y - landmark.pos.y) <= 5) {
          pathfinder.setGoal(null);
          finish(
            true,
            `Arrived at '${landmarkName}' (${landmark.pos.x},${landmark.pos.y},${landmark.pos.z})`,
          );
          return;
        }

        if (!activeRelay.isFinal) {
          const distanceToRelay = Math.hypot(
            botPosition.x - activeRelay.x,
            botPosition.z - activeRelay.z,
          );
          if (distanceToRelay <= 12) {
            detourIndex = 0;
            activeRelay = applyRelayGoal();
            lastCheckpointPos = botPosition.clone();
            lastCheckpointMs = unixNowMs();
          }
        }

        const nowMs = unixNowMs();
        if (nowMs - lastCheckpointMs >= 5_000) {
          const movedHorizontal = Math.hypot(
            botPosition.x - lastCheckpointPos.x,
            botPosition.z - lastCheckpointPos.z,
          );
          lastCheckpointPos = botPosition.clone();
          lastCheckpointMs = nowMs;
          if (movedHorizontal < 2.0 && !activeRelay.isFinal) {
            detourIndex = (detourIndex + 1) % detourAngles.length;
            activeRelay = applyRelayGoal();
          }
        }

        await delay(300);
      }
      return;
    }

    // 4. Protect player (`protect:<username>`)
    if (optionId.startsWith("protect:")) {
      const username = optionId.slice("protect:".length);
      const playerEntity = bot.players[username]?.entity;
      const hostiles = findNearestHostiles(bot, 22);
      const nearestThreat = playerEntity
        ? hostiles.sort(
            (a, b) =>
              a.pos.distanceTo(playerEntity.position) - b.pos.distanceTo(playerEntity.position),
          )[0]
        : hostiles[0];
      if (!nearestThreat) {
        finish(true, `No immediate threat near ${username}`);
        return;
      }
      await engageHostileBurst(bot, {
        entityId: nearestThreat.id,
        mobName: nearestThreat.name,
        isCancelled: isStale,
        callbacks: runtime,
      });
      finish(true, `Engaged ${nearestThreat.name} to protect ${username}`);
      return;
    }

    // 5. Attack hostile mob (`attack:<mob_name>`)
    if (optionId.startsWith("attack:")) {
      const mobName = optionId.slice("attack:".length);
      const hostiles = findNearestHostiles(bot, 20);
      const targetThreat = hostiles.find((hostile) => hostile.name === mobName) ?? hostiles[0];
      if (!targetThreat) {
        finish(true, `No ${mobName} in range`);
        return;
      }
      await engageHostileBurst(bot, {
        entityId: targetThreat.id,
        mobName: targetThreat.name,
        isCancelled: isStale,
        callbacks: runtime,
      });
      finish(true, `Engaged ${targetThreat.name}`);
      return;
    }

    // 6. Flee danger (`flee_danger`)
    if (optionId === "flee_danger") {
      const hostiles = findNearestHostiles(bot, 20);
      if (hostiles.length === 0) {
        finish(true, "Area clear");
        return;
      }
      const retreatSummary = await retreatFromThreats(bot, {
        hostiles,
        shelterPosition: runtime.memory.getShelterPos(),
        isCancelled: isStale,
      });
      if (!isStale()) finish(true, retreatSummary);
      return;
    }

    // 7. Orthogonal atomic actions delegated directly to Layer 2 `motor/actions.ts`
    const sharedContext = {
      memory: runtime.memory,
      isCancelled: isStale,
      onCue: runtime.onCue,
      onGiftTossed: runtime.onGiftTossed,
    };

    if (optionId === "dismount") {
      const outcome = await executeAtomicAction(bot, { action: "dismount" }, sharedContext);
      finish(outcome.ok, outcome.summary);
      return;
    }

    if (optionId.startsWith("interact:")) {
      const target = optionId.slice("interact:".length);
      const outcome = await executeAtomicAction(
        bot,
        { action: "interact", target },
        sharedContext,
      );
      finish(outcome.ok, outcome.summary);
      return;
    }

    if (optionId.startsWith("place:")) {
      const target = optionId.slice("place:".length);
      const outcome = await executeAtomicAction(bot, { action: "place", target }, sharedContext);
      finish(outcome.ok, outcome.summary);
      return;
    }

    if (optionId.startsWith("give:")) {
      const segments = optionId.split(":");
      const player = segments[1] ?? "";
      const target = segments.slice(2).join(":");
      const outcome = await executeAtomicAction(
        bot,
        { action: "give", player, target },
        sharedContext,
      );
      finish(outcome.ok, outcome.summary);
      return;
    }

    if (optionId.startsWith("eat:")) {
      const target = optionId.slice("eat:".length);
      const outcome = await executeAtomicAction(bot, { action: "use", target }, sharedContext);
      finish(outcome.ok, outcome.summary);
      return;
    }

    if (optionId.startsWith("mine:")) {
      const target = optionId.slice("mine:".length);
      const outcome = await executeAtomicAction(
        bot,
        { action: "mine", target, count: 1 },
        sharedContext,
      );
      finish(outcome.ok, outcome.summary);
      return;
    }

    if (optionId.startsWith("craft:")) {
      const target = optionId.slice("craft:".length);
      const batches = target.endsWith("_planks")
        ? 4
        : target === "stick" || target === "torch"
          ? 2
          : 1;
      const outcome = await executeAtomicAction(
        bot,
        { action: "craft", target, count: batches },
        sharedContext,
      );
      finish(outcome.ok, outcome.summary);
      return;
    }

    if (optionId.startsWith("smelt:")) {
      const target = optionId.slice("smelt:".length);
      const outcome = await executeAtomicAction(
        bot,
        { action: "smelt", target, count: 2 },
        sharedContext,
      );
      finish(outcome.ok, outcome.summary);
      return;
    }

    if (optionId.startsWith("store:")) {
      const target = optionId.slice("store:".length);
      const ownedCount = countInventoryItem(bot, target);
      const depositCount = Math.max(1, ownedCount - 16);
      const outcome = await executeAtomicAction(
        bot,
        { action: "chest", mode: "store", target, count: depositCount },
        sharedContext,
      );
      finish(outcome.ok, outcome.summary);
      return;
    }

    if (optionId.startsWith("take:")) {
      const target = optionId.slice("take:".length);
      const isSingleTool =
        target.endsWith("_pickaxe") ||
        target.endsWith("_sword") ||
        target.endsWith("_axe") ||
        target === "shield";
      const outcome = await executeAtomicAction(
        bot,
        { action: "chest", mode: "take", target, count: isSingleTool ? 1 : 8 },
        sharedContext,
      );
      finish(outcome.ok, outcome.summary);
      return;
    }

    // 8. Equip best armor, shield, and weapon (`equip_best_gear`)
    if (optionId === "equip_best_gear") {
      const equippedNames = await equipBestArmorAndShield(bot);
      const weaponName = findBestWeaponName(bot);
      if (weaponName) {
        const weaponItem = bot.inventory.items().find((item) => item.name === weaponName);
        if (weaponItem) await bot.equip(weaponItem, "hand").catch(() => {});
      }
      finish(
        true,
        `Equipped gear: ${equippedNames.join(", ") || weaponName || "already optimal"}`,
      );
      return;
    }

    // 9. Pick up nearby dropped items (`gather_drops`)
    if (optionId === "gather_drops") {
      const origin = bot.entity.position;
      const closestDrop = Object.values(bot.entities)
        .filter(
          (entity) =>
            entity && entity.name === "item" && entity.position.distanceTo(origin) <= 14,
        )
        .sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin))[0];
      if (!closestDrop) {
        finish(true, "No drops nearby");
        return;
      }
      await navigateToGoal(
        bot,
        new goals.GoalNear(closestDrop.position.x, closestDrop.position.y, closestDrop.position.z, 0.7),
        { timeoutMs: 6_000, isCancelled: isStale },
      );
      await delay(220);
      await syncInventoryWithServer(bot);
      finish(true, "Collected nearby drop");
      return;
    }

    // 10. Harvest mature crops and replant (`farm_crops`)
    if (optionId === "farm_crops") {
      const result = await harvestAndReplantCrops(bot, 4, isStale);
      finish(
        result.harvested > 0,
        `Harvested ${result.harvested} mature crop(s) and replanted ${result.replanted}`,
      );
      return;
    }

    // 11. Safe stepped descent to stone (`dig_to_stone`)
    if (optionId === "dig_to_stone") {
      const outcome = await digSteppedStoneShaft(bot, isStale);
      finish(outcome.ok, outcome.summary);
      return;
    }

    // 12. Hunt passive animal (`hunt:<animal_name>`)
    if (optionId.startsWith("hunt:")) {
      const animalName = optionId.slice("hunt:".length);
      const animalEntity = bot.nearestEntity(
        (entity) =>
          entity.name === animalName && entity.position.distanceTo(bot.entity.position) <= 22,
      );
      if (!animalEntity) {
        finish(false, `No ${animalName} nearby`);
        return;
      }
      await engageHostileBurst(bot, {
        entityId: animalEntity.id,
        mobName: animalName,
        isCancelled: isStale,
        callbacks: runtime,
      });
      finish(true, `Hunted ${animalName}`);
      return;
    }

    // 13. Incremental interruptible blueprint build (`build_next:<name>`)
    if (optionId.startsWith("build_next:")) {
      const result = await runtime.blueprints.placeNextBatch(bot, 4, isStale);
      if (result.progress.complete) {
        if (
          result.progress.kind === "starter_house" ||
          result.progress.kind === "shelter_box" ||
          result.progress.kind === "watchtower"
        ) {
          runtime.memory.setLandmark(
            "shelter",
            new Vec3(
              result.progress.origin.x,
              result.progress.origin.y + 1,
              result.progress.origin.z,
            ),
            "shelter",
            `Completed ${result.progress.name}`,
          );
        }
        runtime.onCue(
          `Completed blueprint '${result.progress.name}' (${result.progress.placed}/${result.progress.total} blocks)!`,
        );
        await friendlyCrouchNod(bot, isStale);
      }
      finish(
        result.placedInBurst > 0 || result.progress.complete,
        `Built +${result.placedInBurst} blocks of '${result.progress.name}' (${result.progress.placed}/${result.progress.total}, ${result.progress.pctDone}%)`,
      );
      return;
    }

    // 14. Compass scouting (`explore:<dir>`)
    if (optionId.startsWith("explore:")) {
      const direction = optionId.slice("explore:".length);
      const unitVector = COMPASS_UNIT_VECTORS[direction] ?? [1, 0];
      const origin = bot.entity.position;
      const targetX = Math.round(origin.x + unitVector[0] * 14);
      const targetZ = Math.round(origin.z + unitVector[1] * 14);
      await navigateToGoal(bot, new goals.GoalXZ(targetX, targetZ), {
        timeoutMs: 7_000,
        isCancelled: isStale,
      });
      finish(true, `Scouted ${direction} toward (${targetX},${targetZ})`);
      return;
    }

    finish(false, `Unknown option '${optionId}'`);
  }
}

async function friendlyCrouchNod(bot: Bot, isCancelled: () => boolean): Promise<void> {
  if (isCancelled()) return;
  try {
    bot.setControlState("sneak", true);
    await delay(170);
    bot.setControlState("sneak", false);
  } catch {
    // Ignore control-state errors on disconnect.
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
