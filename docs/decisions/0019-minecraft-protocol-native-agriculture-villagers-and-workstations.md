# 0019 — Protocol-native agriculture, zero-escape husbandry, villager economy, and 8 Java 1.21.4 workstations for `@omachine/body-minecraft`

## Status

Accepted
Class: architecture

## Context and Problem Statement

With combat/survival (Substrate A, [ADR 0015](0015-minecraft-combat-substrate-and-tier0-traversal-loadout.md)), 3D mobility/vehicles (Substrate B, [ADR 0016](0016-minecraft-3d-mobility-entrapment-and-1214-vehicle-protocol.md)), and resource/warehouse production (Substrate C, [ADR 0018](0018-minecraft-unified-supply-chain-physical-warehouse-and-phased-contraptions.md)) complete, `@omachine/body-minecraft` still lacked the full life, agriculture, husbandry, villager economy, and endgame gear progression loop needed for long-horizon survival play. Real Java 1.21.4 Paper servers also expose severe Mineflayer/Prismarine protocol gaps across these systems:

1. **Broken upstream 1.21.4 workstation and merchant protocols**: `mineflayer`'s `villager.js` crashes on `wandering_trader` and strips `stored_enchantments`; `prismarine-windows` 1.21.4 still models 1.19's 3-slot `minecraft:smithing` layout (`slots.length=39, inventoryStart=3` instead of 40/4), shifting and corrupting player inventory on every Smithing Table open; `minecraft:potion` is a static built-in registry not sent in `registry_data` and absent from `minecraft-data` 1.21.4; `select_trade` + shift-click overspends entire input stacks; and Beacon effects use 0-indexed Java 1.21.4 registry IDs (`Haste=2`, not 3).
2. **Naive farming and pen escapes**: Generic block digging destroys sugarcane bases, melon/pumpkin stems, and sweet berry bushes, tramples farmland, lets fenced livestock escape through open fence gates, angers bees on unsmoked hives, and misses Java 1.21.4 `fishing_bobber` bite metadata.
3. **Uncontrolled workstation/villager surface sprawl**: Exposing one top-level Brain tool per crop, animal, villager action, and workstation (enchant, anvil, grindstone, smithing, brewing, stonecutter, beacon, book) would bloat the Brain tool surface from 12 tools to 25+ and create Cartesian S1 menu explosion.

How should `@omachine/body-minecraft` cover all 4 crop families, all 28 animal species, all 15 villager professions + wandering trader, and all 8 non-crafting workstations cleanly on Java 1.21.4 without bloating external Brain tools, destroying player bases during profession rolling, or relying on fragile Mineflayer wrapper assumptions?

## Decision Drivers

- **Locked 12 external Brain tools (`+0`)**: Keep the top-level Brain tool surface at 12 tools, adding only 3 orthogonal atomic verbs (`farm`, `trade`, `station`, bringing atomic verbs from 25 to 28) plus `query(kind="villagers")`.
- **Zero-omission protocol fidelity on Java 1.21.4**: Implement every villager and workstation interaction via a single pre-attached protocol window engine (`window_protocol.ts`) backed by live server packets (`open_window`, `trade_list`, `craft_progress_bar`, `window_items`, `set_slot`, `enchant_item`, `name_item`, `set_beacon_effect`, `edit_book`) rather than broken Mineflayer wrappers.
- **Hard safety invariants over destructive convenience**: Protect player trading halls (never break workstations of XP-locked villagers), protect livestock pens (2D-BFS over-the-fence interaction with zero gate openings whenever reachable), and guarantee zero dropped endgame gear on Anvil/Smithing cancellation or `Too Expensive >= 40`.
- **Anti-Cartesian S1 menu**: Keep System-1 decision menus O(1) (`farm:harvest_mature`, `brew:collect_ready`) regardless of farm size or brewing stand count.
- **Strict POMDP, Tier-0 & 960-LOC compliance**: Maintain all 7 automated anti-rot gates in `tests/architecture.test.ts`.

## Considered Options

1. **Per-station top-level Brain tools + Mineflayer high-level wrappers** — Expose separate Brain tools (`enchant`, `anvil`, `smith`, `brew`, `trade_villager`, `farm_crop`, `breed_animal`, `fish`) delegating to `bot.openVillager`, `bot.openEnchantmentTable`, `bot.openAnvil`, and `bot.fish`.
2. **3 orthogonal verbs (`farm`, `trade`, `station`) + `query(kind="villagers")` + protocol-native 1.21.4 station engine + controlled 3-guardrail `roll_profession` (chosen)** — Keep 12 Brain tools, isolate static domain knowledge in `knowledge/{agriculture,economy}.ts`, place skills in `action/skills/{life,stations}/`, drive all 8 workstations and merchants via `window_protocol.ts`, fix 4-slot Smithing Table ingest and 46-entry static 1.21.4 potion decoding at the observation boundary, and guard `roll_profession` with 3 hard safety invariants (Decisions 1A, 2A, 3A).
3. **Read-only trading & manual Brain slot clicks (`window`)** — Restrict `trade` to inspection/buying (forbidding `roll_profession`) and require the Brain LLM to click raw workstation slots step-by-step via `act(action="window")`.

## Decision Outcome

Chosen option: **Option 2**.

- **Locked 12 Brain tools & 3 orthogonal verbs (`shared/actions.ts`, `interface/handshake.ts`, `action/dispatch_life.ts`)**:
  - `farm` unifies all 4 crop families (15 species), farm utilities (`till`, `till_dry`, `bonemeal`, `compost`, `campfire`, `beehive`), all 28 animal species (`breed`, `tame`, `tend`, `lure`, `pet_sit`, `pet_stand`), and 1.21.4 open-water `fish`.
  - `trade` unifies `inspect`, exact-count `buy` / `sell`, and controlled `roll_profession` across all 15 villager professions and `wandering_trader`, paired with `query(kind="villagers")` (`observation/read/villagers.ts`) and UUID-keyed trade offer caching in `WorldRecord`.
  - `station` unifies all 8 non-crafting workstations (`enchanting_table`, `anvil`, `grindstone`, `smithing_table`, `brewing_stand`, `stonecutter`, `beacon`, `book`), backed by `pages?: string[]` on `act`.
- **Protocol-native 1.21.4 window & observation fixes (`action/skills/stations/window_protocol.ts`, `observation/ingest/inventory.ts`, `observation/decode/items.ts`, `knowledge/economy.ts`)**:
  - `window_protocol.ts` pre-attaches packet listeners before `activateBlock`/`useOn` so immediate `open_window`, `trade_list`, and `craft_progress_bar` packets are never missed, uses normal left-click (`takeSingleOutputToInventory`) for exact-count merchant trading, returns cursor & input slots before closing (`safeCloseStationWindow`), and reconciles `bot.inventory` from authoritative `rawSlots`.
  - `observation/ingest/inventory.ts` + `observation/record/inventory.ts` detect Java 1.21.4 `minecraft:smithing` (`inventoryType === 21`, 40 slots, `inventoryStart = 4`), permanently neutralizing `prismarine-windows`'s 39-slot/offset-3 inventory-shift corruption in `ObservationStore`.
  - `knowledge/economy.ts` exports the exact 46-entry Java 1.21.4 `BuiltInRegistries.POTION` table (`0..45`), consumed as a fallback in `observation/decode/items.ts` whenever dynamic `registry_data` omits `minecraft:potion` (while still preferring custom server registry overrides first).
- **Hard safety guardrails**:
  - **Controlled `roll_profession` (Decision 2A)**: Strictly requires `experience === 0 && level === 1` (checked via both entity metadata and authoritative `trade_list` packet XP), breaks and replaces ONLY one verified job-site block, waits for the villager's `ValidatePoi` drop to `"none"` before replacement, and bounds retries at `max_attempts <= 24`.
  - **Zero-escape livestock custody (`action/skills/life/pen_custody.ts`)**: Computes a 2D-BFS outside-perimeter walk to lure and reach penned animals over fences with zero gate openings, falling back to rapid cross-and-slam gate custody only when unreachable over fences.
  - **Anti-Cartesian S1 menu (`projection/menu/world_ops.ts`)**: Emits O(1) `farm:harvest_mature` and `brew:collect_ready` choices, verified live against `jev-latest`.

## Pros and Cons of the Options

### Option 1 — Per-station top-level Brain tools + Mineflayer high-level wrappers

- Good, because each workstation appears as a separate top-level tool.
- Bad, because it doubles the Brain tool surface (raising tool-selection overhead) and inherits every Mineflayer 1.21.4 breakage (`wandering_trader` crash, 3-slot Smithing Table inventory corruption, missing `stored_enchantments`, broken `potionId` decoding, and shift-click trade overspending).

### Option 2 — 3 orthogonal verbs + protocol-native 1.21.4 station engine + controlled 3-guardrail `roll_profession`

- Good, because all 15 crop species, 28 animal species, 15 villager professions + wandering trader, and 8 workstations fit into 12 Brain tools and 28 atomic verbs with concise schemas that LLMs navigate cleanly in zero-hint natural language.
- Good, because fixing 4-slot Smithing Table layout and Java 1.21.4 potion decoding in `observation/` makes every downstream skill and query accurate without ad-hoc workarounds.
- Good, because `WorldRecord` tracks villager trade offers and parallel multi-stand brewing timers persistently across turns and S1/S2 handoffs.
- Neutral, because protocol-native window handling requires maintaining `window_protocol.ts` alongside Java version upgrades, mitigated by `villagers_and_workstations.test.ts` and `architecture.test.ts`.

### Option 3 — Read-only trading & manual Brain slot clicks

- Good, because it avoids implementing workstation state machines.
- Bad, because LLM round-trip slot clicking fails routinely on multi-stage brewing timing, Anvil XP/conflict ordering, cursor-safe window closing, and bounded librarian rolling.

## Links

- Builds on [0015](0015-minecraft-combat-substrate-and-tier0-traversal-loadout.md), [0016](0016-minecraft-3d-mobility-entrapment-and-1214-vehicle-protocol.md), [0017](0017-minecraft-declarative-action-registry-tier0-skill-packaging-and-anti-rot-guards.md), and [0018](0018-minecraft-unified-supply-chain-physical-warehouse-and-phased-contraptions.md).
- Contract specification: [Spec 0013](../specs/0013-minecraft-life-economy-and-gear-progression-substrate.md).
- Automated verification suites: [life_agriculture_husbandry.test.ts](../../bodies/minecraft/tests/life_agriculture_husbandry.test.ts), [villagers_and_workstations.test.ts](../../bodies/minecraft/tests/villagers_and_workstations.test.ts), and [architecture.test.ts](../../bodies/minecraft/tests/architecture.test.ts).
