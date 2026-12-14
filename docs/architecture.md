# Architecture

This document is the ordered map of the repository: composition, modules, seams, and extension points. Read it before changing structure. Per-module detail lives in the owning module's own documentation; durable decision rationale lives in [docs/decisions/](../docs/decisions/).

## Repository map

`o-machine-embodied` decouples wire protocol contracts and lightweight SDKs from heavy simulation, game, robot hardware, and ML inference runtimes ([ADR 0004](decisions/0004-isolated-multi-adapter-sdk-architecture.md)):

```text
o-machine-embodied/
├── catalog.json               # Official client-consumable Body & Cerebellum preset catalog (aligned 1:1 with embodied@1.0)
├── protocol/                  # Language-agnostic om-body/0-beta & Cerebellum HTTP specs, JSON Schemas, catalog validator, golden vectors, compatibility matrix
├── sdks/
│   ├── python/                # `om-body-sdk`: core `pydantic`+`websockets` SDK + optional `[cerebellum]`/`[media]` extras
│   └── typescript/            # `@omachine/body-sdk`: core `ws`+`zod` TypeScript SDK for Node/Mineflayer & browser adapters
├── bodies/                    # Isolated external Body Adapters (one directory = one independent manifest)
│   ├── template-python/       # Canonical 5-file Python starter (`main.py`, `adapter.py`, `world.py`, `tools.py`, `SKILL.md`)
│   ├── libero-kitchen/        # Flagship 3D household kitchen MuJoCo LIBERO robot arm with dual OMBF cameras & launch scripts
│   └── minecraft/             # Flagship survival Minecraft Body (`@omachine/body-minecraft`, Mineflayer + AuthMe + PaperMC Docker)
├── cerebellums/               # Isolated remote API-first System-1 Cerebellum inference servers
│   ├── template-python/       # Canonical 3-file blank HTTP policy server (`main.py`, `policy.py`, `config.py`)
│   └── smolvla/               # Lightweight 450M SmolVLA (`HuggingFaceVLA/smolvla_libero`) ActionChunk HTTP server (Apple Silicon MPS / CUDA / CPU)
├── docs/                      # Governance docs, MADR decisions, Specs, Postmortems, and developer guides (`guide-new-body.md`, `guide-new-cerebellum.md`, `dual-brain-patterns.md`)
└── scripts/                   # Pure repo-seed deterministic governance gates (no demo-specific launch scripts)
```

## Seams and boundaries

1. **Zero-heavy-dependency SDK boundary**: `sdks/python` (`om-body-sdk`) requires only `pydantic` and `websockets` by default (with optional `[cerebellum]` and `[media]` extras), and `sdks/typescript` (`@omachine/body-sdk`) requires only `ws` and `zod`. Neither SDK ever imports ML, simulator, or game runtime dependencies (`torch`, `mujoco`, `mineflayer`, etc.).
2. **Per-adapter dependency isolation**: Every directory under `bodies/*` and `cerebellums/*` owns its own `pyproject.toml` or `package.json` referencing its language SDK by local path during workspace development, preventing version conflicts across simulators, game bridges, robot hardware drivers, and VLA runtimes.
3. **Symmetric Body and Cerebellum skeletons**:
   - Each Body owns its sensors and actuators. The [Body protocol](../protocol/om-body-0-beta.md) carries control changes, decision provenance and execution acknowledgements. The SDK cancels outstanding remote work on disconnect. The adapter decides the local stop posture and may declare local protection.
   - Minecraft keeps self air evidence in Observation. Projection checks the immediate body volume. The [breathing policy](../bodies/minecraft/src/policy/reflex/reflex.ts) can request a short ascent from the single action arbiter. Locomotion, gear changes and route choices stay with the assigned task. See the [local protection decision](decisions/0008-local-protection.md).
   - Every Python Cerebellum exposes `main.py` (CLI + uvicorn), `policy.py` (`ActionChunkPolicy` / `CerebellumPolicy`), `preprocess.py` (optional vision/state/RTC transform), and `config.py` (device resolution & model settings).
4. **Protocol compatibility with `o-machine`**: Wire types in `sdks/python/src/om_body_sdk/contract.py`, `sdks/typescript/src/contract.ts`, and `ombf` codecs mirror `o-machine/extensions/embodied/src/{contract/mod.rs, body/transport/frame.rs, cerebellum/driver/}` 1:1 and are tracked in [protocol/compatibility.md](../protocol/compatibility.md).

## Conventions

- New behavior goes on documented extension points; a decision record is required when a core-flow change chooses among meaningful alternatives.
- Explicit > implicit at boundaries: defaulting is an explicit step in the owning implementation, never a hidden fallback.
- Registrations are effects: every contribution goes through the owning registry and returns a disposer.
- Opaque cross-boundary identifiers are branded types, never bare strings.

## Change procedure

1. Trace the current owners of the flow you change.
2. For a risk-boundary change, obtain an Approved spec in [docs/specs/](../docs/specs/).
3. Record durable design choices in [docs/decisions/](../docs/decisions/) when genuine alternatives exist.
4. Update this document and the owning module docs in the same change.
5. Run the gates; add the smallest sufficient evidence for the behavior and risk, not tests for line count.

## Minecraft decisions

[Instance-bound decisions](decisions/0009-minecraft-instance-choices.md) use a synchronized agreement, a factual observation and a menu retained by the interface. Projection prepares labelled choices. Policy checks ownership and outcomes. Action owns motion and interaction. The shared action descriptions carry data only. See [Minecraft](../bodies/minecraft/README.md) for operating details.

The [Minecraft project contract](specs/0005-minecraft-projects.md) separates attributed public dialogue, deliberate observations and instance-bound local action menus. Isolated private whisper routing, deterministic anti-leakage guardrails, and pre-commit `checkAction` dialogue watermark interception live in `bodies/minecraft/src/observation/{decode/chat,record/dialogue,ingest/chat}.ts`, `interface/reporting.ts`, and `policy/brain/tools.ts` ([ADR 0013](decisions/0013-minecraft-whisper-channel-and-check-action-guard.md), [Spec 0008](specs/0008-minecraft-whisper-isolation-and-check-action.md)). High-frequency human head kinematics, event-driven attention, spatial EQS companion positioning, zero-write ambient Smart Objects, and elastic companionship live in `bodies/minecraft/src/knowledge/affordances.ts`, `bodies/minecraft/src/action/{kinematics,attention,eqs,ambient}.ts`, and `action/skills/mobility/locomotion.ts` with zero unauthorized local world writes ([ADR 0011](decisions/0011-kinematic-attention-and-elastic-companionship.md), [Spec 0006](specs/0006-natural-embodied-motion.md), [ADR 0012](decisions/0012-spatial-eqs-and-zero-write-smart-objects.md), [Spec 0007](specs/0007-spatial-eqs-and-ambient-affordances.md)). Unified 1.21.4 placement physics, architectural primitive compilation, pre-build structural linting, pure-TS 4-panel 3D PNG preview rendering, 2D ASCII spatial slices/heightmaps, and persistent automatic scaffolding live in `knowledge/placement.ts`, `observation/view/{blueprint_preview,slice}.ts`, and `action/skills/building/{building_compiler,blueprint_linter,scaffolding,building}.ts` ([ADR 0014](decisions/0014-minecraft-architectural-compiler-preview-and-scaffolding.md), [Spec 0009](specs/0009-minecraft-agent-native-surface-and-architecture-pipeline.md)).

### Dual-Posture Protocol-Native Precision, Shared Substrates & Anti-Rot Guards

Minecraft capabilities follow the **Dual-Posture Protocol-Native Precision** principle ([ADR 0015](decisions/0015-minecraft-combat-substrate-and-tier0-traversal-loadout.md), [Spec 0010](specs/0010-minecraft-combat-aid-and-survival-substrate.md)) and the consolidated module contract ([ADR 0017](decisions/0017-minecraft-declarative-action-registry-tier0-skill-packaging-and-anti-rot-guards.md)):

- **Zero Server-Side Cheats**: Never rely on OP commands, invulnerability, teleportation, instant kills, or item spawning — every action obeys genuine Survival protocol physics and consumes real items.
- **Zero Artificial Human Handcuffs in Execution Mode**: Preserve smooth 3A human kinematics (`HeadKinematics`, EQS, Smart Objects) for social and companion play, while fully leveraging legitimate client-side protocol/loaded-chunk omniscience (360° behind-wall threat visibility tagged with `has_los`, exact 1.21.4 `damage_event`/`set_cooldown`/`entity_metadata` packets, loaded-chunk scanning via `scanLoadedChunkBlocks`) and 1-tick programmatic execution precision (`aimImmediate`, exact discrete-tick ballistic lead, frame-exact 1.5x crits, millisecond shield/MLG timing, and 4.5m reach-sphere rapid batch placement) to maximize efficiency, real capability, and fluidity.
- **Single-Source Declarative Action Contract & Cohesive Sub-Records**: `shared/actions.ts` (`ATOMIC_ACTION_SPEC`) drives `interface/handshake.ts`, `policy/brain/tools.ts`, `interface/project.ts`, `interface/adapter.ts`, and `projection/menu/context.ts` from one registry; `shared/mineflayer_ext.ts` encapsulates Java 1.21.4 runtime properties; `ObservationStore` composes `CombatTelemetryRecord` (`store.combat`) and `MobilityRecord` (`store.mobility`) alongside `WorldRecord` and `DialogueTracker`; `projection/cerebellum_menu.ts` orchestrates six focused composers under `projection/menu/`.
- **Strict Tier-0 Shared Primitives & Domain Skill Packaging**: `action/skills/primitives/{navigation,blocks,traversal_primitives,loadout,fluids_and_signs}.ts` form a strictly unidirectional Tier-0 base (machine-forbidden from importing any higher-tier skill directory; `navigation.ts` owns door-aware pathfinding plus unified `nudgeTowardPointSafely` and `collectNearbyDrops`) consumed by `action/skills/combat/{combat,consume,survival}.ts` (Substrate A), `action/skills/mobility/{entrapment,vehicles,flight,travel,locomotion}.ts` (Substrate B; persistent A* pure-pursuit continuous locomotion, hysteresis companion follow, and rolling exploration; [ADR 0016](decisions/0016-minecraft-3d-mobility-entrapment-and-1214-vehicle-protocol.md), [ADR 0020](decisions/0020-minecraft-turn-scoped-s1-s2-yield-continuous-locomotion-and-drop-collection.md), [Spec 0011](specs/0011-minecraft-mobility-vehicles-and-3d-traversal-substrate.md)), `action/skills/building/{building,building_compiler,building_shapes,blueprint_linter,scaffolding}.ts`, `action/skills/logistics/{crafting,containers,furnace,inventory_ops,interaction,harvest,hunting,warehouse,farm_cell}.ts` (Substrate C: generalized 6-mode acquisition, multi-furnace scheduler, 1.21.4 signs/double-chest physical warehouse, and phased fluid/sign contraptions; backed by `knowledge/{resources,categories}.ts` and `observation/{decode/signs,read/resources,read/warehouse}.ts`; [ADR 0018](decisions/0018-minecraft-unified-supply-chain-physical-warehouse-and-phased-contraptions.md), [Spec 0012](specs/0012-minecraft-resource-logistics-warehouse-and-production-substrate.md)), `action/skills/life/{farming,farm_utilities,husbandry,pen_custody,fishing}.ts` and `action/skills/stations/{window_protocol,villagers,enchanting,anvil,smithing_grindstone,brewing,utility_stations}.ts` (Substrate D: all 4 crop families, farm utilities, 28 animal species with zero-escape pen custody, open-water fishing, all 15 villager professions + wandering trader, controlled `roll_profession`, and all 8 protocol-native Java 1.21.4 workstations; backed by `knowledge/{agriculture,economy}.ts`, `observation/read/villagers.ts`, `WorldRecord` villager/brewing persistence, and 1.21.4 4-slot smithing/46-potion decoders; [ADR 0019](decisions/0019-minecraft-protocol-native-agriculture-villagers-and-workstations.md), [Spec 0013](specs/0013-minecraft-life-economy-and-gear-progression-substrate.md)), and `action/skills/social/*`. `BodyArbiter` restricts `control.revision` invalidation to authority/reflex transitions and executes same-turn Brain calls via a cancel-aware FIFO queue while `handshake.ts` declares `non_actuating_tools` ([ADR 0020](decisions/0020-minecraft-turn-scoped-s1-s2-yield-continuous-locomotion-and-drop-collection.md)) and compiled static `cerebellum_guidance` (`interface/cerebellum_guidance.ts`) backed by SDK receive-ordered mutating tool admission ([ADR 0021](decisions/0021-minecraft-cerebellum-guidance-and-field-hardening.md)), semantic interruption attribution, spatial compass bearings (`bearing` + `dy`), exact `move_to` arrival tolerances with rim-cell drop sweeps, and interactable-safe `consume` cursor clearance ([ADR 0022](decisions/0022-minecraft-semantic-interruption-compass-bearing-and-action-hardening.md)). All boundaries, Tier-0 unidirectionality, zero `.__*` monkey-patches, the 960-line business-module ceiling, and handshake enum sync are enforced automatically by [architecture.test.ts](../bodies/minecraft/tests/architecture.test.ts).
