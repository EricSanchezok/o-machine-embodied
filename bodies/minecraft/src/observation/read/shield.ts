import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { bowBraceWindow } from "../../knowledge/combat.js";
import { PROJECTILE_WEAPONS } from "../../knowledge/items.js";
import { FOLLOW_DISTANCE } from "../../shared/activity.js";
import { getMountedVehicle } from "../../shared/mineflayer_ext.js";
import type { ObservationStore } from "../record/store.js";
import { stepObstacle } from "./clearance.js";
import { canStepAcross, nearbyPlayerPositions } from "./combat_geometry.js";
import { readServerTickMs } from "./server.js";
import type { HostileInfo } from "./threats.js";
import { hasLineOfSightBetween } from "./tactical_terrain.js";

export function shieldReady(bot: Bot, store?: ObservationStore, nowMs = Date.now()) {
  return bot.inventory?.slots?.[45]?.name === "shield" &&
    (store?.combat.getItemCooldownRemainingMs("shield", nowMs) ?? 0) === 0;
}

export type BowBrace = ReturnType<typeof bowBraceWindow>;

/** Follow the observed draw while closing. Once raised, a shield must cover
 * the flight even when the hand flag clears at release. */
export function readBowBrace(
  bot: Bot,
  store: ObservationStore | undefined,
  source: HostileInfo | undefined,
  previous: BowBrace | undefined,
  nowMs: number,
): BowBrace | undefined {
  if (!store || !source?.has_los || bot.entities[source.id]?.heldItem?.name !== "bow") return;
  const tickMs = readServerTickMs(store);
  if (!tickMs) return;
  const remaining = source.bow_release_in_ms;
  if (previous && nowMs >= previous.raiseAtMs && nowMs < previous.lowerAtMs) {
    if (remaining === undefined && nowMs + tickMs < previous.releaseAtMs) return;
    return previous;
  }
  if (remaining === undefined) return;
  return bowBraceWindow(nowMs + remaining, source.distance, tickMs, bot.player?.ping ?? 0);
}

export interface ShieldLine {
  face: Vec3;
  position: Vec3;
  distance: number;
  aligned: boolean;
}

/** Project onto the line from a visible projectile weapon to the companion.
 * Alignment is geometry only. The actual projectile may miss or pierce. */
export function readShieldLine(
  bot: Bot,
  source: Bot["entity"],
  partner: Bot["entity"],
): ShieldLine | undefined {
  const here = bot.entity.position;
  if (
    !bot.entity.onGround || getMountedVehicle(bot) ||
    source.username || source.type === "player" || source === bot.entity ||
    partner === bot.entity || !partner.username ||
    ![source.heldItem, ...(source.equipment ?? [])].some(item => item && PROJECTILE_WEAPONS.has(item.name))
  ) return;

  const face = source.position.offset(0, (source.height ?? 1.8) * 0.65, 0);
  const recipient = partner.position.offset(0, 1.4, 0);
  const ray = face.minus(recipient);
  const length = Math.hypot(ray.x, ray.z);
  // Leave one block for the player to move and stay out of contact with the shooter.
  const far = Math.min(FOLLOW_DISTANCE - 1, length - 2.5);
  if (far < 1 || hasLineOfSightBetween(bot, face, recipient) !== true) return;
  const direction = ray.scaled(1 / length);
  const along = (here.x - recipient.x) * direction.x + (here.z - recipient.z) * direction.z;
  const intercept = recipient.plus(direction.scaled(Math.max(1, Math.min(far, along))));
  const height = intercept.y - here.y;
  const position = intercept.offset(0, -height, 0);
  const distance = here.distanceTo(position);
  if (height < 0.25 || height > 1.75 || distance > FOLLOW_DISTANCE) return;
  const aligned = distance <= 0.25;
  if (aligned) {
    if (stepObstacle(bot, here, here)) return;
  } else if (!canStepAcross(bot, position, nearbyPlayerPositions(bot, here, FOLLOW_DISTANCE + 1))) {
    return;
  }
  return { face, position, distance, aligned };
}
