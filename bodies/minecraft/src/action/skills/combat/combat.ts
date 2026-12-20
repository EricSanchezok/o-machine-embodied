/**
 * Tier-1 Substrate A Skill (`action/skills/combat/combat.ts`) — Close-quarters melee combat
 * engine (`meleeHostileBurst`) and shared 20Hz combat footwork / hazard helpers.
 *
 * Design invariants:
 * - `meleeHostileBurst` is STRICTLY close-quarters melee: 1.5x jump-crits, W-tap sprint-reset
 *   knockback, shield-blockable-only timing (`SHIELD_BLOCKABLE_PROJECTILE_NAMES` — never raising
 *   shields against unblockable witch splash potions), potion-cloud lateral dodging, axe avoidance,
 *   and re-selection after flank exposure.
 * - Pure ranged shooting lives cleanly in sibling `action/skills/combat/ranged.ts`.
 *
 * Non-responsibility: Does NOT import `action/arbiter.ts`, hold policy locks, or choose when
 * to shoot vs melee vs retreat (`policy/*`).
 */

import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { Vec3 } from "vec3";

import {
  CREEPER_DEFUSE_DISTANCE,
  getMobCombatProfile,
  getWeaponAttackCooldownMs,
  predictProjectileImpact,
} from "../../../knowledge/combat.js";
import { stepObstacle } from "../../../observation/read/clearance.js";
import { isShieldBlockableProjectile } from "../../../knowledge/entities.js";
import {
  assessCurrentFooting,
  blocksMelee,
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
import { aimImmediate } from "../../kinematics.js";
import {
  equipBestMeleeWeapon,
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

export function getNearbySwellingCreeper(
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

/**
 * Collects predicted impact points of incoming unblockable projectiles (`potion`, `dragon_fireball`,
 * `wither_skull`) and live lingering `area_effect_cloud` entities so 20Hz footwork sidesteps them
 * cleanly instead of futilely raising a shield.
 */
export function findUnblockableHazardPoints(bot: Bot, store?: ObservationStore): Vec3[] {
  if (!bot.entity) return [];
  const points: Vec3[] = [];
  const selfPos = bot.entity.position;
  const incoming = findIncomingProjectiles(bot, store, 18);
  for (const proj of incoming) {
    if (proj.target !== "self" || isShieldBlockableProjectile(proj.name) || proj.eta_ms > 1_000) {
      continue;
    }
    const pred = predictProjectileImpact({
      projectileName: proj.name,
      pos: proj.pos,
      vel: proj.vel,
      targetPos: selfPos,
      targetHeight: bot.entity.height ?? 1.8,
      targetRadius: 1.5,
    });
    points.push(new Vec3(pred.impactPoint.x, pred.impactPoint.y, pred.impactPoint.z));
  }
  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity || !entity.isValid || entity.name !== "area_effect_cloud") continue;
    if (entity.position.distanceTo(selfPos) <= 7.5) {
      points.push(entity.position.clone());
    }
  }
  return points;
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

/** A flank is a change in the encounter, not a veto on fighting multiple opponents. */
function threatsInReach(bot: Bot, hostiles: ReturnType<typeof findNearestHostiles>, targetId: number) {
  return hostiles.flatMap((threat) => {
    const entity = bot.entities[threat.id];
    return threat.id !== targetId &&
      threat.access === "direct_los" &&
      !threat.is_swelling &&
      entity?.isValid &&
      eyeToHitboxDistance(bot, entity) <= 3.2
      ? [entity]
      : [];
  });
}

/**
 * Projects a target adjacent 3D cell onto Mineflayer's facing-relative WASD + jump controls so
 * the bot kites, steps up ledges, and avoids cliffs/pits/surrounds while keeping aim locked.
 */
export function applyRelativeFootworkControls(
  bot: Bot,
  stepCell: Vec3,
  stayInPlace: boolean,
  allowSprint = true,
): void {
  const onEdge =
    !!bot.entity?.onGround && countAdjacentDropEdges(bot, bot.entity.position.floored()) > 0;
  bot.setControlState(
    "sneak",
    onEdge && !stayInPlace && stepCell.y === Math.floor(bot.entity.position.y),
  );
  if (
    !bot.entity ||
    stayInPlace ||
    stepObstacle(bot, bot.entity.position, stepCell.offset(0.5, 0, 0.5))
  ) {
    bot.setControlState("forward", false);
    bot.setControlState("back", false);
    bot.setControlState("left", false);
    bot.setControlState("right", false);
    bot.setControlState("jump", false);
    bot.setControlState("sprint", false);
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
    bot.setControlState("sprint", false);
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
  bot.setControlState("sprint", !onEdge && allowSprint && fwdProj > 0.55 && (bot.food ?? 20) > 6);
}

/**
 * Close-quarters melee combat primitive (`melee`): executes a bounded 20Hz local combat burst
 * against `entityId` with 1.5x jump-crits, W-tap sprint-reset knockback, blockable-only shield
 * timing, lateral splash-potion dodging, fireball deflection, and anti-pit EQS footwork.
 */
export async function meleeHostileBurst(
  bot: Bot,
  options: {
    entityId: number;
    mobName: string;
    protectedPartner?: string;
    store?: ObservationStore;
    isCancelled: () => boolean;
    callbacks?: CombatEffectCallbacks;
  },
) {
  const { entityId, mobName, store, isCancelled, callbacks } = options;
  const pathfinder = getPathfinderEx(bot);
  const targetEntity = bot.entities[entityId];
  const ref = targetEntity && store?.entityRef(entityId, targetEntity.uuid);
  const selected = () =>
    !!targetEntity?.isValid &&
    !store?.combat.observedDeath(targetEntity) &&
    bot.entities[entityId] === targetEntity &&
    (!ref || store?.entityRef(entityId, targetEntity.uuid) === ref);
  let swings = 0;
  let firstSwingAt = Infinity;
  let raisedShield = false;
  let closedDistance = 0;
  let flank = false;
  let unsafeDrop = false;
  let interruptedForAid = false;
  const partner = options.protectedPartner?.toLowerCase();
  const partnerInjury = () => (partner ? store?.combat.companionAttacks.get(partner) : undefined);
  const previousInjury = partnerInjury();
  const started = Date.now();
  const result = () => ({
    swings,
    shield_raised: raisedShield,
    shield_blocked: raisedShield && (store?.combat.lastShieldBlockAt ?? 0) >= started,
    closed_m: Number(closedDistance.toFixed(1)),
    damage_observed: swings > 0 && !!store?.combat.observedContact(ref, firstSwingAt),
    target_present: selected(),
    flank_exposed: flank,
    unsafe_drop: unsafeDrop,
    interrupted_for_aid: interruptedForAid,
  });
  if (!targetEntity || !selected() || !bot.entity || isCancelled()) return result();
  const nearbyThreats = () =>
    findNearestHostiles(bot, 8, store).filter((threat) => !threat.is_neutral || threat.is_provoked);
  const initialFlanks = new Set(threatsInReach(bot, nearbyThreats(), entityId));
  await syncCombatEquipment(bot, isCancelled);
  if (isCancelled() || !bot.entity || !selected()) return result();

  const entityHoldsAxe =
    mobName === "vindicator" ||
    mobName === "piglin_brute" ||
    Boolean(
      (targetEntity as { heldItem?: { name?: string }; equipment?: Array<{ name?: string } | null> })
        .heldItem?.name?.endsWith("_axe"),
    );
  const profile = getMobCombatProfile(mobName, entityHoldsAxe);

  // 3. Equip optimal melee weapon for this specific mob (Sharpness / Smite / BoA aware).
  const bestMelee = await equipBestMeleeWeapon(bot, isCancelled, mobName);
  if (isCancelled() || !bot.entity || !selected()) return result();

  // 4. If genuinely stranded on a narrow high perch (<=2 exits, e.g. a 1x1 scaffold pillar)
  //    >3 blocks above the target, descend safely first; NEVER jump off open high ground into ravines!
  const initialDistance = targetEntity.position.distanceTo(bot.entity.position);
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
    if (isCancelled() || !bot.entity || !selected()) return result();
  }

  const attackCooldownMs = getWeaponAttackCooldownMs(bot.heldItem?.name ?? bestMelee);
  let shieldRaised = false;
  let lastAttackAtMs = store?.combat.lastSwingAt ?? 0;
  let lastFootworkEvalMs = 0;
  let cachedStep: ReturnType<typeof evaluateLocalCombatStep> | null = null;
  let creeperHitAndRunRetreatUntilMs = 0;
  let pursuitStartPos = bot.entity.position.clone();
  let pursuitCheckAtMs = Date.now();
  let attemptedPitEscapeInBurst = false;

  const canUseShieldNow = () =>
    !profile.axeBreaksShield &&
    bot.inventory.slots[45]?.name === "shield" &&
    (store?.combat.getItemCooldownRemainingMs("shield") ?? 0) === 0;

  const setShield = (raise: boolean) => {
    if (isCancelled() || (raise && !canUseShieldNow())) return;
    if (shieldRaised === raise) return;
    try {
      if (raise) bot.activateItem(true);
      else bot.deactivateItem();
      shieldRaised = raise;
      raisedShield ||= raise;
    } catch {
      shieldRaised = false;
    }
  };

  // A bystander affects the safe approach regardless of who is being escorted.
  const bystanders = () =>
    Object.values(bot.players ?? {}).flatMap(({ username, entity }) =>
      username !== bot.username &&
      entity &&
      entity.isValid !== false &&
      entity.position.distanceTo(targetEntity.position) <= 6
        ? [entity.position]
        : [],
    );

  const obstructed = () =>
    bystanders().some((ally) => blocksMelee(bot.entity.position, targetEntity.position, ally));

  const movements = buildDoorAwareMovements(bot, "urgent", {
    allowOpenClosedDoors: false, // Never unilaterally unlock/open closed shelter doors during autonomous combat pursuit.
    maxDropDown: 2, // Never jump blindly down into 3-block pits during combat pursuit!
  });
  // A moving combat target cannot certify the landing of a running jump.
  movements.allowParkour = false;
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
  const startDist = targetEntity.position.distanceTo(bot.entity.position);
  let lastProgressDistance = startDist;
  const burstDeadlineMs = Date.now() + 2_600;
  try {
    while (!isCancelled() && Date.now() < burstDeadlineMs && bot.entity) {
      const nowMs = Date.now();
      if (!selected()) break;
      const liveEntity = targetEntity;
      const distance = liveEntity.position.distanceTo(bot.entity.position);
      const hitboxDist = eyeToHitboxDistance(bot, liveEntity);
      const nearDropEdge = countAdjacentDropEdges(bot, bot.entity.position.floored()) > 0;
      if (nearDropEdge && bot.entity.position.y - liveEntity.position.y > movements.maxDropDown) {
        unsafeDrop = true;
        break;
      }
      // Another attacker can change the value of pursuit even if our own
      // flanks are clear. End only this burst and return the choice to S1.
      const injury = partnerInjury();
      if (
        injury &&
        injury !== previousInjury &&
        injury.attackerEntityId !== null &&
        injury.attackerEntityId !== entityId &&
        injury.atMs >= started
      ) {
        interruptedForAid = true;
        break;
      }
      const nearbyHostiles = nearbyThreats();
      if (
        (hitboxDist > 3.1 || profile.isAerial) &&
        threatsInReach(bot, nearbyHostiles, entityId).some((entity) => !initialFlanks.has(entity))
      ) {
        flank = true;
        break;
      }
      closedDistance = Math.max(closedDistance, startDist - distance);
      const aimTarget = liveEntity.position.offset(
        0,
        (liveEntity.height ?? 1.8) * profile.aimHeightRatio,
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
          clearFollowGoal();
          clearManualFootwork();
          bot.setControlState("sprint", false);
          await aimImmediate(bot, swellingCreeper.entity.position.offset(0, 1.0, 0));
          if (isCancelled()) break;
          setShield(true);

          callbacks?.markProgress?.();
          await delay(50);
          continue;
        }
        setShield(false);
        const retreat = evaluateTacticalPositions(
          bot,
          bot.entity.position,
          [{ pos: swellingCreeper.entity.position, name: "creeper", is_swelling: true }],
          { goalMode: "reposition", desiredDistance: CREEPER_DEFUSE_DISTANCE + 2, maxDropDown: 2, maxResults: 1 },
        )[0]?.pos;
        applyRelativeFootworkControls(bot, bot.entity.position.floored(), true);
        bot.setControlState("sprint", true);
        if (retreat) {
          followGoalActive = false;
          pathfinder?.setGoal?.(new goals.GoalNear(retreat.x, retreat.y, retreat.z, 1.5), true);
        }
        creeperHitAndRunRetreatUntilMs = nowMs + 950;

        callbacks?.markProgress?.();
        await delay(50);
        continue;
      }

      if (nowMs < creeperHitAndRunRetreatUntilMs && distance < CREEPER_DEFUSE_DISTANCE) {
        await delay(50);
        continue;
      }

      const closeHostilesCount = nearbyHostiles.filter((h) => h.distance <= 6.5).length;
      const nearbyAxeBreaker = nearbyHostiles.some((h) => h.distance <= 6.5 && h.has_axe);
      const elapsedSinceAttack = nowMs - lastAttackAtMs;
      const remainingCooldownMs = Math.max(0, attackCooldownMs - elapsedSinceAttack);

      // B. Unified Shield-Weave: strictly block shield-blockable projectiles (NEVER witch potions!),
      //    imminent ranged draws, diving phantoms, and close non-axe melee swings.
      const meta = store?.combat.getEntityCombatMeta(entityId);
      const mobDrawingShot = Boolean(
        profile.shieldAgainstAttacks &&
          distance > 2.8 &&
          distance <= 5.5 &&
          (meta?.pillagerCharging ||
            meta?.ghastCharging ||
            (meta?.handActive &&
              meta.handActiveSinceMs &&
              nowMs - meta.handActiveSinceMs >= 950)),
      );
      const inboundBlockableProj = findIncomingProjectiles(bot, store, 18).find(
        (p) => p.target === "self" && p.eta_ms <= 520 && isShieldBlockableProjectile(p.name),
      );
      const divingPhantom = isPhantomDivingClose(bot, liveEntity);
      const meleeCooldownWeave =
        profile.meleeShieldRecommended &&
        !profile.axeBreaksShield &&
        !nearbyAxeBreaker &&
        hitboxDist <= 2.95 &&
        remainingCooldownMs >= 210 &&
        ((bot.health ?? 20) <= 15 || closeHostilesCount >= 2 || elapsedSinceAttack < 340);

      if (
        canUseShieldNow() &&
        !nearbyAxeBreaker &&
        (mobDrawingShot || inboundBlockableProj || divingPhantom || meleeCooldownWeave)
      ) {
        clearFollowGoal();
        clearManualFootwork();
        bot.setControlState("sprint", false);
        await aimImmediate(bot, inboundBlockableProj ? inboundBlockableProj.pos : aimTarget);
        setShield(true);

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
        clearFollowGoal();
        clearManualFootwork();
        if (obstructed()) {
          await aimImmediate(bot, aimTarget);
          if (isCancelled() || !bot.entity || !selected()) break;
          const step = evaluateLocalCombatStep(bot, bot.entity.position, {
            primaryTargetPos: liveEntity.position,
            allThreats: hostilesToTacticalThreats(nearbyHostiles),
            allyPositions: bystanders(),
            avoidImpactPoints: findUnblockableHazardPoints(bot, store),
            mode: "kite",
          });
          manualFootworkActive = true;
          applyRelativeFootworkControls(bot, step.cell, step.stayInPlace);
          await delay(120);
          continue;
        }

        const canJumpCrit =
          swings > 0 &&
          !nearDropEdge &&
          !profile.hitAndRunFuse &&
          closeHostilesCount <= 1 &&
          (bot.health ?? 20) >= 13 &&
          bot.entity.onGround &&
          !(bot.entity as { isInWater?: boolean }).isInWater &&
          !bystanders().length;

        if (canJumpCrit) {
          bot.setControlState("sprint", false);
          bot.setControlState("jump", true);
          const apexDeadline = Date.now() + 340;
          while (!isCancelled() && Date.now() < apexDeadline && bot.entity) {
            if (!bot.entity.onGround && (bot.entity.velocity?.y ?? 0) < -0.04) break;
            await delay(25);
          }
          if (isCancelled() || !bot.entity) break;
          bot.setControlState("jump", false);
        } else {
          bot.setControlState("sprint", !nearDropEdge);
        }

        if (isCancelled() || !bot.entity) break;
        const freshTarget = bot.entities[entityId];
        if (!freshTarget || !selected()) {
          break;
        }
        const freshAim = freshTarget.position.offset(
          0,
          (freshTarget.height ?? 1.8) * profile.aimHeightRatio,
          0,
        );
        if (eyeToHitboxDistance(bot, freshTarget) <= 3.15) {
          await aimImmediate(bot, freshAim);
          if (isCancelled() || !bot.entity || !selected()) break;
          const contact = freshTarget.position.offset(
            0,
            (freshTarget.height ?? 1.8) * profile.aimHeightRatio,
            0,
          );
          if (
            eyeToHitboxDistance(bot, freshTarget) > 2.95 ||
            obstructed() ||
            !hasLineOfSightBetween(bot, bot.entity.position.offset(0, 1.4, 0), contact)
          )
            break;
          if (swings === 0) firstSwingAt = Date.now();
          bot.attack(freshTarget);
          swings++;
          lastAttackAtMs = Date.now();
          if (store) store.combat.lastSwingAt = lastAttackAtMs;

          callbacks?.markProgress?.();
          callbacks?.onCombatSwing?.({ x: freshAim.x, y: freshAim.y, z: freshAim.z });

          if (!canJumpCrit) {
            bot.setControlState("sprint", false);
          }
          if (profile.hitAndRunFuse) {
            const retreat = evaluateTacticalPositions(
              bot,
              bot.entity.position,
              [{ pos: freshTarget.position, name: "creeper", is_swelling: true }],
              { goalMode: "reposition", desiredDistance: CREEPER_DEFUSE_DISTANCE + 1.5, maxDropDown: 2, maxResults: 1 },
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
      } else if (hitboxDist <= 5.2 && hasDirectMeleeLos && !profile.isAerial) {
        // D1. Close-quarters 20Hz EQS Footwork: anti-pit kiting, high-ground control, anti-surround,
        //     and lateral splash-potion dodging!
        clearFollowGoal();
        await aimImmediate(bot, aimTarget);
        if (isCancelled() || !bot.entity || !selected()) break;
        if (!cachedStep || nowMs - lastFootworkEvalMs >= 150) {
          lastFootworkEvalMs = nowMs;
          // Press decisively ONLY against single shield-blockable archers (skeleton/pillager),
          // NEVER against splash-potion witches (`shieldAgainstAttacks === false`)!
          const isCloseBlockableArcher =
            profile.preferRanged &&
            profile.shieldAgainstAttacks &&
            !profile.hitAndRunFuse &&
            !profile.axeBreaksShield;
          const footMode =
            !isCloseBlockableArcher &&
            (closeHostilesCount >= 2 || (bot.health ?? 20) <= 15 || profile.dangerWeight >= 1.7)
              ? "kite"
              : "press";
          cachedStep = evaluateLocalCombatStep(bot, bot.entity.position, {
            primaryTargetPos: liveEntity.position,
            allThreats: hostilesToTacticalThreats(nearbyHostiles),
            allyPositions: bystanders(),
            avoidImpactPoints: findUnblockableHazardPoints(bot, store),
            mode: footMode,
            preferHighGround: true,
          });
        }
        manualFootworkActive = true;
        applyRelativeFootworkControls(bot, cachedStep.cell, cachedStep.stayInPlace);
      } else {
        // D2. Pursuit (>5.2m) or obstructed doorway approach.
        ensureFollowGoal(liveEntity);
        bot.setControlState("sprint", !nearDropEdge && (bot.food ?? 20) > 6);
        if (lastProgressDistance - distance >= 0.6) {
          lastProgressDistance = distance;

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
                goalMode: profile.isAerial ? "ranged_los" : "high_ground",
                primaryTargetPos: aimTarget,
                avoidImpactPoints: findUnblockableHazardPoints(bot, store),
                timeoutMs: 1_200,
                isCancelled,
                markProgress: callbacks?.markProgress,
              });
              if (esc.ok) callbacks?.markProgress?.();
            }
          }
        }
      }

      await delay(50);
    }
  } finally {
    // Once ownership changes the arbiter has already released this execution's inputs.
    if (!isCancelled() && bot.entity) {
      setShield(false);
      clearFollowGoal();
      bot.clearControlStates?.();
      pathfinder?.setGoal?.(null);
    }
  }
  return result();
}
