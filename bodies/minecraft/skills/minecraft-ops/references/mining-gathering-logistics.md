# Mining, Resource Gathering, Crafting & Warehouse Logistics

Gathering in Minecraft spans **underground veins, forests, fluid sources (water/lava), mob drops, crops, and warehouse storage**. Combine `query` + Python planning in `exec` for multi-step logistics, single-call batches for chests/crafting, and `set_directive` for continuous field harvesting.

## Scouting & Supply-Chain Planning

1. **Find real sources first**:
   - `query(kind="resources", query="<item|block|fluid|mob>", radius=48)` scans loaded chunks for ore veins, wild trees, stationary level-0 water/lava sources, and huntable mobs (with exact 8-way compass `bearing`, `dy`, and dimension/Y-level hints).
   - Trust `bearing` and `dy` directly rather than mentally converting coordinate signs.
2. **Compute exact shortages before mining or crafting**:
   - Run `om-call -o json minecraft materials --goals '{"oak_planks":128,"glass_pane":32}'` (or omit `--goals` to evaluate the active blueprint).
   - `materials` automatically deducts carried inventory AND known warehouse chests, expands recipes, recommends `blast_furnace`/`smoker`/`crafting_table`, flags missing tool tiers (e.g., `diamond_pickaxe` for `obsidian`), and reports nearby loaded availability.
   - For multi-chest warehouse audits or complex restocking, pull `om-call -o json minecraft query --kind containers` in Python, aggregate stock across every chest, and build exact `items` maps!

## Subterranean Mining & Field Gathering

- **Continuous gathering via `set_directive`**:
  - Use `params: { until: { inventory: { raw_iron: 24 } } }` and leave `params.allowed` omitted.
  - The live controller automatically plans 3D walkable staircases/tunnels, places torches in dark shafts, detours around lava, swaps to the best pickaxe/axe/shovel, and sweeps dropped items before moving on.
- **Targeted `act` gathering sub-modes**:
  - `act(action="mine", mode="vein"|"tree"|"harvest"|"farm_cell"|"recover_drops"|"tunnel_to"|"tunnel_surface"|"clear", target?, pos?, count?)`
    - `vein`: mines a contiguous ore vein cleanly and sweeps drops.
    - `tree`: fells a full tree trunk/canopy and sweeps saplings/logs.
    - `recover_drops`: sweeps nearby loose ground drops cleanly.
    - `tunnel_to`: plans a walkable stepped route to an underground target `pos`, checks support loss and can stop for [impact review](../SKILL.md#checking-an-action).
    - `tunnel_surface`: digs a safe walkable stepped tunnel back up toward daylight.
    - `farm_cell`: harvests a cobblestone/stone/basalt generator cell cleanly without breaking containment.
  - `act(action="use", mode="scoop", target="water"|"lava", pos?)` — fills an empty bucket from a stationary level-0 fluid source.
  - `act(action="hunt", target="skeleton"|"cow"|"blaze"|..., count?)` — hunts target mobs for drops (bones, leather, wool, gunpowder, ender pearls, blaze rods) while protecting named, tamed, and fenced livestock.
  - For structured 3D excavations (mine shafts, basements, tunnels, canals, cobblestone generators), design a phased blueprint instead of digging ad hoc — see `references/building-and-architecture.md`.

## Fast Batch Crafting, Smelting & Warehousing

Always prefer **single-call batches** over opening chests or crafting one item at a time:

1. **Batch crafting** (`act(action="craft", ...)`):
   - Pass `items: { oak_stairs: 48, oak_slab: 32, glass_pane: 24 }` to craft an entire bill of materials in **one** topologically ordered call with automatic intermediates. Use an existing station for larger recipes. If a new station is appropriate, choose the site and issue `place` separately. To delegate free placement, specify both `allowed` containing `place` and the intended `material`. Use `target` to constrain the cell.
   - Pass `mode="compress"` to pack ingots/coal/redstone/wheat into storage blocks for long expeditions.
2. **Batch container transfers** (`act(action="chest", ...)`):
   - Always verify no hostile mob is in melee range before opening a container.
   - `mode="take"` or `mode="store"` with `items: { oak_log: 128, cobblestone: 256 }` transfers multiple items and stacks (up to `count: 2304`) in **one** open/close cycle!
   - `mode="restock"` (with optional `items` map, or omitted to pull active blueprint shortages) gathers required items across known containers and matching item frames automatically.
   - `mode="inspect"` or `mode="audit"` updates the container index.
   - `query(kind="containers")` returns every container's `pos`, `is_double`, `lid_blocked`, `custom_name` (when anvil-renamed and opened), all attached `signs` (`pos`, `placement`, `facing`, `lines`), `framed_items`, `known_items`, **plus** top-level `nearby_signs` (every non-empty sign in the scanned region with coordinates and facing, including 4th-row header signs above stacked chests, beam signs, hanging signs, and aisle directory boards). Read those signs and container contents directly to decide exact `mode="store"` destinations!
3. **Batch smelting** (`act(action="smelt", ...)`):
   - Use `mode="batch_smelt"` to distribute large ore/food/sand stacks across available furnaces, blast furnaces (ores/metals 2× faster), and smokers (food 2× faster).
   - Use `mode="check"` / `mode="collect"` / `mode="collect_all"` to retrieve finished stacks. For long smelt jobs, attach a background watcher polling `query(kind="containers")` (`active_furnaces[].eta_s`) and notify yourself when ready!
4. **Building a readable warehouse**:
   - Design double-chest bays with 1-block clear air (or stairs/slabs/glass) above every chest lid so `lid_blocked` stays false.
   - Label bays directly in the blueprint via wall signs, overhead column signs, hanging signs, or item frames with representative items — `query(kind="containers")` reports all attached `signs`, `framed_items`, and room-wide `nearby_signs` verbatim.
