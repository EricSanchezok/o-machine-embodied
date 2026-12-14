# 0028 — Dual-Brain Stage Cadence, Pure-Voxel Barrier Accessibility & Unbiased S1 Menus

## Status

Accepted
Class: architecture

## Context and Problem Statement

After shipping [0027](0027-unified-3d-tactical-terrain-combat-and-footwork.md), an architectural audit of `@omachine/body-minecraft` and `extensions/embodied` exposed two coupled failure modes when playing inside enclosed shelters or switching dynamically between indoor chores and outdoor combat:

1. **Over-tight hard-coded S1 menu steering & through-wall threat fabrication**:
   - `observation/read/threats.ts` inferred `targeting_player` from through-wall Euclidean distance (`<= 7.5 m`), and `evaluateActiveDanger` promoted any through-wall mob within `<= 8.5 m` into `immediateThreats` and `hasDanger`.
   - `projection/menu/context.ts` toggled an `activeCombatFocus` state-machine switch that hid all everyday options (`explore`, `chest`, `furnace`, `craft`, `mine`, `collect`, `interact`), while option labels used imperative shouting (`URGENT:`, `[attacking <player> — peel/assist!]`).
   - `action/skills/combat/combat.ts` allowed `allowOpenClosedDoors: true`, causing S1 to push open a closed safe-house door and charge outside whenever a zombie walked within 8 m of the exterior wall.
   - Non-combat builders (`projection/menu/world_ops.ts`) similarly over-clamped doors, night beds, utility held tools (`water_bucket`, `ender_pearl`, `wind_charge`), essential gear crafts, and low-stock chest restock during build/gather modes.
2. **Starved Brain (S2) spatial awareness & silent `ttl_secs` expiration**:
   - `projection/brain_view.ts` (`observe`) and `server_status` omitted `tactical_footing`, `nearby_doors`, `sky_light`, `depth_band`, and `threats[].access`, leaving the high-IQ Brain blind to indoor enclosure, closed doors, and 3D terrain footing.
   - In `o-machine`'s `extensions/embodied`, `handle_directive_expired` silently reverted explicit Brain `ttl_secs` stage directives to `default_activity` without notifying Brain, breaking 30–60s tactical check-ins.

## Decision Drivers

- Keep zero hardcoded house/base/village/biome classifiers — distinguish indoor barrier safety from outdoor corner ambushes purely by 3D voxel geometry and live door `open` blockstate.
- Return decision authority to the Brain (30–60s tactical stage directives backed by rich longitudinal facts) and Cerebellum (unbiased neutral menus backed by physical facts), instead of hand-coding `if (combat)` option hides or `URGENT:` probability nudges.
- Apply calibrated loosening without over-correcting: preserve pure-physics 3D sensors, 20 Hz motor execution, and O(1) structural batching (`warehouse:*`, `farm:harvest_mature`, `build:advance`, `mine_vein`) so menus stay naturally concise without state-machine clamps.
- Enforce `agent-native-surface` Law #2 (zero unexecutable dead options: never emit `defend:<id>` against a sealed-wall mob while autonomous combat pursuit refuses to open closed doors).

## Considered Options

1. **Option A — Add a house/base classifier to suppress indoor alarms**: Fragile heuristic that fails on caves, boats, glass towers, custom builds, or open doorways.
2. **Option B — Pure-voxel barrier accessibility (`direct_los` | `open_path` | `blocked_by_barrier`), delete `activeCombatFocus` & `URGENT:` labels, loosen non-combat clamps, enrich Brain views, and enable non-halting `ttl_secs` Brain wakeups** (chosen).
3. **Option C — Keep `activeCombatFocus` and only patch the `<= 8.5 m` distance threshold**: Leaves S1 over-steered by hand-coded switches and leaves Brain blind to footing/doors and unable to run 30–60s tactical stages.

## Decision Outcome

Chosen option: **Option B**.

- **Pure-voxel 3D barrier accessibility (`observation/read/tactical_terrain.ts`, `threats.ts`, `snapshot.ts`, `reflex.ts`)**:
  - Added `< 0.18 ms` 4-connected 3D voxel BFS `hasOpenPathWithoutBarrier` (respecting solid walls, glass, fences/walls, and exact `open === true` door/trapdoor/fence-gate blockstate).
  - Every `HostileInfo` now reports `access: "direct_los" | "open_path" | "blocked_by_barrier"` and `pos`. `targeting_player` requires either a confirmed attack event or unobstructed physical access to that player.
  - `evaluateActiveDanger` no longer promotes `blocked_by_barrier` mobs via Euclidean distance; `blocked_by_barrier` threats remain truthfully visible in `state.threats` and `summary_text` (`behind_barrier: ...`) without raising false danger alarms.
  - S0 creeper/phantom shield brace checks unobstructed line-of-sight (`hasLineOfSightBetween`).
- **Calibrated loosening & unbiased S1 menus (`projection/menu/*`, `perception_frame.ts`, `cerebellum_menu.ts`, `combat.ts`)**:
  - Deleted `activeCombatFocus` and all combat-mode option hiding (`suppressOffTask*` combat branches).
  - Replaced `URGENT:`, `SWELLING!`, and `peel/assist!` option shouting with calm, factual physiological and geometric labels.
  - Loosened non-combat clamps in `world_ops.ts` so doors, night beds, utility held tools (`water_bucket`, `ender_pearl`, `wind_charge`, etc.), essential survival/gear crafts, and low-stock chest restock stay accessible during gather/build/travel without reintroducing Cartesian option floods.
  - Changed `engageHostileBurst` to `allowOpenClosedDoors: false` so autonomous combat pursuit traverses open doorways naturally but never unilaterally opens closed shelter doors.
- **Brain situational parity & 30–60s tactical stage cadence (`brain_view.ts`, `tool_connection.ts`, `SKILL.md`, `cerebellum_guidance.ts`, plus `o-machine/extensions/embodied`)**:
  - Exposed `tactical_footing`, `nearby_doors`, `depth_band`, `light_level`, `sky_light`, `stations`, `threats[].access`, `threats[].pos`, and `directive_ttl_remaining_s` to Brain (`observe` & `server_status`).
  - Updated `SKILL.md` to teach crisp 30–60s `ttl_secs` tactical stage directives in fluid situations, paired with `o-machine`'s non-halting `directive_expired` Brain wakeup and `<embodied_session>` `directive_mode` / `ttl_remaining_s` visibility.

## Pros and Cons of the Options

- **Option A**: Rejected — heuristic room/house detection breaks on open doorways, non-standard shelters, and caves.
- **Option B**: Pure voxel physics with zero room heuristics; Brain gains full spatial/door visibility and reliable 30–60s stage reassessment; S1 keeps full everyday choices indoors and outdoors without verbal shouting. Trade-off: removing `activeCombatFocus` exposes more everyday options during open-field combat, making S1 decision quality depend cleanly on Brain directive clarity and physical facts (measured directly in live Dual-Brain benchmarks).
- **Option C**: Rejected — retains hand-coded menu clamps and leaves the Brain side of the Dual-Brain loop starved.

## Links

- Supersedes the `activeCombatFocus` menu-pruning and `URGENT:` label-shouting portions of [0027](0027-unified-3d-tactical-terrain-combat-and-footwork.md).
- Paired with `o-machine` `extensions/embodied` non-halting `directive_expired` stage wakeup (`escalation_dispatch.rs`, `observe.rs`).
