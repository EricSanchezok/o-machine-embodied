# 0033. System-1 Door Navigation, Farmland 0.9375 Physics, 3D Indoor Routing, and Cerebellum Menu Denoising

## Status

Accepted
Class: architecture

## Context and Problem Statement

Live Paper 1.21.4 telemetry (5-hour `body-minecraft` container logs + 512-tick `embodied` black-box trace + Emily Brain timeline) uncovered four root causes of frequent pathfinding stalls and three body-side drivers of wasted remote Cerebellum calls:

1. **System-1 locomotion never opened closed doors (17/20 `Route blocked` events)**: `buildDoorAwareMovements` marked closed hand-openable doors/gates as walkable (`safe=true, physical=false`) relying on `attachDoorNavigationHelper`, which only listens to `path_update` while `pathfinder.isMoving()` is `true`. System-1 `moveContinuously` (`visit:`, `follow:`, `collect:`) executes one-shot `pathfinder.getPathTo(...)` with manual pure-pursuit WASD, so `path_update` never fired and bots walked into closed doors for 4.5s until aborting with `Route blocked`.
2. **Farmland `0.9375`-height wall trap**: Adding `"farmland"` to `movements.blocksToAvoid` and `MOVEMENT_HAZARDS` made farmland impassable whenever A* or `clearStep`/`isPathAheadBlocked` inspected cells around `y = 74.9375` (`Math.floor(74.9375) === 74`, inside the farmland block itself).
3. **20ms A* starvation and 2.5D macro relay misuse indoors**: `PATH_REPLAN_BUDGET_MS = 20` ms and routing `<= 36m` loaded destinations through 4-block-step 2.5D `planMacroTerrainRoute` skipped 1-wide indoor staircases and doorways in multi-story houses.
4. **Slow `move_to` failures (50–59s)**: Floating mid-air targets (`>= 2` blocks above solid ground) still entered `travelToTarget`'s 8-hop recovery ladder instead of failing fast with the ground elevation hint, and unreachable targets burned all 8 hops without a consecutive zero-progress cap.
5. **Body-side Cerebellum waste**: `filled_map` (a passive map with no right-click action) in `HELD_USABLE_ITEMS` caused 93 consecutive `use:filled_map` loops in 76s; unconditional `gait`/`gaze` axes during stationary holds and bed sleep defeated ADR 0042 single-option short-circuiting; and 1-second `despawn_eta_s` / 0.1m far-underground mob distance churn repeatedly busted steady-state continuation.

## Decision Drivers

- Keep one single-source door-opening path shared by both System-1 (`moveContinuously`) and System-2 (`pathfinder.goto`).
- Preserve crop protection without breaking farm navigation (walking flat on farmland never tramples crops in Minecraft; only jumping/falling onto farmland does).
- Keep true 3D voxel A* authoritative for loaded local and multi-story indoor routes (`<= 36m`) while keeping 2.5D macro relays for multi-chunk outdoor travel (`> 36m`).
- Eliminate zero-value menu items, physically impossible axes, and sub-block background telemetry churn while preserving full awake gaze expressiveness and instant hazard visibility.

## Considered Options

1. **Add ad-hoc door retries and longer timeouts** — increase `stallAbortMs` and retry `move_to` on failure.
2. **Fix the physical and structural seams single-track** — hoist shared `openClosedDoorAlongPath`, move `farmland` to soft `+2.5` step preference + `+0.15` stand-Y normalization + anti-sprint-jump guard, bypass 2.5D macro relays for `<= 36m` loaded 3D routes with `65ms`/`140ms` A* budget, add `<5ms` mid-air pre-check & 2-hop zero-progress cap, remove `filled_map` from `HELD_USABLE_ITEMS`, omit physically meaningless `gait` when stationary (and `gait`+`gaze` while sleeping calmly), bucket corpse `despawn_eta_s` to 30s steps, and quantize non-exposed threat distances.

## Decision Outcome

Use **Option 2**:

- Hoist `openClosedDoorAlongPath` in `bodies/minecraft/src/action/skills/primitives/navigation.ts` and invoke it from both `attachDoorNavigationHelper` and `locomotion.ts`.
- Remove `"farmland"` from `blocksToAvoid` and `MOVEMENT_HAZARDS`, add soft `+2.5` `exclusionAreasStep` preference cost, normalize `+0.15` stand-Y in `clearStep`/`isPathAheadBlocked` for `0.9375`-tall walkable surfaces (`farmland`, `dirt_path`, `soul_sand`), and disable sprint-jumping over farmland in `canSprintJump`.
- Keep `<= 36m` loaded destinations directly on 3D voxel A* in both `locomotion.ts` (`65ms` normal / `140ms` recovery budget) and `travel.ts` (with a 2-hop consecutive zero-progress early exit); fast-fail floating mid-air `move_to` coordinates in `action/space.ts` with `suggested_pos` and check block-center arrival distance for non-exact targets.
- Remove `"filled_map"` from `HELD_USABLE_ITEMS` in `projection/menu/world_ops.ts`, omit `gait`/`spacing` when no movable option exists and omit `gait`/`gaze` while `isSleeping && !hasDanger` in `projection/cerebellum_menu.ts`, bucket `recover_corpse` despawn ETA to 30s steps in `projection/menu/survival.ts`, and round non-exposed/far-underground threat distances in `projection/perception_frame.ts`.

## Pros and Cons of the Options

- **Option 1 (Longer timeouts / retries)**: Masks symptoms while keeping doors permanently unopenable in S1, farmland impassable, and 50s hangs intact.
- **Option 2 (Structural single-track fixes)**: Closes every verified pathfinding and menu-noise failure at its root cause with shared helpers, zero backward-compatibility shims, and full backward compatibility for awake standby gaze expressiveness.

## Links

- Prior continuous locomotion & drop collection decision: [0020](0020-minecraft-turn-scoped-s1-s2-yield-continuous-locomotion-and-drop-collection.md)
- Prior 3D mobility & entrapment decision: [0016](0016-minecraft-3d-mobility-entrapment-and-1214-vehicle-protocol.md)
- Companion orthogonal combat decision: [0032](0032-orthogonal-minecraft-combat-primitives-and-survival-boundaries.md)
