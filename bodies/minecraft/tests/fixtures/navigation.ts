import { EventEmitter } from "node:events";
import type { Vec3 } from "vec3";
import { vi } from "vitest";

type Goal = { x?: number; y?: number; z?: number; rangeSq?: number; isEnd(point: Vec3): boolean };

/** The same event boundary as Mineflayer. Updating a destination invalidates
 * the previous trip even when its simulated movement finishes later. */
export function simulatedNavigation(
  walk: (goal: Goal) => Promise<void> = async () => {},
  events = new EventEmitter(),
) {
  let current: Goal | null = null;
  const pathfinder = {
    get goal() { return current; },
    setMovements: vi.fn(),
    setGoal: vi.fn((goal: Goal | null) => {
      current = goal;
      events.emit("goal_updated", goal, false);
      if (!goal) return;
      void walk(goal).then(() => {
        if (goal !== current) return;
        current = null;
        events.emit("goal_reached", goal);
      }, () => {
        if (goal === current) events.emit("path_update", { status: "noPath", path: [] });
      });
    }),
  };
  return {
    pathfinder,
    on: events.on.bind(events),
    off: events.off.bind(events),
    emit: events.emit.bind(events),
  };
}
