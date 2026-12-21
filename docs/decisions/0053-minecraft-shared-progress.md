# Measure shared progress between observed pauses

## Status

Accepted
Class: architecture

## Context and Problem Statement

A continuing walk can outlast the recent tactical view. A Bot querying after a pause can see full health despite an earlier injury. It can also observe a gap without knowing whether both travellers stopped.

## Decision Drivers

Keep the Bot free to decide what to do at a pause. Preserve short tactical windows and the existing event rate. A loss of contact must not create evidence of stillness.

## Considered Options

- Wake the Bot on each change of pace or contact.
- Extend recent tactical state through the assignment.
- Summarize the measured leg at a shared pause using existing contact receipts.

## Decision Outcome

Use the third option. Track separation, observed time outside follow range and the lowest sampled health during continuous joint observation. Read retained receipts once at a shared pause. A held stop contributes one notice and provides the baseline for the next leg. The notice makes no decision about further work. Lost visibility or a changed context ends the measurement.

## Pros and Cons of the Options

Additional wakeups would compete with conversation. A longer tactical window could revive old threats. Measuring a leg adds constant space to the existing pause detector and keeps current decisions independent. Records can be incomplete. Report when capacity may have affected the counts and avoid claiming a kill or a cause from a change of health.

## Links

- [Shared activity](../specs/0019-minecraft-shared-activity-and-evidence.md)
- [Instance-bound evidence](0045-minecraft-target-evidence.md)
- [Observed legs](../../bodies/minecraft/tests/follow_progress.test.ts)
