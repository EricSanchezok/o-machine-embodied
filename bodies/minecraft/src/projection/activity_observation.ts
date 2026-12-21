import type { ConnectedWorldSnapshot } from "../observation/read/snapshot.js";
import { formatBlockKey } from "../shared/coords.js";
import { formatHealthValue } from "../shared/mineflayer_ext.js";
import { projectThreats } from "./perception_frame.js";
import { describeElevation } from "./threat_summary.js";

/** Attach a bounded sample from the observation that established the milestone.
 * The latest view may cover a different position or a later activity. */
export function describeActivityObservation(view: ConnectedWorldSnapshot): string[] {
  const position = view.position.toArray().map(n => Number(n.toFixed(3))).join(",");
  const contacts = projectThreats(view.hostiles, 3).map(threat => {
    const sight = threat.has_los == null ? "unknown" : threat.has_los ? "clear" : "blocked";
    const route = threat.access === "direct_los" ? "" : "access " + threat.access.replaceAll("_", " ");
    return [`${threat.name} ${threat.distance_m}m`, describeElevation(threat.dy), "sight " + sight, route]
      .filter(Boolean).join(", ");
  });
  if (view.hostiles.length > contacts.length) contacts.push(`+${view.hostiles.length - contacts.length} more`);
  const summary = [
    `At that observation in ${view.dimension} near (${position}),`,
    `feet cell (${formatBlockKey(view.feetCell)}), block below ${view.blocksBelowFeet[0] ?? "unknown"}.`,
    `HP ${formatHealthValue(view.health)}/${formatHealthValue(view.maxHealth)}, food ${view.food ?? "?"}/20,`,
    `${view.timePhase} (t=${view.timeOfDay ?? "?"}), ${view.weather}, light ${view.lightLevel ?? "unknown"}.`,
    `Players listed ${view.onlinePlayers.length}, nearby ${view.players.length}.`,
    `Sampled hazards ${view.hazards.join(", ") || "none"}, incoming projectiles ${view.incomingProjectiles.length},`,
    `hostile contacts ${view.hostiles.length}.`,
  ].join(" ");
  return contacts.length ? [summary, contacts.join(" / ") + "."] : [summary];
}
