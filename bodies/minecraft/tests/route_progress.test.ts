import { Vec3 } from "vec3";
import { expect, it } from "vitest";
import type { PathPlanStep } from "../src/action/skills/mobility/path_planner.js";
import { RouteProgress } from "../src/action/skills/mobility/route_progress.js";

const start = new Vec3(0.5, 64, -0.5);
const goal = start.offset(25, 0, 0);
const corridor = (length: number, at: (i: number) => Vec3) =>
  Array.from({ length }, (_, index) => at(index + 1));

// A routed exit initially takes the walker away from the destination.
const route = [
  ...corridor(16, i => start.offset(-i, 0, 0)),
  ...corridor(3, i => start.offset(-16, 0, i)),
  ...corridor(41, i => start.offset(i - 16, 0, 3)),
  ...corridor(3, i => goal.offset(0, 0, 3 - i)),
];

function plan(path: Vec3[], origin: Vec3, status: "success" | "partial"): PathPlanStep {
  return {
    state: "ready", status, path, goal,
    netGainM: origin.distanceTo(goal) - path.at(-1)!.distanceTo(goal),
  };
}

it.each(["partial", "success"] as const)(
  "recognizes the same physical detour on a %s path across replans and pending searches",
  status => {
    const progress = new RouteProgress();
    const path = status === "success" ? route : route.slice(0, 50);
    progress.observePosition(start, goal, 0, 0);
    for (let i = 0; i < 28; i++) {
      const origin = route[i - 1] ?? start;
      if (i % 4 === 0) {
        progress.recordPlanResult(plan(path.slice(i), origin, status));
      } else {
        progress.recordPlanResult({ state: "searching", slices: i % 4 });
      }
      const now = (i + 1) * 1000;
      progress.observePosition(route[i]!, goal, (i % 4) + 1, now);
      expect(progress.blockage(now)).toBeUndefined();
    }
    // New plans alone cannot make the same last footprint count again.
    expect(progress.blockage(37_000)).toBe("no_progress");
  },
);

it.each(["partial", "success"] as const)(
  "stops a %s route cycling through familiar cells despite new indices and search origins",
  status => {
    const progress = new RouteProgress();
    const loop = [start.offset(-3, 0, 0), start.offset(-3, 0, 3), start.offset(0, 0, 3), start];
    progress.observePosition(start, goal, 0, 0);
    for (let i = 0; i < 16; i++) {
      const here = loop[i % loop.length]!;
      const origin = loop[(i + loop.length - 1) % loop.length]!;
      progress.recordPlanResult(plan([here, goal], origin, status));
      progress.observePosition(here, goal, 1, (i + 1) * 1000);
    }
    expect(progress.blockage(16_000)).toBe("no_progress");
  },
);

it("counts neither a changing target, sub-block jitter nor an advancing cursor as a step", () => {
  const progress = new RouteProgress();
  progress.observePosition(start, goal, 0, 0);
  progress.recordPlanResult(plan(route, start, "success"));
  for (let i = 1; i <= 9; i++) {
    const here = start.offset(i % 2 ? 0.51 : -0.51, 0, 0);
    progress.observePosition(here, goal.offset(i * 3, 0, 0), i, i * 1000);
  }
  expect(progress.blockage(9000)).toBe("no_progress");
});

it("forgets a stalled leg on reset and keeps both genuine approaches and failed searches visible", () => {
  const progress = new RouteProgress();
  progress.observePosition(start, goal, 0, 0);
  expect(progress.blockage(9_000)).toBe("no_progress");
  progress.reset();
  for (let i = 0; i < 15; i++) {
    progress.observePosition(start.offset(i, 0, 0), goal, 0, 9_000 + i * 1000);
    expect(progress.blockage(9_000 + i * 1000)).toBeUndefined();
  }
  const failure = { state: "blocked", reason: "no_path", visitedNodes: 1, bestDistM: 11 } as const;
  progress.recordPlanResult(failure);
  expect(progress.blockage(24_000)).toBeUndefined();
  progress.observePosition(start.offset(14, 0, 0), goal.offset(5, 0, 0), 0, 24_500);
  progress.recordPlanResult(failure);
  expect(progress.blockage(25_000)).toBe("no_path");
});
