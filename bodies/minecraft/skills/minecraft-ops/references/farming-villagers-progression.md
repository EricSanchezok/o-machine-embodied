# Farming, Husbandry, Villagers, Enchanting & Progression

## Full-Spectrum Agriculture, Bees & Husbandry (`act(action="farm", ...)`)

- **Crops & replanting**:
  - `mode="harvest"` (with `replant=true` or omitted `target`/`pos` to harvest and replant all nearby mature crops — wheat, carrots, potatoes, beetroot, nether wart, cocoa, sweet berries, pumpkins, melons, sugar cane, bamboo, kelp, cactus, torchflower, pitcher crop).
  - `mode="till"` (moist farmland near water), `mode="till_dry"`, `mode="plant"`, `mode="bonemeal"`, `mode="compost"`.
- **Beekeeping**:
  - `mode="campfire"` — places a campfire safely beneath a beehive/bee nest (or pass `properties: { auto_campfire: true }` on `mode="beehive"`) so harvesting honeycomb (`shears`) or honey bottles (`glass_bottle`) never angers bees.
  - `mode="beehive"` — collects honeycomb or honey bottles when honey level is full (`5`).
- **Livestock, pets & fishing**:
  - `mode="breed"` — omit `target` to breed all nearby ready livestock (cows, sheep, pigs, chickens, rabbits, horses, llamas, turtles, frogs, sniffers, etc.) right over fences using appropriate food.
  - `mode="tame"`, `mode="tend"` (shearing sheep, milking cows/mooshrooms), `mode="lure"`, `mode="pet_sit"`, `mode="pet_stand"`.
  - **Pet safety**: `hunt` automatically avoids named, tamed, and fenced animals; never break fences holding penned livestock unless explicitly requested.
  - `mode="fish"` — casts and reels in fishing rod when standing near open water.

## Villager Discovery, Profession Rolling & Trading

1. **Search known & live villagers first**:
   - `query(kind="villagers", query="mending", radius=48)` fuses live villagers and wandering traders with cached trade tables, showing professions, career levels, and matching items or enchantments.
2. **Trade & roll professions (`act(action="trade", ...)`)**:
   - `mode="inspect"` — opens the villager window to cache/refresh all current offers.
   - `mode="buy"` / `mode="sell"` — executes trades (`count` = number of trade executions, `target` = item name, or `properties: { trade_index, enchant, max_price }`).
   - `mode="roll_profession"` — breaks and replaces a job-site block (e.g., `lectern` for librarian) until the desired offer appears! Pass `properties: { profession: "librarian", enchant: "mending", max_price: 20, max_attempts: 25, lock_trade: true }` so the villager is locked automatically as soon as the target book rolls!

## Workstations, Enchanting, Brewing, Smithing & Books (`act(action="station", ...)`)

- **Enchanting Table**:
  - Check `query(kind="containers")` for `enchanting_tables` (reports exact active bookshelf ring count out of 15 and any obstructions blocking bookshelves).
  - `mode="enchanting_table:inspect"` — previews all 3 enchantment offers and XP/lapis costs.
  - `mode="enchanting_table:enchant"` (`target="<item>"`, `properties: { tier: 1|2|3, enchant?: "..." }`) — enchants cleanly with lapis.
  - `mode="enchanting_table:reroll"` — spends a cheap level-1 enchant on a sacrificial item/book to cycle the seed.
- **Anvil**:
  - `mode="anvil:preview"` / `"anvil:combine"` / `"anvil:repair"` / `"anvil:rename"` (`target="<left_item>"`, `properties: { right_item, new_name }`) — checks XP cost before committing so "Too Expensive!" surprises never waste gear.
- **Grindstone**:
  - `mode="grindstone:disenchant"` (strips non-curse enchants and refunds XP) or `"grindstone:repair_merge"` (`target`, `properties: { right_item }`).
- **Smithing Table**:
  - `mode="smithing_table"` (`target="<base_gear>"`, `properties: { template: "netherite_upgrade_smithing_template", addition: "netherite_ingot" }` or armor trim templates).
- **Brewing Stand**:
  - `mode="brewing_stand:brew"` (`target="<potion_name>"`, `properties: { container?: "normal"|"splash"|"lingering", wait?: true }`) — automatically loads blaze powder, water bottles, and sequential reagents (nether wart → effect ingredient → redstone/glowstone/gunpowder/dragon's breath).
  - `mode="brewing_stand:step"` / `"brewing_stand:collect"` / `"brewing_stand:status"`.
  - For unattended multi-step brewing, check `query(kind="containers")` (`active_brewing_stands[].eta_s`) or hang a lightweight background watcher!
- **Stonecutter, Beacon & Books**:
  - `mode="stonecutter"` (`target="<output_block>"`, `count`, `properties: { input: "stone" }`) — 1:1 stair crafting (saves 33% stone compared to crafting table!).
  - `mode="beacon"` (`properties: { primary_effect, secondary_effect? }`) — feeds payment ingot and configures active beacon buffs.
  - `mode="book"` (`pages: ["Page 1...", "Page 2..."]`, `properties: { title?: "..." }`) — writes a `writable_book` or signs a `written_book` (omit `title` to keep editable).

## Server Cozy-Life Stations, Animal Carry & Social Hangouts

- **Physical cooking stations** (on servers with `/ecooking`): use `act(action="interact", pos={x,y,z}, sneak=true, held_item="...")` on dedicated stations — oak-log chopping board (place ingredient, cut with `iron_axe`), iron-block wok over campfire/magma/lava (add ingredients, stir with `iron_shovel`, serve with `bowl`), grindstone grinder, and barrel steamer atop a furnace/smoker (sneak-interact the furnace/smoker beneath with `coal`/`charcoal`/`stick` to feed fuel, or sneak-interact the barrel with `water_bucket` / `held_item="empty"` to add moisture or open its 5-slot steamer window and place ingredients via `act(action="window", ...)`). Check the returned `server_messages` / `action_bar` after each interaction and inspect ingredients resting on stations via `query(kind="entities")`.
- **Gourmet journal, tavern brewing & recipe books** (on servers with `/food`, `BreweryX`, or culinary datapacks): run `command("/food text")` to check your unique-dish tasting milestones and available food/drink systems, `command("/brewbook text <keyword>")` (or `/brewbook` / `/brecipes` GUI, or craft `book + paper`) to inspect `BreweryX` tavern/cafe drink recipes (cauldron over fire + clock timing + brewing-stand distilling + `Barrel` sign aging), `command("/kitchenbook text")` for `EmakiCooking` station recipes, and craft `bread + writable_book` for the illustrated kitchen cookbook when `Josh's More Foods` is present.
- **Portable animal carry**: on servers with empty-hand mob carrying, pick up a non-villager animal cleanly in one step with `act(action="interact", target="<mob>", sneak=true, held_item="empty_both")` (safely clears main hand and off-hand shield without dropping anything; or clear hands explicitly via `act(action="equip", target="empty", slot="both")`). Place the carried animal at its destination with `act(action="interact", pos={x,y,z}, held_item="<carrier_item>")` (or by its exact inventory `slot` from `query(kind="inventory", detail=true)`).
- **Spatial music & board games**:
  - Hold a music disc (or pick a specific custom disc by integer `slot` from `query(kind="inventory", detail=true)`) and write a track with `om-call minecraft command --command '/cdisc create <source>' --wait-ms 3000`, insert it into a jukebox with `act(action="interact", pos={x,y,z}, slot=<slot>)`, and control playback through the opened window via `act(action="window", ...)`.
  - For distant click-to-select board games (such as `/chess`) or remote controls, equip the selection item first and use `act(action="interact", pos={x,y,z}, mode="raycast_right" | "raycast_left")` to aim and click without walking onto the target cell; while server-authorized flight is active, `move_to` flies directly in 3D instead of ground pathfinding. Opponent move + turn-start handoffs arrive automatically as `interactive_turn` alerts.
  - To hang wall frames or artwork, use `act(action="place", target="item_frame"|"glow_item_frame"|"painting", pos={air_cell_in_front_of_wall})` (returns `placed_entity_id`), then insert a specific map or item with `act(action="interact", entity_id=<id>, slot=<slot>)`; pass `slot=<slot>` on `give`/`drop` whenever multiple items share an ID (such as `filled_map` or music discs).
  - On servers with `ImageFrame` (`/imageframe`), frames render reachable image URLs or web-uploaded images onto maps (it is not an in-game screenshot camera); avoid unreachable external domains that time out.
