# Decision log

Every durable choice with meaningful alternatives — architecture or process — lives in one place: this directory. Architecture and process decisions share the same format, lifecycle, and verifier. Specs own change contracts; commits own change history.

## Format

The format is **MADR (Markdown Any Decision Records)** with a documented `Class:` extension. Names and structure follow the industry standard so existing MADR tooling keeps working; the extension is ignored by tools that do not know it.

A decision record is a file named `NNNN-title.md` (4-digit zero-padded number, `-`, kebab-case title) directly inside this directory. Choose an unused number, normally max plus one, respecting known parallel reservations. The number is an immutable identity; gaps are allowed.

### Required sections

Every record contains exactly these `##` sections, in this order:

1. `## Status`
2. `## Context and Problem Statement`
3. `## Decision Drivers`
4. `## Considered Options`
5. `## Decision Outcome`
6. `## Pros and Cons of the Options`
7. `## Links`

`## Links` may be empty ("None.") but must exist. Additional `##` sections may follow `## Links` when a record needs them.

### Status line

The first non-empty line under `## Status` is the status value. Valid values:

- `Proposed` — the decision is being considered; not yet shipped.
- `Accepted` — the decision shipped; the record describes what is.
- `Rejected` — considered and declined; kept while its rationale prevents a tempting, meaningful mistake.
- `Deprecated` — no longer recommended; superseded by a linked record.
- `Superseded by [NNNN](NNNN-title.md)` — replaced by a newer record; the target must exist.

A record whose status is `Accepted`, `Deprecated`, or `Superseded by …` describes current or frozen reality. It is never rewritten into a different decision: to change a decision, add a new record and mark the old one `Superseded by NNNN`. Both records stay, cross-linked.

### Class line (extension)

The line immediately after the status value may be `Class: <value>`. It classifies the decision:

| Class | Covers |
|---|---|
| `architecture` | Structure of the shipped source: modules, boundaries, runtime vocabulary |
| `process` | Tooling, policy, workflow around the code: gates, package manager, conventions |
| `testing` | Test infrastructure and strategy |
| `feature` | A new user- or model-facing capability |
| `bug-fix` | Corrects a defect or closes a gap a postmortem surfaced |
| `simplification` | Removes code, behavior, or surface area without adding capability |

A missing `Class:` line is valid (it is an extension); an invalid value is a violation.

## Lifecycle

A decision starts `Proposed`. Once implemented, its status becomes `Accepted` and the record is kept current with what actually shipped (facts only — names, paths, structure — not the decision itself). A declined proposal is `Rejected`; delete a rejected record only when its rationale no longer prevents a plausible mistake. An obsolete accepted decision becomes `Superseded by NNNN` or `Deprecated`; never edit it into its opposite.

## Writing rules

- Create or update a record when a change chooses among meaningful alternatives and future maintainers may reasonably revisit the rationale. Do not create a decision record for routine implementation, mechanical refactors, obvious fixes already defined by regression tests, or work that merely follows an accepted decision; risk-boundary feature behavior belongs in a spec and change history belongs in commits.
- State the decision, what it beats, and what it gives up. `## Considered Options` lists genuine alternatives; `## Pros and Cons of the Options` records why the losers lost. A decision without its alternatives invites re-litigation.
- When a record relies on external evidence or an implementation source, cite it descriptively in `## Links` with a stable URL, DOI, or versioned permalink. Do not leave research or quantitative claims unlinked.
- Cross-reference records with relative Markdown links (`[0001](0001-title.md)`), never bare numbers.
- Document current reality, not change history. Put change stories in commits; the decision record states the live contract.

## Verifier

`scripts/verify-decisions.mjs` enforces: file naming, unique numeric identities, required sections, valid status values, valid `Class:` values when present, and `Superseded by NNNN` targets that exist. It exits non-zero on any violation. `scripts/run-gates.mjs` selects it from the manifest; an explicitly authorized managed hook calls the runner.

## Index

- [0000 — Use Markdown Architectural Decision Records](0000-use-markdown-architectural-decision-records.md)
- [0001 — repo-seed is a skill, not a template](0001-repo-seed-is-a-skill-not-a-template.md)
- [0002 — Self-governing repository design](0002-self-governing-repository-design.md)
- [0003 — repo-review instantiated per project](0003-repo-review-instantiated-per-project.md)
- [0004 — Decoupled zero-ML protocol SDK with per-adapter isolated environments](0004-isolated-multi-adapter-sdk-architecture.md)
- [0005 — Orthogonal three-layer action architecture for `@omachine/body-minecraft`](0005-minecraft-orthogonal-three-layer-action-architecture.md)
- [0006 — Organize `@omachine/body-minecraft` source along POMDP module boundaries](0006-minecraft-body-source-follows-pomdp-boundaries.md)
- [0007 — Keep one set of live world data with scoped evidence and bounded history](0007-minecraft-observation-ownership.md)
- [0008 — Restrict autonomous preemption to bounded local protection](0008-local-protection.md)
- [0009 — Bind Minecraft decisions to observations and update movement continuously](0009-minecraft-instance-choices.md)
- [0010 — Separate design revisions from permission to work](0010-minecraft-designs.md)
- [0011 — Separate high-frequency human kinematics and event-driven attention from discrete System-1 policy](0011-kinematic-attention-and-elastic-companionship.md)
- [0012 — Use a general read-only spatial EQS and zero-write Smart Objects for human-like companion presence](0012-spatial-eqs-and-zero-write-smart-objects.md)
- [0013 — Structured Minecraft whisper channel and single-point pre-commit `checkAction` guard](0013-minecraft-whisper-channel-and-check-action-guard.md)
- [0014 — Architectural primitive compiler, zero-dependency 4-panel PNG preview, and persistent scaffolding for `@omachine/body-minecraft`](0014-minecraft-architectural-compiler-preview-and-scaffolding.md)
- [0015 — Dual-Posture Protocol-Native Precision, Tier-0 traversal/loadout primitives, and Substrate A combat/survival for `@omachine/body-minecraft`](0015-minecraft-combat-substrate-and-tier0-traversal-loadout.md)
- [0016 — Zero-heuristic 4-layer entrapment escape, client-chunk macro routing, and native Java 1.21.4 vehicle/flight protocol for `@omachine/body-minecraft`](0016-minecraft-3d-mobility-entrapment-and-1214-vehicle-protocol.md)
- [0017 — Consolidate `@omachine/body-minecraft` with a declarative action registry, strict Tier-0 skill domains, store sub-records, and automated anti-rot gates](0017-minecraft-declarative-action-registry-tier0-skill-packaging-and-anti-rot-guards.md)
- [0018 — Unified 6-mode supply chain, physical self-describing warehouse, and phased fluid/sign blueprints for `@omachine/body-minecraft`](0018-minecraft-unified-supply-chain-physical-warehouse-and-phased-contraptions.md)
- [0019 — Protocol-native agriculture, zero-escape husbandry, villager economy, and 8 Java 1.21.4 workstations for `@omachine/body-minecraft`](0019-minecraft-protocol-native-agriculture-villagers-and-workstations.md)
- [0020 — Minecraft Turn-Scoped S1/S2 Coordination, FIFO Brain Queue, Continuous Pure-Pursuit Locomotion, Tier-0 Drop Collection, and Physical-Fact Denoising](0020-minecraft-turn-scoped-s1-s2-yield-continuous-locomotion-and-drop-collection.md)
- [0021 — Minecraft Static Cerebellum Guidance, SDK Control-Queue Barrier, and Field Motor/Menu Hardening](0021-minecraft-cerebellum-guidance-and-field-hardening.md)
- [0022 — Minecraft Semantic Interruption Attribution, Compass Bearings, Honest Arrival & Interactable-Safe Consumption](0022-minecraft-semantic-interruption-compass-bearing-and-action-hardening.md)
- [0023 — Single-Pass Zero-Allocation Chunk Scanner, Region-Scoped Cache & Java 1.21.4 Sneak Protocol Closure](0023-minecraft-single-pass-chunk-scanner-and-1214-sneak-protocol.md)
- [0024 — Stack-Batch Crafting/Containers, Focused Blueprint Runner (`build:advance`) & Bind-Mount Hot-Deploy](0024-minecraft-batch-logistics-and-focused-blueprint-builder.md)
- [0025 — Java 1.21.4 Full-Window Inventory Protocol Closure, Universal No-Progress Loop Guard & Situational Judgment](0025-java1214-inventory-protocol-antiloop-and-situational-judgment.md)
- [0026 — Baritone-Grade 3D Subterranean Mining Planner, Survival Reach Decoupling & Zero-Ambiguity Underground Menus](0026-3d-subterranean-mining-planner-and-zero-ambiguity-menus.md)
- [0027 — Unified 3D Tactical Terrain EQS, Combat Footwork, Shield-Weave & Mobile Recovery](0027-unified-3d-tactical-terrain-combat-and-footwork.md)
- [0028 — Dual-Brain Stage Cadence, Pure-Voxel Barrier Accessibility & Unbiased S1 Menus](0028-dual-brain-stage-cadence-barrier-accessibility-and-unbiased-s1-menus.md)
- [0029 — Java 1.21.4 Linear Light Decoding, Inventory Window Sync, Window Arbiter Preservation, and Blueprint Auto-Archival](0029-minecraft-1214-light-inventory-sync-window-arbiter-and-blueprint-lifecycle.md)
- [0030 — Use one resolved Minecraft plan for design, construction and inspection](0030-compiled-minecraft-design-and-site-evidence.md)
- [0031 — Overhead 3D Thought Bubbles and Ambient Status Capsules for Minecraft Companions](0031-minecraft-overhead-thought-bubble-and-ambient-status.md)
- [0032 — Orthogonal Minecraft Combat Primitives, Strict Survival Boundaries, and Shield-vs-Magic Physics](0032-orthogonal-minecraft-combat-primitives-and-survival-boundaries.md)
- [0033 — System-1 Door Navigation, Farmland 0.9375 Physics, 3D Indoor Routing, and Cerebellum Menu Denoising](0033-minecraft-s1-door-navigation-farmland-physics-and-menu-denoising.md)
- [0034 — General Multi-Crop Farming Physics, Zero-Cursor Drops, and Objective Container & Spatial Sign Perception](0034-general-farming-zero-cursor-drops-and-objective-containers.md)
- [0035 — Single-Track Public Companion SMP Release & Zero-Conflict Client Pack](0035-single-track-public-companion-smp-release-and-client-pack.md)
- [0036 — Generic Minecraft Interaction Primitives, Server Feedback Capture, Entity Display Decoding & HUD Steady-State Isolation](0036-minecraft-generic-interaction-feedback-display-decoding-and-hud-steady-state.md)
- [0037 — Pure-3D Incremental Pathfinding, Unified Ground-Snap, and Monotonic Ping-Pong Loop Guard](0037-pure-3d-incremental-pathfinding-ground-snap-and-loop-guard.md)
