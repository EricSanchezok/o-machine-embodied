# Minecraft Complete Life, Agriculture, Husbandry, Villager Economy, and Gear Progression Substrate (Substrate D)

Artifact-Version: 1
Status: Implemented

## Intent

Upgrade `@omachine/body-minecraft` with a comprehensive, zero-omission, single-track **Life, Agriculture, Husbandry, Villager Economy, and Endgame Gear Progression Substrate (Substrate D)** built on the **Dual-Posture Protocol-Native Precision** principle ([ADR 0015](../decisions/0015-minecraft-combat-substrate-and-tier0-traversal-loadout.md)), the consolidated POMDP architecture ([ADR 0017](../decisions/0017-minecraft-declarative-action-registry-tier0-skill-packaging-and-anti-rot-guards.md)), and the Substrate C supply-chain/warehouse base ([ADR 0018](../decisions/0018-minecraft-unified-supply-chain-physical-warehouse-and-phased-contraptions.md)). Approved by owner on 2026-12-14 (Decisions 1A Keep 12 External Brain Tools with 3 Orthogonal Atomic Verbs `farm`, `trade`, `station` + `query(kind="villagers")`; 2A Controlled `trade(mode="roll_profession")` with 3 Hard Safety Guardrails; 3A Two Atomic Verified Milestones D1 & D2).

Non-goals: zero edits to the `o-machine` Rust kernel, zero server-side cheats/OP commands, and zero external Brain tool bloat (locked at 12 tools, expanding atomic verbs `25 -> 28`).

## Contract

1. **Complete Java 1.21.4 Agriculture, Farm Utilities, Husbandry & Open-Water Fishing (`knowledge/agriculture.ts`, `action/skills/life/{farming,farm_utilities,husbandry,pen_custody,fishing}.ts`)**:
   - Cover all 4 Java 1.21.4 crop families (15 species): Replant-in-place (`wheat`, `carrots`, `potatoes`, `beetroots`, `nether_wart`, `torchflower`, `pitcher_crop`), Basal-Preserving (`sugar_cane`, `cactus`, `bamboo`, `kelp`), Stem-Preserving (`melon` / `pumpkin` protecting stems, `cocoa`), and Non-Destructive Right-Click Interact (`sweet_berry_bush`, `cave_vines` / glow berries), with zero farmland trampling (`canDig = false`, jump-free walking, step-aside replant retry).
   - Provide `farm` utility modes: hydrated & dry tilling (`till` / `till_dry`), selective `bonemeal`, `compost` (level-drop confirmation for `bone_meal` output), zero-fuel `campfire` cooking (4 slots with WAN load polling and sub-block drop pickup), and safe `beehive` / `bee_nest` harvesting (smoke/campfire check, shear honeycomb / bottle honey with jump-pickup for elevated hives and zero bee aggro).
   - Cover all 28 Java 1.21.4 animal species (`breed`, `tame`, `tend`, `lure`, `pet_sit`, `pet_stand`), including 2D-BFS outside-perimeter over-the-fence `PenGateCustodian` (`pen_custody.ts`, zero escapes), empty-hand horse/donkey/mule/llama/camel taming + saddle handoff to Substrate B `mount`, and Java 1.21.4 `fishing_bobber` `biting` metadata open-water fishing (`fish`).
2. **All 15 Villager Professions, Wandering Trader & Controlled Profession Rolling (`knowledge/economy.ts`, `observation/read/villagers.ts`, `observation/record/world_record.ts`, `action/skills/stations/villagers.ts`)**:
   - Decode all 15 Java 1.21.4 villager professions (`0..14`), all 13 job-site bijections, career levels (`1..5`), biome types (`0..6`), baby flags, and `wandering_trader`; reject non-tradeable `none` / `nitwit` / baby villagers in `0ms` without wasting packets.
   - Decode raw `trade_list` packets directly (preserving Java 1.21.4 `stored_enchantments` and net discounted pricing `clamp(base + specialPrice + floor(demand * priceMultiplier), 1, 64)`), bypass Mineflayer's `villager.js` `wandering_trader` crash, archive offers by UUID in `WorldRecord`, and surface `query(kind="villagers", query?)` searchable by profession, item, or enchantment.
   - Execute exact-count trades (`trade(mode="buy"|"sell", count)`) via normal single left-clicks (`takeSingleOutputToInventory`) instead of shift-click full-stack overspending.
   - Implement Decision 2A controlled `trade(mode="roll_profession")` guarded by 3 hard invariants: (1) authoritative `experience === 0 && level === 1` novice-only lock check, (2) explicit verified single job-site block only, (3) bounded `max_attempts <= 24`, waiting for the villager's `ValidatePoi` drop to `"none"` before replacing the workstation.
3. **All 8 Non-Crafting Java 1.21.4 Workstations & Protocol-Native Window Engine (`action/skills/stations/{window_protocol,enchanting,anvil,smithing_grindstone,brewing,utility_stations}.ts`, `observation/ingest/inventory.ts`, `observation/decode/items.ts`)**:
   - Pre-attach `open_window`, `trade_list`, `craft_progress_bar`, `window_items`, `set_slot`, and `close_window` listeners in `window_protocol.ts`; guarantee cursor-safe cleanup (`safeCloseStationWindow`) and defeat `prismarine-windows`'s 3-slot `minecraft:smithing` inventory-shift corruption in BOTH `reconcileBotInventoryFromRawSlots` and `observation/ingest/inventory.ts` (`inventoryType === 21` -> `slotCount = 40, inventoryStart = 4`).
   - Resolve all 46 static Java 1.21.4 `BuiltInRegistries.POTION` protocol IDs (`0..45`) in `knowledge/economy.ts` & `observation/decode/items.ts` (preferring server overrides first), plus surface `trim` armor components and `xp_level`/`xp_progress` in snapshots and `query(kind="containers")` diagnostics.
   - Implement all 8 stations via `act(action="station", mode=...)`:
     1. **Enchanting Table** (`inspect|enchant|reroll`): 5x5x2 bookshelf ring diagnostics (detecting inner-ring obstructions like torches), dynamic Paper 1.21.4 `serverRegistries.enchantments` clue decoding, and `enchant_item`.
     2. **Anvil** (`preview|combine|repair|rename`): live server `property 0` XP level cost, `repair_cost` ordering, 1-packet `name_item`, dynamic 42-enchant conflict checking, repair-material lookup (`elytra -> phantom_membrane`, `mace -> breeze_rod`, `wolf_armor -> armadillo_scute`), and safe `Too Expensive (>= 40)` refusal with zero dropped items.
     3. **Grindstone** (`disenchant|repair_merge`) & **4-Slot Smithing Table** (`smithing_table`): protocol-native 4-slot template/base/addition clicks supporting all Netherite upgrades and all 11 Armor Trim materials (including `resin_brick`).
     4. **Brewing Stand** (`brew|step|collect|status`): auto-fill water bottles from water/cauldron, complete Java 1.21.4 Brewing DAG (including Trial Chambers potions and fermented spider eye inversions), blaze powder fuel management, non-blocking multi-stand parallel scheduling (`WorldRecord.activeBrewingStands`), and blocking end-to-end brewing.
     5. **Stonecutter** (`stonecutter`), **Beacon** (`beacon`, pyramid tier 1..4 + sky check + 0-indexed Java 1.21.4 effect IDs), and **Signed Book / Lectern** (`book` via `edit_book` + optional lectern placement).
4. **Anti-Cartesian S1 Menu (`projection/menu/world_ops.ts`)**:
   - Emit O(1) `farm:harvest_mature` and `brew:collect_ready` choices without per-crop or per-bottle Cartesian menu explosion.

## Plan

Ship in two atomic verified phases inside `bodies/minecraft`: Phase D1 (complete agriculture, farm utilities, 28-species husbandry, pen custody, open-water fishing, live SMP QA `D1-1..D1-9`) followed by Phase D2 (all 15 villager professions + wandering trader, controlled `roll_profession`, all 8 protocol-native Java 1.21.4 workstations, `query(kind="villagers")`, live SMP QA `D2-1..D2-9 + D-END` 4-Substrate Capstone, and governance docs).

## Verification

- `cd bodies/minecraft && npx tsc --noEmit && npx vitest run && npm run check && npm run build`
- `cd sdks/typescript && npm test`
- `node scripts/run-gates.mjs && node protocol/validate-catalog.mjs`
- Live 19-scenario acceptance suite on Shanghai Paper 1.21.4 SMP (`D1-1..D1-9` + `D2-1..D2-9` + `D-END` 4-Substrate Capstone, including live `jev-latest` S1 audits, two zero-hint natural Chinese `deepseek-flash` max E2E runs, and visually verified WebGL POV captures).

## Evidence

- Phase D1 agriculture, husbandry & fishing unit suite: [life_agriculture_husbandry.test.ts](../../bodies/minecraft/tests/life_agriculture_husbandry.test.ts)
- Phase D2 villager economy, 8 workstations, Java 1.21.4 potion registry & 4-slot smithing ingest suite: [villagers_and_workstations.test.ts](../../bodies/minecraft/tests/villagers_and_workstations.test.ts)
- POMDP, Tier-0, file-size & handshake anti-rot gate suite: [architecture.test.ts](../../bodies/minecraft/tests/architecture.test.ts)
- Architectural decision record: [ADR 0019](../decisions/0019-minecraft-protocol-native-agriculture-villagers-and-workstations.md)
