# Minecraft contact outcomes between turns

Artifact-Version: 1
Status: Implemented

## Intent

Let the Brain leave the foreground free for new dialogue while the local controller responds to danger. Expose what changed after actual contact without assigning a tactical choice or declaring an area safe.

## Contract

- Use the live assignment, exposure observations and [attributed receipts](0021-minecraft-combat-evidence.md). An approach or a sighting alone cannot establish physical contact. A new threat or fresh contact during a pause keeps the interval open.
- On the first actionable frame after sustained absence of immediate exposure and new contact, retain one bounded account of the last encounter on the current assignment. Emit one non-halting update for observed contact. Merge coincident progress into the same notice. Quiet work remains inspectable without this update. A terminal result has priority.
- Distinguish hits by instance from subsequent observed deaths, shield signals from attribution, and an observed injury from a possible threat. When available include the sampling window, health low, food and final separation. Disclose loss of partner visibility or truncated receipts. An empty injury record cannot certify an unharmed partner.
- Report observed hit methods separately. Show actual separation at the end and the largest sampled gap for that interval. Measure sustained time outside the follow envelope by the same rule used on a shared leg. Missing observations cannot add to that time. Use the same instance label for the threat's distance to the avatar and to each exposed player.
- A notice within the same phase must preserve valid decisions in flight. Keep the observation, control, target and one-use checks. Invalidate previous routes at a reported phase transition.
- Invalidate unfinished intervals across a new assignment, lost control, a world or connection change, reversed time or a break in observations. Direct actions and reflexes can defer an update while observations continue. A retained outcome cannot create an action, keep a target alive, complete a task, resume a stopped directive or extend a tactical window.
- Reuse the existing event path, bounded record and perception cadence. No polling task, separate scheduler, storage migration or protocol change.

## Plan

Project one short account from the retained contact measurements. Combine it with other progress at the assignment boundary before reporting it.

## Verification

Exercise coalescing, exclusive control, missing observations, late damage, an absent or replaced companion, guarded return, quiet work and terminal precedence. Compare the messages against independent observations with a live player and controller.

## Evidence

[Progress tests](../../bodies/minecraft/tests/encounter_progress.test.ts) check interrupted observations, instance changes, expiring history, simultaneous progress, late receipts and quiet work. Compare the recorded injury source with the contact report. Check the same follow envelope at the end of contact and at a shared pause, including vertical separation. [Adapter tests](../../bodies/minecraft/tests/companion.test.ts) check delivery through the active session without a halt. See [ADR 0055](../decisions/0055-minecraft-contact-outcomes.md) and the [incident record](../postmortems/0006-minecraft-activity-and-progress.md).
