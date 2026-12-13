# Use a general read-only spatial EQS and zero-write Smart Objects for human-like companion presence

## Status
Accepted
Class: architecture

## Context and Problem Statement
Even with smooth minimum-jerk head kinematics and elastic loose-tether distances ([ADR 0011](0011-kinematic-attention-and-elastic-companionship.md)), fixed geometric companion offsets (`companionOffset`) still allow an avatar to stand inside a partner's crosshair while mining/building, linger in 1-block doorways, wait until `<1.05m` before yielding to an oncoming player, always trail mechanically behind on open plains, or stand like a frozen mannequin during rain, nights by a campfire, scenic overlooks, or quiet pauses.

## Decision Drivers
- Achieve broad, human-like spatial politeness and environmental liveliness across plains, forests, villages, houses, caves, rainstorms, and workshops without brittle per-scene scripting.
- Keep local autonomy strictly zero-world-write and zero-inventory-mutation ([ADR 0008](0008-local-protection.md), [ADR 0011](0011-kinematic-attention-and-elastic-companionship.md)).
- Preserve exact pinned-hold precision (`allowed: ["hold"]`, active builds, explicit Brain actions) and zero capability regression across all 66 companion scenarios.
- Maintain strict POMDP DAG module boundaries ([ADR 0006](0006-minecraft-body-source-follows-pomdp-boundaries.md)) and zero `o-machine` protocol churn.

## Considered Options
1. **Option 1 — Drive micro-positioning, rain shelter, and idle scenic pauses through System-1 (`jev`) or System-2 (`LLM`) menu options**
2. **Option 2 — Implement a general read-only Environment Query System (`action/eqs.ts`) and 8-family zero-write Smart Objects coordinator (`knowledge/affordances.ts` + `action/ambient.ts`) beneath Tier 1/2/3a attention with spatial hysteresis, habituation decay, and strict preemption**
3. **Option 3 — Add ad-hoc special-case `if` branches directly inside `locomotion.ts` for doorways, rain, and campfires**

## Decision Outcome
Chosen option: **Option 2**. A unified multi-criterion EQS scorer (`action/eqs.ts`) handles companion positioning (crosshair ray avoidance, doorway/choke rejection, predictive lateral yield, open diagonal-lead vs confined trail, comfort spacing, cliff safety, rain shelter bonus, and `+1.4` spatial hysteresis) alongside dry shelter and Smart Object stand-spot queries. `AmbientPresenceController` (`action/ambient.ts`) evaluates 8 broad Vanilla + Mod ecological families with context multipliers, `60s` per-object habituation decay, `5.5m` anchor leash, zero world writes, and `<50ms` preemption on threats, pinned holds, explicit gaze, or partner movement.

## Pros and Cons of the Options

### Option 1 — Model-driven micro-positioning and ambient idle habits
- Good, because all spatial choices are visible in discrete S1 logs.
- Bad, because ~2 Hz discrete choice menus cannot react smoothly to 20 Hz crosshair shifts, oncoming player collisions, or subtle rain/hearth stand spots without bloating the S1 option space and introducing jitter.

### Option 2 — General read-only EQS + zero-write Smart Objects in `action/`
- Good, because one compact geometric scorer powers companion politeness, rain shelter, and ambient stand spots under a `<0.4ms` read-only budget.
- Good, because semantic block/entity matchers generalize automatically to modded worlds, and strict preemption + pinned-hold guards guarantee zero interference with tasks or combat.
- Bad, because it introduces three focused modules (`knowledge/affordances.ts`, `action/eqs.ts`, `action/ambient.ts`) that must be maintained alongside locomotion and attention tests.

### Option 3 — Ad-hoc `if` branches inside `locomotion.ts`
- Good, because initial edits touch fewer files.
- Bad, because competing rules (crosshair avoidance vs doorway clearing vs rain shelter vs campfire standoffs) quickly conflict and oscillate without a unified scoring model and spatial hysteresis.

## Links
- [0006 — Organize `@omachine/body-minecraft` source along POMDP module boundaries](0006-minecraft-body-source-follows-pomdp-boundaries.md)
- [0008 — Restrict autonomous preemption to bounded local protection](0008-local-protection.md)
- [0011 — Separate high-frequency human kinematics and event-driven attention from discrete System-1 policy](0011-kinematic-attention-and-elastic-companionship.md)
- [Spec 0007 — Spatial EQS companion positioning and zero-write ambient Smart Objects](../specs/0007-spatial-eqs-and-ambient-affordances.md)
