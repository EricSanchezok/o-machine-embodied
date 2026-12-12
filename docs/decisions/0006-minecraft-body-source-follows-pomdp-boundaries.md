# Organize `@omachine/body-minecraft` source along POMDP module boundaries

## Status
Accepted
Class: architecture

## Context and Problem Statement
[ADR 0005](0005-minecraft-orthogonal-three-layer-action-architecture.md) established the three-layer action split (System-0 reflexes, System-1 dynamic discrete Cerebellum options, and System-2 lossless `query` / precision `act` tools) inside `bodies/minecraft/src/`. Its initial file layout used five horizontal technical layers (`protocol/`, `perception/`, `motor/`, `control/`, `runtime/`).

While acyclic, that technical layering cut across POMDP responsibilities and made independent subsystem optimization difficult:
1. **Observation vs. projection coupling**: `perception/` mixed pure world facts (sensors, container contents, landmarks) with S1 salience scoring (`scanSalientCraftables`, `scanDynamicHarvestables`), interpretive narration (`describePlayerGaze`, `skyMood`, `vantage`), Cerebellum failure tabu tables, and action reachability caches (`WorldMemory`), while packet listeners (`declare_commands`, `declare_recipes`, `action_bar`) and event cues lived inside `runtime/adapter.ts`.
2. **Hidden side effects across boundaries**: `findNearbyPlayers` mutated landmark memory while reading, and `buildDynamicOptions` applied Cerebellum tabu filtering inside option projection.
3. **No dedicated home for arbitration**: Execution locking and priority preemption (System-0 > System-2 > System-1) lived inside `control/tactics.ts` alongside System-1 option parsing and follow-gaze state.
4. **Mixed runtime shell**: `runtime/adapter.ts` (~950 lines) combined Mineflayer connection setup, packet/world-event ingestion, `om-body` protocol wiring, and alert emission, while `runtime/chat_bridge.ts` mixed incoming message ingestion, outgoing slash-command sending, and debounced Brain wakeups.

## Decision Drivers
- Make every POMDP stage (`knowledge`, `observation`, `projection`, `action`, `policy`, `connection`, `interface`) map 1:1 to a single top-level directory so observation fidelity, projection design, action skills, and individual policy tiers can be optimized independently.
- Enforce module-to-module and intra-module boundaries mechanically in `tests/architecture.test.ts` with zero cycles and zero legacy compatibility shims.
- Eliminate hidden write/policy side effects inside read-only observation sensors and projection functions.
- Preserve exact external runtime behavior (`om-body/0-alpha` handshake, perception frames, all 8 `query` kinds, Spec 0001 chat/notice wording, and `dist/main.js` CLI entrypoint), verified byte-for-byte via deterministic characterization baselines.

## Considered Options
1. **POMDP-boundary module layout (`shared`, `knowledge`, `connection`, `observation/{decode,ingest,record,read,view}`, `projection`, `action/{space,arbiter,reachability,skills}`, `policy/{reflex,cerebellum,brain}`, `interface`)**
2. **Keep the 5-layer technical stack (`protocol`, `perception`, `motor`, `control`, `runtime`)**
3. **Feature-vertical folders (`combat/`, `chat/`, `building/`, `crafting/`, `navigation/`)**

## Decision Outcome
Adopt **Option 1: POMDP-boundary module layout** under `bodies/minecraft/src/`:
- **`shared/`**: Stateless cross-cutting utilities (`redaction.ts`, `timing.ts`).
- **`knowledge/`**: Static `minecraft-data` registries, entity/block/item predicates, and merged recipe search (`registry.ts`, `entities.ts`, `blocks.ts`, `items.ts`, `recipes.ts`), taking dynamic server recipes as plain input parameters.
- **`connection/`**: Local `0600` profiles (`profiles.ts`), AuthMe handshake (`authme.ts`), and Mineflayer bot lifecycle (`session.ts`), receiving observation/policy hooks from `interface/`.
- **`observation/`**: Strictly scoped to the `Minecraft -> Mineflayer -> ObservationStore -> Read Interface` pipeline:
  - `decode/`: pure packet/text/NBT/command/item/entity decoders (cannot import other `observation/` subdirectories).
  - `record/`: `WorldRecord` (unified landmarks/containers), `DynamicRecipeRegistry`, `EventLog`, and `ObservationStore`.
  - `ingest/`: packet tap (`packets.ts`), incoming chat/system-message ingestion with command-capture hook (`chat.ts`), Mineflayer world events (`world_events.ts`), and active inventory resync (`inventory_resync.ts`).
  - `read/`: pure side-effect-free sensors (`sensors.ts`), radius/HUD/window scanners (`scans.ts`), factual `senseWorldSnapshot` (`snapshot.ts`, which explicitly records observed players into `WorldRecord`), and `executeWorldQuery` (`query.ts`).
  - `view/`: optional 3D `prismarine-viewer` (`viewer.ts`) and lazy headless Chrome vision capture (`vision.ts`).
- **`projection/`**: Interpretive salience/gaze scoring (`salience.ts`), unfiltered ≤40 candidate Cerebellum menu (`cerebellum_menu.ts`), and `projectPerceptionFrame` (`perception_frame.ts`).
- **`action/`**: Single execution priority arbiter (`arbiter.ts`), temporary unreachable-block TTL cache (`reachability.ts`), unified atomic action space (`space.ts`), and 9 modular skills (`skills/{navigation,blocks,items,interaction,combat,locomotion,social,building,chat}.ts`, forbidden from importing `arbiter.ts`).
- **`policy/`**: Mutually isolated policy tiers — `reflex/reflex.ts` (System-0 calling `BodyArbiter.runReflex`), `cerebellum/{executor,option_history}.ts` (System-1 option dispatch, directive revision, tabu filtering), and `brain/tools.ts` (System-2 8-tool dispatch calling `BodyArbiter.runBrainAction` and `executeWorldQuery`).
- **`interface/`**: `om-body/0-alpha` handshake (`handshake.ts`), debounced `body.event` reporter (`reporting.ts`), and thin assembly shell (`adapter.ts`).

### Consequences
- **Good**: Each POMDP stage can be inspected, tested, and improved in isolation without touching unrelated modules; `tests/architecture.test.ts` mechanically prevents boundary erosion.
- **Good**: State ownership is unambiguous (`WorldRecord` vs. `OptionHistory` vs. `UnreachableBlocks` vs. `ObservationStore` vs. `BodyArbiter` vs. `BlueprintBuilder`).
- **Good**: Characterization baselines (`tests/characterization.test.ts`) verify zero unintended behavioral drift across future module optimizations.
- **Trade-off**: Source file count increased from ~27 files to 48 smaller, single-purpose modules, requiring explicit wiring inside `interface/adapter.ts`.

## Pros and Cons of the Options

### Option 1: POMDP-boundary module layout
- Good: Mirrors the actual embodied dataflow (`Minecraft -> Mineflayer -> observation -> projection -> policy -> arbiter -> skills -> Mineflayer`) directly in the directory tree.
- Good: Separates factual observation from interpretive projection, and separates execution arbitration from policy decisions.
- Good: Allows strict intra-module isolation (`observation/decode`, `action/skills` vs. `arbiter`, `policy/{reflex,cerebellum,brain}`).
- Neutral: Slightly deeper directory nesting under `observation/`, `action/skills/`, and `policy/`.

### Option 2: Keep the 5-layer technical stack
- Good: Fewer directories and zero file moves.
- Bad: Leaves observation facts entangled with projection heuristics, keeps `WorldMemory` mixing three unrelated lifecycles, and leaves arbitration buried inside Cerebellum tactics.

### Option 3: Feature-vertical folders
- Good: Keeps a single gameplay feature (e.g., building or combat) in one folder.
- Bad: Fragments the shared observation pipeline and encourages duplicate block/entity scanning and ad-hoc lock handling across features.

## Links
- [ADR 0005](0005-minecraft-orthogonal-three-layer-action-architecture.md) — orthogonal three-layer action architecture for `@omachine/body-minecraft`.
- [Spec 0001](../specs/0001-minecraft-companion-guidance.md) — companion guidance and factual reporting contract preserved verbatim across the refactor.
- [`bodies/minecraft/tests/architecture.test.ts`](../../bodies/minecraft/tests/architecture.test.ts) — automated POMDP boundary and acyclicity gate.
- [`bodies/minecraft/tests/characterization.test.ts`](../../bodies/minecraft/tests/characterization.test.ts) — byte-for-byte characterization baseline pinning frames, queries, and handshake.
