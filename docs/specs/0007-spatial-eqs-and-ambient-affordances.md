# Spatial EQS companion positioning and zero-write ambient Smart Objects

Artifact-Version: 1
Status: Implemented

The owner approved the Phase 1 spatial naturalness plan on 2026-12-13 with strict zero-world-write, pinned-hold preservation, and broad Vanilla + Mod coverage invariants.

## Intent
Elevate companion spatial politeness and idle/pause liveliness to match real human player intuition across broad Minecraft environments: avoiding partner crosshairs and doorways, proactively yielding before head-on collisions, flanking/leading naturally in open terrain while tightening into clean trail formation in confined spaces, and performing zero-world-write environmental micro-behaviors (rain shelter, campfires/hearths, scenic overlooks, friendly animals, nature details, workshop study, partner activity mirroring, and underground caution) without ever interfering with explicit tasks, survival, or combat.

## Contract
- **Broad Vanilla + Mod affordance taxonomy**: [affordances.ts](../../bodies/minecraft/src/knowledge/affordances.ts) defines static classifiers across 8 ecological families (`weather_shelter`, `warmth_hearth`, `scenic_overlook`, `living_company`, `nature_curiosity`, `workshop_study`, `social_mirroring`, `underground_caution`), overhead shelter detection, and partner working-tool detection with semantic token & entity-type fallbacks for modded blocks and mobs.
- **Multi-criterion Environment Query System (EQS)**: [eqs.ts](../../bodies/minecraft/src/action/eqs.ts) provides read-only `<0.4ms` spatial scoring for companion positioning (7 criteria: crosshair/workspace ray clearance, doorway/1-block choke avoidance, predictive collision lateral yielding, adaptive open diagonal-lead vs confined trail, comfort spacing, cliff/hazard safety + rain shelter bonus, and `+1.4` spatial hysteresis), dry rain shelter search (`evaluateShelterEqs`), and safe Smart Object stand spots (`evaluateAffordanceStandSpot`).
- **Zero-write Smart Objects & Tier 3c attention**: [ambient.ts](../../bodies/minecraft/src/action/ambient.ts) and [attention.ts](../../bodies/minecraft/src/action/attention.ts) coordinate idle/pause glances and bounded short drifts (`<= 5.5m` anchor leash, `<= 7.5m` partner leash, `60s` per-object habituation decay, `11s` drift cooldown, zero block/inventory mutations).
- **Strict preemption & pinned-hold respect**: [locomotion.ts](../../bodies/minecraft/src/action/skills/mobility/locomotion.ts), [executor.ts](../../bodies/minecraft/src/policy/cerebellum/executor.ts), and [adapter.ts](../../bodies/minecraft/src/interface/adapter.ts) disable ambient positional drift whenever danger exists, `gaze !== "natural"`, or the directive pins position (`allowed: ["hold"]`, `once`, `build_revision`, `destination`), and abort any active ambient behavior in `<50ms` upon movement, threats, or explicit actions.
- [Optional movement](../decisions/0052-minecraft-companion-pauses.md) requires a direct walk and continued contact at the proposed position. Revalidate while moving. A blocked interest may still draw a glance. Returning to a moving partner owns route planning and recovery.

## Plan
Add static ecological classifiers (`knowledge/affordances.ts`), general EQS scorer (`action/eqs.ts`), ambient Smart Object coordinator (`action/ambient.ts`), and Tier 3c ambient look slot (`action/attention.ts`); integrate EQS and ambient presence into `action/skills/mobility/locomotion.ts`, `policy/cerebellum/executor.ts`, and `interface/adapter.ts` along a single clean POMDP track with zero `o-machine` protocol churn.

## Verification
Run TypeScript typecheck, build, full Vitest suite (including `affordances.test.ts`, `eqs.test.ts`, `ambient.test.ts`, `architecture.test.ts`, and all 66 companion scenarios), `npm run check`, `validate-catalog.mjs`, and `node scripts/run-gates.mjs`, followed by live Paper 1.21.4 + real `jev-latest` + 20Hz bystander QA verifying crosshair clearance, doorway anti-blocking, predictive yield, rain shelter, campfire/overlook/animal presence, and zero capability regression.

## Evidence
- [Contact during pauses](../../bodies/minecraft/tests/companion_pause.test.ts) and [field failure](../postmortems/0007-minecraft-companion-pause.md).
- [Affordances tests](../../bodies/minecraft/tests/affordances.test.ts), [EQS tests](../../bodies/minecraft/tests/eqs.test.ts), [Ambient presence tests](../../bodies/minecraft/tests/ambient.test.ts), and [Architecture boundary tests](../../bodies/minecraft/tests/architecture.test.ts).
- [Accompany tests](../../bodies/minecraft/tests/accompany.test.ts), [Companion 66-scenario regression suite](../../bodies/minecraft/tests/companion.test.ts), and [Hardening suite](../../bodies/minecraft/tests/hardening.test.ts).
