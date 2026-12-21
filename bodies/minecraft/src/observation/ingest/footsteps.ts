import type { Bot } from "mineflayer";
import type { ObservationStore } from "../record/store.js";
import { firstObstruction } from "../read/sight.js";
import { canReachFootstep } from "../read/clearance.js";

/** Physics-tick sample. Untracked movement, airborne poses and occlusion cannot prove a path. */
export function observeFootstep(bot: Bot, store: ObservationStore, partner?: string, now = Date.now()) {
  const trail = store.mobility.companion;
  if (!partner) return trail.reset();
  const entity = bot.players?.[partner]?.entity;
  if (!entity?.position || entity.isValid === false || !bot.entity?.position) return trail.reset();
  const owner = store.entityRef(entity.id, entity.uuid);
  if (!owner) return trail.reset();
  const pos = entity.position;
  trail.track(partner, owner, pos, bot.entity.position, now);
  trail.advance(bot.entity.position);
  if (
    entity.onGround === false ||
    pos.distanceTo(bot.entity.position) > 48 ||
    !canReachFootstep(bot, pos, pos) ||
    firstObstruction(bot, bot.entity.position.offset(0, 1.62, 0), pos.offset(0, 1.2, 0), false)
      .collision_blocked !== false
  )
    return trail.gap();
  const feet = pos.floored();
  const cells = [];
  for (const y of [-1, 0, 1, 2]) {
    const cell = feet.offset(0, y, 0);
    const ref = store.blockRef(cell);
    if (!ref || !bot.blockAt(cell)) return trail.gap();
    cells.push({ pos: cell, ref });
  }
  trail.append(pos, now, cells);
}
