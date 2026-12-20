import { withinExposure, type HostileInfo } from "./threats.js";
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
  const threats = view.hostiles.filter(
    (h) =>
      !h.is_neutral &&
      (h.exposed_players?.includes(partner) ||
        (freshInjury && h.id === hurt.attackerId && h.targeting_player === partner)),
  );
  if (!freshInjury && !threats.length) return;
  return { hurt: freshInjury ? hurt : undefined, threats };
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
