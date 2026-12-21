# Keep optional movement within the current journey

## Status

Accepted
Class: architecture

## Context and Problem Statement

A companion can pause to look at something or make room for another player. An attractive place to stand may be on a different level or behind an obstruction. Reaching that place can cause the follower to lose contact even when the leader has stood still throughout.

## Decision Drivers

Keep the selected assignment authoritative. Preserve attention, ordinary social movement and urgent responses. Bound the cost of an optional shift. Use observed terrain and contact rather than names of places or objects.

## Considered Options

- Keep routing to interesting positions and increase the delay between retries.
- Pin the Body in place whenever the leader stops.
- Admit a local shift only when the Body can walk there directly and remain in contact.

## Decision Outcome

Choose the third option. A pause evaluates the same contact rule at the proposed feet and the current feet. A candidate needs a clear walk over the entire short displacement. Check again during motion. A glance can still proceed from the present position. An interrupted drift spends its existing cooldown.

An optional step yields before route search, passage construction or stall recovery. The selected activity retains those capabilities. A leader who actually departs can still be followed over a climb or around a corner. No new model action or configuration is needed.

## Pros and Cons of the Options

A delay reduces repetition but leaves the conflicting goals intact. A stationary lock also prevents useful yielding. The local check costs extra collision queries during a proposed step and can decline a worthwhile detour. It preserves useful movement while keeping route planning under the active assignment.

## Links

- [Spatial positioning](../specs/0007-spatial-eqs-and-ambient-affordances.md)
- [Shared activity](../specs/0019-minecraft-shared-activity-and-evidence.md)
- [Repeated pause and return](../postmortems/0007-minecraft-companion-pause.md)
