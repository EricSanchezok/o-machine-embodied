# 0021 — Minecraft Static Cerebellum Guidance, SDK Control-Queue Barrier, and Field Motor/Menu Hardening

## Status

Accepted
Class: architecture

## Context and Problem Statement

Live production field trials of `@omachine/body-minecraft` paired with `oms-ext-embodied` (`openrouter_decisions` / `liquid/d1.3-ultra`) on Paper 1.21.4 SMP confirmed zero HTTP 422 circuit trips and continuous open-ground sprinting, while exposing six field defects:

1. **Missing Body-owned System-1 domain intuition**: Without a static trusted Minecraft guidance block in `BodyHandshake.cerebellum_guidance`, `liquid/d1.3-ultra` received only Brain's short directive intent plus `<untrusted_body_telemetry>`, causing it to walk unarmed toward a close `zombie_villager` (`has_los=true`) when the Brain intent did not mention combat.
2. **Repeated `hold_position` `Route blocked` failure spam**: `adapter.ts` only recognized `allowed: ["hold"]` (not stationary guard subsets like `["hold", "away"]`) as pinned hold, leaving ambient Smart Object drift enabled; when an ambient micro-step was blocked by a porch railing or doorframe for 4.5 s, `locomotion.ts` failed `hold_position` itself every 5 seconds.
3. **20-second cliff stalls on `explore:*`**: `locomotion.ts` waited `4_500ms` per stall and `option_history.ts` waited for 2 consecutive failures before tabu suppression, locking the avatar against steep slopes for 13–20 s.
4. **`SoftPause` → `invoke_tool` SDK ordering race**: `sdks/typescript/src/transport.ts` serialized `body.control` on `controlChain` while admitting `body.invoke_tool` outside `controlChain`, allowing a newly dispatched domain tool to start before a queued `soft_pause` and then be cancelled by `cancelAllTools`.
5. **Non-sprinting `act(move_to)` and wild 3×3 crafting gate**: `navigation.ts` gated `allowSprinting` on `pace === "urgent"` while `travelToTarget` hardcoded `pace: "normal"`, capping `move_to` at walking speed (~2.7 m/s); `world_ops.ts` gated carried-`crafting_table` 3×3 recipes on `isActiveBuild` only, hiding `craft:wooden_pickaxe` in the wild despite `crafting.ts` supporting auto-placement.
6. **Brain over-management**: Brain's `SKILL.md` needed explicit, concrete delegation patterns (<200-token single-focus `intent`, `rules`, structured `params` like `destination`/`until`, ending turns after `set_directive` without `observe` polling loops) reflecting the newly guided real-time controller.

## Decision Drivers

- Preserve all physically valid System-1 menu options without artificial caps or danger-time menu pruning.
- Keep Body-owned System-1 guidance compiled inside `dist/` (zero fragile runtime file dependencies), free of internal jargon and raw option IDs, and KV-cache friendly via `BodyHandshake.cerebellum_guidance`.
- Fix each field defect at its single owning boundary without shims or dual-track flags.

## Considered Options

1. **Body-declared static `MINECRAFT_CEREBELLUM_GUIDANCE` + full-menu preservation + targeted SDK/motor/menu/SKILL hardening (Chosen)**
   - Declare `MINECRAFT_CEREBELLUM_GUIDANCE` (~880 tokens, zero internal jargon, zero option IDs) in `src/interface/cerebellum_guidance.ts` and send it once per connection via `BodyHandshake.cerebellum_guidance`.
   - Serialize mutating `body.invoke_tool` admission (not execution) through `SessionController.enqueueOrdered` in `@omachine/body-sdk` so queued `body.control` frames always settle before admitting new tools while later `body.control` / `body.tool_cancel` frames still preempt running tools immediately.
   - Silently cancel blocked ambient micro-steps (`> 2_000ms`) inside `locomotion.ts` without ever failing `hold_position` or `follow`, broaden `isPinnedHold` in `adapter.ts` to stationary hold subsets (`["hold", "away", "defend"]`), lower `continuousExplore` stall abort to `2_800ms` with 1-failure `25s` tabu on blocked `explore:*` in `option_history.ts`, decouple `allowSprinting` from `allowParkour` in `navigation.ts` + cautious steep descents in `travel.ts`, and expose carried-`crafting_table` 3×3 recipes outside builds in `world_ops.ts`.
   - Overhaul `bodies/minecraft/SKILL.md` with explicit 5-pattern `set_directive` guidance and zero-polling delegation discipline.
2. **Prune non-survival options from the System-1 menu whenever hostiles are present**
   - Rejected: artificially blinds the decision model during nuanced situations (e.g., finishing a shelter door, equipping/crafting a shield, eating, or grabbing a nearby drop while safe behind cover) and degrades capability generality.
3. **Move Minecraft survival heuristics into deterministic S0 reflex overrides**
   - Rejected: hardcoding combat-vs-flee and obstacle-detour heuristics in S0 reduces naturalness and dynamism; S0 remains bounded to immediate physical survival reflexes ([ADR 0008](0008-local-protection.md)) while S1 makes contextual decisions guided by rich static Minecraft intuition.

## Decision Outcome

Chosen option: **Option 1 — Body-declared static `MINECRAFT_CEREBELLUM_GUIDANCE`, SDK admission ordering barrier, targeted motor/menu fixes, and `SKILL.md` overhaul**.

### Consequences

- Every discrete-choice Cerebellum (`liquid/d1.3-ultra`, `jev-latest`, `gemini-decision-1`, `gpt-6-luna`) receives complete, KV-cached Minecraft player intuition outside `<untrusted_body_telemetry>` while retaining access to every physically valid option.
- Stationary holds never spam `Route blocked`, blocked compass headings pivot within ~3 seconds instead of 20 seconds, `act(move_to)` sprints smoothly on open ground when fed (`food > 6`) while staying cautious on steep drops, wild 3×3 crafting works automatically once carrying a crafting table, and `stop()` → `act()` never races inside `@omachine/body-sdk`.

## Pros and Cons of the Options

### Option 1: Static `cerebellum_guidance` + targeted boundary fixes

- Good, because full menu breadth is preserved and System-1 judgment scales naturally with stronger decision models.
- Good, because `cerebellum_guidance.ts` compiles directly into `dist/`, requiring zero Docker/packaging changes.
- Good, because `enqueueOrdered` admission in `@omachine/body-sdk` eliminates `soft_pause` / `release` races for all TypeScript Bodies without blocking concurrent preemption.
- Bad, because `MINECRAFT_CEREBELLUM_GUIDANCE` adds ~880 tokens to the first tick per connection (amortized by remote KV prefix caching on subsequent ticks).

### Option 2: Hard-pruning menu options under danger

- Good, because it forces survival picks deterministically.
- Bad, because it strips valid tactical actions (shelter placement, shield/armor crafting, companion assistance) and overfits specific threat layouts.

### Option 3: Expanding S0 deterministic overrides

- Good, because reaction latency is sub-50ms.
- Bad, because rigid state machines make companion behavior robotic and override intentional player-directed tactics.

## Links

- [0008 — Restrict autonomous preemption to bounded local protection](0008-local-protection.md)
- [0012 — Use a general read-only spatial EQS and zero-write Smart Objects for human-like companion presence](0012-spatial-eqs-and-zero-write-smart-objects.md)
- [0020 — Minecraft Turn-Scoped S1/S2 Coordination, FIFO Brain Queue, Continuous Pure-Pursuit Locomotion, Tier-0 Drop Collection, and Physical-Fact Denoising](0020-minecraft-turn-scoped-s1-s2-yield-continuous-locomotion-and-drop-collection.md)
- [Protocol reference](../../protocol/om-body-0-beta.md)
