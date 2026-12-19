# Minecraft effects outside the requested action

Artifact-Version: 1

## Executive summary

A tunnel through a working structure displaced components outside the reported excavation count. Separate interaction failures left a connected player unable to send later packets. Tests exercised intended actions and successful local calls, leaving indirect block loss and real serialization uncovered. We now check consequences at the physical boundary and verify the next operation on a real packet stream.

## Summary

The second excavation reported 16 direct removals. Server records contained 21 removals. Five comparators depended on the removed supports. Ordinary navigation already disabled digging. A separate explicit tunneling action chose the route.

Real packet replay also exposed incompatible fields for entity interaction and inventory clicks. This explains a reproducible path to a broken outgoing stream. Historical timeouts without packet traces cannot all be attributed to that mechanism.

## Timeline

- On December 19, 2026, two excavations affected a storage and routing structure. During the second, the agent switched from walking to a tunnel after several movement failures.
- A later review compared the server block history with recorded actions and a reconstruction from local terrain. Accounting for support loss reconciled the reported and observed counts.
- Isolated replays exercised alternate routes, compressed and uncompressed packet streams, delayed inventory changes and interrupted actions.

## Root cause

The planner evaluated removals independently. The executor skipped positions that had already become air. Both treated the explicit dig list as the full footprint of the action. Existing protection could exclude the dependent cell while still admitting its support.

Mock writers accepted packets even when the negotiated serializer could not encode them. Local operation completion, inventory prediction and receipt by another player were also treated as interchangeable in some paths. A successful call could therefore advance the controller when the intended effect remained unknown.

## Guardrails

- [Excavation routes](../../bodies/minecraft/tests/subterranean_mining_engine.test.ts) and [physical consequences](../../bodies/minecraft/tests/physical_effects.test.ts) cover alternative routes, sequential supports, protection, one-time review and changed references.
- [Wire replay](../../bodies/minecraft/tests/wire_effects.test.ts) checks decoded fields and a later heartbeat on both protocol families.
- [Window changes](../../bodies/minecraft/tests/inventory_window_arbiter.test.ts), [crafting](../../bodies/minecraft/tests/fast_craft_chest_and_builder.test.ts) and [world project recovery](../../bodies/minecraft/tests/project.test.ts) cover acknowledgements, insufficient output and interrupted writes.
