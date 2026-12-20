import { withinExposure, type HostileInfo, type PlayerExposure } from "./threats.js";
import type { ConnectedWorldSnapshot } from "./snapshot.js";

/** Compare actual harm separately from potential exposure on the same side of a barrier. */
export function companionExposure(
  view: Pick<ConnectedWorldSnapshot, "companionUnderAttack" | "hostiles">,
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

export function threatensSelf(h: HostileInfo) {
  const exposed = h.access === "direct_los" || h.access === "open_path";
  return (
    exposed &&
    (withinExposure(h.distance, h.is_ranged && h.has_los === true) ||
      h.is_swelling ||
      h.is_charging_ranged)
  );
}
