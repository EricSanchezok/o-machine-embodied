# Mining, Resource Gathering, Crafting & Warehouse Logistics

Gathering in Minecraft spans **underground veins, forests, fluid sources (water/lava), mob drops, crops, and warehouse storage**. Combine `query` + Python planning in `exec` for multi-step logistics, single-call batches for chests/crafting, and `set_directive` for continuous field harvesting.

## Scouting & Supply-Chain Planning

1. **Find real sources first**:
   - `query(kind="resources", query="<item|block|fluid|mob>", radius=48)` scans loaded chunks for ore veins, connected trunks, stationary level-0 water/lava sources, and huntable mobs (with exact 8-way compass `bearing`, `dy`, and dimension/Y-level hints).
   - Trust `bearing` and `dy` directly rather than mentally converting coordinate signs.
2. **Compute exact shortages before mining or crafting**:
   - Run `om-call -o json minecraft materials --goals '{"oak_planks":128,"glass_pane":32}'` (or omit `--goals` to evaluate the active blueprint).
   - `materials` automatically deducts carried inventory AND known warehouse chests, expands recipes, recommends `blast_furnace`/`smoker`/`crafting_table`, flags missing tool tiers (e.g., `diamond_pickaxe` for `obsidian`), and reports nearby loaded availability.
   - For multi-chest warehouse audits or complex restocking, pull `om-call -o json minecraft query --kind containers` in Python, aggregate stock across every chest, and build exact `items` maps!

When using `window`, a click acknowledges the input. `query(kind="inventory")` and `query(kind="window")` label any `predicted_slots` in their respective grids. Recheck inventory after closing the window before relying on a transfer.

## Subterranean Mining & Field Gathering

- **Continuous gathering via `set_directive`**:
  - Use `params: { until: { inventory: { raw_iron: 24 } } }` and leave `params.allowed` omitted.
  - The controller can harvest the requested resource. Check tool tier, spare slots, exits and the route back. Extra access cuts require a decision about scope. For example, `excavation: {center: {x,y,z}, radius: 5, materials: ["stone"], max_removals: 4}` permits those cuts. `mining_supplies: {materials: ["torch"], max_placements: 3}` allows light placement. Include suitable blocks for fluid barriers if needed. Passage supports use a separate `temporary_passage` limit. Respect `protected` cells and `reserve` throughout.
  - Review remaining allowance and unresolved effects before extending work. Confirm ore removed, items recovered, items stored and supplies received as separate facts.
- **Targeted `act` gathering sub-modes**:
  - `act(action="mine", mode="vein"|"tree"|"harvest"|"farm_cell"|"recover_drops"|"tunnel_to"|"tunnel_surface"|"clear", target?, pos?, count?)`
    - With a position and a target, both must match. Inspect the top of a falling column before working below it.
    - `vein` works one connected deposit. `mined` counts direct removals. `no_longer_present` can include chain reactions and other edits.
    - `tree` cuts connected logs of one species. Check for buildings before selecting a trunk. Shape alone cannot establish who placed it.
    - `received` measures personal pickups during work. Even a compatible drop might be older. Read `inventory_delta` for net change. An increase without a receipt has an unknown source. Check remaining need before continuing.
    - `recover_drops` tries walking to visible stacks at the requested cell before cutting natural terrain. Check access costs first. Only receipts for those stacks count toward recovery. Inspect `unconfirmed_drops` before trying again.
    - `tunnel_to`: plans a walkable stepped route to an underground target `pos`, checks support loss and can stop for [impact review](../SKILL.md#checking-an-action).
    - `tunnel_surface`: requests a stepped cut up through natural terrain. Confirm that excavation is appropriate first.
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
   - `mode="take"` or `mode="store"` with `items: { oak_log: 128, cobblestone: 256 }` attempts the batch in one window. Check both inventories and remaining space. Decide where any remainder should go. Give a new goal to reverse an earlier transfer. For a continuing job use `transfer`, `material`, `target` and `count`.
   - `mode="restock"` (with optional `items` map, or omitted to pull active blueprint shortages) gathers required items across known containers and matching item frames automatically.
   - `mode="inspect"` or `mode="audit"` updates the container index.
   - `query(kind="containers")` returns every container's `pos`, `is_double`, `lid_blocked`, `custom_name` (when anvil-renamed and opened), all attached `signs` (`pos`, `placement`, `facing`, `lines`), `framed_items`, `known_items`, **plus** top-level `nearby_signs` (every non-empty sign in the scanned region with coordinates and facing, including 4th-row header signs above stacked chests, beam signs, hanging signs, and aisle directory boards). Read those signs and container contents directly to decide exact `mode="store"` destinations!
3. **Batch smelting** (`act(action="smelt", ...)`):
   - Use `mode="batch_smelt"` to distribute large ore/food/sand stacks across available furnaces, blast furnaces (ores/metals 2× faster), and smokers (food 2× faster).
   - Use `mode="check"` / `mode="collect"` / `mode="collect_all"` to retrieve finished stacks. For long smelt jobs, attach a background watcher polling `query(kind="containers")` (`active_furnaces[].eta_s`) and notify yourself when ready!
4. **Building a readable warehouse**:
   - Design double-chest bays with 1-block clear air (or stairs/slabs/glass) above every chest lid so `lid_blocked` stays false.
   - Label bays directly in the blueprint via wall signs, overhead column signs, hanging signs, or item frames with representative items — `query(kind="containers")` reports all attached `signs`, `framed_items`, and room-wide `nearby_signs` verbatim.
