# Unfinished approaches and missing action feedback

Artifact-Version: 1

## Executive summary

An agent stopped short of its destination for over twelve minutes without learning that progress had stopped. The movement menu and the completion check used different distances. Tests exercised each in isolation. A shared goal measurement and a timer for unmet stationary travel now connect what the agent can do with the evidence it needs to recover.

## Summary

In the same session, a player-visible document was recorded but the command returned no text. A workbench attempt reported an inconsistent grid and suggested inspecting a window that had already closed. The controller could not reliably use either observation to choose its next action.

## Timeline

- On December 19, 2026, the controller encountered blocked routes while navigating indoors. A later approach stopped 2.03 blocks from a destination with a 1.5-block tolerance.
- From 15:32:54 to 15:45:35 in Shanghai, 419 consecutive decision records held position. The agent subsequently took over and returned downstairs in short steps.
- A local replay reproduced the missing option on level terrain too. Separate inventory simulations showed that delayed full-window updates can cause duplicate deposits or unconfirmed output. A subsequent live retry captured a pickup with no cursor message followed by input updates, repeated result previews and interleaved full-window corrections. A different recipe reproduced duplicate deposits with that sequence.
- After one successful round trip, another ascent stopped 1.89 blocks from a target with a 1.5-block tolerance. The agent received a stall report. Two captures of the same terrain differed by one collision shape. Replaying the new capture reproduced the stop at the exact lower tread.

## Root cause

The menu used a horizontal block-center threshold and a separate height tolerance. Movement used another stop rule. Completion used the three-dimensional distance to the assigned point. A valid hold could continue indefinitely without generating a finished action or a failure notification.

The route planner assumed that a small rise could be taken directly. It also skipped waypoints based on proximity or projection alone. At an inside corner both shortcuts can intersect an obstacle while the original turn is clear.

The command receipt exposed only textual replies. The crafting client treated silence on pickup as evidence about later transfers. It could resume on a result preview while the carried stack was still in transit. Clearing the workbench erased the agent's view of the initial discrepancy.

## Guardrails

- [Movement and progress tests](../../bodies/minecraft/tests/pure_3d_pathfinding_and_loop_guard.test.ts) pair option availability with actual arrival, stationary alerts, stepped support and headroom. A raised landing and a flat turn against ordinary walls both require keeping a clear intermediate step.
- [Window replay](../../bodies/minecraft/tests/crafting_round_trip.test.ts) separates the server inventory from client prediction, varies the update order and blocks further deposits on unexplained loss.
- [Command receipts](../../bodies/minecraft/tests/dialogue_guard.test.ts) check fresh event references, privacy and world changes.
