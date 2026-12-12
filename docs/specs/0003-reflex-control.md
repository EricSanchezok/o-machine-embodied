# Local protection and Minecraft breathing reflex

Artifact-Version: 1
Status: Approved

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
Pending implementation. See the [observation baseline](0002-minecraft-observation.md) and [S0 design](https://app.notion.com/p/434d59e86a7481d1bb2bce84b7550ac1).
