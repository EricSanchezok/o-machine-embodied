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
} from "../../../knowledge/combat.js";
import { readSight } from "../../../observation/read/sight.js";
import { findIncomingProjectiles, findNearestHostiles } from "../../../observation/read/threats.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { getPathfinderEx } from "../../../shared/mineflayer_ext.js";
import { delay } from "../../../shared/timing.js";
import { aimAnglesImmediate, aimImmediate } from "../../kinematics.js";
import {
  equipBestMeleeWeapon,
  equipBestRangedWeapon,
  syncCombatEquipment,
} from "../primitives/loadout.js";
import { buildDoorAwareMovements } from "../primitives/navigation.js";
import { planRetreatWaypoint, safeDescend } from "../primitives/traversal_primitives.js";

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
  // Check interior trajectory sample points against solid world blocks.
  for (let i = 0; i < samples.length - 1; i++) {
    const pt = samples[i]!;
    const blk = bot.blockAt(new Vec3(Math.floor(pt.x), Math.floor(pt.y), Math.floor(pt.z)));
    if (blk && blk.boundingBox === "block") return false;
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

function isStrafeStepSafe(bot: Bot, sideSign: 1 | -1): boolean {
  if (!bot.entity) return false;
  // Mineflayer yaw: forward = (-sin(yaw), -cos(yaw)), right = (cos(yaw), -sin(yaw)).
  const yaw = bot.entity.yaw;
  const rx = Math.cos(yaw) * sideSign;
  const rz = -Math.sin(yaw) * sideSign;
  const probe = bot.entity.position.offset(rx * 1.1, 0, rz * 1.1).floored();
  const feet = bot.blockAt(probe);
  const head = bot.blockAt(probe.offset(0, 1, 0));
  if (!feet || !head || feet.boundingBox !== "empty" || head.boundingBox !== "empty") return false;
  if (HAZARD_BLOCK_NAMES.has(feet.name)) return false;
  // Ensure solid non-hazard floor within 2 blocks below (never strafe off a cliff or into lava).
  for (let dy = 1; dy <= 2; dy++) {
    const below = bot.blockAt(probe.offset(0, -dy, 0));
    if (!below) return false;
    if (HAZARD_BLOCK_NAMES.has(below.name)) return false;
    if (below.boundingBox === "block") return true;
  }
  return false;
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
  const canTryRanged =
    profile.allowArrows &&
    ((profile.preferRanged && initialDistance >= profile.rangedMinDist && initialDistance <= profile.rangedMaxDist) ||
      (initialDistance >= 8.5 && initialDistance <= 26));

  if (canTryRanged && !getNearbySwellingCreeper(bot, store, 4.8)) {
    const rangedWeapon = await equipBestRangedWeapon(bot, isCancelled);
    if (rangedWeapon && !isCancelled() && bot.entity) {
      const eye = bot.entity.position.offset(0, 1.62, 0);
      const initialSolution = solveBallisticLead({
        shooterEye: eye,
        targetPos: targetEntity.position,
        targetHeight: targetEntity.height ?? 1.8,
        targetVel: targetEntity.velocity,
        weapon: rangedWeapon.name,
      });
      const clearShot =
        initialSolution !== null &&
        initialSolution.missDistance < 0.75 &&
        !isAllyBlockingArc(bot, initialSolution.arcSamples) &&
        isArcTerrainClear(bot, initialSolution.arcSamples) &&
        readSight(bot, targetEntity.position.offset(0, (targetEntity.height ?? 1.8) * 0.55, 0), false)
          .collision_blocked !== true;

      if (clearShot && initialSolution) {
        await aimAnglesImmediate(bot, initialSolution.yaw, initialSolution.pitch);
        if (isCancelled() || !bot.entity) return false;

        let released = false;
        let abortToMelee = false;
        const drawDurationMs = rangedWeapon.name === "crossbow" ? 1_260 : 1_020;
        bot.activateItem();
        try {
          const drawDeadline = Date.now() + drawDurationMs;
          while (!isCancelled() && Date.now() < drawDeadline && bot.entity) {
            // Abort bow cleanly & fall through to melee/defuse if a creeper closes in or an arrow arrives.
            if (getNearbySwellingCreeper(bot, store, 4.4)) {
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
              }) ?? initialSolution;

            if (isAllyBlockingArc(bot, finalSol.arcSamples)) {
              abortToMelee = true; // Hold fire rather than hitting a teammate; fall through to flank melee!
            } else {
              await aimAnglesImmediate(bot, finalSol.yaw, finalSol.pitch);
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

  // 5. If perched >3 blocks above target (e.g. on a 1x1 scaffold pillar), descend safely first
  //    so combat pathfinding never freezes on top of a tower.
  if (bot.entity.position.y - targetEntity.position.y > 3.2 && initialDistance < 10) {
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
  let shieldRaised = false;
  let engagedAnyAction = false;
  let lastAttackAtMs = 0;
  let strafeDir: 1 | -1 = Math.random() < 0.5 ? 1 : -1;
  let lastStrafeFlipMs = Date.now();
  let creeperHitAndRunRetreatUntilMs = 0;

  const canUseShieldNow = () =>
    !profile.axeBreaksShield &&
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
    allowOpenClosedDoors: true,
    allowDig: false,
  });
  pathfinder?.setMovements?.(movements);
  // Set GoalFollow ONCE — never reset every 50ms or A* restarts continuously and freezes movement!
  let followGoalActive = false;
  const ensureFollowGoal = (entity: NonNullable<Bot["entities"][number]>) => {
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
      const liveEntity = bot.entities[entityId];
      if (!liveEntity || !liveEntity.isValid) {
        engagedAnyAction = true;
        break;
      }

      const distance = liveEntity.position.distanceTo(bot.entity.position);
      const hitboxDist = eyeToHitboxDistance(bot, liveEntity);
      if (distance < minDistReached) minDistReached = distance;
      const aimTarget = liveEntity.position.offset(
        0,
        (liveEntity.height ?? 1.8) * profile.aimHeightRatio,
        0,
      );

      // A. Creeper fuse safety: hit-and-run sprint-knockback OR emergency shield block!
      const swellingCreeper = getNearbySwellingCreeper(bot, store, 5.2);
      if (swellingCreeper) {
        if (
          swellingCreeper.distance <= 3.8 &&
          canUseShieldNow() &&
          (swellingCreeper.swellElapsedMs >= 700 || swellingCreeper.distance <= 2.6)
        ) {
          // Point-blank imminent explosion: 1-tick face creeper + raise shield (100% blast block!).
          clearFollowGoal();
          bot.setControlState("forward", false);
          bot.setControlState("sprint", false);
          bot.setControlState("left", false);
          bot.setControlState("right", false);
          await aimImmediate(bot, swellingCreeper.entity.position.offset(0, 1.0, 0));
          setShield(true);
          engagedAnyAction = true;
          callbacks?.markProgress?.();
          await delay(50);
          continue;
        }
        // Otherwise: sprint-peel past 7.4m to completely reset the 30-tick fuse!
        setShield(false);
        const retreat = planRetreatWaypoint(
          bot,
          bot.entity.position,
          [{ pos: swellingCreeper.entity.position, name: "creeper", is_swelling: true }],
          { movements, desiredDistance: CREEPER_DEFUSE_DISTANCE + 2 },
        );
        bot.setControlState("forward", false);
        bot.setControlState("left", false);
        bot.setControlState("right", false);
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

      // B. Dynamic 5-tick-aware shield blocking against drawing ranged mobs or inbound projectiles.
      const meta = store?.combat.getEntityCombatMeta(entityId);
      const mobDrawingShot = Boolean(
        profile.shieldAgainstAttacks &&
          (meta?.pillagerCharging ||
            meta?.ghastCharging ||
            (meta?.handActive &&
              meta.handActiveSinceMs &&
              nowMs - meta.handActiveSinceMs >= 420)),
      );
      const inboundProj = findIncomingProjectiles(bot, store, 18).find(
        (p) => p.target === "self" && p.eta_ms <= 520,
      );
      if ((mobDrawingShot || inboundProj) && canUseShieldNow() && distance > 3.2) {
        clearFollowGoal();
        bot.setControlState("forward", false);
        bot.setControlState("sprint", false);
        await aimImmediate(bot, inboundProj ? inboundProj.pos : aimTarget);
        setShield(true);
        engagedAnyAction = true;
        callbacks?.markProgress?.();
        await delay(50);
        continue;
      }

      // Drop shield immediately when no shot is imminent so bot sprints full speed!
      setShield(false);

      // C. Melee engagement window (true Java 1.21.4 eye-to-AABB reach <= 2.95m, cooldown ready).
      if (hitboxDist <= 2.95 && nowMs - lastAttackAtMs >= attackCooldownMs) {
        if (isAllyInMeleeCone(bot, aimTarget)) {
          // Strafe around companion instead of hitting them.
          if (isStrafeStepSafe(bot, strafeDir)) {
            bot.setControlState(strafeDir > 0 ? "right" : "left", true);
            await delay(140);
            bot.setControlState("left", false);
            bot.setControlState("right", false);
          } else {
            strafeDir = strafeDir > 0 ? -1 : 1;
            await delay(60);
          }
          continue;
        }

        const closeHostilesCount = findNearestHostiles(bot, 7, store).filter(
          (h) => !h.is_neutral || h.is_provoked,
        ).length;
        const canJumpCrit =
          !profile.hitAndRunFuse &&
          closeHostilesCount <= 1 &&
          (bot.health ?? 20) >= 12 &&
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
        const freshTarget = bot.entities[entityId];
        if (!freshTarget || !freshTarget.isValid) {
          engagedAnyAction = true;
          break;
        }
        const freshAim = freshTarget.position.offset(
          0,
          (freshTarget.height ?? 1.8) * profile.aimHeightRatio,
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
          // Hit-and-run creepers: immediately back off >7m after knocking them back!
          if (profile.hitAndRunFuse) {
            const retreat = planRetreatWaypoint(
              bot,
              bot.entity.position,
              [{ pos: freshTarget.position, name: "creeper", is_swelling: true }],
              { movements, desiredDistance: CREEPER_DEFUSE_DISTANCE + 1.5 },
            );
            if (retreat) {
              followGoalActive = false;
              bot.setControlState("forward", false);
              bot.setControlState("sprint", true);
              pathfinder?.setGoal?.(new goals.GoalNear(retreat.x, retreat.y, retreat.z, 1.5), true);
              creeperHitAndRunRetreatUntilMs = Date.now() + 850;
            }
          }
        }
      } else if (hitboxDist <= 4.0) {
        // D1. Close-quarters engagement (<=4.0m): keep face locked, strafe safely, and close the last meter directly!
        ensureFollowGoal(liveEntity);
        if (nowMs - lastStrafeFlipMs > 900) {
          lastStrafeFlipMs = nowMs;
          strafeDir = strafeDir > 0 ? -1 : 1;
        }
        if (isStrafeStepSafe(bot, strafeDir)) {
          bot.setControlState(strafeDir > 0 ? "right" : "left", true);
          bot.setControlState(strafeDir > 0 ? "left" : "right", false);
        } else {
          bot.setControlState("left", false);
          bot.setControlState("right", false);
        }
        await aimImmediate(bot, aimTarget);
        if (hitboxDist > 2.7) {
          bot.setControlState("forward", true);
          bot.setControlState("sprint", true);
        } else {
          bot.setControlState("forward", false);
        }
      } else {
        // D2. Long-range pursuit (>4.0m): yield yaw/steering to pathfinder A* so bot vaults hills/trees cleanly!
        bot.setControlState("left", false);
        bot.setControlState("right", false);
        bot.setControlState("forward", false);
        bot.setControlState("sprint", true);
        ensureFollowGoal(liveEntity);
        if (startDist - minDistReached >= 1.8) {
          engagedAnyAction = true;
          callbacks?.markProgress?.();
        }
      }

      await delay(50);
    }
  } finally {
    // Unconditional cleanup — NEVER leave shield raised or movement keys latched on cancellation!
    setShield(false);
    try {
      bot.setControlState("forward", false);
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
