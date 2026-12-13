# 0017 — Consolidate `@omachine/body-minecraft` with a declarative action registry, strict Tier-0 skill domains, store sub-records, and automated anti-rot gates

## Status

Accepted
Class: architecture

## Context and Problem Statement

Across six rapid capability iterations (natural head kinematics, spatial EQS and ambient Smart Objects, private whisper isolation and `checkAction`, architectural compilation and scaffolding, Substrate A combat/survival, and Substrate B 3D mobility, vehicles, flight, and portals), `@omachine/body-minecraft` grew to 83 source files (~39.8k LOC) while keeping top-level POMDP boundaries acyclic. However, an architectural audit before Substrates C (subterranean mining, production, tool maintenance) and D (farming, trading, enchanting, brewing) exposed concrete structural pressure points:

1. Adding any atomic action verb required parallel string-list edits across 6 files (`shared/actions.ts`, `interface/handshake.ts`, `policy/brain/tools.ts`, `interface/project.ts`, `interface/adapter.ts`, and `projection/cerebellum_menu.ts`).
2. `action/skills/` accumulated 20 flat files (~10.5k LOC), and `action/skills/traversal.ts` (1,207 LOC) mixed pure Tier-0 primitives (`pillarUp`, `safeDescend`, `bridgeGap`, `planRetreatWaypoint`) with Tier-1 entrapment/shaft routines and the Tier-2 `travelToTarget` orchestrator (which imported Tier-1 `vehicles.ts` and `flight.ts`).
3. Monolithic functions (`buildDecisionMenu` at 1,309 lines, `attachPacketIngest` at 479 lines, `sensors.ts` at 1,094 lines, `dispatchMinecraftTool` at 650 lines, `executeAtomicAction` at 551 lines) obscured domain attribution.
4. `ObservationStore` accumulated flat combat and mobility fields instead of cohesive sub-records, and `safeDescend` communicated with `projection/reflex.ts` via an ad-hoc `(bot as any).__intentionalMlgDrop` monkey-patch alongside 71 scattered `as unknown as` casts for Mineflayer 4.39.0 / Java 1.21.4 properties.
5. Legacy leftovers remained (dead `FLOWER_BLOCK_NAMES`/`isBuiltBlockName` re-exports in `sensors.ts`, duplicate `entity_destroy` branches in `packets.ts`, duplicate `NEUTRAL_MOB_NAMES` alias in `knowledge/entities.ts`, three duplicated inventory-count helpers across `crafting.ts`/`containers.ts`/`furnace.ts`, and a stale `src/index.ts` barrel).

How should we consolidate `@omachine/body-minecraft` on a single track without changing external `om-body/0-beta` behavior or creating backward-compatibility shims, while preventing structural rot from re-accumulating during Substrates C and D?

## Decision Drivers

- **Zero behavior drift**: `characterization.golden.json` and all unit/integration suites must remain byte-for-byte identical.
- **Single-track pre-1.0 cleanliness**: Zero re-export shims, deprecated aliases, or dual-track paths; update every internal caller, test, barrel, and doc atomically.
- **Single source of truth for action semantics**: Adding a new atomic verb should update one declarative specification table rather than six disconnected files.
- **Machine-enforced architectural invariants**: Directory layout, strict Tier-0 unidirectionality, ban on runtime monkey-patches, business-module size ceilings, and handshake enum sync must be enforced automatically by Vitest on every run.

## Considered Options

1. **Incremental local tweaks only** — Leave flat `action/skills/` and mega-functions intact, fixing only isolated bugs (`entity_destroy`, `bot.__intentionalMlgDrop`) on demand.
2. **Full single-track consolidation + automated anti-rot gates (chosen)** — Introduce declarative `ATOMIC_ACTION_SPEC` and typed `mineflayer_ext.ts` in `shared/`, extract `CombatTelemetryRecord` and `MobilityRecord` from `ObservationStore`, split `packets.ts`, `sensors.ts`, `cerebellum_menu.ts`, `space.ts`, `tools.ts`, and `adapter.ts` into domain-aligned units, package `action/skills/` into 6 domain subdirectories with strict Tier-0 `primitives/`, and lock all invariants into `tests/architecture.test.ts`.
3. **Multi-package npm workspace split** — Split `knowledge/`, `observation/`, `projection/`, `action/`, and `policy/` into separate npm packages.

## Decision Outcome

Chosen option: **Option 2**.

- **Declarative action registry & typed Mineflayer helpers (`shared/`)**: `shared/actions.ts` exports `ATOMIC_ACTION_SPEC`, from which `ATOMIC_ACTION_NAMES`, `VALID_ATOMIC_ACTION_SET`, `NON_LOCKING_ACTION_SET`, `CANCEL_ON_DAMAGE_ACTION_SET`, `DIALOGUE_GATED_ACTION_SET`, `SURVIVES_WORLD_TRANSITION_SET`, `DIRECTIVE_ALLOWED_VERBS`, and `SURVIVAL_ACTION_VERBS` derive mechanically across `handshake.ts`, `tools.ts`, `project.ts`, `adapter.ts`, and `projection/menu/context.ts`. `shared/mineflayer_ext.ts` centralizes narrow Java 1.21.4 runtime accessors and `shared/coords.ts` hoists `formatBlockKey`, `COMPASS_DIRECTIONS`, and `getCompassDirectionFromDelta`.
- **Cohesive Observation sub-records & split ingest/read**: `ObservationStore` composes `CombatTelemetryRecord` (`store.combat`) and `MobilityRecord` (`store.mobility`, including `intentionalMlgDropActive`, permanently replacing `bot.__intentionalMlgDrop`). `packets.ts` routes to `packet_combat.ts` and `packet_world.ts` (merging the duplicate `entity_destroy` branch); `sensors.ts` splits entity threats/players into `threats.ts` and moves inventory/gear helpers (`countInventoryItem`, `findBestWeaponName`, `findBestPickaxeInfo`) into `inventory.ts`.
- **Decomposed Projection menus**: `projection/cerebellum_menu.ts` shrinks from 1,439 lines to a thin orchestrator over `projection/menu/{context,survival,social,mobility,world_ops,construction}.ts`.
- **Strict Tier-0 & 5 domain skill packages (`action/skills/`)**:
  - `action/skills/primitives/` (**Strict Tier-0**): `navigation.ts`, `blocks.ts`, `traversal_primitives.ts`, `loadout.ts` — forbidden from importing any higher-tier skill directory.
  - `action/skills/mobility/`: `entrapment.ts`, `vehicles.ts`, `flight.ts`, `travel.ts`, `locomotion.ts`.
  - `action/skills/combat/`: `combat.ts`, `survival.ts`.
  - `action/skills/building/`: `building.ts`, `building_compiler.ts`, `blueprint_linter.ts`, `scaffolding.ts`.
  - `action/skills/logistics/`: `crafting.ts`, `containers.ts`, `furnace.ts`, `inventory_ops.ts`, `interaction.ts`.
  - `action/skills/social/`: `chat.ts`, `social.ts`.
- **Automated anti-rot gates (`tests/architecture.test.ts`)**: Enforces directory whitelist (forbidding loose files directly in `action/skills/`), POMDP dependency matrix, strict Tier-0 unidirectionality, zero circular dependencies, zero live world queries in `knowledge/`, zero `.__*` runtime monkey-patches in business code, a 960-line ceiling per business `.ts` file (exempting only standalone viewer bundles `viewer.ts` and `viewer_client_script.ts`), and 1:1 `ATOMIC_ACTION_SPEC` ↔ `buildHandshake()` enum parity.

## Pros and Cons of the Options

### Option 1 — Incremental local tweaks only

- Good, because it minimizes short-term diff size.
- Bad, because 6-file action shotgun surgery, 1,400-line closures, and Tier-0/Tier-2 entanglement in `traversal.ts` would compound rapidly during Substrates C and D.

### Option 2 — Full single-track consolidation + automated anti-rot gates

- Good, because every subsystem has a clear owner, zero shims, and machine-checked invariants that prevent structural regression on every test run.
- Good, because Substrate C/D modules can import `action/skills/primitives/*` and `action/skills/mobility/entrapment.ts` cleanly without risking cycles or layer inversion.
- Neutral, because internal import paths inside `bodies/minecraft` change atomically in one commit (zero impact on external `om-body/0-beta` protocol or `o-machine`).

### Option 3 — Multi-package npm workspace split

- Good, because package boundaries are enforced by `package.json`.
- Bad, because it introduces heavy build-graph overhead, slow cross-package typechecking, and publishing friction without providing stronger guarantees than `tests/architecture.test.ts` already enforces in milliseconds.

## Links

- Supersedes no prior records; refines the POMDP layout established in [0006](0006-minecraft-body-source-follows-pomdp-boundaries.md), [0015](0015-minecraft-combat-substrate-and-tier0-traversal-loadout.md), and [0016](0016-minecraft-3d-mobility-entrapment-and-1214-vehicle-protocol.md).
- Automated architecture and anti-rot gate suite: [architecture.test.ts](../../bodies/minecraft/tests/architecture.test.ts).
- Single-source declarative action registry: [actions.ts](../../bodies/minecraft/src/shared/actions.ts).
