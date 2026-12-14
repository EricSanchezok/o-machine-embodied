/**
 * Tier-1 Substrate A Skill (`action/skills/combat.ts`) — High-precision 20Hz Java 1.21.4 melee
 * and ranged combat engine with discrete-tick moving-target ballistics, anti-friendly-fire,
 * 1.5x jump-crits, W-tap sprint-reset knockback, hazard-safe strafing, dynamic 5-tick shield
 * timing, axe shield-disable avoidance, fireball deflection, and 3A companion flank peeling.
 *
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or choose when
 * to fight vs flee (`policy/*`).
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import { HAZARD_BLOCK_NAMES } from "../../../knowledge/blocks.js";
import {
  CREEPER_DEFUSE_DISTANCE,
  getMobCombatProfile,
  getWeaponAttackCooldownMs,
  solveBallisticLead,
  type MobCombatProfile,
} from "../../../knowledge/combat.js";
import { readSight } from "../../../observation/read/sight.js";
import {
  assessCurrentFooting,
  countAdjacentDropEdges,
  countWalkableExits8Dir,
  evaluateLocalCombatStep,
  evaluateTacticalPositions,
  hasLineOfSightBetween,
  hostilesToTacticalThreats,
} from "../../../observation/read/tactical_terrain.js";
import { findIncomingProjectiles, findNearestHostiles } from "../../../observation/read/threats.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { getPathfinderEx } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { aimAnglesImmediate, aimImmediate, waitOnePhysicsTick } from "../../kinematics.js";
import {
  equipBestMeleeWeapon,
  equipBestRangedWeapon,
  syncCombatEquipment,
} from "../primitives/loadout.js";
import { buildDoorAwareMovements } from "../primitives/navigation.js";
import { safeDescend } from "../primitives/traversal_primitives.js";
import { repositionTactically } from "./tactical_reposition.js";

const { goals } = pathfinderPkg;

export interface CombatEffectCallbacks {
  markProgress?: () => void;
  onCombatSwing?: (targetPos: { x: number; y: number; z: number }) => void;
  onArrowShot?: (
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
  ) => void;
}

function getNearbySwellingCreeper(
  bot: Bot,
  store?: ObservationStore,
  radius = 4.8,
): { entity: NonNullable<Bot["entities"][number]>; distance: number; swellElapsedMs: number } | null {
  if (!bot.entity) return null;
  const origin = bot.entity.position;
  let nearest: {
    entity: NonNullable<Bot["entities"][number]>;
    distance: number;
    swellElapsedMs: number;
  } | null = null;
  const nowMs = Date.now();
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e || !e.isValid || e.name !== "creeper") continue;
    const dist = e.position.distanceTo(origin);
    if (dist > radius) continue;
    const meta = store?.combat.getEntityCombatMeta(e.id);
    const swelling = (meta?.creeperSwellDir ?? 0) > 0 || meta?.creeperIgnited === true;
    if (!swelling && dist > 3.6) continue;
    const elapsed = meta?.creeperSwellSinceMs ? Math.max(0, nowMs - meta.creeperSwellSinceMs) : 0;
    if (!nearest || dist < nearest.distance) {
      nearest = { entity: e, distance: dist, swellElapsedMs: elapsed };
    }
  }
  return nearest;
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

function isAllyInMeleeCone(bot: Bot, targetPos: Vec3): boolean {
  if (!bot.entity) return false;
  const eye = bot.entity.position.offset(0, 1.5, 0);
  const toTarget = targetPos.minus(eye);
  const targetDist = toTarget.norm();
  if (targetDist < 0.2) return false;
  const dir = toTarget.scaled(1 / targetDist);
  for (const [username, player] of Object.entries(bot.players ?? {})) {
    if (username === bot.username || !player.entity) continue;
    const toAlly = player.entity.position.offset(0, 1.0, 0).minus(eye);
    const allyDist = toAlly.norm();
    if (allyDist >= targetDist + 0.3 || allyDist > 3.8) continue;
    const proj = toAlly.x * dir.x + toAlly.y * dir.y + toAlly.z * dir.z;
    if (proj <= 0.2) continue;
    const perpSq = allyDist * allyDist - proj * proj;
    if (perpSq < 0.55 * 0.55) return true;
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

function eyeToHitboxDistance(bot: Bot, target: NonNullable<Bot["entities"][number]>): number {
  const eyeX = bot.entity.position.x;
  const eyeY = bot.entity.position.y + 1.62;
  const eyeZ = bot.entity.position.z;
  const halfW = Math.max(0.3, (target.width ?? 0.6) * 0.5);
  const height = Math.max(0.6, target.height ?? 1.8);
  const cx = Math.max(target.position.x - halfW, Math.min(eyeX, target.position.x + halfW));
  const cy = Math.max(target.position.y, Math.min(eyeY, target.position.y + height));
  const cz = Math.max(target.position.z - halfW, Math.min(eyeZ, target.position.z + halfW));
  return Math.hypot(eyeX - cx, eyeY - cy, eyeZ - cz);
}

function isPhantomDivingClose(
  bot: Bot,
  entity: NonNullable<Bot["entities"][number]>,
): boolean {
  if (!bot.entity || entity.name !== "phantom") return false;
  const dist = entity.position.distanceTo(bot.entity.position);
  if (dist > 5.5) return false;
  const vel = entity.velocity;
  if (!vel) return dist <= 3.8;
  const toBot = bot.entity.position.offset(0, 1.0, 0).minus(entity.position);
  const toBotNorm = toBot.norm();
  if (toBotNorm < 0.1) return true;
  const closingSpeed = (toBot.x * vel.x + toBot.y * vel.y + toBot.z * vel.z) / toBotNorm;
  return closingSpeed > 0.18 || dist <= 3.6;
}

function findPointBlankMeleeAmbush(
  bot: Bot,
  activeEntityId: number,
  store?: ObservationStore,
): { id: number; name: string; entity: NonNullable<Bot["entities"][number]> } | null {
  if (!bot.entity) return null;
  const nearby = findNearestHostiles(bot, 4.2, store);
  let closest: { id: number; name: string; entity: NonNullable<Bot["entities"][number]>; dist: number } | null = null;
  for (const h of nearby) {
    if (h.id === activeEntityId) continue;
    if (h.is_neutral && !h.is_provoked) continue;
    if (h.access === "blocked_by_barrier") continue;
    if (h.name === "creeper") continue; // Handled separately by swelling-creeper defuse logic.
    const ent = bot.entities[h.id];
    if (!ent || !ent.isValid) continue;
    const hDist = eyeToHitboxDistance(bot, ent);
    if (hDist > 3.2) continue;
    if (!closest || hDist < closest.dist) {
      closest = { id: h.id, name: h.name, entity: ent, dist: hDist };
    }
  }
  return closest ? { id: closest.id, name: closest.name, entity: closest.entity } : null;
}

/**
 * Projects a target adjacent 3D cell onto Mineflayer's facing-relative WASD + jump controls so
 * the bot kites, steps up ledges, and avoids cliffs/pits/surrounds while keeping aim locked.
 */
function applyRelativeFootworkControls(bot: Bot, stepCell: Vec3, stayInPlace: boolean): void {
  if (!bot.entity || stayInPlace) {
    bot.setControlState("forward", false);
    bot.setControlState("back", false);
    bot.setControlState("left", false);
    bot.setControlState("right", false);
    bot.setControlState("jump", false);
    return;
  }
  const pos = bot.entity.position;
  const dx = stepCell.x + 0.5 - pos.x;
  const dz = stepCell.z + 0.5 - pos.z;
  const horiz = Math.hypot(dx, dz);
  if (horiz < 0.25) {
    bot.setControlState("forward", false);
    bot.setControlState("back", false);
    bot.setControlState("left", false);
    bot.setControlState("right", false);
    bot.setControlState("jump", stepCell.y > Math.floor(pos.y));
    return;
  }
  const yaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
  const fwdX = -Math.sin(yaw);
  const fwdZ = -Math.cos(yaw);
  const rightX = Math.cos(yaw);
  const rightZ = -Math.sin(yaw);
  const fwdProj = (dx * fwdX + dz * fwdZ) / horiz;
  const rightProj = (dx * rightX + dz * rightZ) / horiz;

  bot.setControlState("forward", fwdProj > 0.28);
  bot.setControlState("back", fwdProj < -0.28);
  bot.setControlState("right", rightProj > 0.28);
  bot.setControlState("left", rightProj < -0.28);
  bot.setControlState("jump", stepCell.y > Math.floor(pos.y));
  bot.setControlState("sprint", fwdProj > 0.55 && (bot.food ?? 20) > 6);
}

/**
 * Executes a short, interruptible, 20Hz local combat burst against `entityId`.
 * Runs under S1/S2 authorization with zero network RTT inside the burst for frame-exact crits,
 * W-tap knockback, ballistic lead shooting, dynamic shield timing, and companion flank cover.
 */
export async function engageHostileBurst(
  bot: Bot,
  options: {
    entityId: number;
    mobName: string;
    store?: ObservationStore;
    isCancelled: () => boolean;
    callbacks?: CombatEffectCallbacks;
  },
): Promise<boolean> {
  const { entityId, mobName, store, isCancelled, callbacks } = options;
  const pathfinder = getPathfinderEx(bot);

  // 1. Immediate fireball deflection reflex (ghast fireballs within melee range).
  if (bot.entity && !isCancelled()) {
    const incomingFireball = Object.values(bot.entities ?? {}).find(
      (e) =>
        Boolean(e) &&
        e.isValid &&
        e.name === "fireball" &&
        e.position.distanceTo(bot.entity.position) <= 5.5,
    );
    if (incomingFireball) {
      await aimImmediate(bot, incomingFireball.position);
      bot.attack(incomingFireball);
      callbacks?.markProgress?.();
      return true;
    }
  }

  // 2. Totem-safe armor/offhand sync + target-aware best melee weapon.
  await syncCombatEquipment(bot, isCancelled);
  if (isCancelled() || !bot.entity) return false;

  const targetEntity = bot.entities[entityId];
  if (!targetEntity || !targetEntity.isValid) return false;

  const entityHoldsAxe =
    mobName === "vindicator" ||
    mobName === "piglin_brute" ||
    Boolean(
      (targetEntity as { heldItem?: { name?: string }; equipment?: Array<{ name?: string } | null> })
        .heldItem?.name?.endsWith("_axe"),
    );
  const profile = getMobCombatProfile(mobName, entityHoldsAxe);

  // 3. Programmatic-precision ranged combat (exact 1.21.4 discrete-tick ballistic lead + anti-FF).
  const initialDistance = targetEntity.position.distanceTo(bot.entity.position);
  const targetFarBelow = bot.entity.position.y - targetEntity.position.y >= 2.5;
  const targetElevated = targetEntity.position.y - bot.entity.position.y >= 1.8;
  const activeRangedCrossfire =
    !profile.isAerial &&
    !profile.hitAndRunFuse &&
    !profile.axeBreaksShield &&
    !targetElevated &&
    initialDistance < 13.5 &&
    findNearestHostiles(bot, 18, store).filter(
      (h) => (!h.is_neutral || h.is_provoked) && h.is_ranged && h.has_los,
    ).length >= 2;
  const canTryRanged =
    profile.allowArrows &&
    !activeRangedCrossfire &&
    ((profile.preferRanged && initialDistance >= profile.rangedMinDist && initialDistance <= profile.rangedMaxDist) ||
      (targetFarBelow && initialDistance >= 4.0 && initialDistance <= 26) ||
      (initialDistance >= 8.5 && initialDistance <= 26));

  if (canTryRanged && !getNearbySwellingCreeper(bot, store, 4.8)) {
    const rangedWeapon = await equipBestRangedWeapon(bot, isCancelled);
    if (rangedWeapon && !isCancelled() && bot.entity) {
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

      // If trapped under a low overhang/pit blocking our bow arc against an aerial or elevated mob,
      // step out to open sky/clear LOS first instead of slamming a sword into stone walls!
      if (
        !initialSolution &&
        (profile.isAerial || targetEntity.position.y - bot.entity.position.y >= 2.0) &&
        !findPointBlankMeleeAmbush(bot, entityId, store)
      ) {
        const footing = assessCurrentFooting(bot, bot.entity.position, findNearestHostiles(bot, 18, store));
        if (footing.isPitOrPocket || footing.overhead === "low_overhang") {
          const movedOut = await repositionTactically(bot, {
            store,
            goalMode: "ranged_los",
            primaryTargetPos: targetEntity.position.offset(0, (targetEntity.height ?? 1.8) * 0.55, 0),
            timeoutMs: 1_250,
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

      if (initialSolution && !isCancelled() && bot.entity) {
        await aimAnglesImmediate(bot, initialSolution.yaw, initialSolution.pitch);
        if (isCancelled() || !bot.entity) return false;

        let released = false;
        let abortToMelee = false;
        const drawDurationMs = rangedWeapon.name === "crossbow" ? 1_260 : 1_020;
        bot.activateItem();
        try {
          const drawDeadline = Date.now() + drawDurationMs;
          while (!isCancelled() && Date.now() < drawDeadline && bot.entity) {
            // Abort bow cleanly & fall through to melee/defuse if a creeper or rear melee ambush closes in!
            if (
              getNearbySwellingCreeper(bot, store, 4.4) ||
              findPointBlankMeleeAmbush(bot, entityId, store)
            ) {
              abortToMelee = true;
              break;
            }
            const liveProj = findIncomingProjectiles(bot, store, 16).find(
              (p) => p.target === "self" && p.eta_ms <= 320,
            );
            if (
              liveProj &&
              bot.inventory.slots[45]?.name === "shield" &&
              (store?.combat.getItemCooldownRemainingMs("shield") ?? 0) === 0
            ) {
              abortToMelee = true;
              break;
            }
            // Continuously track moving target while drawing.
            const tracked = bot.entities[entityId];
            if (tracked && tracked.isValid) {
              const stepSol = solveBallisticLead({
                shooterEye: bot.entity.position.offset(0, 1.62, 0),
                targetPos: tracked.position,
                targetHeight: tracked.height ?? 1.8,
                targetVel: tracked.velocity,
                weapon: rangedWeapon.name,
                leadDamping: profile.isAerial ? 0.55 : 1.0,
              });
              if (stepSol) await aimAnglesImmediate(bot, stepSol.yaw, stepSol.pitch);
            }
            await delay(50);
          }
          if (isCancelled() || !bot.entity) return false;

          if (!abortToMelee) {
            const liveTarget = bot.entities[entityId];
            if (!liveTarget || !liveTarget.isValid) return true;
            const finalSol =
              solveBallisticLead({
                shooterEye: bot.entity.position.offset(0, 1.62, 0),
                targetPos: liveTarget.position,
                targetHeight: liveTarget.height ?? 1.8,
                targetVel: liveTarget.velocity,
                weapon: rangedWeapon.name,
                leadDamping: profile.isAerial ? 0.55 : 1.0,
              }) ?? initialSolution;

            if (isAllyBlockingArc(bot, finalSol.arcSamples)) {
              abortToMelee = true; // Hold fire rather than hitting a teammate; fall through to flank melee!
            } else {
              await aimAnglesImmediate(bot, finalSol.yaw, finalSol.pitch);
              await waitOnePhysicsTick(bot);
              if (isCancelled() || !bot.entity) return false;

              bot.deactivateItem();
              released = true;
              callbacks?.markProgress?.();
              callbacks?.onArrowShot?.(
                {
                  x: bot.entity.position.x,
                  y: bot.entity.position.y + 1.52,
                  z: bot.entity.position.z,
                },
                finalSol.predictedTargetPos,
              );
              return true;
            }
          }
        } finally {
          if (!released) {
            try {
              bot.deactivateItem();
            } catch {
              // Ignore bow cancel errors.
            }
          }
        }
      }
    }
  }

  // 4. Equip optimal melee weapon for this specific mob (Sharpness / Smite / BoA aware).
  const bestMelee = await equipBestMeleeWeapon(bot, isCancelled, mobName);
  if (isCancelled() || !bot.entity) return false;

  // 5. If genuinely stranded on a narrow high perch (<=2 exits, e.g. a 1x1 scaffold pillar)
  //    >3 blocks above the target, descend safely first; NEVER jump off open high ground into ravines!
  if (
    bot.entity.position.y - targetEntity.position.y > 3.2 &&
    initialDistance < 10 &&
    countWalkableExits8Dir(bot, bot.entity.position.floored()) <= 2
  ) {
    await safeDescend(bot, {
      targetY: Math.floor(targetEntity.position.y),
      preferNear: targetEntity.position,
      store,
      isCancelled,
      markProgress: callbacks?.markProgress,
    });
    if (isCancelled() || !bot.entity) return false;
  }

  const attackCooldownMs = getWeaponAttackCooldownMs(bot.heldItem?.name ?? bestMelee);
  let activeEntityId = entityId;
  let activeMobName = mobName;
  let activeProfile: MobCombatProfile = profile;
  let shieldRaised = false;
  let engagedAnyAction = false;
  let lastAttackAtMs = 0;
  let lastFootworkEvalMs = 0;
  let cachedStep: ReturnType<typeof evaluateLocalCombatStep> | null = null;
  let creeperHitAndRunRetreatUntilMs = 0;
  let pursuitStartPos = bot.entity.position.clone();
  let pursuitCheckAtMs = Date.now();
  let attemptedPitEscapeInBurst = false;

  const canUseShieldNow = () =>
    !activeProfile.axeBreaksShield &&
    bot.inventory.slots[45]?.name === "shield" &&
    (store?.combat.getItemCooldownRemainingMs("shield") ?? 0) === 0;

  const setShield = (raise: boolean) => {
    if (raise && !canUseShieldNow()) return;
    if (shieldRaised === raise) return;
    try {
      if (raise) bot.activateItem(true);
      else bot.deactivateItem();
      shieldRaised = raise;
    } catch {
      shieldRaised = false;
    }
  };

  // Determine flank bias when protecting an attacked companion player (avoid crowding their crosshair).
  const nearestCompanion = Object.values(bot.players ?? {})
    .filter((p) => p.username !== bot.username && p.entity && p.entity.position.distanceTo(bot.entity.position) <= 12)
    .sort((a, b) => a.entity!.position.distanceTo(bot.entity.position) - b.entity!.position.distanceTo(bot.entity.position))[0];

  const movements = buildDoorAwareMovements(bot, "urgent", {
    allowOpenClosedDoors: false, // Never unilaterally unlock/open closed shelter doors during autonomous combat pursuit.
    allowDig: false,
    maxDropDown: 2, // Never jump blindly down into 3-block pits during combat pursuit!
  });
  pathfinder?.setMovements?.(movements);
  // Set GoalFollow ONCE — never reset every 50ms or A* restarts continuously and freezes movement!
  let followGoalActive = false;
  let manualFootworkActive = false;
  const clearManualFootwork = () => {
    if (!manualFootworkActive) return;
    manualFootworkActive = false;
    applyRelativeFootworkControls(bot, bot.entity.position.floored(), true);
  };
  const ensureFollowGoal = (entity: NonNullable<Bot["entities"][number]>) => {
    clearManualFootwork();
    if (!followGoalActive) {
      pathfinder?.setGoal?.(new goals.GoalFollow(entity, 1.8), true);
      followGoalActive = true;
    }
  };
  const clearFollowGoal = () => {
    if (followGoalActive) {
      pathfinder?.setGoal?.(null);
      followGoalActive = false;
    }
  };
  ensureFollowGoal(targetEntity);

  const startDist = targetEntity.position.distanceTo(bot.entity.position);
  let minDistReached = startDist;
  const burstDeadlineMs = Date.now() + 2_800;
  try {
    while (!isCancelled() && Date.now() < burstDeadlineMs && bot.entity) {
      const nowMs = Date.now();
      let liveEntity = bot.entities[activeEntityId];
      if (!liveEntity || !liveEntity.isValid) {
        engagedAnyAction = true;
        break;
      }

      let distance = liveEntity.position.distanceTo(bot.entity.position);
      let hitboxDist = eyeToHitboxDistance(bot, liveEntity);

      // 360° Anti-Tunnel-Vision Peel: if engaging an aerial/distant mob (>3.1m) while another
      // melee mob walks into point-blank range (<=2.65m), immediately pivot to peel/block it!
      if (hitboxDist > 3.1 || activeProfile.isAerial) {
        const ambush = findPointBlankMeleeAmbush(bot, activeEntityId, store);
        if (ambush) {
          activeEntityId = ambush.id;
          activeMobName = ambush.name;
          const ambushAxe =
            ambush.name === "vindicator" ||
            ambush.name === "piglin_brute" ||
            Boolean(
              (ambush.entity as { heldItem?: { name?: string } }).heldItem?.name?.endsWith("_axe"),
            );
          activeProfile = getMobCombatProfile(ambush.name, ambushAxe);
          liveEntity = ambush.entity;
          distance = liveEntity.position.distanceTo(bot.entity.position);
          hitboxDist = eyeToHitboxDistance(bot, liveEntity);
          clearFollowGoal();
        }
      }

      if (distance < minDistReached) minDistReached = distance;
      const aimTarget = liveEntity.position.offset(
        0,
        (liveEntity.height ?? 1.8) * activeProfile.aimHeightRatio,
        0,
      );

      // A. Creeper fuse safety: hit-and-run sprint-knockback OR emergency shield block!
      const swellingCreeper = getNearbySwellingCreeper(bot, store, 5.5);
      if (swellingCreeper) {
        if (
          swellingCreeper.distance <= 5.2 &&
          canUseShieldNow() &&
          (swellingCreeper.swellElapsedMs >= 700 || swellingCreeper.distance <= 2.8)
        ) {
          // Point-blank / blast-zone imminent explosion: 1-tick face creeper + raise shield (100% blast block!).
          clearFollowGoal();
          clearManualFootwork();
          bot.setControlState("sprint", false);
          await aimImmediate(bot, swellingCreeper.entity.position.offset(0, 1.0, 0));
          setShield(true);
          engagedAnyAction = true;
          callbacks?.markProgress?.();
          await delay(50);
          continue;
        }
        // Otherwise: 3D EQS sprint-peel past 7.4m (avoiding cliffs/pits!) to reset the 30-tick fuse!
        setShield(false);
        const retreat = evaluateTacticalPositions(
          bot,
          bot.entity.position,
          [{ pos: swellingCreeper.entity.position, name: "creeper", is_swelling: true }],
          { goalMode: "evade", desiredDistance: CREEPER_DEFUSE_DISTANCE + 2, maxDropDown: 2, maxResults: 1 },
        )[0]?.pos;
        applyRelativeFootworkControls(bot, bot.entity.position.floored(), true);
        bot.setControlState("sprint", true);
        if (retreat) {
          followGoalActive = false;
          pathfinder?.setGoal?.(new goals.GoalNear(retreat.x, retreat.y, retreat.z, 1.5), true);
        }
        creeperHitAndRunRetreatUntilMs = nowMs + 950;
        engagedAnyAction = true;
        callbacks?.markProgress?.();
        await delay(50);
        continue;
      }

      if (nowMs < creeperHitAndRunRetreatUntilMs && distance < CREEPER_DEFUSE_DISTANCE) {
        await delay(50);
        continue;
      }

      const nearbyHostiles = findNearestHostiles(bot, 8, store).filter(
        (h) => !h.is_neutral || h.is_provoked,
      );
      const closeHostilesCount = nearbyHostiles.filter((h) => h.distance <= 6.5).length;
      const nearbyAxeBreaker = nearbyHostiles.some((h) => h.distance <= 6.5 && h.has_axe);
      const elapsedSinceAttack = nowMs - lastAttackAtMs;
      const remainingCooldownMs = Math.max(0, attackCooldownMs - elapsedSinceAttack);

      // B. Unified Shield-Weave: block imminent ranged releases (only close <=5.5m & late draw
      //    >=950ms so we sprint-close on distant archers while exact `inboundProj` + S0 brace catch
      //    arrows in flight without freezing!), diving phantoms, AND close non-axe melee swings.
      const meta = store?.combat.getEntityCombatMeta(activeEntityId);
      const mobDrawingShot = Boolean(
        activeProfile.shieldAgainstAttacks &&
          distance > 2.8 &&
          distance <= 5.5 &&
          (meta?.pillagerCharging ||
            meta?.ghastCharging ||
            (meta?.handActive &&
              meta.handActiveSinceMs &&
              nowMs - meta.handActiveSinceMs >= 950)),
      );
      const inboundProj = findIncomingProjectiles(bot, store, 18).find(
        (p) => p.target === "self" && p.eta_ms <= 520,
      );
      const divingPhantom = isPhantomDivingClose(bot, liveEntity);
      const meleeCooldownWeave =
        activeProfile.meleeShieldRecommended &&
        !activeProfile.axeBreaksShield &&
        !nearbyAxeBreaker &&
        hitboxDist <= 2.95 &&
        remainingCooldownMs >= 210 &&
        ((bot.health ?? 20) <= 15 || closeHostilesCount >= 2 || elapsedSinceAttack < 340);

      if (
        canUseShieldNow() &&
        !nearbyAxeBreaker &&
        (mobDrawingShot || inboundProj || divingPhantom || meleeCooldownWeave)
      ) {
        clearFollowGoal();
        clearManualFootwork();
        bot.setControlState("sprint", false);
        await aimImmediate(bot, inboundProj ? inboundProj.pos : aimTarget);
        setShield(true);
        engagedAnyAction = true;
        callbacks?.markProgress?.();
        await delay(50);
        continue;
      }

      // Drop shield immediately when ready to strike or move full speed!
      setShield(false);

      const hasDirectMeleeLos = hasLineOfSightBetween(
        bot,
        bot.entity.position.offset(0, 1.4, 0),
        aimTarget,
      );

      // C. Melee engagement window (true Java 1.21.4 eye-to-AABB reach <= 2.95m, direct LOS, cooldown ready).
      if (hitboxDist <= 2.95 && hasDirectMeleeLos && elapsedSinceAttack >= attackCooldownMs) {
        if (isAllyInMeleeCone(bot, aimTarget)) {
          const step = evaluateLocalCombatStep(bot, bot.entity.position, {
            primaryTargetPos: liveEntity.position,
            allThreats: hostilesToTacticalThreats(nearbyHostiles),
            allyPositions: nearestCompanion?.entity ? [nearestCompanion.entity.position] : [],
            mode: "kite",
          });
          manualFootworkActive = true;
          applyRelativeFootworkControls(bot, step.cell, step.stayInPlace);
          await delay(120);
          continue;
        }

        const canJumpCrit =
          !activeProfile.hitAndRunFuse &&
          closeHostilesCount <= 1 &&
          (bot.health ?? 20) >= 13 &&
          bot.entity.onGround &&
          !(bot.entity as { isInWater?: boolean }).isInWater &&
          !nearestCompanion;

        if (canJumpCrit) {
          // True Java 1.21.4 1.5x Critical Hit: disable sprint, jump, strike on downward falling frame!
          bot.setControlState("sprint", false);
          bot.setControlState("jump", true);
          const apexDeadline = Date.now() + 340;
          while (!isCancelled() && Date.now() < apexDeadline && bot.entity) {
            if (!bot.entity.onGround && (bot.entity.velocity?.y ?? 0) < -0.04) break;
            await delay(25);
          }
          bot.setControlState("jump", false);
        } else {
          // W-Tap Sprint-Reset Knockback: fresh sprint pulse triggers full knockback!
          bot.setControlState("sprint", true);
        }

        if (isCancelled() || !bot.entity) break;
        const freshTarget = bot.entities[activeEntityId];
        if (!freshTarget || !freshTarget.isValid) {
          engagedAnyAction = true;
          break;
        }
        const freshAim = freshTarget.position.offset(
          0,
          (freshTarget.height ?? 1.8) * activeProfile.aimHeightRatio,
          0,
        );
        if (eyeToHitboxDistance(bot, freshTarget) <= 3.15) {
          await aimImmediate(bot, freshAim);
          bot.attack(freshTarget);
          lastAttackAtMs = Date.now();
          engagedAnyAction = true;
          callbacks?.markProgress?.();
          callbacks?.onCombatSwing?.({ x: freshAim.x, y: freshAim.y, z: freshAim.z });

          // W-tap reset right after sprint hit so next hit deals full sprint knockback too.
          if (!canJumpCrit) {
            bot.setControlState("sprint", false);
          }
          // Hit-and-run creepers: immediately back off >7m via 3D EQS after knocking them back!
          if (activeProfile.hitAndRunFuse) {
            const retreat = evaluateTacticalPositions(
              bot,
              bot.entity.position,
              [{ pos: freshTarget.position, name: "creeper", is_swelling: true }],
              { goalMode: "evade", desiredDistance: CREEPER_DEFUSE_DISTANCE + 1.5, maxDropDown: 2, maxResults: 1 },
            )[0]?.pos;
            if (retreat) {
              followGoalActive = false;
              clearManualFootwork();
              bot.setControlState("sprint", true);
              pathfinder?.setGoal?.(new goals.GoalNear(retreat.x, retreat.y, retreat.z, 1.5), true);
              creeperHitAndRunRetreatUntilMs = Date.now() + 850;
            }
          }
        }
      } else if (hitboxDist <= 5.2 && hasDirectMeleeLos && !activeProfile.isAerial) {
        // D1. Close-quarters 20Hz EQS Footwork: anti-pit kiting, high-ground control & anti-surround!
        //     Only engages when direct LOS is clear; if a doorway jamb, wall corner, or pillar
        //     obstructs the target, D2's A* pathfinder routes cleanly around the obstacle first.
        clearFollowGoal();
        await aimImmediate(bot, aimTarget);
        if (!cachedStep || nowMs - lastFootworkEvalMs >= 150) {
          lastFootworkEvalMs = nowMs;
          // Never kite backwards away from a ranged archer once inside 5.2m melee-closing range;
          // press decisively to finish the archer instead of letting it backpedal and shoot!
          const isCloseGroundArcher =
            activeProfile.preferRanged && !activeProfile.hitAndRunFuse && !activeProfile.axeBreaksShield;
          const footMode =
            !isCloseGroundArcher &&
            (closeHostilesCount >= 2 || (bot.health ?? 20) <= 15 || activeProfile.dangerWeight >= 1.7)
              ? "kite"
              : "press";
          cachedStep = evaluateLocalCombatStep(bot, bot.entity.position, {
            primaryTargetPos: liveEntity.position,
            allThreats: hostilesToTacticalThreats(nearbyHostiles),
            allyPositions: nearestCompanion?.entity ? [nearestCompanion.entity.position] : [],
            mode: footMode,
            preferHighGround: true,
          });
        }
        manualFootworkActive = true;
        applyRelativeFootworkControls(bot, cachedStep.cell, cachedStep.stayInPlace);
      } else {
        // D2. Long-range pursuit (>5.2m) or aerial mob positioning: clear manual footwork ONCE
        //     on transition so pathfinder's own forward/jump steering is NEVER wiped every 50ms!
        ensureFollowGoal(liveEntity);
        const nearDropEdge = countAdjacentDropEdges(bot, bot.entity.position.floored()) > 0;
        bot.setControlState("sprint", !nearDropEdge && (bot.food ?? 20) > 6);
        if (startDist - minDistReached >= 1.8) {
          engagedAnyAction = true;
          callbacks?.markProgress?.();
        }
        if (!attemptedPitEscapeInBurst && nowMs - pursuitCheckAtMs >= 900) {
          const movedSinceCheck = bot.entity.position.distanceTo(pursuitStartPos);
          pursuitStartPos = bot.entity.position.clone();
          pursuitCheckAtMs = nowMs;
          if (movedSinceCheck < 0.55) {
            const footing = assessCurrentFooting(bot, bot.entity.position, nearbyHostiles);
            if (footing.isPitOrPocket || footing.overhead === "low_overhang") {
              attemptedPitEscapeInBurst = true;
              clearFollowGoal();
              const esc = await repositionTactically(bot, {
                store,
                goalMode: activeProfile.isAerial ? "ranged_los" : "high_ground",
                primaryTargetPos: aimTarget,
                timeoutMs: 1_200,
                isCancelled,
                markProgress: callbacks?.markProgress,
              });
              if (esc.ok) engagedAnyAction = true;
            }
          }
        }
      }

      await delay(50);
    }
  } finally {
    // Unconditional cleanup — NEVER leave shield raised or movement keys latched on cancellation!
    setShield(false);
    try {
      bot.setControlState("forward", false);
      bot.setControlState("back", false);
      bot.setControlState("left", false);
      bot.setControlState("right", false);
      bot.setControlState("sprint", false);
      bot.setControlState("jump", false);
      pathfinder?.setGoal?.(null);
    } catch {
      // Ignore disconnect errors.
    }
  }

  return engagedAnyAction;
}
