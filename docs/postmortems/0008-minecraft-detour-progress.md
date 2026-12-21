# Valid detours stopped before the route turned back

Artifact-Version: 1

## Executive summary

Two return trips paused despite progress down a staircase. Search sometimes yielded a useful prefix and the walker credited detours only on complete plans. End-to-end arrival tests hid interruptions because the controller could retry. Replays now check uninterrupted movement, the response to a genuinely blocked route and the last decision in flight at arrival.

## Summary

Both outbound trips arrived normally. Each return reported a stall around nine seconds after departure. The longer interruption included repeated choices to wait. The observer also saw two pairs of low-level arrival receipts, each with one task notification.

## Timeline

- The first field interruption reported no net gain. The second mentioned a search in progress. The field logs did not capture individual search results.
- In an isolated copy, four of nine trials with runtime optimization disabled stopped on a partial path while still descending. All nine eventually arrived with a retrying driver. Eight ordinary runs had no interruption.
- In a flat detour with identical movement, only a partial plan timed out, whether replanned or retained. A complete plan could also hide repeated visits to the same cells.
- The longer field interruption also included a continued hold after travel had reappeared in the menu. After a notification, the local controller lost its evidence of waiting outside the destination. A separate clock-controlled regression confirmed the missing observation.
- A separate controlled replay delivered a choice made on approach after landing but before the next task observation. The walker accepted the old choice and immediately reported arrival again. No second trip or duplicate task notification was observed.
- After the detour fix, both return trips passed the earlier interruption point. A narrower arrival radius exposed a separate failure. The walker reported no route from the destination cell to itself and then arrived. In a separate reproduction, four brief starts prevented a stall report despite 19 seconds at the same coordinates.

## Root cause

The physical progress test used the search status as a substitute for evidence. During an initial detour there may be no new straight-line minimum. Resetting search state loses the context needed to detect a loop. The delivery check also trusted the last task phase until the next observation, leaving a window for an already satisfied walk. Notification deduplication also hid an ongoing pause from the local decision. The same observation can remain relevant after it has been reported. These findings do not account for time spent deciding what destination to request or waiting for a reply.

A cell can be open even when a full avatar cannot stand at its corner. Asking for a new cell route from inside the cell produced zero edges. The walker interpreted this as failure before steering within the remaining space. At departure, an accepted walk discarded the stationary sample even when the avatar had only turned. A distant sighting could also be missing from the short summary while still present in the detailed observation. The trace establishes repeated waits but does not establish why the controller chose them.

## Guardrails

- [Route progress](../../bodies/minecraft/tests/route_progress.test.ts) pairs partial and complete paths, pending searches, repeated turns, a moving target and a stationary walker.
- [Continuous movement](../../bodies/minecraft/tests/pure_3d_pathfinding_and_loop_guard.test.ts) exercises a blocked corner with local displacement.
- [Late decisions](../../bodies/minecraft/tests/companion.test.ts) cover landing before a new observation, leaving again, retry on a fresh observation and persistent local evidence with one notification across short attempts to walk.
- [Landing evidence](../../bodies/minecraft/tests/footstep_steering.test.ts) distinguishes radius, separated floors, missing terrain and loss of support.
- [Precise landings](../../bodies/minecraft/tests/destination_landing.test.ts) cover four wall orientations, the minimum radius, missing support, elevation and hazards. A separate two-wall world exercised six approaches at four radii on each of two protocols. Before the fix 12 of 48 arrived. With the same inputs 48 arrived without a blocked-route report.
- [Contact summaries](../../bodies/minecraft/tests/companion_safety.test.ts) distinguish measured sight from unknown access. The [efficiency check](../../bodies/minecraft/tests/pathfinding_and_cerebellum_efficiency.test.ts) preserves a stable summary as distant entities move.
