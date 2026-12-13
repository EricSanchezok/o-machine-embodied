# Separate high-frequency human kinematics and event-driven attention from discrete System-1 policy

## Status
Accepted
Class: architecture

## Context and Problem Statement
Driving every head angle and companion micro-adjustment through a stateless ~2 Hz discrete choice classifier (`gaze` menus with up to 180 static nearby blocks, fixed-gain linear yaw servos, 1-tick `force=true` `bot.lookAt` snaps, and rigid `<1.5m` reverse bounce-back) produced robotic radar-like head sweeping (~60–67 gaze switches/min), aimbot-like head snaps during actions, sideways/backward crab-walking, and clingy companion following — even when S1 and S2 logic was functionally correct.

## Decision Drivers
- Achieve natural human-like motion, gaze, and companionship without regressing any observation, query, deliberate-look, building, combat, or survival capability.
- Respect the strict POMDP module DAG ([ADR 0006](0006-minecraft-body-source-follows-pomdp-boundaries.md)) and keep `o-machine` 100% domain-neutral.
- Guarantee zero unauthorized local world or inventory mutations ([ADR 0008](0008-local-protection.md)): local kinematics and attention remain purely expressive.
- Eliminate ad-hoc per-adapter hold timers in favor of declarative protocol-level per-axis hysteresis.

## Considered Options
1. **Option 1 — Keep stateless 2 Hz gaze sampling and tune prompts / static hold timers**
2. **Option 2 — Move continuous head kinematics and 3-tier event-driven attention into `action/`, default `gaze` to `natural`, add declarative per-axis hysteresis + compressed trajectory memory in `om-body/0-beta` / `o-machine`, and keep local behavior strictly zero-world-write**
3. **Option 3 — Add autonomous local habits (auto door closing, auto torch placing, auto item pickup) in Body**

## Decision Outcome
Chosen option: **Option 2**. High-frequency continuous execution (`action/kinematics.ts`, `action/attention.ts`, elastic `action/skills/locomotion.ts`) owns smooth minimum-jerk head trajectories, `<300ms` one-shot reflexive glances on audio/speech/social stimuli, pure-pursuit cornering, and elastic loose-tether companionship without mutating world blocks or inventory. System-1 retains full deliberate gaze control (`at_<player>`, `with_<player>`, vistas, curated salient sights, `keep`) alongside declarative `min_hold_ms` / `switch_margin` axis hysteresis and compressed recent trajectory context in `o-machine`.

## Pros and Cons of the Options

### Option 1 — Prompt & static hold timer tuning only
- Good, because it requires minimal code changes.
- Bad, because an amnesic 2 Hz classifier facing ~180 near-equal static targets still re-rolls unpredictably after every hold timer expires, and discrete skills still execute 1-tick `force=true` aimbot snaps.

### Option 2 — Dedicated `action/` kinematics + event-driven attention + declarative axis hysteresis
- Good, because natural motion, smooth saccades, auditory/speech responsiveness, and elastic companionship emerge continuously at 20 Hz without polluting S1 menus or leaking Minecraft logic into `o-machine`.
- Good, because all deliberate looking, combat speed (`snappy` profile), underfoot placement, and 66 companion capabilities remain 100% preserved.
- Bad, because it adds two new action modules (`kinematics.ts`, `attention.ts`) and extends `DecisionAxisSpec` across Rust, TypeScript, and Python SDKs.

### Option 3 — Autonomous local world-writing habits
- Good, because some habitual actions (closing doors, placing torches) happen with zero model latency.
- Bad, because hardcoded world-writing rules conflict with player intent (e.g., unwanted door state changes or unauthorized block placement) and violate [ADR 0008](0008-local-protection.md).

## Links
- [0006 — Organize `@omachine/body-minecraft` source along POMDP module boundaries](0006-minecraft-body-source-follows-pomdp-boundaries.md)
- [0008 — Restrict autonomous preemption to bounded local protection](0008-local-protection.md)
- [0009 — Bind Minecraft decisions to observations and update movement continuously](0009-minecraft-instance-choices.md)
- [Spec 0006 — Natural embodied motion, attention dynamics, and temporal continuity](../specs/0006-natural-embodied-motion.md)
