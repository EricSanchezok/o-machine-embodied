import type { ConnectedWorldSnapshot } from "../observation/read/snapshot.js";
import { FOLLOW_DISTANCE } from "../shared/activity.js";

/** Keep past observations distinct from current exposure and authorization. */
export function summarizeRecentContact(
  view: Pick<ConnectedWorldSnapshot, "recentDefense" | "recentSpacing" | "nowMs">,
) {
  const { recentDefense: defense, recentSpacing: spacing } = view;
  const age = (at: number) => Math.floor((view.nowMs - at) / 1000) + "s ago";
  const facts: string[] = [];
  const hit = defense?.damage?.at(-1);
  if (defense && hit) {
    facts.push(`${defense.damage_events} damage event${defense.damage_events > 1 ? "s" : ""} recorded for you, latest ${age(hit.at_ms)}` +
      (hit.source ? " from " + hit.source : ", source unknown"));
  }
  if (defense?.last_shield_block_at_ms)
    facts.push("your last shield block " + age(defense.last_shield_block_at_ms));
  if (spacing && spacing.peak_m > FOLLOW_DISTANCE)
    facts.push(`widest observed gap to ${spacing.player} ${spacing.peak_m}m ${age(spacing.peak_at_ms)}`);
  const windowMs = defense?.window_ms ?? spacing?.window_ms;
  return facts.length && windowMs ? "In the last " + windowMs / 1000 + "s, " + facts.join(", ") + "." : "";
}
