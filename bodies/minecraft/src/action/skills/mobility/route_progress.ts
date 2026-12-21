import type { Vec3 } from "vec3";
import { formatBlockKey } from "../../../shared/coords.js";
import type { PathPlanStep } from "./path_planner.js";

const MIN_ADVANCE_M = 0.8;
const STALL_MS = 8_500;
const MAX_DETOUR_CELLS = 512;

/** Evidence for one uninterrupted walk. A new plan can replace the route,
 * but only the walker's own movement can extend the progress window. */
export class RouteProgress {
  private goal?: Vec3;
  private bestDistance = Infinity;
  private checkpoint?: Vec3;
  private lastAdvanceMs = 0;
  private pathIndex = 0;
  private failedPlans = 0;
  private readonly detour = new Set<string>();

  reset(): void {
    this.goal = undefined;
    this.checkpoint = undefined;
    this.pathIndex = 0;
    this.failedPlans = 0;
    this.detour.clear();
  }

  recordPlanResult(step: PathPlanStep): void {
    if (step.state === "searching") return;
    if (step.state === "blocked") {
      this.failedPlans++;
      return;
    }
    this.pathIndex = 0;
    this.failedPlans = 0;
  }

  observePosition(here: Vec3, goal: Vec3, pathIndex: number, nowMs: number): void {
    const advanced = pathIndex > this.pathIndex;
    this.pathIndex = pathIndex;
    // A moving leader changes the reference distance without buying time.
    if (!this.goal || this.goal.distanceTo(goal) > 2) {
      this.goal = goal.clone();
      this.bestDistance = here.distanceTo(goal);
    }
    const distance = here.distanceTo(this.goal);
    if (!this.checkpoint || distance <= this.bestDistance - MIN_ADVANCE_M) {
      this.bestDistance = distance;
      this.detour.clear();
    } else if (!advanced || here.distanceTo(this.checkpoint) < MIN_ADVANCE_M) {
      return;
    }

    // Remember actual footprints across replans. Evicting an old turn
    // would make another lap through it look new.
    const cell = formatBlockKey(here);
    if (this.detour.size >= MAX_DETOUR_CELLS || this.detour.has(cell)) return;
    this.detour.add(cell);
    this.checkpoint = here.clone();
    this.lastAdvanceMs = nowMs;
    this.failedPlans = 0;
  }

  blockage(nowMs: number): "no_path" | "no_progress" | undefined {
    if (this.failedPlans >= 2) return "no_path";
    if (this.checkpoint && nowMs - this.lastAdvanceMs > STALL_MS) return "no_progress";
  }
}
