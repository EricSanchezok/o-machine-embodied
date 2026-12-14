# 0022 — Minecraft Semantic Interruption Attribution, Compass Bearings, Honest Arrival & Interactable-Safe Consumption

## Status

Accepted
Class: bug-fix

## Context and Problem Statement

Live field testing of `@omachine/body-minecraft` (`v2` run on Shanghai SMP with `deepseek-flash` Brain and `liquid/d1.3-ultra` Cerebellum) surfaced four distinct semantic and motor reliability defects:

1. **Opaque `BodyArbiter` interruption messages**: `BodyArbiter.runBrainAction` threw identical generic errors (`"Action interrupted. Check its effect before retrying."` / `"Cannot start this action now."`) regardless of whether an action was preempted by an S0 safety reflex (`shield_brace`, `mlg_fall_cushion`, `surface_air`), cancelled on incoming damage, interrupted by a world transition, stopped by control hold, or cancelled by caller timeout. Because the cause was hidden, the Brain repeatedly misdiagnosed S0 reflexes and damage cancels as System-1 Cerebellum interference.
2. **Missing compass `bearing` and vertical `dy` on spatial `query` outputs**: Spatial results (`resources`, `blocks`, `containers`, `entities`, `players`, `villagers`) returned raw `{ x, y, z }` coordinates without explicit 8-way compass bearings. LLMs frequently invert Minecraft's `-Z = North, +Z = South` axis sign (for example misreading a `SE` tree as `NE` and exploring 44 m in the wrong direction).
3. **Inflated `move_to` arrival tolerance & 1-block-pit drop deadlocks**: `travelToTarget` floored non-exact arrival checks up to `Math.max(arrivalRange, 2.2)` and `executeMoveToAction` accepted `res.ok || distance <= arrivalRange`, reporting `ok: true` when stopped `2.1–2.2 m` away — outside Minecraft's `~1.5 m` item-pickup reach and without explaining why the cell was unreachable. Meanwhile, `collectNearbyDrops` lacked a walkable-rim fallback for drops resting in 1-block pits or under 1-block overhangs.
4. **Interactable-block interception during `act(consume)`**: `consumeSurvivalItem` activated food/potions immediately without checking whether the crosshair pointed at an interactable block (`oak_door`, chest, furnace, crafting table, trapdoor) or villager, causing Paper/Vanilla servers to toggle doors instead of eating.

## Decision Drivers

- Keep model-facing errors and tool outputs truthful, causal, and immediately actionable (`agent-native-surface` Laws #5 and #7).
- Eliminate mental `-Z = North` coordinate math for LLMs by surfacing canonical compass bearings from one shared helper (`shared/coords.ts`).
- Enforce exact requested arrival tolerances and surface explicit obstacle diagnostics when blocked.
- Avoid introducing fragile special-case menu-pruning hacks in `projection/cerebellum_menu.ts` now that `oms-ext-embodied` provides universal 8-tick steady-state decision continuation.

## Considered Options

1. **Single-track causal attribution, shared `describeRelativeOffset`, exact `move_to` tolerance with rim-cell drop sweep, and pre-consume cursor clearance (Chosen)**
   - Replace `BodyArbiter.runBrainAction`'s boolean `externalCancelled` parameter with `externalCancelReason?: () => string | null` and format exact interruption causes (S0 reflex name, damage HP delta, world transition, control hold, caller cancel reason, or higher-priority preemption).
   - Export `describeRelativeOffset(from, to)` from `shared/coords.ts` and include `bearing` (`N|NE|E|SE|S|SW|W|NW`) and integer `dy` on all spatial `query` outputs (`resources`, `blocks`, `containers`, `entities`, `players`, `villagers`), plus `origin` on `query(kind="resources")`.
   - Enforce exact `remaining <= arrivalRange` in `travel.ts` and `space.ts`, expose `within_pickup_reach` and `blocked_reason`, stop `nudgeTowardPointSafely` cleanly at solid walls while permitting safe 1-block pit step-downs, and navigate to the nearest walkable adjacent rim cell for 1-block-pit/alcove drops.
   - Check `bot.blockAtCursor(5)` via `classifyInteractableBlock` (and interactable entities in crosshair) inside `consumeSurvivalItem`, aiming clear (preferring upward pitch `+0.78 rad`) plus a 1-tick (`50 ms`) equip/look settle before activating the consumable.
2. **Add prompt-only warnings in `SKILL.md` telling the Brain to compute `-Z = North`, look up before eating, and distrust `move_to` `ok: true`**
   - Rejected: shifts deterministic physical and geometric bookkeeping onto the LLM, burning extra turns and tokens while still failing under pressure.
3. **Prune `gait`/`gaze`/`spacing` axes inside `projection/cerebellum_menu.ts` when only `hold_position` is offered without danger**
   - Rejected: duplicates steady-state token control already solved domain-agnostically by `oms-ext-embodied` ADR 0044, requires a brittle "no-danger" predicate inside menu projection, and removes valid idle `gaze` choices.

## Decision Outcome

Chosen option: **Option 1 — Single-track causal attribution, shared `describeRelativeOffset`, exact `move_to` tolerance with rim-cell drop sweep, and pre-consume cursor clearance**, along with synchronized `handshake.ts` schemas and `SKILL.md` (`minecraft-ops`) updates.

### Consequences

- Brain turns receive exact causal failure messages on every interrupted `act` call, eliminating false diagnoses of System-1 interference.
- Every spatial `query` row provides ready-to-use `bearing` and `dy`, preventing directional sign inversions.
- `act(move_to)` never reports false arrival outside the requested tolerance and reports exact `blocked_reason` + `within_pickup_reach`; 1-block-pit drops are swept cleanly from walkable adjacent rim cells.
- `act(consume)` reliably eats/drinks next to doors, chests, workstations, and villagers without accidentally toggling them.

## Pros and Cons of the Options

### Option 1: Body-side causal attribution, bearings, exact arrival, and cursor clearance

- Good, because all four fixes solve root causes deterministically at the Body layer with zero extra LLM turns.
- Good, because `projection/cerebellum_menu.ts` remains completely uniform without fragile hold-mode special cases.
- Bad, because `consume` adds ~100 ms when re-aiming away from a door/container (negligible compared to the 1,600 ms eating animation).

### Option 2: Prompt-only workarounds in `SKILL.md`

- Good, because no TypeScript code changes are required.
- Bad, because LLMs still invert `-Z`/`+Z`, waste turns manually calling `look` before `consume`, and cannot tell why an opaque `"Action interrupted"` occurred.

### Option 3: Special-case stationary axis pruning in `cerebellum_menu.ts`

- Good, because quiet holds could skip the first 8 ticks of remote inference.
- Bad, because it introduces fragile domain heuristics duplicating `oms-ext-embodied`'s universal 8-tick steady-state continuation and reduces standby gaze naturalness.

## Links

- [0020 — Minecraft Turn-Scoped S1/S2 Coordination, FIFO Brain Queue, Continuous Pure-Pursuit Locomotion, Tier-0 Drop Collection, and Physical-Fact Denoising](0020-minecraft-turn-scoped-s1-s2-yield-continuous-locomotion-and-drop-collection.md)
- [0021 — Minecraft Static Cerebellum Guidance, SDK Control-Queue Barrier, and Field Motor/Menu Hardening](0021-minecraft-cerebellum-guidance-and-field-hardening.md)
