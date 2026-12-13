# 0018 — Unified 6-mode supply chain, physical self-describing warehouse, and phased fluid/sign blueprints for `@omachine/body-minecraft`

## Status

Accepted
Class: architecture

## Context and Problem Statement

After consolidating `@omachine/body-minecraft` into strict POMDP and Tier-0 boundaries ([ADR 0017](0017-minecraft-declarative-action-registry-tier0-skill-packaging-and-anti-rot-guards.md)), real survival gameplay exposed four intertwined resource-economy limitations:

1. **Fragmented acquisition & silent 1.21.4 breakage**: Gathering was limited to naive single-block digging with no vein/tree traversal, fluid scooping, mob-drop hunting, or regenerating-contraption farming; meanwhile `prismarine-item` 1.18.0 crashed on 1.21.4 `enchantments`, `minecraft-data` 1.21.4 mis-flagged 93 core blocks as `incorrect_for_wooden_tool`, `mineflayer` furnace fuel/progress events raced, and `prismarine-block` 1.23.0 crashed decoding 1.21.4 sign NBT.
2. **Unorganized storage & S1 menu explosion**: Double chests split into duplicate keys, blocked chest lids hung `openContainer` for 10s, and `projection/menu/world_ops.ts` emitted `M x N` chest-item (`store:*`) and `placeable x airSpaces` (`place:*`) Cartesian options (reaching 77KB / 440 options around a multi-chest base).
3. **No structured physical warehouse**: Agents had no way to build, label, discover, sort into, or restock from categorized multi-bay warehouses — nor to interoperate with pre-existing unlabeled player chests.
4. **No fluid/sign phased construction**: Blueprints were flat single-pass solid-block lists incapable of building multi-stage contraptions such as cobblestone generators (where walls and channels must complete before water is poured, and water must settle before lava is poured) or sign-labeled warehouse walls.

How should `@omachine/body-minecraft` unify resource acquisition, categorized warehousing, multi-furnace production, and phased contraption building without bloating external Brain tools, introducing shadow off-world databases, or breaking mod compatibility?

## Decision Drivers

- **Zero external Brain tool bloat**: Keep the Brain surface at 12 domain tools (`+0`), extending existing verbs (`mine`, `use`, `chest`, `smelt`, `query`, `design_blueprint`) and adding only 1 atomic verb (`hunt`, 25 total) where combat loot acquisition has genuinely distinct safety semantics.
- **Physical world as single source of truth**: Warehouse layout and bay categories must live visibly in the Minecraft world (signs, item frames, and actual chest contents) so human players and agents share one world with zero private hidden databases.
- **Mod-friendly zero-hardcode semantics**: Item categorization, fluid handling, and tool checks must work on vanilla and modded servers via structural suffix/keyword/tag heuristics and server registries rather than fragile closed whitelists.
- **Zero upstream/protocol blindness**: Fix real Mineflayer / Prismarine / Java 1.21.4 protocol gaps directly at the owning `observation/decode/*` and `action/skills/primitives/*` boundaries rather than patching around them in prompts.
- **Strict Tier-0 & LOC compliance**: Respect all 7 automated anti-rot gates in `tests/architecture.test.ts` (including `<= 960` LOC/file and Tier-0 unidirectionality).

## Considered Options

1. **Dedicated per-task Brain tools + private JSON warehouse registry** — Add separate Brain tools (`build_cobblegen`, `sort_warehouse`, `mine_vein`, `farm_mob`, `scoop_fluid`) and persist a private `warehouse_schema.json` file mapping chest coordinates to categories.
2. **Unified 6-mode supply chain + physical self-describing warehouse + phased fluid/sign blueprints (chosen)** — Keep 12 Brain tools (`+1` atomic verb `hunt`), derive warehouse categories from in-world signs, 1.21.4 item frames, and unlabeled chest content-majority inference (Decision 1A), classify items with a mod-friendly 10-category semantic taxonomy (Decision 2A), and extend `design_blueprint` with `phase` (`0..16`), `sign_text`, native fluid voxels, and bounded fluid-flow BFS linting (Decision 3A).
3. **Pure Brain-driven step-by-step micro-actions** — Leave `mine`, `chest`, and `design_blueprint` minimal and rely on the Brain LLM to issue dozens of raw coordinate `mine`, `chest(store)`, and `use` calls per task.

## Decision Outcome

Chosen option: **Option 2**.

- **Unified 6-mode resource acquisition & 1.21.4 protocol fixes**:
  - `knowledge/resources.ts`, `observation/read/resources.ts`, and `action/skills/logistics/{harvest,hunting,furnace,crafting}.ts` implement vein/tree mining, fluid/snow/milk scooping (`action/skills/primitives/fluids_and_signs.ts`), pet-safe mob-drop `hunt`, Silk Touch / Fortune / Shears tool selection, 6-face dig safety, multi-furnace parallel `batch_smelt`/`collect_all`, and unified supply-chain DAG planning across carried, warehouse, craftable, and smeltable stock.
  - Direct 1.21.4 fixes live at their owning boundaries: `observation/decode/items.ts` (1.21.4 enchantments), `knowledge/resources.ts` + `primitives/blocks.ts` (harvestability overrides & sign/chest sneak tick flush), `observation/decode/signs.ts` + `ingest/packet_world.ts` (1.21.4 sign NBT & `tile_entity_data` cache invalidation), `primitives/fluids_and_signs.ts` (`open_sign_entity` -> `update_sign` -> `tile_entity_data` verification & raycast-verified fluid pouring).
- **Physical self-describing warehouse (Decisions 1A & 2A)**:
  - `knowledge/categories.ts` provides a mod-friendly 10-category classifier (`ores`, `stone`, `wood`, `food`, `mobs`, `tools`, `redstone`, `building`, `farming`, `misc`) with bilingual EN/ZH sign parsing and content-majority category inference (`inferCategoryFromItems`) for unlabeled player chests.
  - `observation/read/warehouse.ts` canonicalizes double chests (`left`/`right` -> single `canonical_pos`), detects lid occlusion in `0ms` (including `sea_lantern` solid conductivity in 1.21.4), and verifies wall-sign backing blocks to avoid cross-bay label bleeding.
  - `action/skills/logistics/warehouse.ts` implements `deposit_sorted` (protecting gear/consumables/caller `reserve` with WAN-safe multi-item `set_slot` confirmation), `restock`, and `audit`.
- **Phased fluid/sign blueprints & regenerating contraptions (Decision 3A)**:
  - `action/skills/building/building_shapes.ts` splits geometric expanders cleanly out of `building_compiler.ts`, adding `phase` (`0..16`), `sign_text`, and native `water`/`lava` voxels.
  - `blueprint_linter.ts` enforces bounded Minecraft fluid-flow BFS containment, water-before-lava phase ordering, chest lid clearance, and sign constraints; `building.ts` executes strict phase gating, elevated fluid auto-scaffolding, and flowing-channel/reaction-product (`cobblestone`/`stone`/`basalt`) phase stability.
  - `action/skills/logistics/farm_cell.ts` harvests regenerating cells safely from the closest reachable safe vantage (preferring 1-2 step rims to maximize drop pickup before adjacent lava burns drops) with `allowContainedAdjacentLava: true` and automatic expendable stone pickaxe crafting.
- **Anti-Cartesian S1 menu (`projection/menu/world_ops.ts`)**:
  - Deletes `M x N` `store:*` and `placeable x airSpaces` Cartesian menu explosions (cutting S1 prompts by ~75% around multi-chest bases) and emits O(1) `warehouse:deposit_sorted`, `batch_smelt:<item>`, and `collect_all_furnaces` options.

## Pros and Cons of the Options

### Option 1 — Dedicated per-task Brain tools + private JSON warehouse registry

- Good, because each specialized workflow has a narrow top-level tool name.
- Bad, because it fragments the Brain tool surface (violating agent-native minimalism) and creates silent drift whenever human players add, rename, or reorganize chests in-world without editing the bot's private JSON file.

### Option 2 — Unified 6-mode supply chain + physical self-describing warehouse + phased fluid/sign blueprints

- Good, because human players and bots share one legible physical warehouse (signs, item frames, and chest contents), seamlessly supporting both freshly built warehouses and legacy unlabeled player bases.
- Good, because phased fluid/sign blueprints generalize cleanly across cobblestone/stone/basalt generators, water elevators, farms, and labeled storage halls using one compiler and one fluid-containment linter.
- Good, because fixing Java 1.21.4 Mineflayer/Prismarine defects in `observation/decode/*` and `action/skills/primitives/*` benefits every downstream skill permanently.
- Neutral, because `building_shapes.ts` and `warehouse.ts` add new focused modules, kept strictly within POMDP and 960-LOC ceilings.

### Option 3 — Pure Brain-driven step-by-step micro-actions

- Good, because it requires less deterministic skill code.
- Bad, because LLM round-trip latency and coordinate arithmetic fail routinely on multi-chest sorting, 6-face lava safety, fluid phase timing, and 32-cycle contraption farming.

## Links

- Builds on [0014](0014-minecraft-architectural-compiler-preview-and-scaffolding.md), [0015](0015-minecraft-combat-substrate-and-tier0-traversal-loadout.md), [0016](0016-minecraft-3d-mobility-entrapment-and-1214-vehicle-protocol.md), and [0017](0017-minecraft-declarative-action-registry-tier0-skill-packaging-and-anti-rot-guards.md).
- Contract specification: [Spec 0012](../specs/0012-minecraft-resource-logistics-warehouse-and-production-substrate.md).
- Automated verification suites: [tool_stewardship_and_dig_safety.test.ts](../../bodies/minecraft/tests/tool_stewardship_and_dig_safety.test.ts), [resources_supply_chain.test.ts](../../bodies/minecraft/tests/resources_supply_chain.test.ts), [warehouse_signs_and_phased_blueprint.test.ts](../../bodies/minecraft/tests/warehouse_signs_and_phased_blueprint.test.ts), and [architecture.test.ts](../../bodies/minecraft/tests/architecture.test.ts).
