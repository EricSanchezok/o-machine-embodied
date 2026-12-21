# A brief action counted as uninterrupted waiting

Artifact-Version: 1

## Executive summary

A guard received a warning about waiting outside the post after already walking back. The avatar really had stayed in one place while offering supplies and changing equipment. A short action could start and finish between two checks for control. Existing tests sampled the action while it was running. Now taking control breaks both pending pause intervals immediately, even when no observation occurs during the action.

## Summary

The warning covered a hand change near the end of a fifteen-second interval. The observation reached the conversation about six seconds later, just before the return milestone. There was no evidence of a blocked path. A second case in simulation showed that a short protective action could also count toward a shared stop.

## Timeline

- After an encounter the guard returned, walked out again and gave supplies to the injured companion.
- The direct equipment action took about thirteen milliseconds. About 1.6 seconds later, the observer reported fifteen seconds of waiting.
- The agent chose to walk back. The conversation received the warning and arrival within three milliseconds of each other.
- The same hand change produced different results with and without a sample during the action.

## Root cause

Sampling the current owner can establish that an action is active. It cannot establish that control was free throughout the time between samples. Both pause checks relied on this inference. Stalls carried a timestamp but lacked the activity revision used by arrival reports. The notification delay was a separate part of the timeline.

## Guardrails

- [Pause tests](../../bodies/minecraft/tests/activity_pause.test.ts) cover a hand change on either side of a sample, a local action, a reflex, a read and a request rejected before admission. They check a full fresh interval and the revision of a real warning.
- [Companion tests](../../bodies/minecraft/tests/companion.test.ts) retain short walking attempts without displacement, one notification for a continuing wait and evidence of injuries during a longer action.
- [Assignment tests](../../bodies/minecraft/tests/assignment_evidence.test.ts) retain the original time and attempt when a queued warning outlives a review.
