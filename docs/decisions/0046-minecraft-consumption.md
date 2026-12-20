# Let the agent choose movement during recovery

## Status

Accepted
Class: architecture

## Context and Problem Statement

An escort may need to eat while holding a position. In a fight it can also need space to survive long enough to finish. An earlier [mobile recovery decision](0027-unified-3d-tactical-terrain-combat-and-footwork.md) gave the consumable skill authority to seek cover before eating and continue backing away. That choice competes with protecting someone else. The same item selected through an inventory slot followed a different path.

## Decision Drivers

Make the time and positioning cost visible before acting. Preserve defensive movement. Keep one owner for inputs, exact item selection and reconciliation after interruption.

## Considered Options

- Seek cover whenever a nearby threat is detected.
- Require every meal to be stationary.
- Expose local evasion as a choice during a single item use.

## Decision Outcome

Use the third option. This replaces the automatic movement part of decision 0027. A normal use keeps the current position. Choosing evasion permits one adjacent step during the same hold, subject to current exposure and terrain. Cover and disengagement have their own actions. Evasion never queues a route. Measure displacement independently of the item result.

Both decision layers resolve the selected stack and verify the hand before a single activation. The observed potion effect determines whether a remedy is offered. The inventory claim survives a change of selector or movement mode. One bounded record supports both present danger and post-fight review.

## Pros and Cons of the Options

Automatic cover reduces choices but may abandon a companion. Stationary recovery alone removes a survival option. Explicit evasion adds one alternative during exposure and lets the agent weigh the obligation to stay nearby against immediate danger.

## Links

- [Activity and observed effects](../specs/0019-minecraft-shared-activity-and-evidence.md)
- [Target identity and combat evidence](0045-minecraft-target-evidence.md)
