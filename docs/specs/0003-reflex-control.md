# Local protection and Minecraft breathing reflex

Artifact-Version: 1
Status: Implemented

The owner approved the S0 implementation and acceptance plan on 2026-12-12, including explicit transfer of lava escape selection to the Cerebellum.

## Intent
A local controller can provide bounded, non-tactical protection while respecting manual control, existing progress and a single actuator owner. Keep game details inside Minecraft.

## Contract
- Follow om-body/0-beta across Python and TypeScript. Local authority changes invalidate earlier decisions. Stops, manual takeover and disconnect revoke outstanding remote execution. Local protection on disconnect requires an explicit declaration and an unlocked Body.
- Retain self-specific air updates and inspect only the local collision volume. Missing, stale or unrelated evidence cannot authorize a reflex. Do not refresh facts by reading them.
- Only imminent air loss and a known short clear ascent may trigger automatic movement. Stop immediately on exit, cancellation, obstruction, lost evidence, timeout or lack of progress. Do not repeatedly seize control for the same exposure. Report observed recovery separately.
- Navigation owns traversal. Gear changes and escape routes require decisions. Remove pickup callbacks and proximity-based tactical preemption. Keep lava escape as an explicit option.
- Interrupted work cannot issue later inputs. Keep the cause and unconfirmed effects available after control is returned.

## Plan
Align SDKs and adapters, extend passive evidence, project local geometry, then implement the bounded policy and cancellable action. Replace earlier behavior in a single production path.

## Verification
Run SDK and adapter suites, a continuous simulation, clean Paper worlds with and without plugins, independent baseline and controlled response comparisons, and a passive authenticated remote sample. Use no live model for these checks.

## Evidence
- [Breathing and geometry tests](../../bodies/minecraft/tests/reflex.test.ts) cover water depth, unloaded cells, partial collisions, upward progress, timeout, stale evidence and explicit release. [Motor tests](../../bodies/minecraft/tests/action_interruption.test.ts) cover stale continuations, gear changes and landing checks.
- [Python](../../sdks/python/tests/test_sdk.py) and [TypeScript](../../sdks/typescript/tests/runtime.test.ts) exercise transport admission and takeover during camera reads. A local LIBERO simulation stopped a 25-step chunk at step 3 with a pending camera request. An old source frame produced no steps after release, including with the new control revision.
- Paper 1.21.4 with and without plugins. Start in a one-cell shaft with feet at Y=65, air at 300 ticks and two source blocks above the floor. Read the full perception repeatedly at low air. Both worlds produced 10 of 10 recoveries at the calibrated threshold, with zero damage. Repeat with stone or ice over the water, only the feet wet, or a task already moving up. No automatic ascent in these controls. The deep-column check in the observation suite now expects accurate air loss and no short ascent.
- On both worlds, interrupt a live ascent by placing a ceiling, teleporting or taking manual control. Confirm key release and check the next frame. On an unlocked controller disconnect only local protection continues. While held, no jump occurs. Nearby gear, a closed door and a stationary threat generated no automatic movement. A selected route opened the door once. A selected lava escape ended on the adjacent dry ledge.
- A separate authenticated, interlocked, read-only Body exercised all 13 queries on the remote server. Position, health and list membership matched the console. With no initial self air packet the result was explicitly unknown. The temporary registration was removed. No live model or physical robot was used.

See the [observation baseline](0002-minecraft-observation.md) and [S0 design](https://app.notion.com/p/434d59e86a7481d1bb2bce84b7550ac1).
