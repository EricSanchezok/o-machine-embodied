# Keep action targets and combat evidence bound to the observed instance

## Status

Accepted
Class: architecture

## Context and Problem Statement

A physical request can wait for another writer or for a change in position or equipment. Another entity can become closer, reuse a numeric ID or appear in the same driver object before submission. Separately, short exchanges can disappear from a tactical view before a player asks what happened. Summing successive views counts shared hits twice.

## Decision Drivers

Preserve the target the agent selected, protect other players, keep direct and delegated controls consistent, and make recent outcomes inspectable without growing the active decision frame.

## Considered Options

- Resolve names and numbers again when the actuator becomes free.
- Retain a separate chronological log for each decision layer.
- Bind the request to the observed instance and read tactical and retrospective evidence from one bounded record.

## Decision Outcome

Adopt the third option. At intake, bind explicit IDs and choose the current nearest eligible instance for a named attack. An unavailable selection stays unavailable. Check the captured object, generation and validity after waits. Use the same check for pursuit, ranged release, melee contact, clicks and boarding. Only a fresh decision can choose a replacement.

Observation owns the measurements. Keep actual damage and an open line of fire distinct, including whose line is open. Associate a hand interruption with its original opponent. Use the short exchange for current action and a longer, bounded review grouped by instance. A missing numeric target can still have a unique recent history. When the retained record is ambiguous, leave the association open.

## Pros and Cons of the Options

Looking up the closest entity is inexpensive but can silently redirect an attack. Separate logs allow different retention policies but duplicate events and complicate attribution. The selected approach can decline an otherwise plausible action after a respawn and requires a fresh choice. The review is a window, so its counts cannot establish a lifetime total.

## Links

- [Instance-bound choices](0009-minecraft-instance-choices.md)
- [Exposure and combat evidence](../specs/0021-minecraft-combat-evidence.md)
- [Incident and permanent checks](../postmortems/0006-minecraft-activity-and-progress.md)
