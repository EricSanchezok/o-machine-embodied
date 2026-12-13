# Minecraft Generalized Resource Acquisition, Categorized Physical Warehouse, and Phased Contraption Production (Substrate C)

Artifact-Version: 1
Status: Implemented

## Intent

Upgrade `@omachine/body-minecraft` from basic single-block mining and ad-hoc single-chest storage to a unified, single-track **Resource, Logistics, Categorized Warehouse, and Phased Production Substrate (Substrate C)** built on the **Dual-Posture Protocol-Native Precision** principle ([ADR 0015](../decisions/0015-minecraft-combat-substrate-and-tier0-traversal-loadout.md)) and the consolidated POMDP architecture ([ADR 0017](../decisions/0017-minecraft-declarative-action-registry-tier0-skill-packaging-and-anti-rot-guards.md)). Approved by owner on 2026-12-13 (Decisions 1A Physical Self-Describing Warehouse + Unlabeled Chest Content Inference, 2A Zero-Heuristic Mod-Friendly Semantic Classifier, 3A Phased Fluid/Sign Blueprints with Fluid Containment Linter).

Non-goals: zero edits to the `o-machine` Rust kernel, zero server-side cheats/OP commands, and zero bloat of external Brain tools (kept at 12 tools, adding only 1 atomic verb `hunt` for 25 total verbs).

## Contract

1. **Generalized 6-Mode Resource Acquisition & 1.21.4 Tool Stewardship (`knowledge/resources.ts`, `observation/decode/items.ts`, `observation/read/resources.ts`, `action/skills/primitives/{blocks,fluids_and_signs}.ts`, `action/skills/logistics/{harvest,hunting}.ts`)**:
   - Cover all 6 survival acquisition channels through unified interfaces: terrain mining (`mine(mode="vein"|"tree"|"block"|"clear")`), fluid & snow scooping (`use(mode="scoop")` for `water`, `lava`, `powder_snow`, cow `milk_bucket`), combat loot hunting (`hunt(target, count?, drop?)` reusing Substrate A combat + 1.21.4 loot drops while protecting tamed/named/leashed pets and filtering LevelledMobs health-bar nametags), special tool drops (Silk Touch / Fortune / Shears with zero-waste tool selection), multi-furnace smelting, and regenerating contraption farming (`mine(mode="farm_cell", pos, count?)`).
   - Decode real Java 1.21.4 `enchantments` / `stored_enchantments` components (fixing `prismarine-item` 1.18.0 non-iterable `item.enchants`), evaluate real harvestability overrides (fixing `minecraft-data` 1.21.4 `incorrect_for_wooden_tool` on 93 core blocks), protect low-durability enchanted tools (`<= 15`), and enforce 6-face dig safety (blocking floor-drop into void/lava, ceiling/side lava breakthroughs, and falling gravel/sand suffocation, with explicit opt-in `allowContainedAdjacentLava` for contraption cells).
   - Provide `query(kind="resources", item?)` combining loaded-chunk vein/tree/fluid/crop scanning with live entity loot matching.
2. **Multi-Furnace Parallel Scheduler & Full Supply-Chain DAG (`action/skills/logistics/{furnace,crafting}.ts`, `action/skills/building/blueprint_linter.ts`)**:
   - `smelt(mode="batch_smelt"|"collect_all"|"single")` discovers and schedules across multiple nearby furnaces / blast furnaces / smokers (`blast_furnace` for ores, `smoker` for food), persists active furnace slots in `WorldRecord`, distributes balanced fuel + inputs, and collects across both local 24m scan and persisted `WorldRecord` entries within 48m.
   - `craft(recursive=true)` resolves arbitrary multi-step crafting + smelting DAGs (auto-clearing cursor/motion before opening crafting tables to work around `prismarine-windows` multi-batch cursor desync, and auto-crafting backup expendable stone tools).
   - `materials` and `design_blueprint` share one supply-chain resolver factoring carried inventory, known warehouse stock, craftable intermediates, smeltable ores, and concrete `next_actions`.
3. **Java 1.21.4 Signs, Double-Chest Canonicalization & Physical Self-Describing Warehouse (`knowledge/categories.ts`, `observation/decode/signs.ts`, `observation/read/warehouse.ts`, `action/skills/logistics/{containers,warehouse}.ts`)**:
   - Decode 1.21.4 `front_text`/`back_text` sign NBT directly (avoiding `prismarine-block` 1.23.0 `JSON.parse` crash), update live cache on `tile_entity_data`, and write signs reliably via `open_sign_entity` -> `update_sign` -> `tile_entity_data` verification with 4-line x 45-char sanitization.
   - Canonicalize double chests (`left`/`right` halves -> single `canonical_pos` in `WorldRecord` and `query(kind="containers")`) and fast-fail chest lid occlusion in `0ms` (`isChestLidBlocked`, respecting `sea_lantern` solid conductivity in 1.21.4).
   - Scan physical warehouse bays from attached wall/standing signs (verified against backing face to prevent cross-bay label bleeding), 1.21.4 `item_frame` metadata slot 8, and Decision 1A unlabeled player-chest content-majority category inference across 10 mod-friendly categories.
   - Support `chest(action="deposit_sorted"|"restock"|"audit")` protecting worn armor, best weapon/tools, torches, food, water bucket, and caller `reserve`, with WAN-safe multi-item `set_slot` confirmation.
4. **Phased Fluid/Sign Blueprints, Contraption Farming & Anti-Cartesian S1 Menu (`action/skills/building/{building_shapes,building_compiler,blueprint_linter,building}.ts`, `action/skills/logistics/farm_cell.ts`, `projection/menu/{world_ops,construction}.ts`)**:
   - Split geometric expanders into `building_shapes.ts`; add `phase` (`0..16`), `sign_text` (`1..4` lines on signs), and native `water`/`lava` fluid voxels to `design_blueprint`.
   - Enforce bounded Minecraft fluid-flow BFS containment, water-before-lava phase ordering, chest lid clearance, and sign validation in `blueprint_linter.ts`; execute strict phase gating, raycast-verified fluid pouring (`hasClearPourRay`), elevated fluid auto-scaffolding, and flowing-channel/reaction-product tolerance (`cobblestone`/`stone`/`basalt`) in `building.ts`.
   - Execute `mine(mode="farm_cell", pos, count?)` from the closest safe solid vantage (climbing reachable 1-2 step rims to catch drops before adjacent lava burns them) with zero wall/lava damage.
   - Eliminate both `M x N` `store:*` chest-item and `placeable x airSpaces` Cartesian S1 menu explosions, replacing them with O(1) `warehouse:deposit_sorted`, `batch_smelt:<item>`, and `collect_all_furnaces` choices.

## Plan

Ship in two atomic verified phases inside `bodies/minecraft`: Phase C1 (6-mode acquisition, 1.21.4 tool/enchant/dig safety, multi-furnace scheduler, supply-chain DAG, resource radar) followed by Phase C2 (1.21.4 signs, double-chest canonicalization, physical categorized warehouse, phased fluid/sign blueprints, `farm_cell`, S1 anti-Cartesian cleanup, and live cross-substrate QA).

## Verification

- `cd bodies/minecraft && npx tsc --noEmit && npx vitest run && npm run check && npm run build`
- `cd sdks/typescript && npm test`
- `node scripts/run-gates.mjs`
- Live 19-scenario acceptance suite on Shanghai Paper 1.21.4 SMP (`C1-1..C1-9` + `C2-1..C2-9` + `C-END` full cross-substrate Living Companion Economy Loop with live `jev-latest` S1 online decisions and real WebGL POV captures).

## Evidence

- Phase C1 acquisition, 1.21.4 tool stewardship & 6-face dig safety test suites: [tool_stewardship_and_dig_safety.test.ts](../../bodies/minecraft/tests/tool_stewardship_and_dig_safety.test.ts), [resources_supply_chain.test.ts](../../bodies/minecraft/tests/resources_supply_chain.test.ts)
- Phase C2 1.21.4 signs, double-chest canonicalization, warehouse sorting/inference, phased fluid blueprints & flow-channel regression suite: [warehouse_signs_and_phased_blueprint.test.ts](../../bodies/minecraft/tests/warehouse_signs_and_phased_blueprint.test.ts)
- POMDP, Tier-0, file-size & handshake anti-rot gate suite: [architecture.test.ts](../../bodies/minecraft/tests/architecture.test.ts)
- Architectural decision record: [ADR 0018](../decisions/0018-minecraft-unified-supply-chain-physical-warehouse-and-phased-contraptions.md)
