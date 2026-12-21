import type { Vec3 } from "vec3";
import { threatensSelf } from "../observation/read/companion.js";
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
  // A personal threat can still compete for a strike once it has left the
  // companion's exposure range. Never use it to infer a hit on the companion.
  const personal = hostiles
    .filter(h => !exposures.has(h.id) && threatensSelf(h))
    .sort((a, b) => a.distance - b.distance);

  return (target: number) => {
    const current = exposures.get(target);
    const other = contacts.find(contact => contact.hostile.id !== target);
    if (!other) {
      const rival = personal[0];
      if (!current || !rival) return;
      return {
        focus: `Intercept #${target} near ${current.player}. `,
        intercept: true,
        other: rival,
        tradeoff: `. #${rival.id} is ${rival.distance.toFixed(1)}m from you`,
      };
    }
    const { hostile, exposure: { player, distance } } = other;
    const otherLines = lines - (current?.rangedLine ? 1 : 0);
    // Compare the same precision the player sees. Tied readings carry no preference.
    const separation = distance.toFixed(1);
    const difference = current ? Number(current.distance.toFixed(1)) - Number(separation) : 0;
    let focus = personal.some(h => h.id === target) ? `Engage #${target} near you. ` : `Target #${target}. `;
    if (difference < 0) focus = `Intercept #${target}, closest to ${player}. `;
    if (difference > 0) focus = `Press #${target} farther from ${player}. `;
    const relation = difference > 0 ? `closer to ${player} (${separation}m)` : `${separation}m from ${player}`;
    const facts = [`#${hostile.id} ${relation}`];
    const melee = hostile.melee;
    if (melee?.opening === "clear") facts.push("within your reach");
    if (melee?.opening === "out_of_reach" && melee.minimum_approach_m > 0)
      facts.push(`approach at least ${melee.minimum_approach_m.toFixed(1)}m to strike it`);
    if (otherLines) facts.push(`${otherLines} other open line${otherLines > 1 ? "s" : ""} to ${player}`);
    return {
      focus,
      intercept: difference < 0,
      other: hostile,
      tradeoff: ". Elsewhere, " + facts.join(", "),
    };
  };
}

/** Compare the shortest straight approach with the other opening. The
 * target, partner and other contact may all move before a strike. */
export function describeDirectClose(
  from: Vec3,
  target: HostileInfo,
  other: HostileInfo,
  partner: { username: string; pos: Vec3 },
) {
  const melee = target.melee;
  if (melee?.opening !== "out_of_reach" || melee.minimum_approach_m <= 0) return "";
  const direction = target.pos.minus(from);
  if (direction.norm() <= 0) return "";
  const projection = from.plus(direction.unit().scaled(melee.minimum_approach_m));
  const gap = (point: Vec3) => projection.distanceTo(point).toFixed(1) + "m";
  return `Closing straight in could leave you ~${gap(partner.pos)} from ${partner.username}, ~${gap(other.pos)} from #${other.id} if they stay. `;
}

/** A relative height alone says nothing about the terrain between us. */
export function describeElevation(dy: number): string {
  if (dy >= 2) return `${dy}m above`;
  if (dy <= -2) return `${-dy}m below`;
  return "";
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
  const separation = hostile.separationSinceHit;
  if (separation && separation.player === partner) {
    const change = Number(separation.change.toFixed(1));
    if (change) {
      const direction = change > 0 ? "farther from" : "closer to";
      facts.push(`moved ${Math.abs(change).toFixed(1)}m ${direction} ${partner}'s current position since your hit`);
    }
  }
  if (hostile.access === "unknown") {
    facts.push(hostile.has_los === false ? "sight blocked, path unknown" : "sight and path unknown");
  } else {
    facts.push(hostile.access);
  }
  const elevation = describeElevation(hostile.height_diff);
  if (elevation) facts.push(elevation);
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
  let distant = false;
  for (const hostile of hostiles) {
    if (exposedToAvatar(hostile)) exposed.push(hostile);
    else if (hostile.access === "blocked_by_barrier") behind.push(hostile);
    else if (
      Math.abs(hostile.height_diff) < 6 ||
      hostile.distance <= 12 ||
      hostile.targeting_player ||
      hostile.playerExposures?.length
    ) {
      unknown.push(hostile);
    } else {
      // A distant contact belongs in the detailed state. Its movement
      // need not change this summary, but its presence rules out an all-clear.
      distant = true;
    }
  }
  const describe = (group: HostileInfo[]) =>
    describeThreats(group, 3, partner).join(" / ");
  const parts = [];
  if (exposed.length) parts.push("HOSTILES(exposed): " + describe(exposed));
  if (behind.length) {
    const relevant = behind.filter(hostile => hostile.playerExposures?.length);
    if (!exposed.length) {
      const coverage = unknown.length || distant ? "" : " (no exposed hostiles on your side)";
      parts.push("behind_barrier: " + describe(behind) + coverage);
    } else if (relevant.length) parts.push("behind_barrier: " + describe(relevant));
    else parts.push(`${behind.length} behind_barrier`);
  }
  if (unknown.length) parts.push("access unknown: " + describe(unknown));
  if (distant) parts.push("distant contacts at other heights, access unknown");
  return parts.join(" · ") || "no hostiles";
}
