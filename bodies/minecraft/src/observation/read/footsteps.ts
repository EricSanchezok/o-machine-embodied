import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import type { ObservationStore } from "../record/store.js";
import { canWalkDirectly, readFootContact } from "./clearance.js";

/** Only join a directly reachable point. Recheck just the touched support,
 * feet and head cells. Beyond the join the normal 3D planner owns inference. */
export function nextFootstep(
  bot: Bot,
  store: ObservationStore,
  owner: string,
  now = Date.now(),
): Vec3 | undefined {
  const trail = store.mobility.companion;
  if (trail.owner !== owner) return;
  const here = bot.entity.position;
  for (let index = trail.steps.length - 1; index >= 0; index--) {
    const point = trail.steps[index]!;
    if (now - point.atMs > 12_000) break;
    const distance = point.pos.distanceTo(here);
    if (distance > 1.95) continue;
    if (distance < 0.65) break;
    if (point.cells.some(({ pos, ref }) => store.blockRef(pos) !== ref || !bot.blockAt(pos))) continue;
    // A recorded footprint is a direct join, never a substitute A* goal.
    // The solver needs the live destination when this corridor is blocked.
    if (readFootContact(bot, point.pos) === true && canWalkDirectly(bot, point.pos.minus(here)))
      return point.pos;
  }
}
