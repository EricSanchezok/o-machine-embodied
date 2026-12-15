# Scripted 3D Building, Architecture & Structured Excavation

Use `act(action="place", target, pos, properties?, sign_text?)` directly for exact one-off block placements. For **any house, tower, bridge, warehouse, redstone/fluid contraption, teardown, or geometric 3D excavation** (staircase shafts, basements, tunnels, canals), always build through a **scripted workspace blueprint pipeline** — never write manual coordinate math inside `set_directive.intent`.

## The 6-Stage Architectural Engineering Pipeline

### Stage 1 — Survey Real Terrain & Existing Structures (`exec` + `om-call`)

Create a dedicated project folder in your workspace (e.g. `builds/<project_name>/`) so all surveys, generator scripts, previews, and revisions stay organized and easy to iterate on:

```bash
mkdir -p builds/cottage
# 1) 2D elevation + surface-block matrix (lossless; auto-exports JSON attachment above 256 KiB)
om-call -o json minecraft query --kind terrain --format grid --radius 20 --save-blobs builds/cottage/survey

# 2) Full 3D voxel + blockstate + light + biome + sign/container snapshot of the exact build site
om-call -o json minecraft query --kind volume --center 100,63,-40 --end 124,79,-16 --save-blobs builds/cottage/survey
```

Inside Python, `mc_toolkit.mc_call(...)` and `mc_toolkit.load_volume(...)` automatically open spilled JSON attachments and give you exact `.block(wx, wy, wz)`, `.state(wx, wy, wz)`, and `.light(wx, wy, wz)` queries across existing hills, rivers, trees, or neighbor walls!

### Stage 2 — Write a Parametric Python Blueprint Generator

Write `builds/<project>/generate.py` to emit `plan.json` (`{ "mode": "build", "shapes": [...], "layers": [...], "voxels": [...] }`). Keeping geometry parametric in Python means any change ("make the porch 2 blocks deeper", "swap oak for spruce") takes seconds instead of rewriting coordinates by hand.

Available high-level primitives (run `om-call minecraft design_blueprint --help` for every option):
- **Architecture**: `foundation` (terrain-adaptive footing down to solid ground), `walls` (4 perimeter walls + `corner_block`), `pitched_roof` (`gable` | `hip` | `shed` | `pyramid` with auto-oriented stairs, `overhang`, `ridge_block`, `gable_block`, `trim_block`), `cone`, `dome`, `arch` (`span`, `thickness`, `spandrel_block`), `opening` (carve + `frame_block` + `door_block`/`fill_block`/`sill_block`/`arch_top`), `staircase` (`straight` | `spiral`, `clear_headroom=true`, `support_block`, `railing_block`).
- **Geometry & Symmetry**: `box`, `shell`, `cylinder`, `ellipse`, `line`, plus `mirror: "x"|"z"|"xz"` (with automatic facing flip!), `mirror_pivot`, and `repeat` + `step`.
- **2D Floorplans (`layers`)**: stack readable ASCII floorplans at relative `y` levels with a 1-character `palette` (maps to block name, `null`, or `{ block, properties, phase, sign_text }`).
- **Phased Construction (`phase: 0..16`)**: phase `k` finishes completely before phase `k+1` begins. For cobblestone/stone/basalt generators or water features, put solid containment in `phase: 0`, `"water"` in `phase: 1`, and `"lava"` in `phase: 2`.
- **Demolition (`mode: "demolish"`)**: executes top-down safely and protects containers unless `allow_container_demolition: true` is explicitly passed.

### Stage 3 — Local 3D Walkability & Geometry Self-Check (`mc_toolkit.py`)

Before even calling `design_blueprint`, run `mc_toolkit.check_walkability(...)` inside your generator script to verify:
- Every room, doorway, staircase, and balcony has solid footing and **>= 2 blocks of unobstructed headroom**;
- All key interior targets (front entrance, beds, chests, workstations, upstairs landing) are reachable via 3D flood-fill without getting trapped by low beams, wrong-facing stairs, or blocked doors;
- Chests have clear air/slab/stair/glass overhead so lids always open.

### Stage 4 — Zero-Mutation `dry_run` + Visual Exterior & Interior Inspection

Validate your `plan.json` against the live world **without mutating the active blueprint or project state**:

```bash
om-call -o json minecraft design_blueprint \
  --name oak_cottage \
  --origin 104,64,-36 \
  --dry-run \
  --blob-file blueprint_blob=builds/cottage/plan.json \
  --save-blobs builds/cottage/previews
```

1. Check the JSON response: `lint.errors` MUST be empty, inspect `lint.warnings`, and check `lint.materials.raw_shortage`.
2. Inspect BOTH rendered PNG review sheets using `read_blob` on the returned `blobs[].blob_id` entries:
   - **`blueprint_preview`**: 4-panel exterior (`3D ISO SW`, `3D ISO NE Back`, `South Elevation`, `Top Plan`) — catch missing back walls, awkward roof pitches, or floating trim.
   - **`blueprint_interior`**: `3D Cutaway` + multi-floor `2D Interior Floorplans` (`D`=door, `B`=bed, `C`=chest, `F`=furnace/station, `*`=light, `/`=stair, red slash=low headroom) — catch cramped rooms, unlit dark corners, or blocked stairs! Pass `--cutaway-y <dy>` or `--floor-ys '[1,5]'` if you want custom slice heights.
3. Iterate on `generate.py` and re-run `--dry-run` until lint is clean and both exterior and interior sheets look great.

### Stage 5 — Save, Stage Materials & Execute Automatically

1. Re-run `design_blueprint` **without** `--dry-run` to commit `revision`.
2. Check exact material shortfalls with `om-call -o json minecraft materials` (omit `--goals` to read the active blueprint), then stage materials cleanly in 1–2 batch `act(chest mode="restock"|"take", items={...})` and `act(craft items={...})` calls.
3. Launch construction via `set_directive`:
   ```json
   {
     "intent": "Build the oak cottage blueprint cleanly from foundation to roof.",
     "params": { "build_revision": 1, "until": { "built": true } }
   }
   ```
   Leave `params.allowed` omitted so scaffolding, chest restocking, on-site crafting, and multi-sector movement run automatically, then end your turn and wait for the completion wakeup.

### Stage 6 — Post-Build 3D Volume Diff & Lighting Verification

Once `until: { built: true }` wakes you:
1. Pull a fresh `query(kind="volume")` covering the build bounding box and run `mc_toolkit.diff_blueprint_vs_volume(...)` to confirm zero missing blocks, zero wrong blockstates/facings, zero stray scaffolds, and zero dark interior spawn spots (`block_light == 0`).
2. Call `observe(include_media=true, stream_ids=["pov_overview", "pov_first_person"])` for a final real-world look before presenting the build to the player.

## Minecraft 1.21.4 Coordinate & Blockstate Facts

- **Axes**: `+X` = East, `-X` = West, `+Z` = South, `-Z` = North, `+Y` = Up.
- **Stairs**: `facing` points toward the **high (rising) side** (`half: "bottom"` normal, `"top"` upside-down).
- **Doors**: `facing` is the direction you face when placing from outside (door hinges sit at the front edge of the cell; `half: "lower"` is placed, `"upper"` auto-creates).
- **Logs / Pillars**: `axis: "y"` vertical, `"x"` east-west, `"z"` north-south.
- **Wall torches / signs / ladders**: `facing` points **away from the supporting wall** into the room.
- **Depth & Beauty**: inset glass panes by 1 block behind outer log/stone frames, add 1-block roof overhangs with upside-down eave stairs, mix 2–3 complementary materials (e.g., stone brick plinth + spruce frame + oak/calcite infill + deepslate roof), and light every interior room (`torch`/`lantern`/`glowstone`) so interior block light stays >= 1.
