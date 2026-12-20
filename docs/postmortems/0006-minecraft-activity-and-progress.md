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
- An escort selected by name alone followed a moving player to camp. Without a shared stop event, the next deposit took another 76 seconds. The first cold camera request also sometimes missed the budget during login.
- A replay of the earlier mining code removed six stone blocks after the requested copper was replaced. Recovery of 17 raw copper counted three incidental cobblestone as well. A full inventory accepted three items of a stack without a collection packet.
- A descent cut through four intact treads beside a usable staircase. An unrelated lava pocket masked failures anywhere in the search. One search blocked input processing for 253 ms. A missed dig receipt could lead to another attempt or a step into client-predicted air.
- A later trial returned an all-sky JPEG. With the same position, heading and 25 nearby columns, a second exposure showed both wall markings. Recycling the drawing buffer between rendering and page capture reproduced the symptom above and below ground. A subsequent first exposure included floating signs with no wall. A mesh worker had answered an empty neighbour request before receiving its column. The client let that older reply clear newer work for the same section.
- With the wall restored, two containers were still invisible at every zoom. Their registry entries specified a particle material but delegated the shape to a game-client renderer. A mesh receipt alone could not prove that these surfaces occluded the wall.

- On a raised platform a retreat increased final separation but passed directly through an attacker. Other routes ended on an intermediate landing or aimed for an isolated ledge. Pursuit could step off before checking the drop. A stationary traveller also refreshed progress eight times on callbacks alone.
- A nearby idle creeper repeatedly interrupted combat. During an actual ignition a short shield brace ended before the explosion.

## Root cause

Each layer could advance using its own proxy for success. Time could release a resource with an unresolved submission. A new assignment could inherit an old decision or lose an outstanding obligation. A combat interruption counted as a failed route for the lifetime of the opposing entity. None of those decisions required a corresponding change in world state. A new decision also lacked evidence of what the current agreement would exclude or what the previous one had just achieved. For the camera, a missed request deadline could discard startup progress before the next request. Even after startup, applying a pose did not guarantee that the compositor displayed its pixels when the separate screenshot arrived.

The movement task treated declared roles as the only evidence of travel. Resource work dropped the target when a position was given, and a disappearing item or an increase in total inventory could pass for recovery. An unrelated player's pickups could evict relevant receipts.

The tunnel heuristic valued early height changes above using the existing steps. Search reported the first kind of hazard seen across all detours. Execution also assumed the planned landing and the actor's authority survived the last asynchronous aim.

The route planner ranked endpoints without accounting for the first stride or the cost of stopping en route. An independent descent routine could force forward movement and suppress the fall reflex. A rounded path goal could discharge before the real arrival condition. Combat inferred ignition from proximity and timed protection from the start of the fuse. At mixed-direction voxel corners the sight ray could also cross its endpoint and mistake a wall behind the target for cover.

## Guardrails

- [Assignment and effect tests](../../bodies/minecraft/tests/assignment_evidence.test.ts) count physical writes across repeated observations and require changed evidence to reopen a failed response.
- [Companion tests](../../bodies/minecraft/tests/companion_safety.test.ts) exercise new and existing threats, a falling target, current authority and actual damage receipts. Narrowed permissions are visible. An escort can report a shared stop while still following. A recent hit can inform another decision without granting new attack authority.
- [Movement tests](../../bodies/minecraft/tests/accompany.test.ts) and [interruption tests](../../bodies/minecraft/tests/action_interruption.test.ts) cover lost contact, changes of plan and late input.
- [Excavation tests](../../bodies/minecraft/tests/subterranean_mining_engine.test.ts) reverse the stairs, vary ceiling height and loaded data, interrupt searches and aim, and count both writes and movement after a missing receipt.
- [Terrain tests](../../bodies/minecraft/tests/terrain_authority.test.ts) and [transfer tests](../../bodies/minecraft/tests/transfer_progress.test.ts) check authorization, conflicting edits and partial outcomes.
- [Transit](../../bodies/minecraft/tests/transit.test.ts), [camera](../../bodies/minecraft/tests/capture_queue.test.ts) and [dialogue](../../bodies/minecraft/tests/dialogue_delivery.test.ts) tests keep stale signals from advancing current work.
- [Window replay](../../bodies/minecraft/tests/inventory_window_arbiter.test.ts) verifies predictions and corrections in both grids. [Recovery](../../bodies/minecraft/tests/survival_recovery.test.ts) and [project tests](../../bodies/minecraft/tests/project.test.ts) cover unrelated storage, explicit targets and separate deaths.
- [Resource selection](../../bodies/minecraft/tests/harvest_targets.test.ts) binds both position and source. [Recovery](../../bodies/minecraft/tests/drop_recovery.test.ts) and [receipt tests](../../bodies/minecraft/tests/physical_effects.test.ts) check partial stacks, missing packets, competing collectors and replacement entities.
- [Browser tests](../../bodies/minecraft/tests/vision_browser.test.ts) exercise a short first deadline and the next capture on the same renderer. Read the crop and its pose in the same draw. Tests clear the buffer before presentation and also request a genuine empty sky. Delay a newly loaded neighbour behind its empty reply, then invalidate a surface on every poll. Each exposure must wait for its own outstanding work and still finish during later edits. Keep mesh concurrency bounded in the headless camera. Skip the cell scan only for a uniform air palette. Replacing a solid section with air must still clear its mesh and later writes must restore visible geometry. [Worker tests](../../bodies/minecraft/tests/viewer_worker.test.ts) load every supported Java registry and render real geometry on both sides of Y zero. Check the [block models](../../bodies/minecraft/src/observation/view/viewer_models.ts) with an obstruction that is placed, replaced and removed. Only approximate missing solid geometry using each state’s bounds and material. Never send private block data to the renderer.
- [Combat routes](../../bodies/minecraft/tests/tactical_combat_3d.test.ts) pair open and cut passages, verify the closest approach and require supported descent. [Sight lines](../../bodies/minecraft/tests/spatial_evidence.test.ts) end at the target. [Reflex timing](../../bodies/minecraft/tests/survival_recovery.test.ts) checks re-ignition and shield coverage at different tick rates.
- [Destination tests](../../bodies/minecraft/tests/pure_3d_pathfinding_and_loop_guard.test.ts) compare direct and delegated goals above open ground, on stacked floors, after an edited landing and after a player replacement. The same suite checks final cell entry, mirrored turns over gaps and the return of a shortcut after support is restored. [Wire tests](../../bodies/minecraft/tests/wire_effects.test.ts) exercise selective verification on the first request for each packet.

See the [decision](../decisions/0043-minecraft-activity-and-effects.md) and [contract](../specs/0019-minecraft-shared-activity-and-evidence.md).
