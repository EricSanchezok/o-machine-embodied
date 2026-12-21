import type { Bot } from "mineflayer";
import type { ComputedPath, Move } from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { DEFAULT_SLICE_BUDGET_MS } from "../../../shared/timing.js";

interface Search {
  compute(): ComputedPath;
  visitedChunks: Set<string>;
}

/** The native driver reads the first result from getPathFromTo, then calls
 * context.compute directly. Both paths smooth nodes in place. A partial
 * result can include a node that A* has not expanded or checked against the
 * goal yet. Only give the driver its own executable steps.
 *
 * Source: mineflayer-pathfinder 2.4.5, getPathTo and monitorMovement
 * https://unpkg.com/mineflayer-pathfinder@2.4.5/index.js
 */
export function attachNativeRoutes(
  bot: Bot,
  position: (cell: Move) => Vec3,
  onRoute: (steps: Move[]) => void,
) {
  const pathfinder = bot.pathfinder;
  if (!pathfinder?.getPathFromTo) return () => {};
  const search = pathfinder.getPathFromTo;
  const cells = new WeakMap<Move, Move>();
  const copy = (cell: Move) =>
    Object.assign(new Vec3(cell.x, cell.y, cell.z), cell, {
      toBreak: [...cell.toBreak],
      toPlace: [...cell.toPlace],
    });

  function resume(context: Search) {
    const result = context.compute();
    // The driver smooths and prunes these copies before publishing them.
    // Retain the cell of each surviving step for the shared tread calculation.
    result.path = result.path.map((cell) => {
      const step = copy(cell);
      cells.set(step, cell);
      return step;
    });
    return result;
  }

  pathfinder.getPathFromTo = function* (moves, start, goal, options) {
    const tickTimeout = Math.min(DEFAULT_SLICE_BUDGET_MS, options?.tickTimeout ?? pathfinder.tickTimeout);
    const grid = search.call(pathfinder, moves, start, goal, { ...options, tickTimeout, optimizePath: false });
    if (options?.optimizePath === false) return yield* grid;
    for (const { result, astarContext } of grid) {
      const context: Search = astarContext;
      result.path = result.path.map((cell) => Object.assign(copy(cell), position(cell)));
      yield {
        result,
        astarContext: { visitedChunks: context.visitedChunks, compute: () => resume(context) },
      };
    }
  };

  function publish({ path }: { path: Move[] }) {
    for (const step of path) {
      const cell = cells.get(step);
      if (cell) Object.assign(step, position(cell));
    }
    onRoute(path);
  }
  bot.on("path_update", publish);
  return () => {
    bot.off("path_update", publish);
    pathfinder.getPathFromTo = search;
  };
}
