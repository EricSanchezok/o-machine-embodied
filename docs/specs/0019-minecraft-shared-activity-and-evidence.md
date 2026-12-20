# Minecraft activity, companion protection and observed effects

Artifact-Version: 1
Status: Implemented

The owner approved this contract on 2026-12-20.

## Intent

Let the two policies share one current task, the cost of acting and the evidence needed to continue. Keep Minecraft-specific tactics, collision geometry, inventory and world edits in this Body. A reflex may interrupt inputs for bounded physical protection. The agent chooses a goal, companion and permitted consequences. The live controller chooses among feasible actions as conditions change.

## Contract

This contract refines the [project](0005-minecraft-projects.md), [dialogue](0008-minecraft-whisper-isolation-and-check-action.md), [combat](0010-minecraft-combat-aid-and-survival-substrate.md), [travel](0011-minecraft-mobility-vehicles-and-3d-traversal-substrate.md) and [logistics](0012-minecraft-resource-logistics-warehouse-and-production-substrate.md) contracts. It supersedes local assumptions that expiry resolves a submitted effect, that a forced move confirms a safe arrival or that an inventory target authorizes both transfer directions. It extends [placement ownership](0018-minecraft-placement-ownership.md) only for explicitly budgeted temporary passage. Existing tool names and explicit limits remain valid.

- Normalize activity parameters once. A continuous follow or guard can protect its assigned companion before a request for help. Guard retains its original anchor across rescues and returns if the agreement is still valid. Explicit restrictions, operator takeover, expiry and cancellation prevail. Preserve strict legacy allowlists and existing survival affordances. Never infer authority from dialogue text or the nearest player.
- Report a change that leaves an assigned companion without cover, while preserving the restrictions. An uninterrupted escort may report a shared stop after significant observed travel. This is progress only. A person standing still does not establish a destination. An explicit destination or transfer keeps its own evidence requirement. Never treat a pause as permission to trade or end a follow.
- Expose short, fresh facts about danger, access, equipment, allies and barriers. Report observed damage separately from an inferred threat. Bind attacks to the selected entity, check the line of fire and avoid unverified healing effects. Distinguish closing distance, contact, actual damage and disengagement. No automatic pursuit of a replacement target. A single observation of injury can prompt at most one autonomous supply submission. Reconcile the current action separately from recent damage by the avatar and an observed death.
- Use one owner for inputs and their release. Reject stale menus, continuations, queued work and late completion after changes in authority, life, location or world. A planned portal transition may finish verifying the crossing. Never replay actions at the destination. Retain explicit local protection and emergency lock semantics.
- Evaluate arrival and subsequent work from the same observed position, support, reach and goal. Resolve a walking destination against loaded terrain. A projected cell outside the requested tolerance is a suggestion. Do not report arrival through an intervening floor. A route callback alone cannot settle even a one-shot trip. Recheck support and a moving target's identity at settlement. One-shot travel reports its terminal outcome once. Legacy destinations can report progress without terminating their agreement. Combined conditions, persistent activities, intermediate stops, waiting on evidence and irreversible completion remain distinct.
- Preserve the [effect categories](0015-minecraft-effects-and-capabilities.md) through admission, first submission, interruption, reconciliation and follow-up. Deduplicate by affected resource. Bound history without evicting unresolved effects to allow another submission. Suppress fruitless repeats until relevant evidence changes. Continue other safe options. Report an unresolved barrier once.
- Follow observed, reachable footsteps in three dimensions. Revalidate actual step volume and support before moving. Distinguish unloaded terrain, exhausted search, partial progress, blocked origin and required edits. Preserve the [bounded emergency exceptions](0011-minecraft-mobility-vehicles-and-3d-traversal-substrate.md).
- Ordinary travel, combat and food use do not delegate construction or excavation. S2 can authorize temporary passage with materials and a cumulative cost limit. S1 selects the places and route. Replanning, returns, recovery and repeated instructions cannot mint new budget. Reserve before submission, confirm per effect and retain uncertainty. Protection, reserves, dependent changes and [station ownership](0018-minecraft-placement-ownership.md) still apply.
- Preserve evidence of work across tasks in the same world. Record intended and observed changes to affected cells, including original state, before any dependent repair. Only reclaim proven, unchanged, unoccupied temporary work under current authority. Expose gaps, substitutes, unknowns, intervening edits and exact restoration separately. Do not infer an old structure from current air.
- Express transfer direction independently of material identity. Reconcile partial handoffs from the source, recipient and inventory. Preserve legitimate restock and batch operations. A submitted click may provide a labelled slot prediction while a window is open. Server corrections override it. Predictions alone cannot settle tasks. Recover a missing loadout from matching drops, a grave associated with this death or an explicitly designated target. Proximity never authorizes searching neighboring containers, decorations or unrelated inventories. Recheck ownership, cancellation and missing quantities at each step. Prevent passive or unsolicited reversals from completing a delivery.
- Validate landing, passenger identity, actual travel and arrival separately. Observe cold and warm camera cost without blocking control. Reject late frames and preserve image age, coverage, dialogue privacy and correction handling. Keep old tool names, wire formats and stored records readable.

## Plan

Share decisions and evidence using the existing observation store, action arbiter, world project and task lifecycle. Replace competing local interpretations in the menus, tools, skills, milestones and tests as each new consumer becomes active.

## Verification

Exercise invalidation during actual writes, unresolved attempts across reload, stable and changing destinations, moving companions, imminent danger, explicit limits, temporary edits, contested restoration, inventory direction, reconnect, seat loss, vision under load and dialogue preemption. Compare with the baseline on fresh maps and inspect actual world effects.

## Evidence

The [regression record](../postmortems/0006-minecraft-activity-and-progress.md) links the executable checks. Additional coverage includes [unconfirmed writes](../../bodies/minecraft/tests/unconfirmed.test.ts), [three-dimensional search](../../bodies/minecraft/tests/pure_3d_pathfinding_and_loop_guard.test.ts), [passenger actions](../../bodies/minecraft/tests/passenger_actions.test.ts) and [real browser capture](../../bodies/minecraft/tests/vision_browser.test.ts). The [architecture decision](../decisions/0043-minecraft-activity-and-effects.md) records the ownership boundary.
