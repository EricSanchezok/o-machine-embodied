import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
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

export function installTestPhysics(bot: Bot) {
  // Use the physics engine installed with the client, including native stride checks.
  const client = createRequire(import.meta.url).resolve("mineflayer");
  const { Physics, PlayerState } = createRequire(client)("prismarine-physics");
  const world = { getBlock: (pos: Vec3) => bot.blockAt(pos) };
  const physics = Physics(bot.registry, world);
  Object.assign(bot.entity, { effects: {}, attributes: {} });
  Object.assign(bot, {
    physics,
    jumpTicks: 0,
    jumpQueued: false,
    fireworkRocketDuration: 0,
    dig: vi.fn(),
    placeBlock: vi.fn(),
  });
  return () => physics.simulatePlayer(new PlayerState(bot, { ...bot.controlState }), world).apply(bot);
}
