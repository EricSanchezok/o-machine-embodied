# Measure the walk independently of search completeness

## Status

Accepted
Class: architecture

## Context and Problem Statement

A search slice can return a useful prefix of a longer walk. Distance to the destination can grow for many seconds along a valid detour. Conversely, a series of complete plans can send the walker around the same cells indefinitely. A plan describes possible movement. A position and a crossed waypoint provide evidence of actual movement.

## Decision Drivers

Keep the planning budget, identify repeated ground across replans, support three-dimensional detours and bound the memory of one walk. Keep the decision to try another route or change the task with the controllers.

## Considered Options

- Extend the timer for partial routes or reserve an exemption for complete routes.
- Renew progress on each new plan, waypoint or displacement.
- Recognize a new closest approach or a physically traversed, previously unseen part of the route.

## Decision Outcome

The planner still checks whether a partial endpoint is useful. During continuous travel, [route progress](../../bodies/minecraft/src/action/skills/mobility/route_progress.ts) evaluates both kinds of admitted path identically. A closer approach starts a new detour history. A detour earns time only when the cursor advances and the walker moves into a new cell. A new plan resets the cursor alone. A moving goal changes the distance reference without renewing the timer. Repeated unsuccessful searches remain an independent stopping condition.

The explicit landing test belongs to observation. Both the last movement step and a decision that arrives in flight use it before taking input. Only the assignment can declare a milestone. A search result grants no edit authority.

## Pros and Cons of the Options

More time postpones real failures and still gives longer detours a deadline. Cursor changes alone count replans in place, and displacement alone counts oscillation. Physical evidence works across planner budgets and does require bounded memory. At capacity, the walker needs a closer approach before another footprint can renew the window. This trades uninterrupted travel on unusually long detours for a conservative report to the controller.

## Links

- Refines the loop detection portion of [incremental 3D search](0037-pure-3d-incremental-pathfinding-ground-snap-and-loop-guard.md).
- [Assignment and movement contract](../specs/0019-minecraft-shared-activity-and-evidence.md)
- [Incident and permanent checks](../postmortems/0008-minecraft-detour-progress.md)
