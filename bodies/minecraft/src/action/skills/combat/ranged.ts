/**
 * Tier-1 Substrate A Skill (`action/skills/combat/ranged.ts`) — Pure 20Hz Java 1.21.4 ranged
 * combat primitive (`shootHostileBurst`).
 *
 * Design invariants:
 * - STRICTLY ranged: discrete-tick moving-target ballistics, anti-friendly-fire, 20Hz
 *   move-while-drawing footwork (strafing / dodging unblockable splash potions while drawing),
 *   and at most a bounded 3m same-floor micro-peek for doorway clearance — NEVER swaps to melee
 *   or chases targets upstairs into another room.
 * - Never aborts bow draw to shield-brace unblockable splash potions (`isShieldBlockableProjectile`).
 *
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or choose when
 * to shoot vs melee vs retreat (`policy/*`).
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { getMobCombatProfile, solveBallisticLead } from "../../../knowledge/combat.js";
import { isShieldBlockableProjectile } from "../../../knowledge/entities.js";
import { readSight } from "../../../observation/read/sight.js";
import {
  evaluateLocalCombatStep,
  hostilesToTacticalThreats,
} from "../../../observation/read/tactical_terrain.js";
import { findIncomingProjectiles, findNearestHostiles } from "../../../observation/read/threats.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { beginDraw } from "../primitives/draw.js";
import { delay } from "../../../shared/timing.js";
import { aimAnglesImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import { equipBestRangedWeapon, syncCombatEquipment } from "../primitives/loadout.js";
import {
  applyRelativeFootworkControls,
  findUnblockableHazardPoints,
  getNearbySwellingCreeper,
  type CombatEffectCallbacks,
} from "./combat.js";
import { repositionTactically } from "./tactical_reposition.js";

export interface ShootBurstResult {
  ok: boolean;
  summary: string;
  weapon?: string;
  distance_m?: number;
}

function isAllyBlockingArc(bot: Bot, samples: readonly { x: number; y: number; z: number }[]): boolean {
  for (const [username, player] of Object.entries(bot.players ?? {})) {
    if (username === bot.username || !player.entity) continue;
    const pos = player.entity.position;
    for (const pt of samples) {
      const horiz = Math.hypot(pt.x - pos.x, pt.z - pos.z);
      if (horiz <= 0.85 && pt.y >= pos.y - 0.1 && pt.y <= pos.y + 2.0) {
        return true;
      }
    }
  }
  return false;
}

function isArcTerrainClear(bot: Bot, samples: readonly { x: number; y: number; z: number }[]): boolean {
  // Check interior trajectory sample points with a ±0.16 vertical clearance margin matching
  // Java 1.21.4 arrow hitbox height so shots never repeatedly clip stone ledge lips.
  for (let i = 0; i < samples.length - 1; i++) {
    const pt = samples[i]!;
    for (const dy of [0, -0.16, 0.16]) {
      const blk = bot.blockAt(new Vec3(Math.floor(pt.x), Math.floor(pt.y + dy), Math.floor(pt.z)));
      if (blk && blk.boundingBox === "block") return false;
    }
  }
  return true;
}

/**
 * Pure ranged combat primitive (`shoot`): equips the best ranged weapon (bow, crossbow, loyalty
 * trident), solves exact Java 1.21.4 moving-target ballistics, performs 20Hz move-while-drawing
 * strafing/potion-dodging, and at most one bounded 3m same-floor micro-peek if a doorway lip
 * clips the shot arc. NEVER silently swaps to melee or chases upstairs into another room.
 */
export async function shootHostileBurst(
  bot: Bot,
  options: {
    entityId: number;
    mobName: string;
    store?: ObservationStore;
    isCancelled: () => boolean;
    callbacks?: CombatEffectCallbacks;
  },
): Promise<ShootBurstResult> {
  const { entityId, mobName, store, isCancelled, callbacks } = options;
  if (isCancelled() || !bot.entity) {
    return { ok: false, summary: "Ranged shot cancelled." };
  }

  const targetEntity = bot.entities[entityId];
  if (!targetEntity || !targetEntity.isValid || store?.combat.observedDeath(targetEntity)) {
    return { ok: false, summary: `Target ${mobName} (id=${entityId}) is no longer visible.` };
  }

  const selected = () =>
    targetEntity.isValid &&
    !store?.combat.observedDeath(targetEntity) &&
    bot.entities[entityId] === targetEntity;
  const profile = getMobCombatProfile(mobName);
  if (!profile.allowArrows) {
    return {
      ok: false,
      summary: `Ranged projectiles are ineffective against ${mobName}; use melee or reposition.`,
    };
  }

  await syncCombatEquipment(bot, isCancelled);
  if (isCancelled() || !bot.entity || !selected()) {
    return { ok: false, summary: "Ranged shot cancelled." };
  }

  const rangedWeapon = await equipBestRangedWeapon(bot, isCancelled);
  if (!rangedWeapon || isCancelled() || !bot.entity || !selected()) {
    return {
      ok: false,
      summary: `No ready ranged weapon or arrows to shoot ${mobName}.`,
    };
  }

  const solveClearShot = (ent: NonNullable<Bot["entities"][number]>) => {
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const sol = solveBallisticLead({
      shooterEye: eye,
      targetPos: ent.position,
      targetHeight: ent.height ?? 1.8,
      targetVel: ent.velocity,
      weapon: rangedWeapon.name,
      leadDamping: profile.isAerial ? 0.55 : 1.0,
    });
    const ok =
      sol !== null &&
      sol.missDistance < 0.75 &&
      !isAllyBlockingArc(bot, sol.arcSamples) &&
      isArcTerrainClear(bot, sol.arcSamples) &&
      readSight(bot, ent.position.offset(0, (ent.height ?? 1.8) * 0.55, 0), false)
        .collision_blocked !== true;
    return ok ? sol : null;
  };

  let initialSolution = solveClearShot(targetEntity);

  // Bounded same-floor micro-peek (<= 3m, |dy| <= 1): clear a doorframe or ally crosshair without
  // ever chasing up a staircase or walking into another room.
  if (!initialSolution && !isCancelled() && bot.entity) {
    const dyToTarget = Math.abs(targetEntity.position.y - bot.entity.position.y);
    const canMicroPeek =
      profile.isAerial || (dyToTarget <= 3.5 && targetEntity.position.distanceTo(bot.entity.position) <= 22);
    if (canMicroPeek) {
      const movedOut = await repositionTactically(bot, {
        store,
        goalMode: "ranged_los",
        maxRadius: 3,
        desiredDistance: 10,
        primaryTargetPos: targetEntity.position.offset(0, (targetEntity.height ?? 1.8) * 0.55, 0),
        avoidImpactPoints: findUnblockableHazardPoints(bot, store),
        timeoutMs: 850,
        isCancelled,
        markProgress: callbacks?.markProgress,
      });
      if (movedOut.ok && !isCancelled() && bot.entity) {
        const refreshed = bot.entities[entityId];
        if (refreshed && refreshed.isValid) {
          initialSolution = solveClearShot(refreshed);
        }
      }
    }
  }

  if (!initialSolution || isCancelled() || !bot.entity || !selected()) {
    return {
      ok: false,
      summary: `No clear ranged line of sight to ${mobName} (id=${entityId}); reposition for a clean angle or hold.`,
    };
  }

  await aimAnglesImmediate(bot, initialSolution.yaw, initialSolution.pitch);
  if (isCancelled() || !bot.entity || !selected() || !solveClearShot(targetEntity)) {
    return { ok: false, summary: "Ranged shot cancelled before drawing." };
  }

  const companionPositions = () =>
    Object.values(bot.players ?? {})
      .filter((p) => p.username !== bot.username && p.entity && p.entity.position.distanceTo(bot.entity.position) <= 12)
      .map((p) => p.entity!.position);

  let abortedReason: string | null = null;
  const drawDurationMs = rangedWeapon.name === "crossbow" ? 1_260 : 1_020;
  bot.setControlState("sprint", false);
  const draw = beginDraw(bot);
  try {
    const drawDeadline = Date.now() + drawDurationMs;
    let lastFootworkMs = 0;
    while (!isCancelled() && Date.now() < drawDeadline && bot.entity) {
      if (getNearbySwellingCreeper(bot, store, 4.4)) {
        abortedReason = "Aborted draw to avoid swelling creeper.";
        break;
      }
      // Only abort bow draw to shield-block projectiles that shields actually stop (never potions!).
      const blockableProj = findIncomingProjectiles(bot, store, 16).find(
        (p) => p.target === "self" && p.eta_ms <= 320 && isShieldBlockableProjectile(p.name),
      );
      if (
        blockableProj &&
        bot.inventory.slots[45]?.name === "shield" &&
        (store?.combat.getItemCooldownRemainingMs("shield") ?? 0) === 0
      ) {
        abortedReason = `Aborted draw to brace incoming ${blockableProj.name}.`;
        break;
      }

      const tracked = bot.entities[entityId];
      if (!tracked || !selected()) {
        return { ok: false, summary: `Lost sight of the selected ${mobName}. No shot released.` };
      }

      // Continuously update moving-target ballistic aim during draw.
      const stepSol = solveBallisticLead({
        shooterEye: bot.entity.position.offset(0, 1.62, 0),
        targetPos: tracked.position,
        targetHeight: tracked.height ?? 1.8,
        targetVel: tracked.velocity,
        weapon: rangedWeapon.name,
        leadDamping: profile.isAerial ? 0.55 : 1.0,
      });
      if (stepSol) await aimAnglesImmediate(bot, stepSol.yaw, stepSol.pitch);
      if (isCancelled() || !bot.entity || !selected()) break;

      // 20Hz Move-While-Drawing footwork: sidestep splash potions and maintain standoff spacing.
      const nowMs = Date.now();
      if (nowMs - lastFootworkMs >= 120) {
        lastFootworkMs = nowMs;
        const nearbyHostiles = findNearestHostiles(bot, 14, store).filter(
          (h) => (!h.is_neutral || h.is_provoked) && h.access !== "blocked_by_barrier",
        );
        const step = evaluateLocalCombatStep(bot, bot.entity.position, {
          primaryTargetPos: tracked.position,
          allThreats: hostilesToTacticalThreats(nearbyHostiles),
          allyPositions: companionPositions(),
          avoidImpactPoints: findUnblockableHazardPoints(bot, store),
          mode: "ranged",
          preferHighGround: true,
        });
        applyRelativeFootworkControls(bot, step.cell, step.stayInPlace, false);
      }

      await delay(50);
    }

    if (isCancelled() || !bot.entity) {
      return { ok: false, summary: "Ranged shot cancelled." };
    }
    if (abortedReason) {
      return { ok: false, summary: abortedReason };
    }

    const liveTarget = bot.entities[entityId];
    if (!liveTarget || !selected()) {
      return { ok: false, summary: `Lost sight of the selected ${mobName}. No shot released.` };
    }
    const finalSol = solveClearShot(liveTarget);
    if (!finalSol) return { ok: false, summary: "Held shot. The arc is obstructed or uncertain." };
    await aimAnglesImmediate(bot, finalSol.yaw, finalSol.pitch);
    await waitOnePhysicsTick(bot);
    if (isCancelled() || !bot.entity) {
      return { ok: false, summary: "Ranged shot cancelled." };
    }

    const shotDist = Number(liveTarget.position.distanceTo(bot.entity.position).toFixed(1));
    if (
      !selected() ||
      bot.heldItem?.name !== rangedWeapon.name ||
      isAllyBlockingArc(bot, finalSol.arcSamples) ||
      !isArcTerrainClear(bot, finalSol.arcSamples) ||
      !solveClearShot(liveTarget) ||
      !draw.release()
    )
      return { ok: false, summary: "Withheld shot after a change in the line of fire." };
    callbacks?.markProgress?.();
    callbacks?.onArrowShot?.(
      {
        x: bot.entity.position.x,
        y: bot.entity.position.y + 1.52,
        z: bot.entity.position.z,
      },
      finalSol.predictedTargetPos,
    );
    return {
      ok: true,
      summary: `Released ${rangedWeapon.name} toward ${mobName} (id=${entityId}, ${shotDist}m). Hit unconfirmed.`,
      weapon: rangedWeapon.name,
      distance_m: shotDist,
    };
  } finally {
    if (!isCancelled() && bot.entity) {
      draw.cancel();
      applyRelativeFootworkControls(bot, bot.entity.position.floored(), true, false);
    }
  }
}
