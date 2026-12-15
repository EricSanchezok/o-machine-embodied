# Orthogonal three-layer action architecture for `@omachine/body-minecraft`

## Status
Accepted
Class: architecture

## Context and Problem Statement
`@omachine/body-minecraft` connects an O-Machine System-2 Brain (multimodal LLM) and System-1 Cerebellum (TypeSafe Jev discrete choice model) to live Minecraft Java Edition servers (`om-body/0-alpha`). Earlier versions (`v0.2`–`v0.4`) routed every physical in-world operation exclusively through System-1 `DiscreteOption[]` (capped at 24 options) backed by hardcoded whitelists (19 shareable items, 15 mineable blocks, 38 craftable items, 14 smeltable items, 18 foods, 15 hostile mobs, 11 chest fetch items, and an anti-grief constructed-block break list).

Live testing on a Paper 1.21.4 multiplayer survival server exposed four structural failures caused by that design:
1. **Combinatorial impossibility in `DiscreteOption[]`**: Because `om-body/0-alpha` sends `Directive.intent` only to System-1 Jev (not to the Body), the Body cannot pre-filter Minecraft's 1,385 items, 1,095 blocks, and 803+ recipes to match the Brain's exact symbolic intent. Truncating options to 24 made routine actions (`give:Eric:acacia_log`, `craft:acacia_door`, inspecting a chest, patching a floor block) unreachable, causing Jev's softmax to select wrong fallbacks (e.g. tossing `wooden_pickaxe` instead of logs) and triggering Brain-vs-Cerebellum fighting. Dumping 150+ options every tick instead would inflate latency and flatten choice entropy.
2. **Non-orthogonal action proliferation**: Adding one-off macros (`sleep:bed`, `set_spawn:bed`, `place_torch`, `place_station:*`, `store_surplus_chest`, `fetch_from_chest:*`, `inspect_chest`) does not scale to general world interaction (doors, gates, levers, buttons, bells, containers, boats, villagers, plugin/mod items, custom GUIs).
3. **Fragile anti-grief blocklists instead of sound physics**: `mineflayer-pathfinder` cannot walk through wooden doors (even open ones) and its `canDig=true` default during mining caused the avatar to tunnel through player-built floors and walls. Trying to blacklist "house blocks" is unbounded.
4. **Mod/plugin blindness**: Ignoring 1.21.4 item components (`custom_name`, `lore`, `enchantments`), live server-pushed recipes (`declare_recipes` / `recipe_book_add`), entity custom names / text displays, HUD streams (`action_bar`, `boss_bars`, `scoreboard`), and custom server GUI windows prevented the agent from perceiving the same world human players see on plugin/modded servers.

## Decision Drivers
- Zero hardcoded item/block/mob/recipe/house-material whitelists: derive capabilities dynamically from `minecraft-data` and live server packets so vanilla, Paper plugin, datapack, and modded servers work uniformly.
- Keep System-1 TypeSafe Jev fast, decisive, and low-entropy (~25–42 dynamic orthogonal options per tick).
- Give System-2 Brain a lossless discovery channel (`query`) and precision short-action channel (`act`) for high-cardinality exact parameters without breaking System-0 safety reflexes or creating Brain-vs-Cerebellum contention.
- Keep System-0 spinal reflexes strictly limited to undeniable life-saving emergencies and equipment muscle memory (never overriding tactical choices like whether a closed door should stay shut).
- Keep all changes isolated within `@omachine/body-minecraft` without modifying the `om-body/0-alpha` protocol or `o-machine` core.

## Considered Options
1. **Orthogonal three-layer split (System-0 life-saving reflexes + System-1 dynamic low-entropy Jev affordances + System-2 lossless `query` & precision `act` channels)**
2. **Pure System-1 Jev with expanded `options[]` (~60–150 options) and zero System-2 physical tools**
3. **Pure System-2 tool execution (remove System-1 Jev loop entirely)**

## Decision Outcome
Adopt **Option 1: Orthogonal three-layer split** for `@omachine/body-minecraft`:
- **System-0 (`src/policy/reflex/reflex.ts`)**: Strictly life-saving and undeniable muscle memory (lava escape, drowning rescue, point-blank creeper / vulnerable melee evasion, auto-equipping strictly superior picked-up armor/shields via `src/action/skills/items.ts`). Never opens closed doors automatically.
- **System-1 (`src/projection/cerebellum_menu.ts`, `src/policy/cerebellum/executor.ts`)**: Dynamically refreshed ~25–40 orthogonal options projected from factual `src/observation/{decode,ingest,record,read}/*` and `src/projection/salience.ts` for real-time continuous and reactive play (`follow`, `look_with`, `travel_to`, `explore`, `flee_danger`, `attack`, `protect`, `eat`, `equip_best_gear`, `gather_drops`, `dismount`, unified `interact:<target>`, unified `place:<item>`, dynamic `mine:<block>`, `farm_crops`, `craft`, `smelt`, `give`, `store`, `take`, `build_next`, `hold_position`). All legacy macro IDs and whitelists are removed.
- **System-2 (`src/observation/read/query.ts`, `src/action/space.ts`, `src/policy/brain/tools.ts`, `src/interface/handshake.ts`)**: Two general, lossless domain tools alongside existing session/chat/waypoint/blueprint tools:
  - `query` (read-only): unbounded search over live merged vanilla + server recipes, nearby blocks with coordinates/properties, entities/text displays, containers, full inventory with 1.21.4 item components, live HUD (`action_bar`, `boss_bars`, `scoreboard`), active GUI windows, and full Brigadier commands.
  - `act` (precision short atomic executor): exact-parameter `interact`, `dismount`, `mine`, `place`, `craft`, `smelt`, `chest`, `give`, `drop`, `equip`, `use`, `move_to`, and `window` actions coordinated with System-1 via `src/action/arbiter.ts` (deferring concurrent Jev overwrites while preserving immediate System-0 safety preemption) and Paper 1.21.4 `bot._syncWindow(bot.inventory)` synchronization (`src/observation/ingest/inventory_resync.ts`).
- **Navigation (`src/action/skills/navigation.ts`)**: Global `canDig = false` during movement plus `DoorAwareMovements` and waypoint height/center normalization so open and hand-openable wooden doors/gates work naturally without any constructed-block anti-grief blacklist.

### Consequences
- **Good**: Full coverage of Minecraft's 1,385 items, 1,095 blocks, 803+ vanilla recipes, and server/plugin/mod custom items, recipes, HUDs, and GUI windows with zero hardcoded whitelists.
- **Good**: Jev stays crisp and responsive (~25–42 dynamic options) while Brain executes high-cardinality symbolic operations (exact item/count transfers, exact-coordinate block repairs, arbitrary recipes, chest/GUI workflows) without Brain-vs-Cerebellum fighting.
- **Good**: Real-time survival, combat, following, gathering loops, and blueprint building remain continuously driven by System-1 Jev and protected by 4 Hz System-0 reflexes.
- **Trade-off**: Brain must choose cleanly between continuous `set_directive` (for ongoing/reactive behavior) and short `act` calls (for exact symbolic steps); documented directly in `bodies/minecraft/SKILL.md` and tool schemas.

## Pros and Cons of the Options

### Option 1: Orthogonal three-layer split (`query` + `act` + compact dynamic Jev + strict System-0)
- Good: Eliminates combinatorial option explosion without sacrificing access to any recipe, item, block, coordinate, or plugin GUI.
- Good: Preserves zero-latency 4 Hz survival reflexes and smooth continuous Jev locomotion/combat/escort.
- Good: Requires zero changes to `om-body/0-alpha` or `o-machine` core.
- Neutral: Expands Minecraft domain tools from 6 to 8 (`+query`, `+act`).

### Option 2: Pure System-1 Jev with expanded `options[]`
- Good: Single execution path for all physical actions.
- Bad: Body cannot see `Directive.intent`, so either high-cardinality items/recipes are truncated out (causing wrong softmax fallbacks and Brain-vs-Cerebellum fighting) or 150+ options degrade Jev latency and accuracy every tick, while exact counts and coordinates remain unexpressible.

### Option 3: Pure System-2 tool execution (no System-1 Jev)
- Good: Simple request-response model.
- Bad: Multi-second LLM RTT breaks real-time combat, dynamic player following, continuous survival reactions, and O-Machine's dual-brain embodied paradigm.

## Links
- [ADR 0004](0004-isolated-multi-adapter-sdk-architecture.md) — isolated multi-adapter SDK architecture for `o-machine-embodied`.
- [`bodies/minecraft/src/interface/handshake.ts`](../../bodies/minecraft/src/interface/handshake.ts) — declared `om-body/0-alpha` domain tools and handshake contract.
- [`bodies/minecraft/skills/minecraft-ops/SKILL.md`](../../bodies/minecraft/skills/minecraft-ops/SKILL.md) — companion operational runbook for System-2 / System-1 coordination.
