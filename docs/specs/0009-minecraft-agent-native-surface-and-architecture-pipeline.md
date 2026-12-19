# Minecraft agent-native tool surface and end-to-end architecture pipeline

Artifact-Version: 1
Status: Implemented

## Intent

Eliminate Minecraft 1.21.4 block-placement physics bugs, multi-sector blueprint truncation stalls, standing-in-cell deadlocks, and Cerebellum menu Cartesian noise while upgrading `@omachine/body-minecraft` into a complete, style-neutral architectural pipeline: site survey (ASCII heightmap + 2D slices) -> high-level parametric compilation -> pre-build structural linting + 4-panel 3D PNG preview -> automatic scaffolding, multi-sector execution, chest restocking, recursive crafting, and container-safe demolition.

## Contract

1. **Unified `{ x, y, z }` world coordinates & 2D ASCII spatial inspection**:
   - Unify all world coordinate parameters (`query.center`, `query.end`, `query.path[]`, `pin_waypoint.pos`, `act.pos`, `design_blueprint.origin`, `directive.params.{destination,target,protected}`) to `{ x, y, z }` objects (keeping compact `[dx, dy, dz]` inside dense blueprint `shapes[].from/to/step`).
   - Add `query(kind="slice", axis="y"|"x"|"z", layers=1..8)` returning unescaped raw 2D ASCII horizontal floorplans and vertical cross-sections with a 1-char legend and `@` self marker.
   - Upgrade `query(kind="terrain")` to include a compact ASCII elevation heightmap relative to median `base_y` plus ranked `flattest_origins` dry build pads.
2. **Single-source-of-truth 1.21.4 placement physics**:
   - Consolidate wall-attached (`wall_torch`, ladders, signs, buttons, levers), ceiling-attached (hanging lanterns/signs), floor-required (doors, beds, torches), gravity, half-oriented (stairs/slabs/trapdoors), axis-oriented (logs/pillars), and 6-directional placement rules in `knowledge/placement.ts` shared by both `action/skills/blocks.ts` and `action/skills/building.ts`.
   - Pass `expected_block` when placed block ID differs from inventory item name (e.g. `torch` -> `wall_torch`) and step out of `overlapsSelf` cells onto verified walkable neighbors instead of skipping occupied blueprint cells.
3. **High-level architectural compiler, deterministic linter, and 4-panel 3D PNG preview**:
   - Extend `design_blueprint` with orthogonal architectural primitives (`foundation`, `walls`, `pitched_roof`, `cone`, `dome`, `arch`, `opening`, `staircase`), universal modifiers (`repeat`, `step`, `mirror`), 2D ASCII `layers`, `mode: "build" | "demolish"`, and `blueprint_blob` for workspace-scripted landmarks.
   - Run deterministic pre-build structural linting (3D connectivity/floating blocks, door upper-half & approach clearance, interior lighting, terrain vs structure vs protected-container collisions, 4-way material readiness across inventory + known chests + craftable + raw shortage).
   - Render a zero-dependency 960x640 4-panel PNG preview (`3D ISO SW`, `3D ISO NE`, `Front Elevation`, `Top Plan`) via `observation/view/blueprint_preview.ts` and attach it natively via `@omachine/body-sdk` `mediaPart(...)` plus ASCII summary.
4. **Unbounded multi-sector construction, automatic scaffolding, menu de-noising, and container-safe demolition**:
   - Evaluate full blueprints across arbitrary sizes without 16m truncation; emit `build_move` when local sectors are complete, `scaffold_up` / `scaffold_clear` with persistent `scaffoldCells` tracking, and require `scaffoldCount === 0` before `until.built` finishes.
   - Support recursive crafting using existing stations under [0018](0018-minecraft-placement-ownership.md), smart batch chest restock (`allow_chest_restock`, default `true`), XYZ 16-block `offerRuns`, and non-empty/uninspected container protection during `mine(mode="clear")` and demolition (`allow_container_demolition`, default `false`).
   - De-noise Cerebellum menus during active construction by pruning irrelevant `store:*`, plain-block `equip:*`, and off-goal recipes.

## Plan

Implement pure placement physics in `knowledge/placement.ts`, upgrade `action/skills/{blocks,crafting,building_compiler,blueprint_linter,scaffolding,building}.ts`, add zero-dep preview rendering and ASCII slices in `observation/view/{blueprint_preview,slice}.ts`, unify coordinates in `observation/read/{spatial,query_params,blocks,query}.ts`, wire Cerebellum menu/executor/option-history/adapter, and align Brain tool schemas and `SKILL.md` with the `agent-native-surface` guidelines.

## Verification

- `npm test` (including `architecture.test.ts`, `placement_physics.test.ts`, `architecture_pipeline.test.ts`)
- `npx tsx tools/om-body-check/src/cli.ts --module ./bodies/minecraft/src/interface/handshake.ts`
- `node scripts/run-gates.mjs`
- Live Paper 1.21.4 Shanghai SMP acceptance QA with real Brain + real Cerebellum executing a multi-hundred-block landmark (>10 blocks tall, mixed supplies + on-site crafting + automatic scaffolding & clean teardown) plus renovation and container-safe demolition.

## Evidence

- Placement physics suite: [placement_physics.test.ts](../../bodies/minecraft/tests/placement_physics.test.ts)
- Architecture compiler, linter, preview, slices, scaffolding & demolition suite: [architecture_pipeline.test.ts](../../bodies/minecraft/tests/architecture_pipeline.test.ts)
- POMDP boundary gate: [architecture.test.ts](../../bodies/minecraft/tests/architecture.test.ts)
- Decision rationale: [ADR 0014](../decisions/0014-minecraft-architectural-compiler-preview-and-scaffolding.md)
