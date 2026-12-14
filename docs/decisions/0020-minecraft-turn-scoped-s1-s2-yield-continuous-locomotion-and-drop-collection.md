# 0020 — Minecraft Turn-Scoped S1/S2 Coordination, FIFO Brain Queue, Continuous Pure-Pursuit Locomotion, Tier-0 Drop Collection, and Physical-Fact Denoising

## Status

Accepted
Class: architecture

## Context and Problem Statement

Live end-to-end companionship sessions against Shanghai Paper 1.21.4 SMP (`711` Brain events and `512` `jev-latest` ticks) revealed four interacting Body-side defects alongside the OMS-side Turn-Scoped Yield and `Release` parity gaps (see `o-machine` ADR 0042):

1. **Same-turn `Control changed` self-sabotage and concurrent `act` collisions**: `BodyArbiter` called `this.control.invalidate()` on every Brain action start/end (`owner !== "cerebellum"`), bumping `control.revision` mid-turn and causing Brain's own concurrent Tool #2 in the same turn (e.g. `equip×4`, `chat + move_to`, `equip + server_status`) to fail with `"Control changed"`, while `runBrainAction` rejected overlapping physical calls instead of serializing them cleanly. Meanwhile `sdks/typescript/src/transport.ts` blocked `read_only` tools during `control.held` and gated non-physical tools (`chat`, `pin_waypoint`, `update_project`, `design_blueprint`) on motor `control_revision`.
2. **Stutter sprint-stop-sprint locomotion**: `moveContinuously` discarded the A* path after selecting a single `waypoint` and only replanned every `250ms` (`20ms` timeout). At `5.6 m/s` sprint speed the bot overshot 1-block uphill waypoints in `180ms`, triggering a `|relative| > 1.15 rad` emergency brake until the next replan. Companion `follow` also inserted a hard brake inside `3.0–6.8m` while the partner was walking, toggled sprint at a jittery `10.5m` threshold without hysteresis, and `explore:<dir>` hard-stopped every `7m`.
3. **Uncollected drops after mining and forestry**: `harvest.ts`'s `sweepNearbyDrops` treated `distanceTo <= 1.2m` as "already picked up" (leaving drops sitting outside Minecraft's true `1.0m` horizontal pickup radius), lacked per-entity attempt caps (allowing one leaf-perched drop to starve the rest), lacked fall-settle waiting for tall/Timber trees, had no 1-block-tall ore-alcove headroom recovery or incremental/`finally` vein sweeps, and left single-block `mineTargetBlock` with no drop pickup.
4. **Menu physics noise (without hardcoded intent pruning)**: S1 menus emitted `<1.8m` foot-level `visit:<pos>` options, dry-land `extinguish_self` when carrying no water bucket and far from water, buried/unreachable veins, unmapped drop names (`params.material = "raw_iron"` vs `iron_ore`), duplicate block `approach:<coord>` alongside `interact:<block>:<coord>`, and bulk mining rubble `give:<player>:<block>` spam.

## Decision Drivers

- Keep `control.revision` strictly faithful to genuine authority/safety boundaries (remote control, disconnect, interlock, and reflex preemption) rather than Brain's own tool executions.
- Preserve every legal social and dynamic capability option in S1 menus (zero hardcoded intent-based pruning); suppress only objective physical impossibilities and pure duplicates.
- Maintain strict Tier-0 unidirectionality (`action/skills/primitives/*` never imports higher-tier skill directories) and the 960-line per-module ceiling enforced by `tests/architecture.test.ts`.
- Keep the operational manual (`bodies/minecraft/SKILL.md`) concise and high-signal so Brain issues short 1–2 sentence single-focus directives instead of multi-branch essays.

## Considered Options

1. **Protocol-aligned SDK gating + FIFO `BodyArbiter` + persistent pure-pursuit locomotion + Tier-0 `collectNearbyDrops` + pure physical denoising (Selected)**
   - Add optional `non_actuating_tools` to `om-body/0-beta` (`protocol/`, `sdks/typescript`) so `read_only` tools bypass `control.held`/`control_revision` and `non_actuating_tools` (`["chat", "pin_waypoint", "update_project", "design_blueprint"]`) bypass motor `control_revision`.
   - Restrict `BodyArbiter` `control.invalidate()` strictly to `owner === "reflex"` and add a cancel-aware FIFO Brain action queue in `runBrainAction`.
   - Upgrade `locomotion.ts` to maintain a persistent A* `activePath` + `50ms` monotonic `advancePathCarrot`, smooth companion `follow` with `9.5m / 4.8m` sprint hysteresis, wider turn tolerances (`1.45 / 0.55 rad`), long-runway-only `canSprintJump`, `clearOnCancel` cleanup, and rolling continuous `explore:<dir>`.
   - Hoist `nudgeTowardPointSafely` and unified `collectNearbyDrops` (`horiz <= 0.55m && |dy| <= 0.85m`, 2-attempt per-entity cap, `1.05m` alcove fallback, `settleFallingMs`) into Tier-0 `primitives/navigation.ts`, delete `harvest.ts`'s `sweepNearbyDrops` and `farm_utilities.ts`'s duplicate nudge, and add safe natural-rock alcove headroom clearing for trapped vein drops plus lightweight pickup on non-`clear` `mineTargetBlock`.
   - Apply pure physical denoising across `projection/menu/{mobility,survival,context,world_ops,social}.ts` and `option_history.ts` (`35s` tabu with `undefined` `targetRef` matching), and slim `SKILL.md` to ~6 KB.
2. **Force Brain to issue only one tool call per turn and disable S1 after physical tools**
   - Avoids `Control changed` and S1/S2 tug-of-war, but triples Brain turn latency and effectively kills continuous S1 autonomy.
3. **Add hardcoded intent-based menu pruning rules in the Body**
   - Shrinks menus artificially, but breaks emergent responsiveness (e.g. greeting a partner or switching priorities naturally when circumstances change).

## Decision Outcome

Chosen option: **Option 1** — protocol-aligned SDK gating, FIFO `BodyArbiter`, persistent pure-pursuit locomotion, Tier-0 `collectNearbyDrops`, pure physical denoising, and slim `SKILL.md`.

### Live Contract

- **`protocol/` & `sdks/typescript`**: `BodyHandshake` supports optional `non_actuating_tools: string[]` (validated against declared `domain_tools`). `SessionController` exempts `read_only` tools from `control.held` and `control_revision`, and exempts `non_actuating_tools` from `control_revision`.
- **`bodies/minecraft/src/action/arbiter.ts`**: `control.invalidate()` fires only for `owner === "reflex"` (and remote control / disconnect / interlock transitions). `runBrainAction` serializes concurrent same-turn Brain calls in strict cancel-aware FIFO order.
- **`bodies/minecraft/src/action/skills/mobility/locomotion.ts` & `policy/cerebellum/executor.ts`**: Persistent A* path queue with `advancePathCarrot` (`2.0–3.2m` unobstructed lookahead, `55ms` replan budget, timeout retention), hysteresis companion follow (`9.5m` sprint on / `4.8m` off, zero moving dead-zone brake), rolling continuous `explore`, and safe `clearOnCancel` cleanup.
- **`bodies/minecraft/src/action/skills/primitives/{navigation,blocks}.ts`, `logistics/{harvest,hunting}.ts`, `life/farm_utilities.ts`**: Single-source Tier-0 `nudgeTowardPointSafely` + `collectNearbyDrops` used across mining, forestry, hunting, and single-block harvesting; `mineOreVein` sweeps incrementally, runs a `finally` sweep plus safe natural-rock pocket headroom clearing, and marks `effectiveMined === 0` veins in `UnreachableBlocks`.
- **`bodies/minecraft/src/projection/{perception_frame,menu/*}.ts`, `policy/cerebellum/option_history.ts`, `interface/handshake.ts`, `SKILL.md`**: Pure physical denoising (`<1.8m` `visit`, dry-land `extinguish_self`, `resolveResourceRoutes` material normalization, `isUnreachableBlock` filtering, duplicate block `approach` removal, unrequested rubble gift suppression while keeping all social options), `35s` failure tabu, `non_actuating_tools` declaration, and slim `SKILL.md`.

## Pros and Cons of the Options

### Option 1 (Selected)

- Good, because multi-tool Brain turns complete in one round-trip with zero `Control changed` errors and zero S1 tug-of-war.
- Good, because locomotion maintains near-100% forward continuity over hills, obstacles, rolling exploration, and companion follow.
- Good, because mining, forestry, and hunting achieve 0 leftover reachable drops including inside 1-block-tall natural cave pockets.
- Good, because S1 menus stay clean without losing any social or dynamic capability.
- Bad, because `bodies/minecraft` requires the matching `o-machine` Turn-Scoped Yield and `non_actuating_tools` handshake support (gracefully optional for older hosts).

### Option 2 (Single tool per turn + permanent S1 pause)

- Good, because no arbiter queue or yield logic is needed.
- Bad, because latency multiplies and S1 stops participating after any helper tool call.

### Option 3 (Hardcoded intent pruning)

- Good, because menus become tiny in scripted tests.
- Bad, because brittle keyword heuristics hide valid contextual actions during real play.

## Links

- [0005 — Orthogonal three-layer action architecture for `@omachine/body-minecraft`](0005-minecraft-orthogonal-three-layer-action-architecture.md)
- [0011 — Separate high-frequency human kinematics and event-driven attention from discrete System-1 policy](0011-kinematic-attention-and-elastic-companionship.md)
- [0012 — Use a general read-only spatial EQS and zero-write Smart Objects for human-like companion presence](0012-spatial-eqs-and-zero-write-smart-objects.md)
- [0018 — Unified 6-mode supply chain, physical self-describing warehouse, and phased fluid/sign blueprints for `@omachine/body-minecraft`](0018-minecraft-unified-supply-chain-physical-warehouse-and-phased-contraptions.md)
