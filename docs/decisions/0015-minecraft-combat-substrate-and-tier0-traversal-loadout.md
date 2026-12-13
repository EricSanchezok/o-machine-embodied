# Adopt Dual-Posture Protocol-Native Precision, Tier-0 Traversal/Loadout, and Substrate A Combat/Survival

## Status

Accepted

Class: architecture

## Context and Problem Statement

Survival combat, companion protection, critical self-preservation, and death recovery in `@omachine/body-minecraft` previously relied on scattered heuristics, missing 1.21.4 protocol signals (`set_cooldown`, `damage_event` attribution, entity combat metadata), artificial slow-look delays during time-critical actions, duplicated survival/respawn/retreat logic, and brittle couplings with the construction pipeline (15s pending locks and 20s failure tabus when combat interrupted building, offhand shield overwriting `totem_of_undying`, intentional 5-HP rooftop drop damage).

## Decision Drivers

1. **First Principle — Dual-Posture Protocol-Native Precision**: Never use server-side OP hacks (no god-mode, teleport, instant-kill, or item spawning), while fully leveraging legitimate client-side loaded-chunk/protocol omniscience and 1-tick programmatic execution precision whenever doing so increases efficiency, real capability, and fluidity — preserving 3A smooth human kinematics strictly for social/companion presence.
2. **Horizontal Decoupling Across Substrates**: Avoid vertical gameplay silos so Building, Substrate A (Combat/Aid/Recovery), and future Substrates B (3D Traversal/Vehicles), C (Client-Chunk Ore X-Ray Mining & Production), and D (Farming/Trading/Enchanting/Brewing) share clean Tier-0 physical primitives without future rewrites.
3. **Strict S0 Restraint (Decision 1A) & Single-Track Cleanliness**: Restrict S0 preemption strictly to millisecond pure-physics survival actions that remote 300ms-RTT S1 cannot physically beat, keeping all tactical decisions in S1/S2 while deleting all legacy/dead/duplicated paths.

## Considered Options

1. Keep artificial human reaction limits everywhere and build separate combat/mining/building movement helpers.
2. Move full tactical combat and fleeing into S0 local code.
3. **Adopt Dual-Posture Protocol-Native Precision + Tier-0 `traversal.ts`/`loadout.ts` + Bounded S0 (Decision 1A: drowning + lethal-fall MLG + <=650ms imminent-impact shield brace) + S1/S2 20Hz combat/aid/recovery skills + Decision 2A high-priority corpse recovery.**

## Decision Outcome

Chosen option: **Option 3**.

- Codified **Dual-Posture Protocol-Native Precision** as a permanent Minecraft Body design guideline in `docs/architecture.md`.
- Extracted Tier-0 `action/skills/traversal.ts` and `action/skills/loadout.ts`; rewrote `action/skills/combat.ts` and created `action/skills/survival.ts` with static 1.21.4 math in `knowledge/combat.ts`.
- Extended [ADR 0008](0008-local-protection.md) under Decision 1A via `LocalProtectionCoordinator` (strictly non-tactical, bounded, zero route/attack hijacking) and removed legacy dead/duplicate listeners, hazard lists, and window-prefix whitelists.

## Pros and Cons of the Options

- **Option 1 (Artificial human limits + isolated vertical helpers)**:
  - Good: Preserves naive uniform slow-turn animations everywhere.
  - Bad: Leaves the bot sluggish in 1.21.4 combat and slow when building, forces repeated rewrites across Substrates B/C/D, and causes corner ambushes from discarding occluded entities.
- **Option 2 (Full tactical combat in S0)**:
  - Good: Sub-tick offensive reaction.
  - Bad: Violates [ADR 0008](0008-local-protection.md), hijacks player-directed tactics (e.g. intentionally luring a creeper), and collapses dynamic collaboration with S1/S2.
- **Option 3 (Dual-Posture Protocol-Native Precision + Tier-0 primitives + Bounded S0 1A)**:
  - Good: Combines 3A human naturalness during social/companion play with zero-handcuff survival protocol precision in combat, MLG saves, rapid reach-sphere building, and future client-chunk ore scanning, while keeping S0 strictly non-tactical and unlocking Substrates B/C/D without refactors.
  - Bad: Requires disciplined boundary tests (`architecture.test.ts`, `kinematics.test.ts`, `combat_physics.test.ts`, `survival_recovery.test.ts`) to ensure smooth social kinematics and immediate action aiming never leak into each other.

## Links

- [Spec 0010 — Combat, Aid & Survival Substrate](../specs/0010-minecraft-combat-aid-and-survival-substrate.md)
- [ADR 0008 — Local Protection](0008-local-protection.md)
- [ADR 0014 — Architectural Compiler, Preview & Scaffolding](0014-minecraft-architectural-compiler-preview-and-scaffolding.md)
