# 0027 — Unified 3D Tactical Terrain EQS, Combat Footwork, Shield-Weave & Mobile Recovery

## Status

Accepted
Class: architecture

## Context and Problem Statement

Live Blood Moon combat telemetry on Paper 1.21.4 (`terralith:savanna_slopes`) demonstrated strong flat-ground ballistic aiming and melee W-tap performance, but revealed seven interlocking failure modes in rugged 3D terrain:

1. Close-quarters strafing (`isStrafeStepSafe`) and combat pursuit (`maxDropDown=3`, `allowDig=false`) actively walked the avatar down into 2–8 block natural crevices/pits without evaluating exit count or overhang lockout.
2. Legacy 2D `planRetreatWaypoint` only probed `dy <= +2`, penalized climbing (`-Math.abs(dy) * 0.7`), ignored local physical doorways/cover in favor of a distant respawn landmark, lacked 3D step-up / natural-lip climb capability, and `executeGroupEvade` returned `ok: true` even after `0 m` displacement.
3. `phantom` (and several 1.21.4 aerial/ranged/special hostiles) were omitted from `MOB_COMBAT_PROFILES`, falling back to `DEFAULT_MELEE_PROFILE` (`preferRanged: false`, `shieldAgainstAttacks: false`).
4. `engageHostileBurst` suffered 2.8 s tunnel vision: while aiming up at an aerial phantom, a `Lvl 13` melee zombie closed to `1.1 m` unopposed.
5. Offhand shield logic explicitly excluded close melee attacks (`distance <= 3.2`) and diving phantoms, and S0 `ImminentImpactBraceReflex` omitted diving phantoms.
6. Combat eating (`urgentEat`) waited until `HP <= 12` (ignoring that Java 1.21.4 natural health regeneration halts below `food = 18`), and `consumeSurvivalItem` stood stationary for `1.6 s` while eating; meanwhile `eat:*` routed through a separate `useEquippedItem` path instead of unified `consumeSurvivalItem`.
7. High-danger combat menus still exposed `wave`/`nod` social emotes and redundant `equip:bow`/`equip:*_sword` options despite `defend:*` auto-equipping optimal weapons internally.

Hardcoding brittle zone bans (e.g., village/base classifiers) or rigid `if/else` combat scripts risks misclassifying terrain and inducing deadlocks. Instead, we need a pure-geometry 3D spatial evaluator, solid continuous 20 Hz combat & 3D reposition actuators, truthful progress reporting, and clean factual perception so Brain and Cerebellum choose strategy naturally.

## Decision Drivers

- **Zero hardcoded zone heuristics or opinionated retreat bias**: Base all spatial evaluation purely on voxel topology, line-of-sight geometry, elevation, and physical reachability.
- **Single-track unification**: Delete legacy 2D `planRetreatWaypoint` and duplicate food-eating execution paths; share one 3D spatial evaluator across perception, combat footwork, evade/reposition, consume, and locomotion.
- **Strict POMDP boundaries & 960-line module ceiling**: Keep read-only 3D terrain queries in `observation/read/tactical_terrain.ts` and Tier-1 combat repositioning in `action/skills/combat/tactical_reposition.ts`.
- **100% honest execution telemetry**: Repositioning and combat skills must return `ok: false` whenever no measurable spatial or tactical progress occurred.

## Considered Options

1. **Patch 2D `planRetreatWaypoint` + scripted `if (inPit) pillarUp(2)` / village-retreat rules**.
2. **Unified pure-geometry 3D Tactical Terrain EQS (`observation/read/tactical_terrain.ts`), 3D `tactical_reposition.ts`, 20 Hz relative-WASD EQS combat footwork + shield-weave + 360° ambush peel, mobile combat `consumeSurvivalItem`, and factual `tactical_footing` perception**.

## Decision Outcome

Chosen option: **Option 2**.

- Added pure read-only `bodies/minecraft/src/observation/read/tactical_terrain.ts` (`assessCurrentFooting`, `evaluateTacticalPositions`, `evaluateLocalCombatStep`, `hasLineOfSightBetween`) and deleted legacy 2D `planRetreatWaypoint` / `hostilesToRetreatThreats` from `traversal_primitives.ts`, migrating `combat.ts`, `survival.ts`, and `locomotion.ts` atomically.
- Added `bodies/minecraft/src/action/skills/combat/tactical_reposition.ts` (`repositionTactically`, `tryPlaceTacticalObstacle`) combining 3D EQS sprint repositioning, fast 1–2 block temporary step-ups (`pillarUp`), and bounded natural-lip cuts (`planSubterraneanPath` with built-block material protection) with strictly truthful progress verification.
- Upgraded `knowledge/combat.ts` (`phantom` and missing 1.21.4 mob profiles + `isAerial` / `meleeShieldRecommended`), `action/skills/combat/combat.ts` (360° point-blank melee ambush peel, overhang step-out for aerial/ranged LOS, attack-cooldown & diving-phantom shield-weave, 20 Hz facing-relative WASD EQS anti-pit kiting, `maxDropDown: 2`), `action/skills/combat/consume.ts` (combat-aware separation/cover + mobile retreat while eating, unified for both `consume` and edible `use` in `dispatch_world.ts`), and `projection/reflex.ts` (S0 diving-phantom millisecond shield brace).
- Surfaced compact factual `tactical_footing` in `snapshot.ts` / `perception_frame.ts`, aligned `urgentEat` with Java 1.21.4 `< 18` regen halt physics in `projection/menu/world_ops.ts`, removed redundant combat `equip:*` and `wave`/`nod` noise (`cerebellum_menu.ts`), and added concise footing/regen principles to `interface/cerebellum_guidance.ts`.

## Pros and Cons of the Options

### Option 1 — Patched 2D retreat + hardcoded rules
- Good: Small initial diff.
- Bad: Fragile `if/else` traps deadlock on non-standard mountain geometry; biased shelter rules create doorway ping-pong loops; leaves `planRetreatWaypoint` 2D-blind to overhead cover and LOS.

### Option 2 — Unified pure-geometry 3D Tactical EQS + solid 20 Hz combat & reposition actuators
- Good: Works identically across mountains, ravines, caves, forests, and villages with zero biome/zone classifiers; preserves full Brain/Cerebellum agency via neutral factual perception; deletes legacy 2D code and duplicate eating paths; stays strictly inside POMDP layer boundaries.
- Bad: Introduces two focused modules (`observation/read/tactical_terrain.ts`, `action/skills/combat/tactical_reposition.ts`), offset by deleting legacy 2D retreat code and shrinking `traversal_primitives.ts` and `survival.ts`.

## Links

- [ADR 0015](0015-minecraft-combat-substrate-and-tier0-traversal-loadout.md)
- [ADR 0016](0016-minecraft-3d-mobility-entrapment-and-1214-vehicle-protocol.md)
- [ADR 0026](0026-3d-subterranean-mining-planner-and-zero-ambiguity-menus.md)
- [ADR 0046](0046-minecraft-consumption.md) supersedes the automatic movement during item use. The other tactical choices remain in effect.
