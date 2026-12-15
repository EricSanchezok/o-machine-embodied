# 0029. Java 1.21.4 Linear Light Decoding, Inventory Window Sync, Window Arbiter Preservation, and Blueprint Auto-Archival

## Status

Accepted
Class: bug-fix

## Context and Problem Statement

Live multiplayer telemetry on Paper 1.21.4 with RPG/grave plugins and co-builders surfaced five compounding perception and execution bugs:

1. **Global chunk light X-axis mirroring & non-full-block feet sampling**: Upstream `prismarine-chunk` (`src/pc/1.18/ChunkColumn.js`) passes Minecraft's flat 2048-byte little-endian `DataLayer` light nibble buffer into `BitArrayNoSpan.readBuffer()`, which reads pairs of big-endian 32-bit integers into `[data[i + 1], data[i]]`. Every 16-block X row was mirrored across `x <-> (14 - (x & ~1)) + (x & 1)`, reporting `light=0` in brightly lit rooms and open daytime doorways whenever the mirrored X coordinate happened to hold a solid block. Standing on non-air partial blocks (`oak_stairs`, slabs, `dirt_path`, carpets) further sampled `0/0` inside the occupied cell, while `viewer.ts` darkened night POVs regardless of local `blockLight`.
2. **Post-chest-close inventory cache desync**: Under Java 1.17–1.21.4 `ContainerSynchronizer`, Paper omits redundant `set_slot` echoes when client click prediction matches server state. On `closeWindow()`, Mineflayer updates `bot.inventory.slots` via `copyInventory(window)`, but `store.inventory.player` retained stale pre-chest `null` overrides that `readInventory()` returned unconditionally, causing false `Raw shortage` and premature S1 `consult` until a subsequent manual block placement forced a `set_slot(0)` refresh.
3. **Premature window closure on `act(action="window")` & incomplete grave recovery**: `BodyArbiter.begin()` / `stopAll()` exempted only `"window:"` (S1) while omitting `"brain:window"` (S2), closing open grave/server GUI windows 1 microsecond before `act(action="window")` ran. Meanwhile `recoverCorpse` ignored explicit `entity_id`, and `interact` lacked `sneak?: boolean` for shift-right-click plugin interactions.
4. **Hardcoded `/20` vitals, transient low-health alerts, duplicate doors, and raw RPG mob labels**: RPG servers modify `generic.max_health` beyond 20 and trigger 1-tick health recalculations; `decodeInteractablePositions` emitted both lower and upper halves of 2-tall doors alongside decorative trapdoors; and LevelledMobs nametags leaked Unicode homoglyphs and raw `entity.minecraft.*` keys into prompts.
5. **Completed blueprints nagging on later renovations & accusatory linter hints**: Finished blueprints remained in `active_blueprint` indefinitely (and `WorldProject.saveDesign` skipped persisting cleared states), so later co-builder renovations (e.g., adding a sorting hopper) triggered conflict warnings; `blueprint_linter.ts` also warned about interior darkness without consulting live ambient light.

## Decision Drivers

- Keep `node_modules/` untouched while fixing upstream `prismarine-chunk` light corruption with zero per-chunk overhead across both `map_chunk` and `update_light`.
- Preserve rich Java 1.21.4 item component metadata (`custom_name`, `lore`, server-registry enchantments) in `InventoryRecord` without letting stale cached slots shadow live post-click `bot.inventory.slots`.
- Maintain strict single-source predicates and zero dual tracks across `shared/`, `observation/`, `action/`, `projection/`, and `interface/`.
- Separate active construction blueprints from completed historical structures so finished builds never interfere with collaborative renovations.

## Considered Options

1. **Runtime prototype patch in `shared/light_compat.ts` + targeted live-slot reconciliation + single-source arbiter/vitals/blueprint lifecycle (Selected)**
   - Patch `ChunkColumn.prototype.loadParsedLight` once on the first loaded chunk column (replaying that first column once) using little-endian `readUInt32LE` and unified `parseLightMaskBigInt` (supporting `[hi, lo]` tuples and `BigInt[]`).
   - Reconcile `InventoryRecord.player` slots against live `(name, count)` on `bot.inventory.updateSlot` and `bot.windowClose`, preserving rich metadata when `(name, count)` match.
   - Unify window preservation under `isExplicitWindowAction`, unify attribute modifier math under `readEntityAttribute`, auto-archive completed blueprints into `lastCompleted` (`status: "completed"`), and calibrate `blueprint_linter.ts` against live ambient light.
2. **Fork/patch `prismarine-chunk` via `patch-package` and clear `InventoryRecord.player` completely on every window event**
   - Adds fragile `node_modules` patch maintenance on dependency upgrades and strips rich 1.21.4 item metadata from untouched hotbar items on every container open/close.
3. **Keep completed blueprints active with an opt-in `clear_blueprint` Brain tool**
   - Pushes unnecessary bookkeeping onto the LLM Brain and still leaves finished buildings exposed to false conflict alerts whenever teammates remodel.

## Decision Outcome

Chosen option: **Option 1**, because it resolves every defect at its true protocol or lifecycle owner with zero dependency forks, zero extra Brain cognitive load, and full preservation of 1.21.4 component metadata and POMDP layer boundaries.

### Consequences

- `shared/light_compat.ts` is loaded in `connection/session.ts` beside `installSneakProtocolCompat` and `installJava1214InventoryProtocolCompat`, restoring exact server sky/block light across all chunks and live torch updates.
- `observation/read/sensors.ts` (`readLight`, `sampleAvatarBlockLight`) samples both feet and head (+1y) when standing inside non-air partial blocks and deduplicates 2-tall door upper halves at source; `observation/view/viewer.ts` lifts night brightness when `localBlockLight >= 8`.
- `observation/record/inventory.ts` + `observation/ingest/packets.ts` reconcile drifted player slots immediately on `updateSlot` and `windowClose` without wiping untouched custom items.
- `action/arbiter.ts` preserves open windows for both S1 (`window:*`) and S2 (`brain:window*`); `recoverCorpse` targets explicit `entity_id` / `pos`; `interact` supports `sneak?: boolean` with guaranteed `forceReleaseSneak`.
- `shared/mineflayer_ext.ts` unifies attribute evaluation (`getBlockInteractionRange`, `getEntityMaxHealth`, `formatHealthValue`); `world_events.ts` debounces `low_health_danger` by 120 ms and suppresses duplicate alerts at `<= 0 HP`; `entities.ts` normalizes plugin-generated mob labels (`normalizeMobDisplayName`).
- `BlueprintBuilder` transitions completed builds into `lastCompleted` (`status: "completed"`), `WorldProject.saveDesign` persists completed/cleared state cleanly, `interface/lifecycle.ts` (`evaluateActiveBlueprintProgress`) auto-archives finished builds, and `blueprint_linter.ts` keeps strict physical `errors` while using ambient-aware neutral warnings.

## Pros and Cons of the Options

### Option 1 — Single-source protocol compat, selective reconciliation & automatic lifecycle archival

- Good, because no `node_modules` patches or forked packages are needed.
- Good, because chunk #1 and every subsequent `map_chunk` / `update_light` run at native speed with zero redundant decoding.
- Good, because untouched custom/enchanted items retain full 1.21.4 component metadata across chest visits.
- Neutral, because `shared/light_compat.ts` relies on `prismarine-chunk`'s `ChunkColumn` fields (`skyLightSections`, `blockLightSections`, `skyLightMask`, `blockLightMask`, `emptySkyLightMask`, `emptyBlockLightMask`), verified directly against the installed package in `tests/light_compat.test.ts`.

### Option 2 — Patch `node_modules` and wipe `InventoryRecord.player`

- Bad, because `patch-package` drifts on lockfile updates and requires extra Docker build hooks.
- Bad, because blanket cache clearing loses decoded 1.21.4 lore/custom-name metadata on untouched slots.

### Option 3 — Manual `clear_blueprint` tool

- Bad, because it adds an extra Brain tool and failure mode for something deterministically observable from `placed === total && unknown === 0 && scaffoldCount === 0`.

## Links

- [ADR 0014](0014-minecraft-architectural-compiler-preview-and-scaffolding.md) — Architectural compiler, linter, and scaffolding baseline.
- [ADR 0023](0023-minecraft-single-pass-chunk-scanner-and-1214-sneak-protocol.md) — Java 1.21.4 sneak protocol compat.
- [ADR 0025](0025-java1214-inventory-protocol-antiloop-and-situational-judgment.md) — Java 1.21.4 inventory `stateId` and cursor compat.
- [docs/architecture.md](../architecture.md) — Updated module map including `shared/light_compat.ts`.
