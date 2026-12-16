# 0037 — Pure-3D Incremental Pathfinding, Unified Ground-Snap, and Monotonic Ping-Pong Loop Guard

## Status

Accepted
Class: architecture

## Context and Problem Statement

Live multiplayer telemetry on the companion SMP server (2026-12-16) exposed seven interconnected defects in `@omachine/body-minecraft` navigation:

1. **Hidden 40ms `tickTimeout` cap in `mineflayer-pathfinder`'s `getPathTo`**: `locomotion.ts` passed `65ms` / `140ms` budgets to `bot.pathfinder.getPathTo(movements, goal, timeout)`, but `mineflayer-pathfinder` calls `getPathFromTo(...).next()` only once without forwarding `tickTimeout`, silently truncating every 3D A* search at `40ms` and discarding its open heap. Concave obstacles (such as exiting a house through a fenced porch by first walking away from an outdoor east destination) always returned `status: "partial"` ending against a dead-end wall or fence corner.
2. **Unchecked `partial` paths + local-jitter stall detector**: `locomotion.ts` never inspected `route.status` (`"success" | "partial" | "timeout" | "noPath"`) and reset its stall timer whenever `previous.distanceTo(here) > 0.45`, allowing dead-end oscillation to loop for over two minutes without reporting `route_blocked`.
3. **Residual 2.5D macro heightmap dual-track (`planMacroTerrainRoute`)**: [0033](0033-minecraft-s1-door-navigation-farmland-physics-and-menu-denoising.md) kept `<= 36m` targets on 3D A* while leaving `> 36m` targets on the 4-block-step 2.5D column heightmap introduced in [0016](0016-minecraft-3d-mobility-entrapment-and-1214-vehicle-protocol.md). From indoors, a 51m outdoor destination still stepped right across 1-block walls and produced unreachable outdoor relays.
4. **Unsnapped mid-air targets & `until.distance` desynchronization**: Approximate outdoor destinations (floating 1 block above flowers or 4 blocks above terrain) caused `visit:` to walk directly underneath (`horiz = 0m`) and then stall forever while `until.distance` rejected arrival on raw vertical delta; `act(move_to)` only fast-failed `>= 2` blocks floating, missing 1-block flower-top air targets.
5. **Blocked EQS courtesy shifts failing `follow:<player>`**: `locomotion.ts` silently cancelled blocked `ambientStepActive` micro-steps, but let blocked `politeShiftActive` / doorway courtesy shifts fail `follow:<player>` with `Route blocked`.
6. **Spurious `approach:<player>` no-op loops**: `projection/menu/social.ts` offered `approach:<player>` even when already within talking distance (`<= 2.6m`), causing repeated 50ms no-op completions and false `activity_stalled` escalations.
7. **Python toolkit standability mismatch**: `skills/minecraft-ops/scripts/mc_toolkit.py` classified 1.5-block-tall fences/walls and non-tulip flowers (`oxeye_daisy`, etc.) as `is_solid_footing = True`, misleading agent workspace BFS scripts into targeting fence tops and air cells above flowers.

## Decision Drivers

- **Single-track pure 3D**: eliminate all 2.5D heightmap routing code rather than raising thresholds or adding heuristic indoor detectors.
- **Zero event-loop freezes**: keep every individual A* slice `<= 30ms` inside the 50ms locomotion tick while allowing multi-tick heap continuation for complex 3D detours.
- **Multi-story fidelity**: preserve exact `y` for valid upper-floor targets (balconies, lofts, ladders) while transparently snapping genuinely floating/buried loaded targets.
- **Zero false aborts on U-shaped detours**: fast-fail dead-end ping-pong oscillation without ever aborting a bot walking monotonically down a valid `"success"` detour path.
- **Strict POMDP boundaries**: keep `locomotion.ts` under the 960-line architecture ceiling and share read-only target resolution cleanly from `observation/read/terrain_graph.ts`.

## Considered Options

1. **Raise the 2.5D macro threshold (e.g. `36m -> 80m`) and patch `getPathTo` timeout.**
2. **Delete the 2.5D macro heightmap dual-track entirely; adopt multi-tick incremental pure-3D A* (`getPathFromTo`), single-source 3D standable target resolution, and a detour-safe net-progress loop guard.**
3. **Run synchronous `500ms` blocking A* inside `locomotion.ts`.**

## Decision Outcome

Chosen option: **Option 2**.

- **Removed 2.5D macro routing (`observation/read/terrain_graph.ts`)**: deleted `planMacroTerrainRoute`, `sampleLoadedColumn`, and all `MacroTerrain*` types/exports. Replaced them with two pure-3D read-only primitives:
  - `resolveStandableTarget(bot, origin, rawTarget, options)`: preserves exact `y` when the loaded target cell is already standable (`isStandableCell`), vertically snaps loaded floating/buried targets within `±12` blocks (and optional 8-neighbor ring for `travel`), and projects a loaded 3D frontier hop (`<= 56m`) **only** when the destination chunk is genuinely unloaded (`!bot.blockAt(cell)`).
  - `detectForwardWaterCrossing(bot, origin, destination)`: lightweight (`<0.2ms`) corridor probe exclusively for auto-boat deployment across `>= 20m` water/ice spans in `travel.ts`.
- **Multi-tick incremental 3D A* & loop guard (`action/skills/mobility/path_planner.ts`, `locomotion.ts`, `travel.ts`)**:
  - `Incremental3DPathPlanner` drives `bot.pathfinder.getPathFromTo(..., { timeout: 450|750, tickTimeout: 30 })` across 50ms frames without discarding the open heap, inspects `route.status`, and accepts timed-out partial paths only when net goal distance improves by `>= 2.0m` (`>= 0.75m` within 4m).
  - `GoalProgressGuard` fast-aborts after 2 consecutive blocked/non-progress plans (`< 1.5s`) or `8.5s` without net goal progress on non-complete paths while preserving valid U-shaped detours advancing monotonically along a `"success"` 3D path.
  - `locomotion.ts` silently cancels blocked `politeShiftActive` / doorway courtesy shifts (`courtesyStepActive`) with a 2.5s EQS backoff so `follow:<player>` never falsely reports `Route blocked`.
  - `travel.ts` navigates directly in pure 3D for all loaded destinations (`<= 64m`), projecting a loaded frontier only when unloaded or `> 64m`.
- **Unified ground-snap & menu/action alignment**:
  - `observation/read/snapshot.ts` resolves snapped `assignmentParams.destination` once into `snapshot.resolvedDestination` (only when loaded & snapped), consumed identically by `policy/cerebellum/option_history.ts` (`until.distance`) and `projection/menu/{context,mobility}.ts` (`visit:` / `isAlreadyAtPoint`).
  - `action/space.ts` (`executeMoveToAction`) fast-fails (`< 5ms`) any `>= 1`-block floating non-fluid/non-climbable target with `suggested_pos` and clarifies unjumpable 1.5-tall fence/wall supports.
  - `projection/menu/social.ts` gates `approach:<player>` on `distance_m > 2.6 || |height_diff| > 1.5` and `away:<player>` on `distance_m < 10.5`.
- **Workspace toolkit parity (`skills/minecraft-ops/scripts/mc_toolkit.py`)**: aligned `PASSABLE_NAMES`, `PASSABLE_SUFFIXES`, and `is_solid_footing` with real Minecraft collision semantics (rejecting fences, walls, gates, doors, and all vanilla flowers as solid footing) and added `VolumeGrid.is_standable()`.

## Pros and Cons of the Options

### Option 1 — Raise 2.5D threshold and patch `getPathTo`

- Good, because minimal diff.
- Bad, because any `> 80m` route starting indoors still jumps across walls via 2.5D columns, and `getPathTo` still enforces a hidden 40ms `tickTimeout` cap.

### Option 2 — Pure-3D incremental A*, unified target resolution, and monotonic loop guard (Chosen)

- Good, because one single 3D navigation path handles interiors, fenced porches, multi-story floors, and long outdoor routes identically without dual-track drift.
- Good, because 30ms slices keep Mineflayer physics, keepalives, and chat completely responsive while expanding 12–20x more 3D voxels than the old 40ms single-shot cap.
- Bad, because very long (`> 100m`) loaded routes with dense obstacles may pause up to ~0.8–1.2s at the start of a segment while incremental A* converges.

### Option 3 — Synchronous 500ms blocking A*

- Good, because simple single-call code.
- Bad, because blocking Node's event loop for 500ms stalls 20Hz Mineflayer physics ticks, server keepalives, and real-time voice/chat callbacks.

## Links

- Supersedes the 2.5D macro heightmap routing portion of [0016](0016-minecraft-3d-mobility-entrapment-and-1214-vehicle-protocol.md) and [0033](0033-minecraft-s1-door-navigation-farmland-physics-and-menu-denoising.md).
- Implementation: `bodies/minecraft/src/observation/read/terrain_graph.ts`, `bodies/minecraft/src/action/skills/mobility/path_planner.ts`, `bodies/minecraft/src/action/skills/mobility/locomotion.ts`, `bodies/minecraft/src/action/skills/mobility/travel.ts`, `bodies/minecraft/src/observation/read/snapshot.ts`, `bodies/minecraft/src/policy/cerebellum/option_history.ts`, `bodies/minecraft/src/projection/menu/mobility.ts`, `bodies/minecraft/src/projection/menu/social.ts`, `bodies/minecraft/src/action/space.ts`, `bodies/minecraft/skills/minecraft-ops/scripts/mc_toolkit.py`.
