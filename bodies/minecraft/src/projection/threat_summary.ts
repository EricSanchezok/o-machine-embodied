import { exposedToAvatar, type HostileInfo, type PlayerExposure } from "../observation/read/threats.js";

/** Rank measured exposure once per menu. A clear path says nothing about a mob's intent. */
export function compareExposures(
  hostiles: readonly HostileInfo[],
  exposures: ReadonlyMap<number, PlayerExposure | undefined>,
) {
  const contacts = hostiles.flatMap(hostile => {
    const exposure = exposures.get(hostile.id);
    return exposure ? [{ hostile, exposure }] : [];
  });
  contacts.sort((a, b) => a.exposure.distance - b.exposure.distance);
  const lines = contacts.filter(contact => contact.exposure.rangedLine).length;

  return (target: number) => {
    const other = contacts.find(contact => contact.hostile.id !== target);
    if (!other) return;
    const current = exposures.get(target);
    const { hostile, exposure: { player, distance } } = other;
    const otherLines = lines - (current?.rangedLine ? 1 : 0);
    // Compare the same precision the player sees. Tied readings carry no preference.
    const separation = distance.toFixed(1);
    const difference = current ? Number(current.distance.toFixed(1)) - Number(separation) : 0;
    let focus = "";
    if (difference < 0) focus = `Intercept the closest threat to ${player}. `;
    if (difference > 0) focus = `Press the target farther from ${player}. `;
    const relation = difference > 0 ? `closer to ${player} (${separation}m)` : `${separation}m from ${player}`;
    const facts = [`#${hostile.id} ${relation}`];
    const melee = hostile.melee;
    if (melee?.opening === "clear") facts.push("within your reach");
    if (melee?.opening === "out_of_reach" && melee.minimum_approach_m > 0)
      facts.push(`approach at least ${melee.minimum_approach_m.toFixed(1)}m to strike it`);
    if (otherLines) facts.push(`${otherLines} other open line${otherLines > 1 ? "s" : ""} to ${player}`);
    return { focus, tradeoff: ". Elsewhere, " + facts.join(", ") };
  };
}

/** Identify one observed mob before giving ranges from different viewpoints. */
function describeThreat(hostile: HostileInfo, partner?: string) {
  const exposures = hostile.playerExposures ?? [];
  const primary = partner && exposures.find(entry => entry.player === partner);
  const players = primary ? [primary, ...exposures.filter(entry => entry !== primary)] : exposures;
  const range = hostile.distance.toFixed(exposedToAvatar(hostile) ? 1 : 0);
  const facts = [range + "m from you"];
  for (const entry of players.slice(0, 2)) {
    const distance = entry.distance.toFixed(1) + "m";
    facts.push(entry.rangedLine ? `open line to ${entry.player} (${distance})` : `${distance} from ${entry.player}`);
  }
  if (players.length > 2) facts.push(`+${players.length - 2} other players exposed`);
  facts.push(hostile.access);
  const dy = hostile.height_diff;
  if (dy >= 2) facts.push(`+${dy}m upstairs`);
  if (dy <= -2) facts.push(`${dy}m below`);
  if (hostile.is_swelling) facts.push("swelling");
  if (hostile.targeting_player) facts.push("hit " + hostile.targeting_player);
  if (hostile.is_charging_ranged) facts.push("drawing");
  return `${hostile.display_name ?? hostile.name} #${hostile.id} (${facts.join(", ")})`;
}

/** Keep observed danger to the named partner visible in a bounded summary. */
export function describeThreats(group: readonly HostileInfo[], limit: number, partner?: string) {
  const selected = group.slice(0, limit);
  if (partner && group.length > limit) {
    const index = group.findIndex(threat =>
      threat.targeting_player === partner || threat.playerExposures?.some(entry => entry.player === partner),
    );
    if (index >= limit) selected[limit - 1] = group[index]!;
  }
  return selected.map(threat => describeThreat(threat, partner));
}

export function summarizeHostiles(hostiles: readonly HostileInfo[], partner?: string) {
  const exposed: HostileInfo[] = [];
  const behind: HostileInfo[] = [];
  const unknown: HostileInfo[] = [];
  for (const hostile of hostiles) {
    if (exposedToAvatar(hostile)) exposed.push(hostile);
    else if (hostile.access === "blocked_by_barrier") behind.push(hostile);
    else {
      // Distant mobs on other floors stay in the full state. Keep a visible risk to a player.
      if (Math.abs(hostile.height_diff) < 6 || hostile.distance <= 12 || hostile.playerExposures?.length)
        unknown.push(hostile);
    }
  }
  const describe = (group: HostileInfo[]) =>
    describeThreats(group, 3, partner).join(" / ");
  const parts = [];
  if (exposed.length) parts.push("HOSTILES(exposed): " + describe(exposed));
  if (behind.length) {
    const relevant = behind.filter(hostile => hostile.playerExposures?.length);
    if (!exposed.length) parts.push("behind_barrier: " + describe(behind) + " (no exposed hostiles on your side)");
    else if (relevant.length) parts.push("behind_barrier: " + describe(relevant));
    else parts.push(`${behind.length} behind_barrier`);
  }
  if (unknown.length) parts.push("access unknown: " + describe(unknown));
  return parts.join(" · ") || "no hostiles";
}
