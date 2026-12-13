# Natural embodied motion, attention dynamics, and temporal continuity

Artifact-Version: 1
Status: Implemented

The owner approved the natural embodiment plan on 2026-12-13 with strict zero-capability-regression and zero-local-world-write invariants.

## Intent
Replace robotic head-sweeping, 1-tick teleport look snaps, non-combat backward crab-walking, rigid companion bounce-back, auditory blindness, and amnesic 2Hz auxiliary-axis re-rolling with natural human kinematics, event-driven attention, elastic companionship, and temporal continuity while preserving 100% of observation, query, action, and safety capabilities.

## Contract
- **Unified head kinematics**: Every discrete and continuous head rotation flows exclusively through [kinematics.ts](../../bodies/minecraft/src/action/kinematics.ts) using minimum-jerk / acceleration-bounded curves (`relaxed`, `purposeful`, `snappy`), preventing 1-tick `>45°` snaps while meeting combat, bow, lava-escape, and underfoot jump-place timing budgets.
- **3-tier event-driven attention**: [attention.ts](../../bodies/minecraft/src/action/attention.ts) enforces Action Lock > Explicit S1/S2 Intent > Natural Baseline (`gaze === "natural"`), performing `<300ms` one-shot reflexive glances on nearby speech, alert sounds, explosions, hostile spawns, and player waves with per-source refractory cooldowns and zero world or inventory writes.
- **Curated deliberate gaze + declarative axis hysteresis**: [cerebellum_menu.ts](../../bodies/minecraft/src/projection/cerebellum_menu.ts) defaults `gaze` to `natural` and declares `min_hold_ms` / `switch_margin` on `gaze`, `gait`, and `spacing` in `om-body/0-beta` (`DecisionAxisSpec`), removing 180-block static interactable clutter from `gaze` while preserving all deliberate player, vista, landmark, and salient-sight inspection capabilities.
- **Elastic loose-tether companionship**: [locomotion.ts](../../bodies/minecraft/src/action/skills/mobility/locomotion.ts) adapts companion spacing to open vs confined terrain, uses velocity-predictive parallel targeting and lookahead cornering, adds safe flat-ground sprint-jumping, prohibits non-combat backward crab-walking, and replaces `<1.5m` magnet bounce-back with calm lateral yielding only under sustained crowding (`<1.05m`).
- **Auditory/social salience & speech focus**: [sounds.ts](../../bodies/minecraft/src/knowledge/sounds.ts), [packets.ts](../../bodies/minecraft/src/observation/ingest/packets.ts), [sight.ts](../../bodies/minecraft/src/observation/read/sight.ts), and [chat.ts](../../bodies/minecraft/src/observation/ingest/chat.ts) classify sound/gesture stimuli into bounded observation facts and attach geometric `looking_at_candidates` on player speech.

## Plan
Extend `DecisionAxisSpec` with declarative axis hysteresis and add cross-frame cue merge + compressed trajectory memory in `o-machine`; sync `om-body/0-beta` and SDKs; add sound/stimulus ingestion and speech focus; build `action/kinematics.ts`, `action/attention.ts`, elastic `locomotion.ts`, and richer `social.ts`; wire projection, executor, and adapter cleanly along a single production track.

## Verification
Run `cargo clippy` / `cargo test --workspace --all-features` / `node scripts/run-gates.mjs` in `o-machine`, `npm run check` / Python SDK `pytest` + `ruff` / `node scripts/run-gates.mjs` in `o-machine-embodied`, plus live Paper 1.21.4 + real `jev-latest` acceptance verifying capability parity and bystander naturalness telemetry.

## Evidence
- [Kinematics tests](../../bodies/minecraft/tests/kinematics.test.ts), [Attention tests](../../bodies/minecraft/tests/attention.test.ts), [Accompany tests](../../bodies/minecraft/tests/accompany.test.ts), [Salience & speech focus tests](../../bodies/minecraft/tests/salience_stimuli.test.ts), and [Architecture boundary tests](../../bodies/minecraft/tests/architecture.test.ts).
- [Companion 66-scenario regression suite](../../bodies/minecraft/tests/companion.test.ts) and [Hardening suite](../../bodies/minecraft/tests/hardening.test.ts).
- Cross-repo `om-ext-embodied` integration Scenario 16 (`scenario_16_temporal_cue_merge_trajectory_memory_and_axis_hysteresis`).
