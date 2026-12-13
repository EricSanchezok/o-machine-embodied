# 0014 — Architectural primitive compiler, zero-dependency 4-panel PNG preview, and persistent scaffolding for `@omachine/body-minecraft`

## Status

Accepted
Class: architecture

## Context and Problem Statement

Earlier `@omachine/body-minecraft` blueprints supported only five low-level geometry primitives (`box`, `shell`, `line`, `cylinder`, `ellipse`) plus flat voxel lists, provided no visual pre-build preview or structural lint feedback, truncated Cerebellum progress evaluation at 16 blocks, skipped cells overlapped by the bot's own hitbox, mismatched Minecraft 1.21.4 wall-attached/directional placement verification (`wall_torch` vs `torch`), lacked temporary scaffolding for structures taller than 4 blocks, and flooded System-1 Cerebellum menus with irrelevant `chests × inventory` options. As a result, Brain models struggled to design coherent multi-story architecture without blind trial-and-error, and Cerebellum stalled on tall, large, or material-mixed projects.

## Decision Drivers

- Lower Brain cognitive load without hardcoding style presets or restricting landmark scale (hundreds of blocks: castles, windmills, stone arch bridges).
- Keep the `@omachine/body-minecraft` package zero-native-dependency for preview rendering (must work cleanly in headless containers without Chromium or `canvas`/`sharp` binaries) and strictly respect POMDP boundaries (`observation/` never imports `action/`).
- Guarantee zero drift between placement execution (`action/skills/blocks.ts`) and blueprint progress evaluation (`action/skills/building.ts`) across Minecraft 1.21.4 blockstate rules.
- Ensure automatic temporary scaffolding never leaks stray dirt/cobblestone pillars or temporary crafting tables after `until.built` reports completion, even across reconnects.
- Maintain a single-track pre-1.0 contract with unified `{ x, y, z }` world coordinates across all spatial tools.

## Considered Options

1. **Parametric primitive compiler + pure-TS 4-panel PNG renderer + persistent scaffold ledger (Chosen)**: Add style-neutral architectural primitives (`foundation`, `walls`, `pitched_roof`, `cone`, `dome`, `arch`, `opening`, `staircase`, `mirror`, `repeat`, 2D ASCII `layers`) alongside `blueprint_blob`; unify 1.21.4 placement rules in `knowledge/placement.ts`; render 960x640 4-panel PNG previews in pure TypeScript (`node:zlib`) returned via `mediaPart`; track temporary scaffolds and auto-placed crafting tables in a persisted `scaffoldCells` ledger verified before `until.built` completes.
2. **Hardcoded house/tower templates + Chromium preview rendering**: Ship fixed building presets (`build_cottage`, `build_castle`) and render previews via headless Chrome / `prismarine-viewer`.
3. **Pure voxel-only blueprints + manual Brain scaffolding**: Keep blueprints raw voxel lists and require the Brain to emit scaffold blocks and teardown passes manually as separate blueprint revisions.

## Decision Outcome

Chosen option: **Option 1 — Parametric primitive compiler + pure-TS 4-panel PNG renderer + persistent scaffold ledger**.

Architectural primitives express real structural concepts cleanly in dozens of lines (or scale to hundreds-of-block landmarks via `blueprint_blob` scripts), while pure-TS `deflateSync` rendering delivers sub-30ms multi-angle visual verification (SW iso, NE iso, front elevation, top plan) even when Chromium vision is disabled. Centralizing placement physics in `knowledge/placement.ts` eliminates false conflict loops, and persisting `scaffoldCells` in `.design` guarantees clean top-down teardown across pauses and reconnects.

## Pros and Cons of the Options

### Option 1: Parametric primitive compiler + pure-TS 4-panel PNG renderer + persistent scaffold ledger

- Good: Style-neutral and composable — handles cottages, medieval castles, windmills, domes, and stone arch bridges without templates.
- Good: Zero external rendering dependencies (`< 30ms` deterministic PNG via `node:zlib`) and strict POMDP isolation (`observation/view/blueprint_preview.ts` imports only `knowledge/`).
- Good: Unified `{ x, y, z }` coordinates across `query`, `pin_waypoint`, `act`, `design_blueprint`, and `directive.params` remove format confusion.
- Neutral: Requires updating existing spatial tests and golden fixtures atomically for the `{ x, y, z }` coordinate unification.

### Option 2: Hardcoded house/tower templates + Chromium preview rendering

- Bad: Overfits to a narrow catalog of buildings, fails on custom player requests or terrain-adapted landmarks, and breaks preview feedback whenever headless Chrome is unavailable.

### Option 3: Pure voxel-only blueprints + manual Brain scaffolding

- Bad: Forces Brain models to compute hundreds of stair facings, gable slopes, and scaffold teardown passes by hand, causing high error rates and excessive token usage.

## Links

- Spec: [0009-minecraft-agent-native-surface-and-architecture-pipeline.md](../specs/0009-minecraft-agent-native-surface-and-architecture-pipeline.md)
- Related decisions: [0006](0006-minecraft-body-source-follows-pomdp-boundaries.md), [0010](0010-minecraft-designs.md)
