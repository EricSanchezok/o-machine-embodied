# 0025 — Java 1.21.4 Full-Window Inventory Protocol Closure, Universal No-Progress Loop Guard & Situational Judgment

## Status

Accepted
Class: architecture

## Context and Problem Statement

Live survival play on Paper `1.21.4` surfaced four coupled systemic failure modes in `@omachine/body-minecraft`:

1. **Cross-window inventory & cursor protocol desync (Mineflayer `4.39` vs Paper `1.21.4`)**:
   - Mineflayer `4.39` tracks a single global `stateId` across all windows (`inventory.js:33-38`). Opening/closing a chest (`windowId > 0`) clobbers `windowId = 0`'s `stateId`, and background `set_slot(windowId = 0)` packets clobber an open crafting table (`windowId > 0`) mid-craft. Paper responds with delayed `window_items` resyncs that rewind slots and cursor mid-assembly (`no_source`, `pickup_mismatch`, `unexpected_cursor`).
   - Java `1.21.2+` replaced `set_slot(windowId = -1)` with `set_cursor_item`, which Mineflayer `4.39` does not listen to, leaving stale ghost cursors until full reconnect (`leave_server -> join_server`).
   - `set_player_inventory` updates while a container window is open only mutate `bot.inventory`, not `bot.currentWindow`'s player-inventory slot region.
2. **High-entropy non-build menus and `ok: true` oscillation loops**:
   - Exposing `equip:<item>` for every carried item caused Cerebellum to oscillate infinitely between `equip:torch` and `equip:stone_pickaxe` even though every concrete action (`mine`, `place`, `defend`, `hunt`, `eat`, `use`, `build:advance`) already auto-equips its required item.
   - `params.until.inventory` did not populate `targetSourceBlocks` or `targetDropMobs`, dumping `90–114` ambient options (`H ≈ 0.90`).
   - Landmark visit hiding (`< 1.8 m` from block corner) clashed with arrival (`1.05 m` from block center), and `wave`/`nod` had zero cooldown, producing `visit` × 35 and `wave` × 20 loops.
   - `OptionHistory` only suppressed `ok: false` failures, remaining blind to repeated `ok: true` zero-progress loops.
3. **Rigid non-physical rules ("give a fish" vs "teach to fish")**:
   - `analyzeDigSafety` unconditionally banned mining `feet - (0,1,0)` even when safe solid rock sat directly below, blocking valid underfoot ore extraction and demolition steps.
   - Guidance and accumulated Brain directives hardcoded arbitrary thresholds (`HP < 12`, blanket creeper retreat, blanket underfoot bans) and stuffed 3D staircase coordinate prose into `set_directive` instead of using `design_blueprint(mode="demolish")`.

## Decision Drivers

- Fix Java `1.21.4` inventory/cursor protocol bugs once at the connection boundary so every window consumer (crafting, chests, furnaces, villagers, workstations) benefits automatically with zero reconnect workarounds.
- Keep System-1 discrete menus focused and low-entropy across both build and gathering assignments without sacrificing any underlying capability.
- Guard universally against zero-progress `ok: true` loops while preserving legitimate continuous progress and survival actions.
- Base safety and prompts on physical causality and situational risk/reward judgment rather than rigid arbitrary thresholds.
- Respect the `960`-line module ceiling (`blocks.ts` and `adapter.ts`) and all seven `agent-native-surface` laws.

## Considered Options

1. **Single-source protocol compat + focused menus + universal `OptionHistory` loop guard + causal `dig_safety.ts` & principle-first prompts** (selected).
2. **Per-skill retry/relog workarounds and per-bug prompt patches**: auto-reconnect on craft failure, hardcode special cases for `torch`/`pickaxe` and `wave`, and keep rigid safety bans.
3. **Forking Mineflayer locally**: patching `node_modules/mineflayer` directly in a vendored fork.

## Decision Outcome

Chosen option: **Option 1**.

- **Protocol closure**: Added `installJava1214InventoryProtocolCompat(bot)` in `bodies/minecraft/src/shared/mineflayer_ext.ts` (loaded once from `connection/session.ts` alongside `installSneakProtocolCompat`), maintaining per-`windowId` `stateId` maps (while preserving explicit `stateId: -1` `_syncWindow` probes), handling `set_cursor_item`, and mirroring `set_player_inventory` into active container windows. Updated `action/inventory_resync.ts` and `action/skills/logistics/crafting_window.ts` with 15 ms pickup pacing and pre-recovery `_syncWindow`.
- **Menu de-noising & gather focus**: Extended `projection/menu/context.ts` to derive `targetSourceBlocks`, `targetDropMobs`, and `isActiveGather` from all `neededMaterials` (including `params.until.inventory`); removed ambient `equip:*` spam from `projection/menu/world_ops.ts` (retaining explicit `allowed`/`material`, combat danger weapons/shields, and free-roam held-usable items); focused `offerHarvest`, `offerInteractions`, and `offerInventoryActions` during `isActiveGather`; switched `projection/menu/mobility.ts` to block-center distance with `3.5 m` landmark hysteresis; and added a 30 s natural cooldown on `wave`/`nod` (reset on player stimuli).
- **Universal zero-progress loop guard**: Extended `policy/cerebellum/option_history.ts` with `computeProgressDigest` and a 5-step zero-progress detector on repeating `ok: true` non-survival options (<= 2 option IDs within 45 s), automatically applying 30 s tabu suppression and projecting `topics.stalled` via `projection/perception_frame.ts`.
- **Causal dig safety & principle-first prompts**: Extracted `action/skills/primitives/dig_safety.ts` from `blocks.ts`, replacing the blanket underfoot ban with `inspectUnderfootLanding` (allowing 0-damage drops `<= 3` blocks onto safe solid ground or water while blocking lava, hazards, 4+ block drops, adjacent landing lava, and unloaded void). Upgraded `interface/cerebellum_guidance.ts` and `bodies/minecraft/SKILL.md` to principle-first situational risk/reward reasoning and `design_blueprint(mode="demolish")` for geometric 3D excavations.

## Pros and Cons of the Options

### Option 1 — Single-source protocol compat, focused menus, universal loop guard & causal safety

- Good, because fixing `stateId` / `set_cursor_item` / `set_player_inventory` once in `mineflayer_ext.ts` heals every inventory consumer without touching Mineflayer internals or adding relog hacks.
- Good, because removing redundant `equip:*` and focusing `isActiveGather` cuts menu bloat from `~100` to `~20` options while preserving 100% of Brain and Cerebellum capabilities.
- Good, because `OptionHistory` now catches any future `ok: true` zero-progress loop generically, not just today's symptoms.
- Good, because causal underfoot physics and principle-first guidance let the agent make intelligent goal-driven decisions (e.g., hunting creepers, taking calculated risks, mining safe underfoot ore).
- Bad, because existing tests and golden fixtures asserting unconditional `equip:torch` must be updated atomically.

### Option 2 — Per-skill relog workarounds and narrow patches

- Good, because quick to hack in isolation.
- Bad, because reconnecting breaks immersion, resets transient state, leaves chests/furnaces/workstations broken, and leaves future `ok: true` loops unguarded.

### Option 3 — Maintaining a vendored Mineflayer fork

- Good, because fixes live inside `inventory.js`.
- Bad, because maintaining a fork creates ongoing upstream merge friction compared to a 100-line typed protocol shim next to `installSneakProtocolCompat`.

## Links

- [0023 — Single-Pass Zero-Allocation Chunk Scanner, Region-Scoped Cache & Java 1.21.4 Sneak Protocol Closure](0023-minecraft-single-pass-chunk-scanner-and-1214-sneak-protocol.md)
- [0024 — Stack-Batch Crafting/Containers, Focused Blueprint Runner (`build:advance`) & Bind-Mount Hot-Deploy](0024-minecraft-batch-logistics-and-focused-blueprint-builder.md)
- [Architecture](../architecture.md)
