# 0001. Minecraft construction stalled on a correctly closed door

Artifact-Version: 1

## Executive summary

A survival build repeatedly tried to repair a correctly placed door. Blueprint state strings and game booleans described the same state, but the comparison treated them as different. Tests had used matching types on both sides. A separate reconnection defect surfaced during diagnosis. A reliable completion check requires a stable owner and agreement between independent world evidence and the saved plan.

## Summary

The companion stalled partway through a two-storey build on a test plot. A later reconnection opened a different project record for the same account. The companion reconstructed the design and ultimately matched every cell. Eight off-plan blocks remained outside its tracked cleanup. The operator restored the plot from the baseline after the exercise.

## Timeline

1. On 2026-12-15 the server save showed a closed door while the builder reported a state discrepancy.
2. Normalising state values allowed construction to advance. During subsequent local restarts the account lost its association with the first work record.
3. After stabilising the identity, a later reconnect resumed the active revision. Independent comparison found all 871 intended cells and additional blocks outside that set.

## Root cause

The builder compared values across serialization boundaries using strict equality. It could also treat a reversible open state as a placement failure. In a separate path, project identity included a player-list UUID that could be absent at spawn. Fixtures always attached the same identity before opening a project. Replacing a project does not establish ownership of earlier temporary work.

## Guardrails

- [Spatial evidence tests](../../bodies/minecraft/tests/spatial_evidence.test.ts) exercise string and boolean door states, in-place interaction and deferred support removal.
- [Project tests](../../bodies/minecraft/tests/project.test.ts) reopen before and after player-list updates and isolate different login identities.
- [Field checks](../../bodies/minecraft/tests/test_mc_toolkit.py) surface unexplained changes for review. Known temporary work and unowned changes have distinct outcomes.
