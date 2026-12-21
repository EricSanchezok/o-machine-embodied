# Estimate status effects from observed game time

## Status

Accepted
Class: architecture

## Context and Problem Statement

The game client keeps the duration from the most recent effect update. Reading a value of 600 twice can make a player think the effect failed to progress. The Bot waited inside foreground commands to inspect combat outcomes, deferring newer messages in the same conversation.

## Decision Drivers

Expose timing without claiming a status ended prematurely. Preserve the Bot's ability to choose when a closer look matters. Keep one measurement for the player and nearby entities.

## Considered Options

- Show only the duration received from the server.
- Schedule local expiry using elapsed wall time.
- Derive a fresh estimate from the effect instance and observed world age.

## Decision Outcome

Use sampled world age. Associate each incoming update with its own effect object. Compare the age at receipt with the last server age, alongside the unchanged duration. Mark indefinite durations explicitly. Clear the measurement on discontinuity. Use the client's active set as the source of membership.

The alert describes local control and the existing opportunity to review evidence at a shared stop. The Bot can decide whether to inspect now or end its turn. A countdown adds no wakeups.

## Pros and Cons of the Options

The original value alone is accurate about the packet but says little about elapsed time. A local timer can run ahead of a stalled server. World age is independent of daylight and respects pauses. It is sampled periodically, so the estimate can differ from the real duration by the sample interval or a delayed update.

## Links

- [Combat evidence](../specs/0021-minecraft-combat-evidence.md)
- [Observed legs](0053-minecraft-shared-progress.md)
- [Observation regression](../../bodies/minecraft/tests/observation.test.ts)
