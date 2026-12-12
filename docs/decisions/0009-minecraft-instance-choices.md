# Bind Minecraft decisions to observations and update movement continuously

## Status
Accepted
Class: architecture

## Context and Problem Statement
The previous menu merged objects with identical names and stopped after forty choices. The closest instance could change while an answer was in flight. A moving companion also needs to change pace or glance away without restarting the route.

## Decision Drivers
Preserve a rich choice of targets, ordinary companionship, precise control and visible effects. Keep the game out of the general transport.

## Considered Options
1. Extend the previous catalog of named routines.
2. Let each decision generate free-form parameters and individual key presses.
3. Offer bound operations plus independent controls from one observation.

## Decision Outcome
Choose option 3. Refine the discrete choices of [0005](0005-minecraft-orthogonal-three-layer-action-architecture.md) while retaining its shared action space. Pass the effective agreement to projection. The interface keeps a short history of menus and checks source, identity and current requirements. Policy suppresses duplicate submissions. Motion uses live targets between decisions. The existing local breathing reflex keeps priority.

## Pros and Cons of the Options
1. Named routines simplify selection but hide differences in instance, pace and effect.
2. Arbitrary arguments permit novel combinations but require high-frequency control and late validation.
3. Instances and compatible controls allow independent choices. Large areas require grouping and compact descriptions. A pending transfer can require fresh inspection.

## Links
- [Companion contract](../specs/0004-minecraft-companion.md)
- [Local protection](0008-local-protection.md)
