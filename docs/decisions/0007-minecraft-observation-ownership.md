# Keep one set of live world data with scoped evidence and bounded history

## Status
Accepted
Class: architecture

## Context and Problem Statement
[0006](0006-minecraft-body-source-follows-pomdp-boundaries.md) separated ingestion, reading, projection and action. Mineflayer already tracks a large active world. Some convenience fields lose ownership or precision and its mutable objects cannot represent past readings.

## Decision Drivers
Keep queries passive, avoid retaining world-sized copies, distinguish incomplete observations from empty results, and allow a later read to explain what changed during an interval.

## Considered Options
1. Reuse current Mineflayer terrain and tracked entities. Keep session-scoped identities, missing server data, detached results and a bounded change journal in the Body.
2. Mirror all chunks and every incoming packet in a second world store.
3. Scan live objects separately whenever a consumer requests a frame.

## Decision Outcome
Choose option 1. Consume correct native facts directly and capture protocol fields at the last lossless point. Share a local observation revision across readers. Distinguish connection, world, registry, entity and window lifetimes. Explicit actions own server refresh. This updates the refresh placement described in [0005](0005-minecraft-orthogonal-three-layer-action-architecture.md) and [0006](0006-minecraft-body-source-follows-pomdp-boundaries.md). The [refresh implementation](../../bodies/minecraft/src/action/inventory_resync.ts) belongs to action. Projection receives one detached observation snapshot. Preserve event ordering even when the displayed cue list is pruned. Large queries have explicit coverage and restart boundaries. Separate local frame numbering from change history.

## Pros and Cons of the Options
1. Bounded extra work on the hot path and verifiable read effects. Requires explicit invalidation, safe copies at read time and honest loss reporting for unretained fields.
2. Easier arbitrary historical inspection, but duplicates mutable terrain and risks retaining authentication or private traffic.
3. Low initial cost, but loses short events, refreshes stale evidence and allows consumers to disagree.

## Links
- [Minecraft observation requirements](https://app.notion.com/p/434d59e86a7481358a3cc50446022ab3)
- [Mineflayer entity metadata handling, 4.39.0](https://github.com/PrismarineJS/mineflayer/blob/4.39.0/lib/plugins/entities.js)
- [Mineflayer inventory synchronization, 4.39.0](https://github.com/PrismarineJS/mineflayer/blob/4.39.0/lib/plugins/inventory.js)
- [Protocol definitions used by this Body](../../bodies/minecraft/package-lock.json)
