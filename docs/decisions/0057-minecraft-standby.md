# Use the final available menu to decide when to stand by

## Status

Accepted
Class: architecture

## Context and Problem Statement

An assignment can be complete while its directive still supplies context. The agent can still face an injury, a new threat or a need to withdraw. In a quiet interval it could repeatedly choose only to stay in place.

## Decision Drivers

Preserve the outcome and the ability to respond to the next observation. Avoid repeated inference when it can make no useful choice. Keep the assignment lifecycle local to Minecraft.

## Considered Options

- Revoke the directive at completion.
- Debounce repeated selections in the shared controller.
- Project an empty choice set from the final local menu whenever a completed task needs no action.

## Decision Outcome

The Body uses the existing empty discrete menu after checking permissions, danger and the current execution. It revokes stale selections on entry. It keeps sending fresh observations. Each frame can immediately offer a decision again.

## Pros and Cons of the Options

- Revocation is simple but removes context for responding to a new hazard.
- Debouncing can reduce repeated requests across Bodies, but repeated choices alone say little about their importance. The shared controller lacks the task's meaning.
- Local projection preserves active waits, independent self-care and useful interruptions. During standby the controller cannot make a gaze-only selection. The Body still responds locally to salient stimuli and the Brain can request a view.

## Links

- [Shared activity contract](../specs/0019-minecraft-shared-activity-and-evidence.md)
- [Repeated holds after completion](../postmortems/0009-minecraft-repeated-holds.md)
