# Review physical contact at an observed lull

## Status

Accepted
Class: architecture

## Context and Problem Statement

A companion can face several threats without beginning another shared leg. A danger alert explains the immediate risk. A [shared pause](0053-minecraft-shared-progress.md) may come much later or never occur. In three live trials the Bot waited inside foreground commands to learn what happened. The controller kept acting while dialogue and further evidence accumulated.

## Decision Drivers

Give the Bot a reason to release the foreground. Keep local control responsive, bound the number of turns and distinguish observation from success. Use a single owner for assignment progress.

## Considered Options

- Let the Bot wait, poll or inspect the next shared pause.
- Signal each injury, hit or disappearance.
- Review one observed encounter as a unit when immediate exposure and contact settle.

## Decision Outcome

Choose the encounter as the unit of review. Use the same settling interval as a shared pause. Require exposure and a physical receipt. Merge a new threat during that interval. The current assignment retains a bounded review at the next actionable observation, combining coincident progress in one existing non-halting event. Quiet work retains the review privately. Completion takes priority.

Observation owns instance identity and the bounded record. The assignment owns interval boundaries. The Bot chooses whether to speak, investigate, change its goal or stay silent. A review conveys no tactical permission.

## Pros and Cons of the Options

Foreground waits are cheap to implement but defer new dialogue. Per-hit events amplify the delay and can misrepresent a continuing fight. An encounter adds at most one progress notice per observed exchange, including at a stationary post. Observations may be incomplete. Report a sampling gap or lost companion conservatively and drop any interval across a broken clock, world or assignment.

## Links

- [Contact outcomes](../specs/0022-minecraft-contact-outcomes.md)
- [Target evidence](0045-minecraft-target-evidence.md)
- [Progress regression](../../bodies/minecraft/tests/encounter_progress.test.ts)
