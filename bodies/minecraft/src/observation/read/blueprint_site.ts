import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { isAirBlock } from "../../knowledge/blocks.js";
import type { PreviewVoxel } from "../view/blueprint_canvas.js";

/** Sample the visible surface in a fixed frame. Explicit clearance hides existing site blocks. */
export function sampleBlueprintSite(
  bot: Bot,
  origin: Vec3,
  cells: readonly PreviewVoxel[],
  radius: number,
) {
  const edited = new Set(cells.map((v) => [v.dx, v.dy, v.dz].join(",")));
  const terrain: PreviewVoxel[] = [];
  let missing = 0;
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dy = 8; dy >= -8; dy--) {
        const block = bot.blockAt(origin.offset(dx, dy, dz));
        if (!block) {
          missing++;
          break;
        }
        if (edited.has([dx, dy, dz].join(",")) || isAirBlock(block.name)) continue;
        if (block.boundingBox === "empty" && block.name !== "water") continue;
        terrain.push({ dx, dy, dz, block: block.name });
        break;
      }
    }
  }
  return { terrain, missing };
}
