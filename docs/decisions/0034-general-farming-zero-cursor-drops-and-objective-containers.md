# 0034 — General Multi-Crop Farming Physics, Zero-Cursor Drops, and Objective Container & Spatial Sign Perception

## Status

Accepted
Class: architecture

## Context and Problem Statement

Live gameplay in `@omachine/body-minecraft` surfaced three recurring field defects:

1. **Multi-crop farming gaps & surface terrace excavation**:
   - `harvestFarmArea` detected entity overlap with `entity.position.floored().equals(entry.pos)`, which is always `false` on sub-full-height soils (`farmland` `0.9375`, `soul_sand` `0.875`, `mud` `0.875`), causing silent replant failures.
   - `plantFarmArea` and `tillFarmland` used `bot.findBlocks(..., count: 160 | 96)` across all matching soil blocks (including already-planted soil), starving large farms of empty spots.
   - `harvestFarmArea` ran a single final drop sweep capped at `.slice(0, 10)`.
   - `findNearbyDrops` computed `dropCell = entity.position.floored()` (landing inside sub-full-height soil so `openSides === 0`) and treated `dyAbs >= 2.5` as `behind_solid_wall: true`, causing System-1 to launch `mine(mode="recover_drops")` and dig dirt holes into open-air terraced farms.
2. **Item `give` / `drop` count mismatches & 15s self-lock**:
   - `giveItemToPlayer` and `dropInventoryItem` called Mineflayer's legacy cursor-based `bot.toss()`, which split stacks onto `selectedItem` and raced Paper 1.21.4 `putSelectedItemRange()` without `stateId` sync — distorting `countInventoryItem()` by the cursor remainder.
   - `ATOMIC_ACTION_SPEC` kept `give.nonLocking = false` and `drop.nonLocking = false`, locking `give` for 15 seconds on any interrupted or `tossed_uncollected` attempt.
3. **Hardcoded warehouse keyword classification & autonomous roadside dumping**:
   - `src/knowledge/categories.ts` (790 lines) hardcoded 10 fixed categories and EN/ZH substring keywords (`"粮"`, `"木"`, `"石"`, `"桶"`, etc.) to power `chest(mode="deposit_sorted")` and `warehouse:deposit_sorted`.
   - Player builds with natural signage (e.g. a roadside bread-sharing barrel reading `"余粮请分享"`) matched single-character substrings and scored `+500` as a food warehouse, while `world_ops.ts` exposed `warehouse:deposit_sorted` during casual follow (`!item`).
   - Simultaneously, `findAttachedContainerLabels` discarded overhead signs when any direct sign existed, collapsed multiple signs into one category guess, ignored anvil-renamed `window.title`, and missed 4th-row header signs above 3-high stacked chest racks, beam-mounted signs, and hanging signs.

## Decision Drivers

- Preserve strict **Agent-Native separation of concerns**: the Body provides 100% objective physical perception and reliable mechanical primitives; the Brain interprets player signs, naming conventions, and storage intent.
- Keep farming and drop physics 100% general across all 4 Java 1.21.4 crop families and all soil heights without crop-specific or building-specific heuristics.
- Eliminate cursor-based inventory races on Java 1.21.4 Paper using native `ClickType.THROW` (`mode = 4`).
- Follow single-track evolution: delete dead hardcoded classifiers and legacy auto-deposit modes cleanly rather than maintaining brittle keyword lists.

## Considered Options

1. **Patch the keyword table and add stall/base exclusion heuristics** — remove single-character CJK keywords from `categories.ts` and block `deposit_sorted` on unmatched signs while keeping `categories.ts` and `warehouse:deposit_sorted`.
2. **Delete hardcoded warehouse classification completely and expose pure objective container + spatial sign perception (Chosen)** — remove `categories.ts` and `deposit_sorted`, expose all attached signs + anvil `custom_name` + single-pass `nearby_signs` in `query(kind="containers")`, upgrade farming/drop physics generally, and switch `give`/`drop` to zero-cursor native `mode = 4` non-locking drops.

## Decision Outcome

Chosen option: **Option 2**.

- **General Farming & Drop Physics**:
  - `farming.ts` introduces physics-true `isEntityOverlappingPlantCell` (player footprint AABB + vertical band covering `farmland` `0.9375`, `soul_sand` `0.875`, `mud` `0.875`, and full-height soils), dynamic `getBlockTopSurfaceY`, shared `plantSeedAtCell` (used by both `harvestFarmArea` and `plantFarmArea`), inline 3D farm-band scans with greedy nearest-neighbor traversal, periodic local + uncapped live-recheck drop sweeps, and decorative `torchflower` soil verification.
  - `sensors.ts` lifts drops on sub-full-height blocks via `resolveDropAirCell` and restricts `behind_solid_wall` strictly to genuinely enclosed pockets (`openSides === 0 || (ceilingBlocked && openSides <= 1)`), while `excavateAndCollectDrops` attempts a fast non-destructive walk before breaking any block.
- **Zero-Cursor Drops & Non-Locking `give`/`drop`**:
  - `inventory_ops.ts` replaces `bot.toss()` with `tossItemStacksSafe`, parking any dirty cursor, greedily dropping exact/full stacks via `clickWindow(slot, 1, 4)` (Ctrl+Q) and final remainders via paced `clickWindow(slot, 0, 4)` (Q) with zero cursor occupancy.
  - `shared/actions.ts` sets `give.nonLocking = true` and `drop.nonLocking = true` (removing the ad-hoc `params.action !== "give"` check in `executor.ts`).
- **Objective Container & Spatial Sign Perception (partially superseding [0018](0018-minecraft-unified-supply-chain-physical-warehouse-and-phased-contraptions.md))**:
  - Deletes `src/knowledge/categories.ts`, `chest(mode="deposit_sorted")`, and System-1 `warehouse:deposit_sorted`; gates `warehouse:audit` on explicit `chest` permission or material shortages.
  - `warehouse.ts` (`observation/read`) preserves every attached sign (`signs[]` with `pos`, `placement`, `facing`, `lines`) without overwriting overhead signs and adds `extractCustomContainerTitle` persisted as `ContainerRecord.customName` when opening anvil-renamed containers.
  - `blocks.ts` + `query.ts` collect every non-empty sign in the scanned region in the same pass and return `nearby_signs` in `query(kind="containers")`, making stacked 3-high chest headers, beam-mounted signs, hanging signs, and aisle boards directly visible to the Brain without hardcoded ownership guesses.
  - `warehouse.ts` (`action/skills/logistics`) restricts `restock` to exact `item_id` matches across known contents, item frames, and uninspected fallback bays.

## Pros and Cons of the Options

### Option 1: Patch keyword tables and add exclusion heuristics
- Good, because `warehouse:deposit_sorted` remains available as a one-click macro.
- Bad, because hardcoded natural-language substring classification remains fundamentally brittle against creative player builds, multi-sign double chests, and stacked racks, and encourages System-1 to guess player storage semantics behind the Brain's back.

### Option 2: Delete hardcoded classification and expose objective container + spatial sign perception (Chosen)
- Good, because it removes 790+ lines of brittle keyword logic, eliminates unsolicited roadside barrel dumping permanently, supports arbitrary warehouse architectures (stacked columns, multi-sign chests, hanging signs, anvil-renamed containers) with zero heuristics, and fixes multi-crop farming and Java 1.21.4 drops at their physical/protocol roots.
- Bad, because depositing loot across multiple themed chests now relies on the Brain reading `query(kind="containers")` and issuing explicit `chest(mode="store", pos, items)` calls (which live telemetry already confirmed is both fast and far more accurate).

## Links

- Partially supersedes warehouse classification in [0018](0018-minecraft-unified-supply-chain-physical-warehouse-and-phased-contraptions.md)
- Complements [0019](0019-minecraft-protocol-native-agriculture-villagers-and-workstations.md), [0025](0025-java1214-inventory-protocol-antiloop-and-situational-judgment.md), and [0033](0033-minecraft-s1-door-navigation-farmland-physics-and-menu-denoising.md)
