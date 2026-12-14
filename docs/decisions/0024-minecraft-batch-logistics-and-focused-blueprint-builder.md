# 0024 — Stack-Batch Crafting/Containers, Focused Blueprint Runner (`build:advance`) & Bind-Mount Hot-Deploy

## Status

Accepted
Class: architecture

## Context and Problem Statement

A forensic audit of a 60-minute live survival house-building session on the Shanghai Paper 1.21.4 SMP server (`18:55–19:55`) exposed four compounding throughput bottlenecks and three correctness bugs in `@omachine/body-minecraft`:

1. **1-by-1 crafting and single-item container transfers (`30.1 s` for 53 planks, `11.3 min` for 110 stairs, `28 s` across 4 Brain turns for 1 chest)**:
   - `assemblePlanBatchesInWindow` placed every single ingredient via 1-by-1 right-clicks, each followed by `waitForWindowSlotSync(100)` + `delay(25)`. On Paper 1.21.4 (`stateIdUsed = true`), Mineflayer updates `window.slots` synchronously and Paper emits no redundant `set_slot` echoes when client predictions match — causing every single click to burn a full `125 ms` timeout, and any WAN packet reorder threw `"The crafting cursor changed."` leaving stale `WorldProject` locks.
   - `act(chest)` (`mode="store"|"take"`) only accepted one `(item, count <= 64)` pair per Brain tool turn, forcing multiple LLM round-trips and repeated open/close animations to move stacks.
   - `act(craft)` only accepted one `(item, count <= 64)` per call, forcing sequential Brain turns for multi-item material preparation.
2. **Blueprint option explosion starving Cerebellum (`92–121` options, entropy `0.86–0.88`, `30.5%–70%` `hold_position`)**:
   - During an active blueprint directive (`params.build_revision`), `projection/menu/construction.ts` enumerated individual `place:` / `row:` / `build_sphere:` / `build_move:` / `scaffold_up:` / `scaffold_clear:` coordinate candidates while `mobility.ts` and `world_ops.ts` still flooded the menu with `explore:*`, unrelated `visit:*`, `interact:*`, `inspect:*`, and `equip:*` noise. The decision model spent most steps oscillating or idling on `hold_position` instead of constructing the approved blueprint.
3. **Three live-verified correctness defects**:
   - `observation/read/self.ts` triggered `trapped.blocked = true` whenever the head block was non-air — including open doors (`acacia_door`) and overhead stairs (`acacia_stairs`) — while `entrapment.ts` only dug `SOFT_ENTRAPMENT_BLOCKS`, trapping the Cerebellum in a 52-tick `escape_entrapment` loop.
   - `PREFERRED_SCAFFOLD_MATERIALS` omitted `acacia_planks` and other newer wood planks, causing `executeScaffoldClimb` to fail when carrying acacia planks; `blueprint_linter.ts` only checked `dy === minSolidY` instead of real live-world 6-neighbor attachment.
   - `placeBlockAtPosition` returned only a boolean, hiding `no_support` / `out_of_reach` / `occupied` behind an opaque `"Could not confirm ..."` error string, and pitched-roof overhangs (`acacia_stairs` extending past wall corners) had no automatic temporary backing block during construction.
4. **Slow Brain polling loops and `3–5 min` Docker-rebuild deploy loop**:
   - The Brain sometimes issued `ws_exec("sleep 120")` polling turns waiting on a running Cerebellum blueprint instead of ending its turn and letting the completion interrupt wake it.
   - Rebuilding the full Docker image on the cloud host for a TypeScript logic change took `3–5 min` per iteration.

## Decision Drivers

- Keep Brain logistics (`act(chest)`, `act(craft)`) to one call per bulk staging or multi-recipe crafting job, matching Minecraft's native whole-stack / Shift-Click speed (`< 2 s`).
- Collapse active blueprint execution into ONE cohesive Cerebellum option (`build:advance`) backed by a deterministic, interruptible runner without degrading fine-grained single-block placement (`act(place)` and non-blueprint `place:*` / `row:*`).
- Preserve `< 50 ms` reflex/hazard interruptibility inside multi-block construction bursts and guarantee automatic top-down teardown of every temporary scaffold and overhang backing block.
- Eliminate the false suffocation loop by defining one shared `isSuffocatingHeadBlock()` predicate across observation and entrapment recovery.
- Keep all POMDP boundaries, acyclic imports, zero `.__*` monkey-patches, `<= 960`-line module ceilings, and `agent-native-surface` wording intact.

## Considered Options

1. **Whole-stack + binary-halving Shift-Click crafting, batch `items` on `act(chest)`/`act(craft)`, deterministic `build:advance` blueprint runner with active-build menu focus, unified `isSuffocatingHeadBlock`, and local-compile bind-mount hot-deploy** (Chosen).
2. **Keep per-coordinate `place:*`/`row:*` options during active blueprints and try to steer Cerebellum purely via prompt tuning**.
3. **Move all blueprint construction to a single blocking Brain `act(build)` tool call, removing Cerebellum from building**.

## Decision Outcome

Chosen option: **Option 1** — Implemented across:
- **Fast Stack-Batch Logistics (`action/skills/logistics/{crafting,containers}.ts`, `action/dispatch_world.ts`, `interface/handshake.ts`)**:
  - `assemblePlanBatchesInWindow` computes full stack counts (`<= 64` per round, `1` Shift-Click on slot 0 per batch) using whole-stack left-clicks and binary right-click halving without per-click `100 ms` echo timeouts, with single-retry cursor recovery and `count` raised to `2304`.
  - `craftBatchPlan` enables single-call multi-recipe recursive crafting (`act(craft, items={ ... })`).
  - `transferContainerItems` supports `items?: Record<string, number>` and `count` up to `2304` on `mode="store"|"take"` inside a single container open/close cycle.
- **Deterministic Interruptible Blueprint Runner & Focused Menu (`action/skills/building/{builder_runner,building,scaffolding,blueprint_linter}.ts`, `projection/menu/{context,construction,mobility,world_ops}.ts`, `policy/cerebellum/executor.ts`)**:
  - When `params.build_revision` matches the active design, `offerConstruction` emits ONE `build:advance` choice while `mobility.ts` and `world_ops.ts` suppress off-task exploration/ambient clutter (`<= 15` total options, preserving combat/survival/social/warehouse restock/craft choices).
  - `executeBlueprintAdvance` runs interruptible bursts (up to 24 ops / 12 s, checking abort & HP damage every op): rapid reach-sphere placement, automatic temporary backing blocks for overhanging eaves/diagonal stairs, sector navigation, auto-scaffolding with all `*_planks`, conflict clearing, sign writing, and top-down scaffold teardown when `placed === total`.
  - Outside active `build_revision`, Brain `act(place)` and Cerebellum fine-grained `place:*` / `row:*` remain 100% intact.
- **Correctness Fixes (`knowledge/{mobility,placement}.ts`, `observation/read/self.ts`, `action/skills/mobility/entrapment.ts`, `action/skills/primitives/blocks.ts`, `bodies/minecraft/SKILL.md`)**:
  - Unified `isSuffocatingHeadBlock()` excludes partial/passable blocks (`*_door`, `*_stairs`, `*_slab`, `*_fence`, `*_wall`, `glass`, etc.) in both `self.ts` and `entrapment.ts`.
  - `PREFERRED_SCAFFOLD_MATERIALS` includes all `*_planks`; `blueprint_linter.ts` anchors on live-world 6-neighbor support; `placeBlockAtPositionDetailed` surfaces exact structured error codes (`no_support`, `out_of_reach`, `occupied`, etc.).
  - `SKILL.md` documents single-call batch staging/crafting and forbids `sleep` polling loops during Cerebellum execution.
- **Fast Local-Compile Overlay Deploy (`scripts/hot-deploy-minecraft.mjs`)**:
  - Compiles locally and atomically swaps `/opt/o-machine-ops/runtime/minecraft-overlay/{dist,SKILL.md}` mounted read-only into `oms-body-minecraft`, cutting logic deploy turnaround from `3–5 min` to `~5–8 s`.

### Consequences

- Multi-stack plank/stair crafting drops from minutes to `< 2 s` and multi-item chest restocking drops from multiple Brain turns to a single `< 2 s` call.
- Active blueprint menus stay compact (`<= 15` options), collapsing decision entropy and `hold_position` waste while retaining full reactivity to mobs, damage, hunger, inventory restocking, and player chat.
- Fine-grained single-block placement (`act(place)` and non-blueprint `place:*`/`row:*`) has zero capability regression.
- All temporary scaffold blocks and overhang backing blocks are registered in `scaffoldPositions` and torn down automatically before `until.built` reports complete.

## Pros and Cons of the Options

### Option 1: Stack-batch logistics + focused `build:advance` runner + unified suffocation guard

- Good, because it splits work at the natural cognitive seam: Brain stages materials and authorizes blueprints in single high-leverage calls; Cerebellum owns continuous physical execution with immediate survival/social preemption.
- Good, because fine-grained placement stays completely untouched outside active blueprints.
- Neutral, because `scripts/hot-deploy-minecraft.mjs` requires a one-time bind-mount configuration on the host compose file (dependency updates still use `--rebuild-image`).

### Option 2: Keep 90+ coordinate options and tune prompts

- Good, because fewer projection changes.
- Bad, because a high-entropy 90-choice discrete menu forces the small decision model to spend most cycles oscillating across indistinguishable coordinates or picking `hold_position`.

### Option 3: Blocking Brain `act(build)` tool call

- Good, because simple single-threaded loop.
- Bad, because it removes Cerebellum from active building, breaking continuous threat reaction, companion responsiveness, and interruptible turn-scoped S1/S2 coordination ([ADR 0020](0020-minecraft-turn-scoped-s1-s2-yield-continuous-locomotion-and-drop-collection.md)).

## Links

- [ADR 0014](0014-minecraft-architectural-compiler-preview-and-scaffolding.md)
- [ADR 0020](0020-minecraft-turn-scoped-s1-s2-yield-continuous-locomotion-and-drop-collection.md)
- [ADR 0023](0023-minecraft-single-pass-chunk-scanner-and-1214-sneak-protocol.md)
- `bodies/minecraft/src/action/skills/building/builder_runner.ts`
- `bodies/minecraft/src/action/skills/logistics/crafting.ts`
- `bodies/minecraft/src/action/skills/logistics/containers.ts`
- `scripts/hot-deploy-minecraft.mjs`
