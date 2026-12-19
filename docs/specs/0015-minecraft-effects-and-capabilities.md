# Minecraft action evidence, physical consequences and protocol capabilities

Artifact-Version: 1
Status: Approved

The owner designated this contract Approved on 2026-12-19.

## Intent

Keep successful survival play autonomous across worlds and protocol versions. Bound collateral changes and report what an action actually achieved. Keep the host, player pack and server independent of the headless adapter.

## Contract

- Both policy entry points preserve existing actions, successful inputs and outcome fields. Validate action arguments and known connection limits before taking control. Distinguish rejection before submission, no effect, partial effect, unknown effect and confirmed completion. An unrelated update, timeout, cancellation or reconnect cannot confirm an attempt. Keep unresolved effects available for inspection and prevent blind duplicate execution.
- Derive packet support from negotiated connection features and validated encodings. Preserve 1.21.4 behavior, test the 26.1 entity, attack and window paths independently, and isolate unsupported operations. A damaged writer invalidates the affected connection. Reconcile uncertain submissions against fresh observations.
- Body evaluates direct and dependent changes across a route and rechecks at execution. S1 prefers a safe route within the task. Report unavoidable or uncertain collateral effects through existing observations and alarms for S2 to weigh against task scope. Existing explicit protection and survival reflexes remain in force. A decision applies only to its task, world and reviewed effects.
- Preserve confirmed player slots across either direction of window close. Track recovery, consumption, manufacturing and handoff against relevant changes in item identity, quantity, cursor, recipient and world state. Partial and unknown results remain distinct.
- Use real collision geometry along transitions and separate a reachable substitute from requested arrival. Preserve landmark provenance and observation time, book visibility, slot identity and normal range, recipe and station constraints. Keep reads passive and private.
- Keep the wire protocol, stored records and tools backward compatible. Avoid map, plugin or incident-specific policies. No host or pack change is required by this contract.

## Plan

Reuse the existing arbiter, project log, observation store, connection lifecycle and action routers. Share validation, effect handling and world-impact checks across both policy callers. Scope state to the owning lifetime and bound retained evidence.

## Verification

Use paired controls and changed geometry, item identity, order and network conditions. Exercise real encoding and post-action heartbeats, live slot and collision behavior, sequential support removals and the normal and explicitly authorized alternatives. Verify direct and translated sessions separately. Deploy only verified artifacts with matching rollback points.

## Evidence

- [Wire replay](../../bodies/minecraft/tests/wire_effects.test.ts) decodes client frames with and without compression, tests changed slot layouts and checks the next heartbeat. [Attempt recovery](../../bodies/minecraft/tests/project.test.ts) and [interruption](../../bodies/minecraft/tests/hardening.test.ts) cover resumption and duplicate prevention.
- [Physical effects](../../bodies/minecraft/tests/physical_effects.test.ts), [route planning](../../bodies/minecraft/tests/subterranean_mining_engine.test.ts) and [movement geometry](../../bodies/minecraft/tests/pure_3d_pathfinding_and_loop_guard.test.ts) exercise cumulative supports, review invalidation and directional barriers.
- [Window observations](../../bodies/minecraft/tests/inventory_window_arbiter.test.ts), [crafting](../../bodies/minecraft/tests/fast_craft_chest_and_builder.test.ts), [recovery and consumption](../../bodies/minecraft/tests/survival_recovery.test.ts) and [entity placement and handoff](../../bodies/minecraft/tests/raycast_hanging_entities_turn_wakeup_slot_give.test.ts) provide paired success and incomplete-effect cases.
- Isolated Paper 1.21.4 sessions exercised protocol 769 directly and 775 through ViaVersion. Both completed entity interaction and anvil repair, continued through two heartbeats and opened a chest after 37 seconds. A selected map reached the intended frame and, in a separate two-player test, the intended recipient. Tests invoked both policy entry points with controlled requests. This evidence covers the tested translation path and the Body boundary. Native 26.1 servers, third-party plugin behavior and autonomous model choices require separate verification.
