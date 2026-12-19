import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import {
  classifyPlacementFamily,
  HORIZONTAL_DIRECTIONS,
  isHangingEntityItem,
  selectPlacementFace,
  type BlockStateProperties,
} from "../../knowledge/placement.js";
import { formatBlockKey } from "../../shared/coords.js";
import { getBlockProperties } from "../../shared/mineflayer_ext.js";

export interface RemovalImpact {
  source: Vec3;
  direct: string;
  affected: { cell: string; name: string; reason: string; state?: number }[];
  uncertain: boolean;
  protected: boolean;
}

const offsets = [
  [0, 1, 0],
  [0, -1, 0],
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
] as const;

function pairedCell(pos: Vec3, properties: BlockStateProperties): Vec3 | undefined {
  if (properties.half === "upper") return pos.offset(0, -1, 0);
  if (properties.half === "lower") return pos.offset(0, 1, 0);
  if (properties.part !== "head" && properties.part !== "foot") return;
  const axis = HORIZONTAL_DIRECTIONS.find((dir) => dir.name === properties.facing);
  const sign = properties.part === "head" ? -1 : 1;
  return axis && pos.offset(axis.dx * sign, 0, axis.dz * sign);
}

/** Ordered virtual removals. Only a newly lost support implicates its dependent. */
export function inspectRemovals(
  bot: Bot,
  cells: readonly Vec3[],
  protectedCells?: ReadonlySet<string>,
  manageFalls = false,
): RemovalImpact | undefined {
  const removed = new Set<string>();
  const attachments = Object.values(bot.entities ?? {}).filter(
    (e) => e?.isValid !== false && e?.position && e.name && isHangingEntityItem(e.name),
  );
  for (const source of cells) {
    const key = formatBlockKey(source);
    if (removed.has(key)) continue;
    const block = bot.blockAt(source);
    const impact: RemovalImpact = {
      source,
      direct: block?.name ?? "unknown",
      affected: [],
      uncertain: !block,
      protected: !!protectedCells?.has(key),
    };
    if (!block || impact.protected) return impact;
    const queue = [source];
    removed.add(key);
    const add = (pos: Vec3, name: string, reason: string, state?: number) => {
      const cell = formatBlockKey(pos);
      if (removed.has(cell)) return;
      removed.add(cell);
      impact.affected.push({ cell, name, reason, state });
      if (protectedCells?.has(cell)) impact.protected = true;
      if (queue.length < 48) queue.push(pos);
      else impact.uncertain = true;
    };
    for (const current of queue) {
      const currentBlock = bot.blockAt(current);
      if (!currentBlock) {
        impact.uncertain = true;
        continue;
      }
      const pair = pairedCell(current, getBlockProperties(currentBlock) as BlockStateProperties);
      if (pair) {
        const other = bot.blockAt(pair);
        if (other?.name === currentBlock.name) add(pair, other.name, "paired", other.stateId);
      }
      for (const entity of attachments) {
        const delta = entity.position.minus(current.offset(0.5, 0.5, 0.5));
        if (Math.max(Math.abs(delta.x), Math.abs(delta.y), Math.abs(delta.z)) <= 0.57) {
          impact.affected.push({
            cell: formatBlockKey(entity.position),
            name: entity.name!,
            reason: "attached entity",
            state: entity.id,
          });
          if (protectedCells?.has(formatBlockKey(entity.position))) impact.protected = true;
        }
      }
      for (const [dx, dy, dz] of offsets) {
        const pos = current.offset(dx, dy, dz);
        if (removed.has(formatBlockKey(pos))) continue;
        const adjacent = bot.blockAt(pos);
        if (!adjacent) {
          impact.uncertain = true;
          continue;
        }
        const { name, stateId } = adjacent;
        if (dy >= 0 && (name === "water" || name === "lava")) {
          impact.affected.push({
            cell: formatBlockKey(pos),
            name,
            reason: "possible inflow",
            state: stateId,
          });
          impact.uncertain = true;
          continue;
        }
        const properties = getBlockProperties(adjacent) as BlockStateProperties;
        const family = classifyPlacementFamily(name, properties);
        if (family === "gravity" && dy === 1) {
          add(pos, name, "fall", stateId);
          continue;
        }
        if (!family.endsWith("_attached") && family !== "floor_required") continue;
        const depends = selectPlacementFace(
          name,
          properties,
          (x, y, z) => x === -dx && y === -dy && z === -dz,
        );
        if (!depends) continue;
        const alternative = selectPlacementFace(name, properties, (x, y, z) => {
          const candidate = pos.offset(x, y, z);
          if (removed.has(formatBlockKey(candidate))) return false;
          const neighbor = bot.blockAt(candidate);
          return neighbor?.boundingBox === "block";
        });
        if (!alternative) add(pos, name, "support", stateId);
      }
    }
    if (
      impact.uncertain ||
      impact.protected ||
      impact.affected.some((effect) => !manageFalls || effect.reason !== "fall")
    )
      return impact;
  }
}
