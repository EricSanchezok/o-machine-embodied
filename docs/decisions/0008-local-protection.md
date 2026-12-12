# Restrict autonomous preemption to bounded local protection

## Status
Accepted
Class: architecture

## Context and Problem Statement
A nearby hazard does not determine a route. Gear decisions and timed callbacks can interfere with an unrelated interaction even after a stop.

## Decision Drivers
Prioritize local evidence, predictable release, task independence and one owner of every actuator write.

## Considered Options
1. Let the reflex pick routes and equipment.
2. Delegate every reaction to the remote controller.
3. Let the Body request only an immediately verifiable protective action and put route selection in the regular menu.

## Decision Outcome
Choose option 3. Narrow the reflex responsibility of [0005](0005-minecraft-orthogonal-three-layer-action-architecture.md). Keep the shared action boundary and passive observations. Local controller changes invalidate earlier execution. The SDK carries control provenance for both games and simulators.

## Pros and Cons of the Options
1. Available offline, but can disrupt the task or choose an unsafe route.
2. Consistent tactical decisions, but depends on model latency.
3. Retains short-range emergency ascent. Deep water and lava require a controller capable of selecting an exit.

## Links
- [Local protection contract](../specs/0003-reflex-control.md)
- [Observation ownership](0007-minecraft-observation-ownership.md)
