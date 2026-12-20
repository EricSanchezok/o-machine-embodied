# Coordinate Minecraft actions through one assignment and observed world effects

## Status

Accepted
Class: architecture

## Context and Problem Statement

A companion can be following a player, carrying a delivery and facing an imminent threat at the same time. A control change can revoke the right to act while the server is still applying an earlier operation. Separate notions of completion in tools, movement, local choices and progress reports make this combination unsafe.

## Decision Drivers

The agent needs actionable choices before harm, an accurate account of unfinished work and a way to change its mind. Players need explicit limits on attacks, terrain changes and transfers. Recovery must survive a missing acknowledgement, a changed target or a restart without repeating a physical effect.

## Considered Options

- Add independent combat and terrain controllers with their own timers, retries and completion checks.
- Put every adjustment, including each step of a moving pursuit, in a synchronous Brain call.
- Share one activity and one account of world effects across both policies, keeping physical input under a single owner.

## Decision Outcome

Use a single mutable assignment for the current agreement and a separate world project for the longer lifetime of effects. The agreement determines the permitted consequences. A phase change uses the same measurements for choices, progress and completion. A rescue can change the next action while the guard anchor and authorized passage budget stay intact. A new assignment revokes earlier choices. The project can still reconcile an earlier submission without granting it authority over current work.

Keep fast physical protection bounded. Selection of a fight, aid, a route, or a return belongs to the local policy within the agreement. Reuse observed footsteps as intermediate goals in the existing three-dimensional search. Recheck geometry, authority and affected resources when applying an input. Persist only affected terrain, resource commitments and unresolved operations alongside existing project data. Leave shared control revocation and result ordering to the extension protocol, with independent reproductions using a simulated body.

## Pros and Cons of the Options

- Independent controllers can react locally, but they compete for inputs and cannot reliably enforce the same action limits.
- Synchronous calls make an individual choice legible, but hold control during travel and network delays.
- Shared evidence lets the agent interrupt, resume or report uncertainty without inventing a second policy. It costs additional checks on the path to a write. Some ambiguous effects require a new observation or explicit review. Model inference and host ownership can still delay the first response.

## Links

- [Activity and evidence contract](../specs/0019-minecraft-shared-activity-and-evidence.md)
- [Separate combat primitives](0032-orthogonal-minecraft-combat-primitives-and-survival-boundaries.md)
- [Incremental three-dimensional search](0037-pure-3d-incremental-pathfinding-ground-snap-and-loop-guard.md)
- [Action evidence](0038-minecraft-action-evidence-and-impact-review.md)
- [Station placement](../specs/0018-minecraft-placement-ownership.md)
