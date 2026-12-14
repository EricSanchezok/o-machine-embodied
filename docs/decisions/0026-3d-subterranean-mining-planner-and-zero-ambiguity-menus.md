# 0026 — Baritone-Grade 3D Subterranean Mining Planner, Survival Reach Decoupling & Zero-Ambiguity Underground Menus

## Status

Accepted
Class: architecture

## Context and Problem Statement

Live survival sessions in multi-level underground mines revealed that over 90% of autonomous System-1 mining steps were wasted colliding with solid rock or unreachable drops:

1. **Legacy 2D horizontal tunneling (`tunnelSafelyToward`)**: The previous tunnel helper in `action/skills/logistics/harvest.ts` could only carve flat `dy = 0` corridors up to 8 blocks long without bridging, staircase ascent/descent, lava rerouting, or overhead gravel collapse handling — stranding the bot whenever target veins lay several strata below or above.
2. **Extended reach trapping drops in sealed pockets**: Servers configured with extended `block_interaction_range` (e.g., `12.0 m`) are ideal for high-speed blueprint building and clearing, but allowing non-`clear` survival ore mining to break blocks through 8 layers of solid rock without unobstructed line of sight trapped `raw_iron` drops inside sealed underground stone pockets.
3. **Underground menu ambiguity & ghost `recover_corpse`**: Underground menus still emitted all 8 `explore:<dir>` headings directly into solid rock walls, walking `collect:<id>` options toward sealed-cavity drops, uphill surface `visit:*` goals that plain pathfinding could not climb, and redundant single-block `mine:<ore>:*` alongside `mine_vein:<ore>`, inflating menu entropy. Separately, `recover_corpse` marked `store.lastDeath.recovered = true` only in memory without calling `WorldProject.remember()`, and `WorldProject.open()` restored `record.death` unconditionally, causing ghost corpse runs to resurrect after restarts.

## Decision Drivers

- Keep strict POMDP layering (`observation/read/*` pure read-only planning; `projection/menu/*` zero live-world calls; `action/skills/logistics/*` interruptible execution; zero circular imports; every business file `<= 960` lines).
- Preserve full extended server `block_interaction_range` for building (`place`, `build:advance`) and demolition (`mine(mode="clear")`) while guaranteeing collectible drops during survival mining.
- Produce human-walkable 1:1 3-block-headroom staircases with proactive lighting, strict 6-face lava protection, player-structure/teammate protection, and real-time combat interruption yield.
- Eliminate dual-track mining paths by deleting legacy 2D `tunnelSafelyToward` outright.

## Considered Options

1. **Option A — Patch `tunnelSafelyToward` with ad-hoc vertical digging heuristics and rely on Brain blueprints for all mining**: Fragile around lava/gravel/ravines, forces Brain to manually calculate underground coordinates, and leaves underground S1 menus noisy.
2. **Option B — Pure read-only 3D subterranean A* planner (`observation/read/subterranean_planner.ts`) + interruptible 3D mining motor (`action/skills/logistics/subterranean_miner.ts`) + survival reach decoupling + zero-ambiguity underground menu projection & `recover_corpse` persistence (Selected)**: Single clean mainline across Observation, Projection, and Action.

## Decision Outcome

Chosen option: **Option B**.

1. **Pure 3D subterranean A* planner (`observation/read/subterranean_planner.ts`) & static mining helpers (`knowledge/mobility.ts`)**: Binary-heap 3D A* (`<= 4000` expansions, `2–12 ms`) unifies four underground goals (`reach_block`, `reach_cell`, `reach_surface`, `reach_y`) with 1:1 3-high walkable staircases (`stair_down`, `stair_up`), horizontal `drift`, safe open-air `drop_2`, existing ladder reuse, non-flammable solid-block `bridge` (`cobblestone`, `cobbled_deepslate`, `terracotta`, etc. — never `scaffolding`/`sand`/`gravel`), strict 6-face lava exclusion, player-structure and teammate-footing protection, and dynamic tool-tier checks.
2. **Interruptible 3D mining motor (`action/skills/logistics/subterranean_miner.ts`)**: Replaces legacy `tunnelSafelyToward` in `harvest.ts` with `excavateToTarget`, `excavateAndCollectDrops`, `excavateToSurface`, and `maybePlaceMineTorch`, adding per-step combat/damage yield, live lava-plug + replan (`<= 3` replans), safe stand-back overhead gravel collapse, solid bridging, proactive torch lighting (`skyLight < 6` and `light <= 3` or every 6 steps), and auto expendable pickaxe replenishment. Exposed via two first-class `mine` modes (`recover_drops`, `tunnel_surface`) in `action/space.ts`, `action/dispatch_world.ts`, and `interface/handshake.ts`.
3. **Survival vs demolition reach decoupling (`action/skills/primitives/blocks.ts`)**: `mine(mode="clear")` and building retain full dynamic `getBlockInteractionRange(bot)`, while survival harvesting enforces `<= 5.0 m` reach and unobstructed `readSight(bot, center, true)` line of sight so drops are never sealed inside solid rock.
4. **Zero-ambiguity underground menus & ghost `recover_corpse` persistence**:
   - `observation/read/sensors.ts` adds `< 0.02 ms` `readBlockedCompassDirections` (2-range solid rock wall check) and `behind_solid_wall` drop annotation; `observation/read/resources.ts` upgrades `scanOreVeins` to zero-allocation `scanMatchingBlockNamesFast` and adds `scanOreVeinsCached` wired via `knowledge/resources.ts` (`extractRequestedOreBlocks`) and `observation/read/snapshot.ts`.
   - `projection/menu/mobility.ts` hides dead-end solid-wall `explore:*`, offers `return_surface` (`mine(mode="tunnel_surface")`) underground, and suppresses doomed uphill surface `visit:*` traps; `projection/menu/social.ts` replaces `behind_solid_wall` `collect:<id>` with a single `excavate_drops:<coord>`; `projection/menu/world_ops.ts` surfaces top 1–2 deep `mine_vein:<ore>` options and suppresses redundant single-block `mine:<ore>:*` and ambient rock clutter.
   - `interface/project.ts` skips restoring `record.death` when `record.death.recovered === true`, and `interface/adapter.ts` persists `project.remember(store)` immediately upon `recover_corpse` completion.

## Pros and Cons of the Options

### Option A (Ad-hoc 2D patch + Brain micro-management)
- Good: Minimal initial diff.
- Bad: Fails on multi-strata veins, lava pockets, overhead gravel, and ravines; leaves 90%+ underground S1 wall-collision waste intact.

### Option B (3D A* planner + 3D motor + zero-ambiguity underground projection)
- Good: Clean single mainline obeying POMDP boundaries; handles arbitrary 3D underground topology safely; keeps underground menus compact (`<= 20` options) and unambiguous; preserves 12 m building/demolition speed while guaranteeing 100% collectible survival mining drops.
- Bad: Adds two cohesive modules (`subterranean_planner.ts`, `subterranean_miner.ts`) that must stay synchronized with 1.21.4 block/tool metadata.

## Links

- [ADR 0016](0016-minecraft-3d-mobility-entrapment-and-1214-vehicle-protocol.md)
- [ADR 0018](0018-minecraft-unified-supply-chain-physical-warehouse-and-phased-contraptions.md)
- [ADR 0023](0023-minecraft-single-pass-chunk-scanner-and-1214-sneak-protocol.md)
- [ADR 0025](0025-java1214-inventory-protocol-antiloop-and-situational-judgment.md)
