import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import {
  HAZARD_BLOCK_NAMES,
  isAirBlock,
  isBedBlock,
  isContainerBlock,
  isDoorLikeBlock,
  isFurnaceBlock,
} from "../../knowledge/blocks.js";
import { formatBlockKey } from "../../shared/coords.js";
import { canTraverseEdge, hasClearance } from "./clearance.js";

export function isSafeTemporaryPlacementCell(
  bot: Bot,
  pos: Vec3,
  forbiddenCells?: ReadonlySet<string>,
): boolean {
  const cell = pos.floored();
  if (forbiddenCells?.has(formatBlockKey(cell))) return false;
  const existing = bot.blockAt(cell);
  if (!existing || !isAirBlock(existing.name)) return false;
  const below = bot.blockAt(cell.offset(0, -1, 0));
  if (below?.name === "farmland") return false;

  // Never seal the direct front/top face of a doorway, chest, furnace, or bed.
  for (const [dx, dy, dz] of [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
    [0, -1, 0],
  ] as const) {
    const adj = bot.blockAt(cell.offset(dx, dy, dz));
    if (!adj) return false;
    if (
      isDoorLikeBlock(adj.name) ||
      isContainerBlock(adj.name) ||
      isFurnaceBlock(adj.name) ||
      isBedBlock(adj.name)
    ) {
      return false;
    }
  }
  return true;
}

export interface Passage {
  kind: "pillar" | "bridge";
  start: Vec3;
  cells: Vec3[];
  landing: Vec3;
}

/** Read through a short unsupported segment to a confirmed landing. An unknown
 * far side, a solid wall or a low ceiling is never a construction plan. */
export function readPassage(bot: Bot, from: Vec3, target: Vec3, maxApproach = 0): Passage | undefined {
  const origin = from.floored();
  const delta = target.floored().minus(origin);
  const directions = [new Vec3(Math.sign(delta.x), 0, 0), new Vec3(0, 0, Math.sign(delta.z))]
    .filter((d) => d.norm() > 0)
    .sort((a, b) => b.dot(delta) - a.dot(delta));
  for (const direction of directions) {
    let start = origin;
    let last = start.offset(0.5, 0, 0.5);
    const steps = direction.dot(delta);
    for (let i = 0; i <= maxApproach && i < steps; i++) {
      const next = start.plus(direction);
      const point = next.offset(0.5, 0, 0.5);
      if (canTraverseEdge(bot, last, point)) {
        start = next;
        last = point;
        continue;
      }
      if (delta.y >= 2 && bot.blockAt(next)?.boundingBox === "block") {
        const cells = [];
        for (let h = 1; h <= Math.min(8, delta.y - 1); h++) {
          const support = start.offset(0, h - 1, 0);
          const raised = last.offset(0, h, 0);
          if (!isSafeTemporaryPlacementCell(bot, support) || !hasClearance(bot, raised, raised)) break;
          cells.push(support);
          const landing = point.offset(0, h + 1, 0);
          if (canTraverseEdge(bot, raised, landing)) return { kind: "pillar", start, cells, landing };
        }
      }
      const cells = [];
      for (let j = 1; j <= Math.min(9, steps - i); j++) {
        const step = start.plus(direction.scaled(j));
        const landing = step.offset(0.5, 0, 0.5);
        if (cells.length && canTraverseEdge(bot, last, landing))
          return { kind: "bridge", start, cells, landing };
        const support = step.offset(0, -1, 0);
        if (
          !isSafeTemporaryPlacementCell(bot, support) ||
          !hasClearance(bot, last, landing) ||
          [step, step.offset(0, 1, 0)].some((p) => HAZARD_BLOCK_NAMES.has(bot.blockAt(p)?.name ?? ""))
        )
          break;
        cells.push(support);
        last = landing;
      }
      break;
    }
  }
}
