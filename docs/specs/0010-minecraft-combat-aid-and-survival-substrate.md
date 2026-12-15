# Minecraft Combat, Companion Aid, Critical Self-Preservation & Tier-0 Shared Primitives

Artifact-Version: 1
Status: Implemented

## Intent

Upgrade `@omachine/body-minecraft` survival combat, companion protection, critical self-preservation, and corpse recovery from basic atomic actions to a cohesive 90-point substrate while laying zero-refactor Tier-0 shared seams (`traversal.ts`, `loadout.ts`, generic window preemption, and client-chunk memory scanning) for future Substrates B (3D traversal/vehicles), C (client-chunk ore X-ray mining & multi-furnace production), and D (farming, trading, enchanting, brewing). Approved by owner on 2026-12-13 (Decisions 1A + 2A + Dual-Posture Protocol-Native Precision principle).

**First Principle — Dual-Posture Protocol-Native Precision**:
- **Social & Companion Mode**: Retain 3A human kinematics (`HeadKinematics`, EQS, Smart Objects, smooth conversational gaze) so walking and chatting feel genuinely natural.
- **Execution, Combat & Survival Mode**: Never use server-side OP cheats (no god-mode, invincibility, teleportation, instant-kill, or item spawning — 100% genuine survival physics and resource consumption), **and never impose artificial human-clumsiness handcuffs**. Leverage legitimate client-side protocol/loaded-chunk omniscience (360° behind-wall threat visibility tagged with `has_los`, exact 1.21.4 `damage_event`/`set_cooldown`/`entity_metadata` packets, loaded-chunk scanning) and 1-tick programmatic execution precision (`aimImmediate`, exact discrete-tick ballistic lead, frame-exact 1.5x crits, millisecond shield/MLG timing, and 4.5m reach-sphere rapid batch placement).

## Contract

1. **Observation Fidelity (`observation/`)**:
   - Ingest Java 1.21.4 `damage_event` (self + companion attacker attribution), `set_cooldown` (`minecraft:shield` 100-tick axe disable), `entity_status` (shield break & totem trigger), `death_combat_event`, and registry-keyed `entity_metadata` (`swell_dir`, `is_ignited`, `living_entity_flags`, `pillagerCharging`, `ghastCharging`, `endermanAggro`, `arrowInGround`).
   - Retain occluded/behind-wall threats in 360° scans with `has_los: false`; elevate provoked `PROVOKABLE_NEUTRAL_MOBS` with 35s TTL.
   - Single-track `death` and `respawn`: record full `carried + armor (5..8) + offhand (45)` death snapshot + `"death"` landmark; preserve `worldIdentity` on same-dim respawn; auto-reconcile `keepInventory`.
   - Expose unified `evaluateActiveDanger(view)` and forward-compatible `scanLoadedChunkBlocks` seam.
2. **Projection & Four-Tier Menu (`projection/`)**:
   - Priority order: `survival > aid > assignment_support > assignment_primary > ambient`; only pure self-preservation options (`hold`, `escape`, `surface`, `reposition`, `retreat`, `extinguish`, `consume`, `equip_gear`) bypass `params.allowed`, while `shoot`, `melee`, `aid_heal`, and `recover_corpse` strictly respect `params.allowed`.
   - Orthogonal combat/movement options: `reposition` (3–8m in-fight stepping), `retreat` (12–24m full disengage to open sky), pure ranged `shoot:<id>` (never swaps to melee), close-quarters `melee:<id>` with 3D `dy` floor separation, always-edible `consume:*` (including `honey_bottle` poison cure), `extinguish_self`, `equip_gear`, `aid_heal:<player>`, destination-aware `recover_corpse`, top-4 dry water exits, and rapid `build_sphere:<n>` reach-sphere batching.
3. **Bounded S0 Local Protection (`policy/reflex/reflex.ts`, Decision 1A)**:
   - `LocalProtectionCoordinator` executes only 3 non-tactical millisecond life-preservation physics reflexes (`FallCushionReflex`, `ImminentImpactBraceReflex` <= 650ms auto-release filtered strictly to `SHIELD_BLOCKABLE_PROJECTILE_NAMES` excluding splash potions/magic AoE, `BreathingReflex`), strictly honoring `allowsLocalProtection` with zero movement/route/attack hijacking.
4. **Tier-0 & Tier-1 Skills (`action/skills/`)**:
   - Tier-0 `traversal.ts` (`pillarUp`, zero-damage `safeDescend`, `bridgeGap`, unified multi-threat `planRetreatWaypoint`) and `loadout.ts` (totem-safe offhand hierarchy, enchant-aware scoring).
   - Tier-1 `combat.ts` (`shootHostileBurst` 20Hz move-while-drawing + bounded same-floor micro-peek, `meleeHostileBurst` 1.5x jump-crits, W-tap sprint-reset, lateral splash-potion dodge, blockable-only 5-tick shield timing, axe avoidance, fireball deflection, companion flank peel) and `survival.ts` (MLG fall save + instant water scoop, fire extinguish with Nether guard, WAN-settled consumables, `executeTacticalReposition` / `executeTacticalRetreat`, residual-drop-safe batch `recoverCorpse`, `aidTeammate`).
   - Building decoupling: 0ms `WorldProject` lock release on interrupted unchanged blocks; zero 20s `OptionHistory` tabu on damage-interrupted runs; 1-tick fast placement in `blocks.ts`; generic `arbiter.ts` window cleanup; S2 combat `act()` exempt from 1-tick damage self-cancel.

## Plan

Implement pure combat physics & equipment valuation in `knowledge/combat.ts`, extend 1.21.4 protocol/event ingestion and 360° threat/corpse state in `observation/{ingest,record,read}/`, introduce Tier-0 `action/skills/{traversal,loadout}.ts` and Tier-1 `action/skills/{combat,survival}.ts`, replace bespoke defend/evade/reflex plumbing with 4-tier `projection/` + Decision 1A `LocalProtectionCoordinator` + generic `arbiter.ts` cleanup, decouple `scaffolding.ts`/`WorldProject`/`OptionHistory`, and add `build_sphere` rapid reach-sphere batching.

## Verification

- `npx tsc --noEmit` & `npm test` (`bodies/minecraft` 29 test files incl. `combat_physics.test.ts`, `survival_recovery.test.ts`, `architecture.test.ts`, `reflex.test.ts`)
- `npm run check` (`@omachine/om-body-check` against `om-body/0-beta`) & `npm run build`
- `sdks/typescript` `npm test`, `node protocol/validate-catalog.mjs`, `node scripts/run-gates.mjs`
- Live Paper 1.21.4 Shanghai SMP acceptance QA covering 4 real scenarios (3-mob combat with 0 creeper crater, `damage_event` companion peel & `aid_heal`, mid-build ambush & `build_sphere` rapid recovery with offhand totem preserved, fire extinguish + S0 1A MLG fall save + full armor/offhand death & Decision 2A `recover_corpse` batch sweep).

## Evidence

- Combat physics, discrete-tick ballistics & threat/loadout suite: [combat_physics.test.ts](../../bodies/minecraft/tests/combat_physics.test.ts)
- S0 1A reflexes, death snapshot, keepInventory reconcile, `recover_corpse` & `build_sphere` suite: [survival_recovery.test.ts](../../bodies/minecraft/tests/survival_recovery.test.ts)
- POMDP boundary gate: [architecture.test.ts](../../bodies/minecraft/tests/architecture.test.ts)
- Decision rationale: [ADR 0015](../decisions/0015-minecraft-combat-substrate-and-tier0-traversal-loadout.md), [ADR 0032](../decisions/0032-orthogonal-minecraft-combat-primitives-and-survival-boundaries.md)
- Orthogonal combat regression suite: [orthogonal_combat_primitives.test.ts](../../bodies/minecraft/tests/orthogonal_combat_primitives.test.ts)
