import type { Bot } from "mineflayer";
import type { ObservationStore } from "../record/store.js";
import type { Vec3 } from "vec3";
import { currentAttacker, findNearestHostiles, withinExposure, type HostileInfo, type PlayerExposure } from "./threats.js";

export interface CompanionDamage {
  companionUnderAttack: {
    observedHits?: number;
    aidSubmitted?: boolean;
    ageMs?: number;
    sourcePos?: Vec3 | null;
    player: string;
    attackerId: number | null;
    attackerName: string | null;
  } | null;
  recentPartnerDamage?: ReturnType<ObservationStore["combat"]["recentInjuries"]>;
}

function currentPlayer(bot: Bot, player?: string) {
  const entity = player && bot.players[player]?.entity;
  if (entity && entity.isValid !== false && bot.entities[entity.id] === entity) return entity;
}

export function readCompanionDamage(
  bot: Bot,
  store: ObservationStore,
  player: string | undefined,
  now: number,
): CompanionDamage {
  const recipient = currentPlayer(bot, player);
  const recent = player && store.combat.recentInjury(player, now);
  if (!recipient || !recent || (recent.victimRef && recent.victimRef !== store.entityRef(recipient.id, recipient.uuid)))
    return { companionUnderAttack: null };
  const recentPartnerDamage = store.combat.recentInjuries(recent.playerUsername, now);
  return {
    recentPartnerDamage,
    companionUnderAttack: {
      player: recent.playerUsername,
      observedHits: recentPartnerDamage.length,
      ...(recent.aidSubmitted && { aidSubmitted: true }),
      attackerId: currentAttacker(bot, store, recent),
      attackerName: recent.attackerName,
      ageMs: now - recent.atMs,
      sourcePos: recent.sourcePos,
    },
  };
}

export function readCompanionSpacing(bot: Bot, store: ObservationStore, now: number) {
  const trail = store.mobility.companion;
  const entity = currentPlayer(bot, trail.player);
  if (!entity || store.entityRef(entity.id, entity.uuid) !== trail.owner) return;
  return trail.recentSpacing(now);
}

/** Compare actual harm separately from potential exposure on the same side of a barrier. */
export function companionExposure(
  view: Pick<CompanionDamage, "companionUnderAttack"> & { hostiles: HostileInfo[] },
  partner?: string,
) {
  if (!partner) return;
  const hurt = view.companionUnderAttack?.player === partner ? view.companionUnderAttack : undefined;
  // A fresh injury merits a check even if the source is unknown. Historical
  // damage alone does not pin an assignment in rescue after contact is lost.
  const freshInjury = hurt && (hurt.ageMs ?? 0) < 2_000;
  // A newly observed attacker can be actionable before the victim's next
  // position update. Never infer the victim's coordinates from that event.
  const exposureByThreat = new Map<number, PlayerExposure | undefined>();
  let hasRangedLine = false;
  for (const hostile of view.hostiles) {
    if (hostile.is_neutral) continue;
    const exposure = hostile.playerExposures?.find((entry) => entry.player === partner);
    const confirmed =
      freshInjury && hostile.id === hurt.attackerId && hostile.targeting_player === partner;
    if (!exposure && !confirmed) continue;
    exposureByThreat.set(hostile.id, exposure);
    if (exposure?.rangedLine) hasRangedLine = true;
  }
  if (!freshInjury && !exposureByThreat.size) return;
  return { player: partner, hurt: freshInjury ? hurt : undefined, exposureByThreat, hasRangedLine };
}

/** Only new direct contact with this opponent can settle a contested pursuit. */
export function needsPursuitReview(
  bot: Bot,
  store: ObservationStore,
  partner: string,
  targetId: number,
  targetRef: string | null | undefined,
  observedHitSequence: number,
) {
  if (!store.combat.hasNewDirectHit(targetRef, observedHitSequence)) return false;
  return findNearestHostiles(bot, undefined, store).some(threat =>
    threat.id !== targetId && threat.playerExposures?.some(exposure => exposure.player === partner),
  );
}

export function threatensSelf(h: HostileInfo) {
  const exposed = h.access === "direct_los" || h.access === "open_path";
  return (
    exposed &&
    (withinExposure(h.distance, h.is_ranged && h.has_los === true) ||
      h.is_swelling ||
      h.is_charging_ranged)
  );
}
