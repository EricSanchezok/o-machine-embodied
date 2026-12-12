/**
 * Policy — System-1 Cerebellum (`policy/cerebellum/executor.ts`) — Translates System-1 discrete
 * option IDs (`follow:*`, `mine:*`, `interact:*`, `build_next:*`, etc.) into `action/skills/*`
 * and `action/space.ts` executions through `BodyArbiter`.
 *
 * Responsibility: Own Cerebellum `directiveRevision` tracking, zero-stutter continuation, short
 * atomic jitter protection, pit-escape recovery, `OptionHistory` updates, and option dispatch.
 * Non-responsibility: Does NOT own the execution lock (`action/arbiter.ts`), run System-0 reflexes
 * (`policy/reflex/reflex.ts`), handle System-2 Brain tools (`policy/brain/tools.ts`), or import
 * `interface/` / `connection/`.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { BodyArbiter } from "../../action/arbiter.js";
import type { UnreachableBlocks } from "../../action/reachability.js";
import { digSteppedStoneShaft, harvestAndReplantCrops } from "../../action/skills/blocks.js";
import type { BlueprintBuilder } from "../../action/skills/building.js";
import { engageHostileBurst, retreatFromThreats } from "../../action/skills/combat.js";
import { equipBestArmorAndShield } from "../../action/skills/items.js";
import {
  collectNearestDrop,
  followPlayer,
  scoutDirection,
  travelToPosition,
} from "../../action/skills/locomotion.js";
import {
  buildDoorAwareMovements,
  escapeLava,
  isStuckInPitOrWater,
  tryEscapePitOrWater,
} from "../../action/skills/navigation.js";
import {
  FollowGazeController,
  friendlyCrouchNod,
  refreshSharedGaze,
  standBesideAndShareGaze,
} from "../../action/skills/social.js";
import { executeAtomicAction } from "../../action/space.js";
import {
  countInventoryItem,
  findBestWeaponName,
  findNearestHostiles,
} from "../../observation/read/sensors.js";
import type { WorldRecord } from "../../observation/record/world_record.js";
import { OptionHistory } from "./option_history.js";

export interface CerebellumRuntime {
  worldRecord: WorldRecord;
  unreachable: UnreachableBlocks;
  blueprints: BlueprintBuilder;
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

function shouldAllowOpenClosedDoorsForOption(optionId: string): boolean {
  return optionId !== "hold_position" && optionId !== "flee_danger" && optionId !== "escape_lava";
}

export class CerebellumExecutor {
  readonly arbiter: BodyArbiter;
  readonly history: OptionHistory;
  private readonly followGaze = new FollowGazeController();
  private axisChoices: Record<string, string> = {};
  private directiveRevision = 0;

  constructor(arbiter = new BodyArbiter(), history = new OptionHistory()) {
    this.arbiter = arbiter;
    this.history = history;
  }

  getDirectiveRevision(): number {
    return this.directiveRevision;
  }

  advanceDirectiveRevision(
    revision: number,
    unreachable?: UnreachableBlocks,
  ): "stale" | "advanced" | "same" {
    if (revision < this.directiveRevision) {
      return "stale";
    }
    if (revision > this.directiveRevision) {
      this.history.clearTabu();
      unreachable?.clear();
      this.directiveRevision = revision;
      return "advanced";
    }
    return "same";
  }

  updateDirectiveRevisionOnStop(revision: number): void {
    if (revision > this.directiveRevision) {
      this.directiveRevision = revision;
    }
  }

  getLastAxisChoices(): Record<string, string> {
    return { ...this.axisChoices };
  }

  stop(bot: Bot | null): void {
    this.followGaze.reset();
    this.arbiter.stopAll(bot);
  }

  executeOption(
    bot: Bot,
    optionId: string,
    axisChoices: Record<string, string>,
    directiveRevision: number,
    runtime: CerebellumRuntime,
  ): "executed" | "deferred" {
    if (
      this.arbiter.control.held ||
      this.arbiter.isReflexActive() ||
      this.arbiter.isBrainActionActive()
    ) {
      return "deferred";
    }

    const activeExecution = this.arbiter.getActiveExecution();
    const activeOptionId = this.arbiter.getActiveOptionId();
    const sameDirective = this.directiveRevision === directiveRevision;

    // 1. Zero-stutter continuation on exact same option under same directive.
    if (
      sameDirective &&
      activeOptionId === optionId &&
      activeExecution &&
      !activeExecution.stalled
    ) {
      const previousPace = this.axisChoices["movement_pace"] ?? "normal";
      const nextPace = axisChoices["movement_pace"] ?? "normal";
      this.axisChoices = { ...axisChoices };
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
        this.followGaze.refresh(bot, optionId.slice("follow:".length));
      } else if (optionId.startsWith("look_with:")) {
        refreshSharedGaze(bot, optionId.slice("look_with:".length));
      }
      return "executed";
    }

    // 2. Same-revision short atomic protection against minor Jev jitter.
    const isUrgentPreempt =
      optionId === "flee_danger" ||
      optionId === "escape_lava" ||
      optionId.startsWith("protect:") ||
      optionId.startsWith("attack:") ||
      optionId.startsWith("eat:") ||
      optionId === "hold_position";
    const activeIsShortAtomic =
      Boolean(activeOptionId) &&
      (activeOptionId!.startsWith("mine:") ||
        activeOptionId!.startsWith("craft:") ||
        activeOptionId!.startsWith("place:") ||
        activeOptionId!.startsWith("interact:") ||
        activeOptionId!.startsWith("give:") ||
        activeOptionId!.startsWith("store:") ||
        activeOptionId!.startsWith("take:"));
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
      this.followGaze.reset();
      return this.arbiter.startCerebellumTask(
        bot,
        "recover_footing",
        async ({ isCancelled, finish }) => {
          const escaped = await tryEscapePitOrWater(bot, isCancelled);
          finish(escaped, escaped ? "Regained footing" : "Could not regain footing");
        },
        { onFinished: (_, detail) => runtime.onCue(detail) },
      );
    }

    // 4. Clean preemption for new option or new directive revision.
    this.followGaze.reset();
    this.axisChoices = { ...axisChoices };
    this.directiveRevision = directiveRevision;
    const pace = axisChoices["movement_pace"] ?? "normal";
    const pathfinder = (
      bot as unknown as {
        pathfinder?: {
          setMovements: (movements: unknown) => void;
        };
      }
    ).pathfinder;
    pathfinder?.setMovements(
      buildDoorAwareMovements(bot, pace, {
        allowOpenClosedDoors: shouldAllowOpenClosedDoorsForOption(optionId),
        allowDig: false,
      }),
    );

    return this.arbiter.startCerebellumTask(
      bot,
      optionId,
      ({ isCancelled, finish }) =>
        this.dispatchOptionAsync(bot, optionId, isCancelled, finish, runtime),
      {
        onFinished: (ok, detail) => {
          this.history.recordOutcome(optionId, ok, detail, directiveRevision);
          runtime.onActionFinished(optionId, ok, detail, directiveRevision);
        },
      },
    );
  }

  private async dispatchOptionAsync(
    bot: Bot,
    optionId: string,
    isStale: () => boolean,
    finish: (ok: boolean, detail: string) => void,
    runtime: CerebellumRuntime,
  ): Promise<void> {
    if (bot.isSleeping && !optionId.startsWith("interact:") && optionId !== "hold_position") {
      await bot.wake().catch(() => {});
      if (isStale()) return;
    }

    if (optionId === "hold_position") {
      bot.clearControlStates();
      return;
    }

    if (optionId.startsWith("follow:")) {
      const username = optionId.slice("follow:".length);
      const outcome = followPlayer(bot, username, this.followGaze);
      if (!outcome.ok) finish(false, outcome.detail);
      return;
    }

    if (optionId.startsWith("look_with:")) {
      const username = optionId.slice("look_with:".length);
      const outcome = await standBesideAndShareGaze(bot, username, isStale);
      if (!outcome.ok) {
        finish(false, outcome.detail);
      } else if (!isStale()) {
        runtime.onCue(outcome.detail);
      }
      return;
    }

    if (optionId.startsWith("travel_to:")) {
      const landmarkName = optionId.slice("travel_to:".length);
      const landmark = runtime.worldRecord.getLandmark(landmarkName);
      if (!landmark) {
        finish(false, `Landmark '${landmarkName}' not found`);
        return;
      }
      const outcome = await travelToPosition(bot, landmark.pos, landmarkName, isStale);
      if (outcome.arrived) {
        finish(true, outcome.detail);
      } else if (!isStale()) {
        finish(false, outcome.detail);
      }
      return;
    }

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

    if (optionId === "escape_lava") {
      const escaped = await escapeLava(bot, isStale);
      if (!isStale())
        finish(escaped, escaped ? "Reached dry ground" : "Could not confirm dry ground");
      return;
    }

    if (optionId === "flee_danger") {
      const hostiles = findNearestHostiles(bot, 20);
      if (hostiles.length === 0) {
        finish(true, "Area clear");
        return;
      }
      const retreatSummary = await retreatFromThreats(bot, {
        hostiles,
        shelterPosition: runtime.worldRecord.getShelterPos(),
        isCancelled: isStale,
      });
      if (!isStale()) finish(true, retreatSummary);
      return;
    }

    const sharedContext = {
      worldRecord: runtime.worldRecord,
      unreachable: runtime.unreachable,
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
      const outcome = await executeAtomicAction(bot, { action: "interact", target }, sharedContext);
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

    if (optionId === "equip_best_gear") {
      const equippedNames = await equipBestArmorAndShield(bot, isStale);
      if (isStale()) return;
      const weaponName = findBestWeaponName(bot);
      if (weaponName) {
        const weaponItem = bot.inventory.items().find((item) => item.name === weaponName);
        if (weaponItem) await bot.equip(weaponItem, "hand").catch(() => {});
      }
      finish(true, `Equipped gear: ${equippedNames.join(", ") || weaponName || "already optimal"}`);
      return;
    }

    if (optionId === "gather_drops") {
      const detail = await collectNearestDrop(bot, isStale);
      finish(true, detail);
      return;
    }

    if (optionId === "farm_crops") {
      const result = await harvestAndReplantCrops(bot, 4, isStale);
      finish(
        result.harvested > 0,
        `Harvested ${result.harvested} mature crop(s) and replanted ${result.replanted}`,
      );
      return;
    }

    if (optionId === "dig_to_stone") {
      const outcome = await digSteppedStoneShaft(bot, isStale);
      finish(outcome.ok, outcome.summary);
      return;
    }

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

    if (optionId.startsWith("build_next:")) {
      const result = await runtime.blueprints.placeNextBatch(bot, 4, isStale);
      if (isStale()) return;
      if (result.progress.complete) {
        if (
          result.progress.kind === "starter_house" ||
          result.progress.kind === "shelter_box" ||
          result.progress.kind === "watchtower"
        ) {
          runtime.worldRecord.setLandmark(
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

    if (optionId.startsWith("explore:")) {
      const direction = optionId.slice("explore:".length);
      const detail = await scoutDirection(bot, direction, isStale);
      finish(true, detail);
      return;
    }

    finish(false, `Unknown option '${optionId}'`);
  }
}
