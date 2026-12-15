# 0032. Orthogonal Minecraft Combat Primitives, Strict Survival Boundaries, and Shield-vs-Magic Physics

## Status

Accepted
Class: architecture

## Context and Problem Statement

Live Paper 1.21.4 survival combat telemetry (a 35-minute multi-story Witch House encounter) surfaced six compounding defects in the legacy `defend` / `evade` combat surface and survival subsystem:

1. **Ambiguous `defend` verb with silent melee fallback**: `defend:<id>` bundled ranged bow shots and close-quarters melee pursuit into one overloaded action, and internally disabled ranged fire whenever two or more ranged hostiles (including witches) were nearby — silently swapping to melee and charging up blind stairs even when the Brain had ordered ranged-only cover.
2. **Overloaded `evade` conflating micro-positioning with full disengagement**: One 7–11 m `evade` primitive could not express the difference between a 3–8 m in-fight sidestep/high-ground adjustment and a 12–24 m full exit out of an enclosed multi-story building to open sky.
3. **Excessively broad `survivalAlways` exemptions**: Marking `defend`, `aid_heal`, and `recover_corpse` as unconditionally exempt from `params.allowed` allowed an unrecovered `lastDeath` record to hijack pure `allowed: ["travel", "hold"]` travel directives, and prevented the Brain from specifying ranged-only directives (`allowed: ["follow", "shoot"]`).
4. **Java 1.21.4 shield-vs-magic physics bug**: `ImminentImpactBraceReflex` raised the shield for every tracked projectile, including witch splash `potion`, `dragon_fireball`, and `wither_skull`. In vanilla Java 1.21.4, splash potions pierce shields with 0% mitigation, so bracing slowed movement and blocked Brain `equip` calls with zero protection.
5. **WAN non-hotbar consumption & corpse-loop stalls**: `consumeSurvivalItem` attempted `activateItem()` while `sprint` remained active and before WAN slot swaps from main inventory (`slot 13`) settled; `recoverCorpse` failed to mark `death.recovered = true` when unrelated mob drops lingered near an already-emptied grave.
6. **Missing verticality & magic cues in threat perception**: Threats and companion proximity alerts omitted vertical floor separation (`dy`) and `magic_splash`, allowing basement creepers and upstairs witches to look co-planar with the bot and teammate.

## Decision Drivers

- **Honest, orthogonal action semantics**: Every combat verb must do strictly what its name promises, with zero silent mode-switching between ranged shooting and melee pursuit.
- **Strict `params.allowed` fidelity**: Only pure self-preservation primitives bypass `params.allowed`; offensive choices, teammate aid, and corpse runs must honor Brain authorization.
- **No hardcoded tactical bans or fragile world-manipulation hacks**: Give Brain and Cerebellum accurate 3D physical facts (`dy`, `magic_splash`, `armor`, `effects`) and solid underlying physics rather than hardcoding room/floor bans or auto-closing doors on retreat.
- **Single-track evolution**: Remove `defend` and `evade` cleanly across actions, menus, executors, tool schemas, bubbles, skills, specs, and tests with zero aliases or fallback shims.

## Considered Options

1. **Patch `defend` and `evade` with flags and heuristics** — keep `defend`/`evade` while adding `prefer_ranged` flags, room-exit special cases, and `recover_corpse` carve-outs.
2. **Split combat into 4 orthogonal primitives (`shoot`, `melee`, `reposition`, `retreat`) and shrink `survivalAlways` to pure self-preservation** — delete `defend` and `evade`, enforce honest pure-ranged `shoot` (20Hz move-while-drawing + bounded 3m same-floor peek, zero melee fallback), separate `reposition` (3–8m) from `retreat` (12–24m open-sky exit), filter shield reflexes strictly to `SHIELD_BLOCKABLE_PROJECTILE_NAMES`, fix WAN consume/corpse settlement, and enrich 3D vertical/magic perception.

## Decision Outcome

Use **Option 2**:

- Replace `defend` and `evade` single-track with four orthogonal primitives in `bodies/minecraft/src/shared/actions.ts`, `action/skills/combat/combat.ts`, `action/skills/combat/survival.ts`, `action/space.ts`, `projection/menu/social.ts`, `interface/handshake_tools.ts`, and `interface/thought_bubble.ts`:
  - `shoot` (`survivalAlways: false`): pure ranged bow/crossbow burst with 20Hz lateral strafe / splash-potion dodging while drawing and at most a 3m same-floor peek — never switches to melee or chases upstairs.
  - `melee` (`survivalAlways: false`): deliberate close-quarters burst with jump-crit, W-tap knockback, blockable-only shield weave, and splash-potion avoidance.
  - `reposition` (`survivalAlways: true`): short 3–8m in-fight positioning (dodge splash AoE, break crossfire, exit pits, take high ground or firing angle).
  - `retreat` (`survivalAlways: true`): full 12–24m disengagement prioritizing escaping enclosed multi-story interiors to open sky and distance.
- Shrink `survivalAlways` / `isSurvivalOptionId` to pure self-preservation (`hold`, `escape`, `surface`, `reposition`, `retreat`, `extinguish`, `consume`, `equip_gear`), moving `shoot`, `melee`, `aid_heal`, and `recover_corpse` to explicit `params.allowed` enforcement and suppressing `recover_corpse` whenever an active `destination` conflicts with `lastDeath.pos` without explicit authorization.
- Add `SHIELD_BLOCKABLE_PROJECTILE_NAMES` in `knowledge/entities.ts` and gate `projectImminentImpactBraceInput` + melee shield weave on it so witch splash potions trigger lateral avoidance rather than useless shield locks.
- Harden `consumeSurvivalItem` (clear `sprint`, wait up to 240ms for non-hotbar slot swap settle, 400ms confirm) + add `consume:honey_bottle` poison cure in `projection/menu/survival.ts`, harden `recoverCorpse` completion against residual mob drops / full inventory, and project `dy` (`+Xm upstairs` / `-Xm below`), `magic_splash`, `armor`, and `effects` across threat observation, perception summaries, and menu labels while gating teammate `nearby_threats` on same-floor proximity or LOS.

## Pros and Cons of the Options

- **Option 1 (Patch `defend`/`evade`)**: Preserves old identifiers briefly, but leaves Brain unable to express "shoot only, never rush melee" through `params.allowed`, keeps hidden melee fallback traps inside `combat.ts`, and compounds heuristic complexity inside one overloaded verb.
- **Option 2 (4 orthogonal primitives + strict survival boundary)**: Makes Brain directives (`allowed: ["follow", "shoot"]`, `allowed: ["travel", "hold"]`), Cerebellum choices (`reposition` vs `retreat`, `shoot` vs `melee`), and Java 1.21.4 combat physics completely truthful and composable, at the modest one-time cost of updating existing tests, skills, and specs atomically.

## Links

- Prior combat substrate decision: [0015](0015-minecraft-combat-substrate-and-tier0-traversal-loadout.md)
- Prior 3D tactical terrain & footwork decision: [0027](0027-unified-3d-tactical-terrain-combat-and-footwork.md)
- Prior dual-brain cadence & unbiased menu decision: [0028](0028-dual-brain-stage-cadence-barrier-accessibility-and-unbiased-s1-menus.md)
- Updated combat substrate spec: [0010-minecraft-combat-aid-and-survival-substrate.md](../specs/0010-minecraft-combat-aid-and-survival-substrate.md)
- Updated checkAction guard spec: [0008-minecraft-whisper-isolation-and-check-action.md](../specs/0008-minecraft-whisper-isolation-and-check-action.md)
