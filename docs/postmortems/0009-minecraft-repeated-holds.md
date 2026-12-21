# Completed tasks repeatedly requested a decision to stay still

Artifact-Version: 1

## Executive summary

The Body reported successful arrival, then kept offering a single hold. The controller could keep evaluating it until the next directive. A delayed reply could even restart the hold after a threat was gone. Completion now retires that choice whenever the final menu has no useful decision.

## Summary

Two consecutive four-leg runs recorded 220 and 218 selections with positive inference latency, one available option and a natural gaze between the arrival notice and the next directive or stop. These counts establish repeated work. Billing and the cause of slow conversational replies were not measured by this test.

## Timeline

- On December 21 and 22, 2026, we compared game arrivals, notices, replies and individual controller steps.
- Both native and translated protocol replays accepted a late hold after an observed threat disappeared.
- In the same replays the new Body continued reporting observations, reopened choices on exposure, discarded the delayed selection and accepted a new guard and walk.

## Root cause

Survival choices remain available after completion. Holding is one of them because it can interrupt movement. The menu did not distinguish holding as a deliberate response from standing with nothing to do. The previous tests ended at the arrival notice.

## Guardrails

[Completed activity tests](../../bodies/minecraft/tests/completed_activity.test.ts) follow the command channel past the milestone. They exercise changed observations, expired choices, independent self-care, interrupted travel, an intermediate stop, guard and the Brain's action queue. [Standby ownership](../decisions/0057-minecraft-standby.md) describes the tradeoff.
