# Workspace CLI (`om-call`), `mc_toolkit.py` & Zero-Turn Background Watchers

## `om-call` Quick Reference

`om-call` lets any shell command or Python script inside `exec` invoke your mounted tools cleanly with zero turn overhead:

```bash
# Discover all available groups & commands
om-call list
om-call minecraft                  # list every minecraft command
om-call minecraft query --help     # full parameter & type help

# Always pass -o json in scripts for a guaranteed machine-readable envelope:
#   Success: { "ok": true, "capability": "...", "data": {...}, "text": "...", "blobs": [...] }
#   Failure: { "ok": false, "error": { "code": "...", "message": "..." } }  (exit 1)
om-call -o json minecraft server_status
om-call -o json minecraft query --kind containers
```

### Ergonomic Input Shortcuts

- **Compact 3D coordinates**: pass `10,64,-20` directly to any `{ x, y, z }` coordinate flag (`--center`, `--end`, `--origin`, `--pos`) — negative coordinates like `-10,64,-20` work directly too!
- **JSON files & stdin**:
  - Pass `--json @args.json` (or `--json -` from stdin) for full structured payloads.
  - Pass `@file.json` to any object/array flag (e.g. `--goals @goals.json`, `--shapes @shapes.json`).
- **Kebab-case flags**: `--dry-run`, `--save-blobs`, `--export-blob`, `--cutaway-y`, `--floor-ys` map automatically to snake_case/camelCase fields.
- **Attachments in & out**:
  - Upload a workspace file as a tool blob input: `--blob-file blueprint_blob=./plan.json` (optional metadata: `--blob-file field=./tmpfile;mime=application/json;name=plan.json`).
  - Save returned PNG previews or spilled JSON blobs directly into your workspace: `--save-blobs ./out` (the saved file path is returned in `blobs[].saved_path` and `blob_id` in `blobs[].blob_id`).

## Watching an extra condition

Use existing chat, activity, transport and turn events for ordinary play. Let the live controller keep moving. For a player-requested observation with no event, run a bounded read-only check in `exec(background=true)`. Choose a suitable interval for the change of interest. Stop the watcher on a goal change or disconnect. Keep private material out of notifications.

For example, when asked to announce a different biome on a trip, compare against the observed starting biome. End after the first finding or the agreed watch period.

```python
import os
import sys
import time

sys.path.insert(
    0, os.path.join(os.environ["OMACHINE_SKILLS_DIR"], "minecraft-ops", "scripts")
)
import mc_toolkit


def biome():
    status = mc_toolkit.mc_call("server_status")["data"]
    if not status.get("connected"):
        return None
    return status.get("biome")


start = biome()
deadline = time.monotonic() + 120
while start and start != "unknown" and time.monotonic() < deadline:
    time.sleep(10)
    current = biome()
    if not current:
        break
    if current not in (start, "unknown"):
        mc_toolkit.notify(f"The observed biome changed from {start} to {current}.")
        break
```

## `mc_toolkit.py` Helper Reference

Located at `$OMACHINE_SKILLS_DIR/minecraft-ops/scripts/mc_toolkit.py` (pure Python 3 standard library, zero external packages):

- `mc_call(tool, args=None, *, blob_files=None, save_blobs=None, timeout=180)` → runs `om-call -o json minecraft <tool>`, raises `RuntimeError` on failure, and if the response has `data.exported_as_blob == True`, automatically loads the saved JSON attachment into `resp["blob_data"]`.
- `notify(message, *, blob_files=None)` → sends a wakeup message via `om-call notify`.
- `load_volume(source)` → accepts a file path, a `mc_call("query", {"kind": "volume", ...})` result, or a raw volume dict and returns a `VolumeGrid` with `.block(wx, wy, wz)`, `.state(wx, wy, wz)`, `.light(wx, wy, wz)` (returns `(sky, block)` or `None`), `.biome(wx, wz)`, and `.in_bounds(wx, wy, wz)`.
- `check_walkability(compiled_plan, starts, targets=None, site=survey, fixtures=fixtures)` → runs a 3D flood-fill over blueprint/world voxels checking solid underfoot support, 2-block standing headroom, doors, and 1-block stair step-ups; returns `{ "reachable_cells", "reachable_targets", "unreachable_targets", "low_headroom_cells", "ok" }`.
- `diff_blueprint_vs_volume(compiled_plan, origin, volume_grid, *, min_interior_block_light=1)` → compares expected blueprint voxels against a live `VolumeGrid`, returning `{ "matched", "total", "missing", "mismatched_blocks", "mismatched_states", "dark_interior_cells", "ok" }`.
