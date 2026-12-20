# Minecraft lost track of the current task during interruptions

Artifact-Version: 1

## Executive summary

During cooperative play a moving companion lost contact underground, left danger unanswered, waited after arrival and repeated work whose effects were still unknown. Closing a hole also left gaps in the original structure. A local action could appear finished while the shared goal remained unmet.

## Summary

In one replay the same unresolved request recurred across 4,611 observations. A changing inventory total did not tell the agent whether the intended dig had happened. A nearby hostile gave no proof of who had caused an injury. A clear cell beside the avatar did not establish that its body could reach the cell. These were independent observations that had been used as substitutes for the missing evidence.

## Timeline

- On December 19 and 20, 2026, player reports and session traces identified missed rescues, incomplete repairs, reversed transfers and failures to resume or stop.
- On December 20 isolated replays separated menu admission, physical execution, acknowledgement and completion. A simulated body also reproduced control restoration after a halt and a late pending result after settlement.
- Paired Paper trials exposed a further failure. An opponent already within reach repeatedly interrupted a selection as a new flank. Repeated interruptions suppressed both targets even when the player took fresh damage. A falling target could also pull a pursuit over a ledge.
- An isolated grave plugin accepted eight moves without echoing the changed slots. The server counted 163 items while the agent still saw zero. A separate control recovered all nine items from an unrelated chest even when the original loadout was already complete.
- In a live agent trial, an initial movement restriction excluded protection. A later guard assignment omitted the companion. Almost nine seconds elapsed between the first injury and the first defensive hit. With explicit coverage, that interval was under a second in a second encounter. The agent still could not see hits from a previous decision or tell when work was due after a shared stop.
- The browser camera also missed its first frame on the deployed host. An isolated trial with the same memory limit reproduced an out-of-memory exit during concurrent scene preparation.
- A separate replay placed an unsupported waypoint four blocks above the avatar. Direct travel rejected it. Delegated travel projected it onto the current floor and immediately reported success. A second replay reached the numerical radius across a solid ceiling. An intervening floor removal could also turn a successful route into an unsupported landing.
- In a later tunnel test, the controller discarded the last waypoint while the avatar was still in the next cell. It received a path 68 times without stepping into it. On a raised platform a shortcut passed the sampled corridor check but its actual next stride landed over the edge.

## Root cause

Each layer could advance using its own proxy for success. Time could release a resource with an unresolved submission. A new assignment could inherit an old decision or lose an outstanding obligation. A combat interruption counted as a failed route for the lifetime of the opposing entity. None of those decisions required a corresponding change in world state. A new decision also lacked evidence of what the current agreement would exclude or what the previous one had just achieved. For the camera, a missed request deadline could discard startup progress before the next request.

## Guardrails

- [Assignment and effect tests](../../bodies/minecraft/tests/assignment_evidence.test.ts) count physical writes across repeated observations and require changed evidence to reopen a failed response.
- [Companion tests](../../bodies/minecraft/tests/companion_safety.test.ts) exercise new and existing threats, a falling target, current authority and actual damage receipts. Narrowed permissions are visible. An escort can report a shared stop while still following. A recent hit can inform another decision without granting new attack authority.
- [Movement tests](../../bodies/minecraft/tests/accompany.test.ts) and [interruption tests](../../bodies/minecraft/tests/action_interruption.test.ts) cover lost contact, changes of plan and late input.
- [Terrain tests](../../bodies/minecraft/tests/terrain_authority.test.ts) and [transfer tests](../../bodies/minecraft/tests/transfer_progress.test.ts) check authorization, conflicting edits and partial outcomes.
- [Transit](../../bodies/minecraft/tests/transit.test.ts), [camera](../../bodies/minecraft/tests/capture_queue.test.ts) and [dialogue](../../bodies/minecraft/tests/dialogue_delivery.test.ts) tests keep stale signals from advancing current work.
- [Window replay](../../bodies/minecraft/tests/inventory_window_arbiter.test.ts) verifies predictions and corrections in both grids. [Recovery](../../bodies/minecraft/tests/survival_recovery.test.ts) and [project tests](../../bodies/minecraft/tests/project.test.ts) cover unrelated storage, explicit targets and separate deaths.
- [Browser tests](../../bodies/minecraft/tests/vision_browser.test.ts) exercise a short first deadline and the next capture on the same renderer. Keep mesh concurrency bounded in the headless camera.
- [Destination tests](../../bodies/minecraft/tests/pure_3d_pathfinding_and_loop_guard.test.ts) compare direct and delegated goals above open ground, on stacked floors, after an edited landing and after a player replacement. The same suite checks final cell entry, mirrored turns over gaps and the return of a shortcut after support is restored. [Wire tests](../../bodies/minecraft/tests/wire_effects.test.ts) exercise selective verification on the first request for each packet.

See the [decision](../decisions/0043-minecraft-activity-and-effects.md) and [contract](../specs/0019-minecraft-shared-activity-and-evidence.md).
