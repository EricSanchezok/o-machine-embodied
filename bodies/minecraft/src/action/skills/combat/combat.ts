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
import type { EntityTarget } from "../../target.js";

import {
  CREEPER_DEFUSE_DISTANCE,
  getMobCombatProfile,
  getWeaponAttackCooldownMs,
} from "../../../knowledge/combat.js";
import {
  eyeToHitboxDistance,
  meleeApproach,
  meleeBystanders,
  meleeCenter,
  meleeEye,
  meleeLine,
} from "../../../observation/read/combat_geometry.js";
import { tryMeleeStrike } from "./strike.js";
import { ShieldHold } from "./shield.js";
import { type BowBrace, readBowBrace, shieldReady } from "../../../observation/read/shield.js";
import { evaluateLocalCombatStep } from "../../../observation/read/combat_footwork.js";
import {
  assessCurrentFooting,
  countAdjacentDropEdges,
  hasLineOfSightBetween,
  hostilesToTacticalThreats,
} from "../../../observation/read/tactical_terrain.js";
import {
  findExposedFuse,
  findImminentShieldImpact,
  findIncomingProjectiles,
  findUnblockableHazardPoints,
  findNearestHostiles,
} from "../../../observation/read/threats.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { delay } from "../../../shared/timing.js";
import { aimImmediate } from "../../kinematics.js";
import { prepareMeleeHand, syncCombatEquipment } from "../primitives/loadout.js";
import type { AtomicActionContext } from "../../space_types.js";
import { CombatMotion, COMBAT_MAX_DROP } from "./motion.js";
import { repositionTactically } from "./tactical_reposition.js";

export type CombatEffectCallbacks = Pick<
  AtomicActionContext, "onSteeringStarted" | "onSubmitted" | "markProgress" | "onCombatSwing" | "onArrowShot"
>;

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
      eyeToHitboxDistance(meleeEye(bot), entity) <= 3.2
      ? [entity]
      : [];
  });
}

/**
 * Close-quarters melee combat primitive (`melee`): executes a bounded 20Hz local combat burst
 * against the selected target with 1.5x jump-crits, W-tap sprint-reset knockback, blockable-only shield
 * timing, lateral splash-potion dodging, fireball deflection, and anti-pit EQS footwork.
 */
export async function meleeHostileBurst(
  bot: Bot,
  options: {
    target: EntityTarget;
    mobName: string;
    heldItem?: string;
    protectedPartner?: string;
    store?: ObservationStore;
    isCancelled: () => boolean;
    callbacks?: CombatEffectCallbacks;
  },
) {
  const { target, mobName, store, isCancelled, callbacks } = options;
  const { entity: targetEntity, ref, current: selected } = target;
  const entityId = targetEntity.id;
  const motion = new CombatMotion(bot, store);
  let swings = 0;
  let firstSwingAt = Infinity;
  const shield = new ShieldHold(bot, store?.combat);
  let priorHit: ReturnType<ObservationStore["combat"]["lastDirectHit"]>;
  let closedDistance = 0;
  let flank = false;
  let unsafeDrop = false;
  let screened = false;
  let interruptedForAid = false;
  let weapon: string | null = null;
  let weaponChanged = false;
  let weaponUnavailable: string | undefined;
  const partner = options.protectedPartner?.toLowerCase();
  const partnerInjury = () => (partner ? store?.combat.recentInjury(partner) : undefined);
  const previousInjury = partnerInjury();
  const started = Date.now();
  const confirmedHit = () => {
    if (!swings) return;
    const hit = store?.combat.lastDirectHit(ref, firstSwingAt);
    return hit !== priorHit ? hit : undefined;
  };
  let assessedHit: ReturnType<typeof confirmedHit>;
  const result = () => {
    return {
      swings,
      ...shield.evidence(),
      closed_m: Number(closedDistance.toFixed(1)),
      damage_observed: !!confirmedHit(),
      target_present: selected(),
      flank_exposed: flank,
      unsafe_drop: unsafeDrop,
      screened_by_player: screened,
      interrupted_for_aid: interruptedForAid,
      weapon,
      weapon_changed: weaponChanged,
      ...(weaponChanged ? { held_item: bot.heldItem?.name ?? null } : {}),
      ...(weaponUnavailable ? { weapon_unavailable: weaponUnavailable } : {}),
    };
  };
  const progress = () => {
    const contact = result();
    return contact.swings ? describeMelee(contact, target, mobName) : undefined;
  };
  if (!selected() || !bot.entity || isCancelled()) return result();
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

  const hand = await prepareMeleeHand(
    bot,
    isCancelled,
    mobName,
    options.heldItem,
    store?.getServerItemRegistries(),
  );
  if (isCancelled() || !bot.entity || !selected()) return result();
  if (!hand.ok) {
    weaponUnavailable = hand.reason;
    return result();
  }
  weapon = hand.name;
  callbacks?.onSteeringStarted?.();
  const readyToStrike = () => {
    if (isCancelled() || !bot.entity) return false;
    if (!hand.ready()) {
      weaponChanged = true;
      store?.combat.recordMeleeInterruption({
        target_ref: ref ?? null,
        weapon,
        held_item: bot.heldItem?.name ?? null,
        at_ms: Date.now(),
      });
      return false;
    }
    return selected();
  };

  const attackCooldownMs = getWeaponAttackCooldownMs(weapon);
  let lastAttackAtMs = store?.combat.lastSwingAt ?? 0;
  let lastFootworkEvalMs = 0;
  let cachedStep: ReturnType<typeof evaluateLocalCombatStep> | null = null;
  let pursuitStartPos = bot.entity.position.clone();
  let pursuitCheckAtMs = Date.now();
  let attemptedPitEscapeInBurst = false;

  const canUseShieldNow = () => !profile.axeBreaksShield && shieldReady(bot, store);
  const setShield = (raise: boolean) => {
    if (isCancelled() || (raise && !canUseShieldNow())) return;
    if (!raise) shield.release();
    else if (shield.press()) {
      callbacks?.markProgress?.();
    }
  };

  const melee = meleeApproach(bot, targetEntity, profile.aimHeightRatio);
  const { reach } = melee;

  const startDist = targetEntity.position.distanceTo(bot.entity.position);
  let lastProgressDistance = startDist;
  let brace: BowBrace | undefined;
  const burstDeadlineMs = Date.now() + 2_600;
  try {
    while (!isCancelled() && bot.entity) {
      const nowMs = Date.now();
      const finishing = nowMs >= burstDeadlineMs;
      if (finishing && (!brace || !shield.held || nowMs >= brace.lowerAtMs)) break;
      if (!readyToStrike()) break;
      const liveEntity = targetEntity;
      const distance = liveEntity.position.distanceTo(bot.entity.position);
      const hitboxDist = eyeToHitboxDistance(meleeEye(bot), liveEntity);
      const nearDropEdge = countAdjacentDropEdges(bot, bot.entity.position.floored()) > 0;
      if (nearDropEdge && bot.entity.position.y - liveEntity.position.y > COMBAT_MAX_DROP) {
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
      // One confirmed contact settles the current exchange when someone
      // else can reach the partner. Only a new decision can commit to more.
      const hit = partner ? confirmedHit() : undefined;
      if (hit && hit !== assessedHit) {
        assessedHit = hit;
        const competing = findNearestHostiles(bot, undefined, store).some(threat =>
          threat.id !== entityId &&
          threat.playerExposures?.some(exposure => exposure.player === options.protectedPartner),
        );
        if (competing) break;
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
      const aimTarget = meleeCenter(melee);

      // React to an exposed fuse even when another target owns the attack.
      const swellingCreeper = findExposedFuse(bot, store, nowMs, CREEPER_DEFUSE_DISTANCE);
      if (swellingCreeper) {
        if (
          swellingCreeper.distance <= swellingCreeper.blastRadius &&
          canUseShieldNow() &&
          (swellingCreeper.etaMs <= 800 || swellingCreeper.distance <= 2.8)
        ) {
          motion.stop();
          bot.setControlState("sprint", false);
          await aimImmediate(bot, swellingCreeper.entity.position.offset(0, 1.0, 0));
          if (isCancelled()) break;
          setShield(true);
          await delay(50);
          continue;
        }
        setShield(false);
        motion.withdraw(swellingCreeper.entity, nearbyHostiles, nowMs);
        await delay(50);
        continue;
      }

      if (motion.isWithdrawing(nowMs)) {
        await delay(50);
        continue;
      }

      const closeHostilesCount = nearbyHostiles.filter((h) => h.distance <= 6.5).length;
      const nearbyAxeBreaker = nearbyHostiles.some((h) => h.distance <= 6.5 && h.has_axe);
      const elapsedSinceAttack = nowMs - lastAttackAtMs;
      const remainingCooldownMs = Math.max(0, attackCooldownMs - elapsedSinceAttack);

      // Use a shield only against blockable threats with a useful timing window.
      const heldWeapon = liveEntity.heldItem?.name;
      const usesBow = heldWeapon === "bow" || heldWeapon === "crossbow";
      const source = nearbyHostiles.find(h => h.id === entityId);
      const canBrace = !nearbyAxeBreaker && canUseShieldNow();
      brace = canBrace ? readBowBrace(bot, store, source, brace, nowMs) : undefined;
      const bracing = brace && nowMs >= brace.raiseAtMs;
      if (finishing && !bracing) break;
      const charging = profile.shieldAgainstAttacks && distance > 2.8 && distance <= 5.5 && source?.has_los &&
        store?.combat.getEntityCombatMeta(entityId)?.ghastCharging;
      const incoming = findIncomingProjectiles(bot, store);
      const shieldImpact = findImminentShieldImpact(incoming);
      const divingPhantom = isPhantomDivingClose(bot, liveEntity);
      const meleeCooldownWeave =
        profile.meleeShieldRecommended &&
        !usesBow &&
        !profile.axeBreaksShield &&
        !nearbyAxeBreaker &&
        hitboxDist <= 2.95 &&
        remainingCooldownMs >= 210 &&
        ((bot.health ?? 20) <= 15 || closeHostilesCount >= 2 || elapsedSinceAttack < 340);

      if (
        canBrace &&
        (bracing || charging || shieldImpact || divingPhantom || meleeCooldownWeave)
      ) {
        motion.stop();
        bot.setControlState("sprint", false);
        await aimImmediate(bot, shieldImpact ? shieldImpact.pos : aimTarget);
        setShield(true);
        await delay(50);
        continue;
      }

      setShield(false);

      const players = meleeBystanders(bot, melee);
      const from = meleeEye(bot);
      const line = hitboxDist <= reach ? meleeLine(bot, from, melee, players) : null;
      screened = line?.blocked === "player";

      if (line?.aim && elapsedSinceAttack >= attackCooldownMs) {
        motion.stop();
        const canJumpCrit =
          swings > 0 &&
          !nearDropEdge &&
          !profile.hitAndRunFuse &&
          closeHostilesCount <= 1 &&
          (bot.health ?? 20) >= 13 &&
          bot.entity.onGround &&
          !(bot.entity as { isInWater?: boolean }).isInWater &&
          !players.length;

        const strike = await tryMeleeStrike(bot, melee, {
          allowJump: canJumpCrit,
          allowSprint: !nearDropEdge,
          preferContact: usesBow,
          braceAtMs: brace?.raiseAtMs,
          isCancelled,
          ready: readyToStrike,
          onSubmit() {
            if (!swings) {
              firstSwingAt = Date.now();
              priorHit = store?.combat.lastDirectHit(ref, firstSwingAt);
            }
            callbacks?.onSubmitted?.(undefined, progress);
          },
          onSwing(aim) {
            swings++;
            lastAttackAtMs = Date.now();
            if (store) store.combat.lastSwingAt = lastAttackAtMs;
            callbacks?.markProgress?.();
            callbacks?.onCombatSwing?.(aim);
          },
        });
        if (strike === "interrupted" || isCancelled()) break;
        if (strike === "screened") {
          screened = true;
          break;
        }
        if (strike === "submitted" && profile.hitAndRunFuse)
          motion.withdraw(liveEntity, nearbyHostiles, Date.now());
      } else if (
        hitboxDist <= 5.2 &&
        !profile.isAerial &&
        (line ? line.aim || screened : hasLineOfSightBetween(bot, from, aimTarget))
      ) {
        // Refresh the next stride independently of the weapon cooldown.
        await aimImmediate(bot, aimTarget);
        if (isCancelled() || !bot.entity || !selected()) break;
        if (!cachedStep || nowMs - lastFootworkEvalMs >= 150) {
          lastFootworkEvalMs = nowMs;
          // Close against a lone ranged threat only when its attack is blockable.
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
            allThreats: hostilesToTacticalThreats(nearbyHostiles),
            allyPositions: players,
            melee,
            avoidImpactPoints: findUnblockableHazardPoints(bot, incoming),
            mode: footMode,
            preferHighGround: true,
          });
        }
        motion.step(cachedStep);
      } else {
        // Use the route planner beyond local reach or around a barrier.
        motion.pursue(melee, selected);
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
              motion.stop();
              await repositionTactically(bot, {
                store,
                goalMode: profile.isAerial ? "ranged_los" : "high_ground",
                primaryTargetPos: aimTarget,
                avoidImpactPoints: findUnblockableHazardPoints(bot, incoming),
                timeoutMs: 1_200,
                isCancelled,
                markProgress: callbacks?.markProgress,
              });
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
      motion.stop();
      bot.clearControlStates?.();
    }
  }
  return result();
}

export function describeMelee(
  contact: Awaited<ReturnType<typeof meleeHostileBurst>>,
  target: EntityTarget,
  mobName: string,
) {
  const summary = [
    contact.damage_observed ? "Damage confirmed" : "No damage confirmed",
    contact.weapon_unavailable,
    `${contact.swings} swings at ${mobName}${contact.weapon ? " with " + contact.weapon : ""}`,
    contact.weapon_changed &&
      `hand changed or no longer usable (holding ${contact.held_item ?? "nothing"})`,
    `closed ${contact.closed_m}m`,
    contact.shield_blocked ? "shield block confirmed" : contact.shield_raised && "raised shield",
    !contact.target_present && "lost target",
    contact.flank_exposed && "new threat in reach",
    contact.interrupted_for_aid && "companion hurt by another threat",
    contact.unsafe_drop && "target below a drop",
    contact.screened_by_player && "a player blocks the swing",
  ]
    .filter(Boolean)
    .join(", ");
  return {
    summary,
    data: { entity_id: target.entity.id, target_ref: target.ref, target: mobName, ...contact },
  };
}
