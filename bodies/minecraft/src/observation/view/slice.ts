import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import type { ObservationStore } from "../record/store.js";

/** One horizontal layer. Rows run north to south, columns west to east, null denotes unknown. */
export function readMapSlice(bot: Bot, store: ObservationStore, center: Vec3, radius: number) {
  const min = center.floored().offset(-radius, 0, -radius);
  const rows = [];
  for (let z = 0; z <= radius * 2; z++) {
    const cells = [];
    for (let x = 0; x <= radius * 2; x++) {
      const block = bot.blockAt(min.offset(x, 0, z));
      cells.push(block?.name || null);
    }
    rows.push({ z: min.z + z, cells });
  }
  return { revision: store.revision, min, rows, dimension: bot.game?.dimension ?? null };
}
