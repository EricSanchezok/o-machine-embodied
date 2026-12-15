#!/usr/bin/env python3
"""Zero-dependency Python 3 toolkit for Minecraft workspace engineering, 3D volume inspection,
walkability verification, post-build blueprint auditing, and background watchers.

Import inside workspace scripts via:
    import os, sys
    sys.path.insert(0, os.path.join(os.environ["OMACHINE_SKILLS_DIR"], "minecraft-ops", "scripts"))
    import mc_toolkit
"""

from __future__ import annotations

import argparse
from collections import deque
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from typing import Any, Iterable

AIR_BLOCKS = frozenset({"air", "cave_air", "void_air"})
PASSABLE_SUFFIXES = (
    "_door",
    "_gate",
    "_carpet",
    "_pressure_plate",
    "_sign",
    "_button",
    "_banner",
    "_rail",
    "_sapling",
    "_tulip",
)
PASSABLE_NAMES = frozenset(
    {
        "torch",
        "wall_torch",
        "soul_torch",
        "soul_wall_torch",
        "redstone_torch",
        "redstone_wall_torch",
        "ladder",
        "scaffolding",
        "rail",
        "short_grass",
        "tall_grass",
        "fern",
        "dandelion",
        "poppy",
        "vine",
        "snow",
        "lever",
        "tripwire",
        "string",
    }
)
NON_SOLID_UNDERFOOT = frozenset({"air", "cave_air", "void_air", "water", "lava", "fire", "soul_fire"})


def is_air(block: str | None) -> bool:
    return block in AIR_BLOCKS


def is_walkthrough(block: str | None) -> bool:
    if block is None:
        return False
    if block in AIR_BLOCKS or block in PASSABLE_NAMES:
        return True
    return block.endswith(PASSABLE_SUFFIXES)


def is_solid_footing(block: str | None) -> bool:
    if block is None or block in NON_SOLID_UNDERFOOT:
        return False
    return not is_walkthrough(block) or block.endswith("_carpet") or block == "scaffolding"


def mc_call(
    tool: str,
    args: dict[str, Any] | None = None,
    *,
    blob_files: dict[str, str] | None = None,
    save_blobs: str | os.PathLike[str] | None = None,
    timeout: float = 180.0,
) -> dict[str, Any]:
    """Invokes `om-call -o json minecraft <tool>` and returns the parsed JSON envelope.

    When `args` is passed, feeds it via `--json -` over stdin to avoid shell quoting issues.
    When `data.exported_as_blob` is true and `save_blobs` is set (or auto-provisioned into a
    temporary directory), automatically parses the spilled JSON attachment into `resp["blob_data"]`.
    """
    auto_temp_dir: tempfile.TemporaryDirectory[str] | None = None
    save_dir = str(save_blobs) if save_blobs is not None else None
    if save_dir is None and tool == "query" and args and args.get("kind") in ("volume", "terrain"):
        auto_temp_dir = tempfile.TemporaryDirectory(prefix="mc-blobs-", dir=".")
        save_dir = auto_temp_dir.name

    try:
        cmd = ["om-call", "-o", "json", "minecraft", tool]
        if save_dir is not None:
            cmd.extend(["--save-blobs", save_dir])
        for field, path in (blob_files or {}).items():
            cmd.extend(["--blob-file", f"{field}={path}"])
        stdin_payload: str | None = None
        if args is not None:
            cmd.extend(["--json", "-"])
            stdin_payload = json.dumps(args, separators=(",", ":"))

        proc = subprocess.run(
            cmd,
            input=stdin_payload,
            text=True,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
        raw_out = proc.stdout.strip()
        raw_err = proc.stderr.strip()
        if proc.returncode != 0:
            detail = raw_err or raw_out or f"om-call exited with code {proc.returncode}"
            try:
                err_obj = json.loads(raw_err or raw_out)
                err_inner = err_obj.get("error") or {}
                code = err_inner.get("code", "error")
                msg = err_inner.get("message", detail)
                detail = f"[{code}] {msg}"
            except json.JSONDecodeError:
                pass
            raise RuntimeError(f"om-call minecraft {tool} failed: {detail}")

        envelope = json.loads(raw_out)
        if not envelope.get("ok"):
            err_inner = envelope.get("error") or {}
            raise RuntimeError(
                f"om-call minecraft {tool} returned error: [{err_inner.get('code', 'error')}] "
                f"{err_inner.get('message', raw_out)}"
            )

        data = envelope.get("data")
        if isinstance(data, dict) and data.get("exported_as_blob") is True:
            for blob in envelope.get("blobs") or []:
                saved = blob.get("saved_path")
                if saved and os.path.isfile(saved) and str(blob.get("mime", "")).startswith("application/json"):
                    with open(saved, "r", encoding="utf-8") as fh:
                        envelope["blob_data"] = json.load(fh)
                    break
        return envelope
    finally:
        if auto_temp_dir is not None:
            auto_temp_dir.cleanup()


def notify(message: str, *, blob_files: Iterable[str] = (), timeout: float = 30.0) -> None:
    """Sends a concise asynchronous wakeup notification via `om-call notify`."""
    cmd = ["om-call", "notify", "--message", message]
    for path in blob_files:
        cmd.extend(["--blob-file", path])
    proc = subprocess.run(cmd, text=True, capture_output=True, timeout=timeout, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"om-call notify failed: {proc.stderr.strip() or proc.stdout.strip()}")


def _decode_rle(rle: list[int], expected_len: int) -> list[int]:
    out: list[int] = []
    it = iter(rle)
    for val, count in zip(it, it):
        out.extend([int(val)] * int(count))
    if len(out) != expected_len:
        raise ValueError(f"RLE decoded length {len(out)} != expected {expected_len}")
    return out


class VolumeGrid:
    """Decoded 3D Minecraft voxel, blockstate, light, biome, and block-entity grid."""

    def __init__(self, payload: dict[str, Any]) -> None:
        self.raw = payload
        origin = payload["origin"]
        self.ox = int(origin["x"])
        self.oy = int(origin["y"])
        self.oz = int(origin["z"])
        w, h, d = payload["size"]
        self.width = int(w)
        self.height = int(h)
        self.depth = int(d)
        self.voxel_count = self.width * self.height * self.depth
        self.palette: list[str | None] = list(payload["palette"])
        self._voxels = _decode_rle(payload["voxels_rle"], self.voxel_count)
        self._state_palette: list[dict[str, Any]] = list(payload.get("state_palette") or [])
        self._state_overrides: dict[str, int] = dict(payload.get("state_overrides") or {})
        light_rle = payload.get("light_rle")
        self._light = _decode_rle(light_rle, self.voxel_count) if light_rle is not None else None
        self._biome_palette: list[str] = list(payload.get("biome_palette") or [])
        self._column_biomes: list[int] | None = (
            list(payload["column_biomes"]) if "column_biomes" in payload else None
        )
        self.block_entities: list[dict[str, Any]] = list(payload.get("block_entities") or [])

    def in_bounds(self, wx: int, wy: int, wz: int) -> bool:
        return (
            self.ox <= wx < self.ox + self.width
            and self.oy <= wy < self.oy + self.height
            and self.oz <= wz < self.oz + self.depth
        )

    def _index(self, wx: int, wy: int, wz: int) -> int:
        dx = wx - self.ox
        dy = wy - self.oy
        dz = wz - self.oz
        if not (0 <= dx < self.width and 0 <= dy < self.height and 0 <= dz < self.depth):
            raise IndexError(f"Coordinate ({wx}, {wy}, {wz}) outside volume bounds")
        return (dy * self.depth + dz) * self.width + dx

    def block(self, wx: int, wy: int, wz: int) -> str | None:
        if not self.in_bounds(wx, wy, wz):
            return None
        return self.palette[self._voxels[self._index(wx, wy, wz)]]

    def state(self, wx: int, wy: int, wz: int) -> dict[str, Any]:
        if not self.in_bounds(wx, wy, wz):
            return {}
        key = f"{wx - self.ox},{wy - self.oy},{wz - self.oz}"
        idx = self._state_overrides.get(key)
        if idx is None or idx >= len(self._state_palette):
            return {}
        return dict(self._state_palette[idx])

    def light(self, wx: int, wy: int, wz: int) -> tuple[int, int] | None:
        """Returns `(sky_light, block_light)` in 0..15, or None if unavailable."""
        if self._light is None or not self.in_bounds(wx, wy, wz):
            return None
        packed = self._light[self._index(wx, wy, wz)]
        if packed < 0:
            return None
        return ((packed >> 4) & 0x0F, packed & 0x0F)

    def biome(self, wx: int, wz: int) -> str | None:
        if self._column_biomes is None:
            return None
        dx = wx - self.ox
        dz = wz - self.oz
        if not (0 <= dx < self.width and 0 <= dz < self.depth):
            return None
        b_idx = self._column_biomes[dz * self.width + dx]
        return self._biome_palette[b_idx] if 0 <= b_idx < len(self._biome_palette) else None


def load_volume(source: str | os.PathLike[str] | dict[str, Any]) -> VolumeGrid:
    """Loads a `VolumeGrid` from a JSON path, a `mc_call` envelope, or a raw volume dict."""
    if isinstance(source, (str, os.PathLike)):
        with open(source, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return load_volume(data)
    if "blob_data" in source and isinstance(source["blob_data"], dict):
        return VolumeGrid(source["blob_data"])
    if "data" in source and isinstance(source["data"], dict) and "voxels_rle" in source["data"]:
        return VolumeGrid(source["data"])
    if "voxels_rle" in source:
        return VolumeGrid(source)
    raise ValueError(
        "Source does not contain a decoded volume snapshot (`voxels_rle` missing); "
        "pass the saved JSON attachment path or `mc_call` envelope with `--save-blobs`."
    )


def _normalize_voxel_map(
    voxels: VolumeGrid | dict[tuple[int, int, int], str] | list[dict[str, Any]],
) -> dict[tuple[int, int, int], str]:
    if isinstance(voxels, VolumeGrid):
        out: dict[tuple[int, int, int], str] = {}
        for dy in range(voxels.height):
            wy = voxels.oy + dy
            for dz in range(voxels.depth):
                wz = voxels.oz + dz
                for dx in range(voxels.width):
                    wx = voxels.ox + dx
                    blk = voxels.block(wx, wy, wz)
                    if blk is not None:
                        out[(wx, wy, wz)] = blk
        return out
    if isinstance(voxels, dict):
        return dict(voxels)
    out = {}
    for entry in voxels:
        x = int(entry.get("dx", entry.get("x", 0)))
        y = int(entry.get("dy", entry.get("y", 0)))
        z = int(entry.get("dz", entry.get("z", 0)))
        out[(x, y, z)] = str(entry.get("block", "air"))
    return out


def check_walkability(
    voxels: VolumeGrid | dict[tuple[int, int, int], str] | list[dict[str, Any]],
    starts: Iterable[tuple[int, int, int]],
    targets: Iterable[tuple[int, int, int]] | None = None,
    *,
    default_floor_y: int | None = None,
) -> dict[str, Any]:
    """3D flood-fill verifying solid footing, 2-block standing headroom, doors, and 1-block steps.

    Coordinates are standing-foot cells `(x, y, z)`:
    - `(x, y - 1, z)` must be solid footing (or `y == default_floor_y` when explicit floor assumed);
    - `(x, y, z)` and `(x, y + 1, z)` must be walkthrough (`air`, doors, torches, carpets, etc.);
    - Horizontal moves allow flat (`dy=0`), step-up (`dy=+1`, also needing headroom at `(x, y + 2, z)`),
      and step-down (`dy=-1` or `dy=-2`).
    """
    grid = _normalize_voxel_map(voxels)
    if not grid:
        return {
            "ok": False,
            "reachable_count": 0,
            "reachable_targets": [],
            "unreachable_targets": [list(t) for t in (targets or ())],
            "low_headroom_cells": [],
        }

    xs = [p[0] for p in grid]
    ys = [p[1] for p in grid]
    zs = [p[2] for p in grid]
    min_x, max_x = min(xs) - 1, max(xs) + 1
    min_y, max_y = min(ys), max(ys) + 2
    min_z, max_z = min(zs) - 1, max(zs) + 1

    def block_at(x: int, y: int, z: int) -> str:
        return grid.get((x, y, z), "air")

    def can_stand(x: int, y: int, z: int) -> bool:
        if not (min_x <= x <= max_x and min_y <= y <= max_y and min_z <= z <= max_z):
            return False
        under = block_at(x, y - 1, z)
        footing = is_solid_footing(under) or (default_floor_y is not None and y == default_floor_y)
        return footing and is_walkthrough(block_at(x, y, z)) and is_walkthrough(block_at(x, y + 1, z))

    visited: set[tuple[int, int, int]] = set()
    low_headroom: set[tuple[int, int, int]] = set()
    queue: deque[tuple[int, int, int]] = deque()
    for sx, sy, sz in starts:
        cell = (int(sx), int(sy), int(sz))
        if can_stand(*cell) and cell not in visited:
            visited.add(cell)
            queue.append(cell)

    while queue:
        x, y, z = queue.popleft()
        for dx, dz in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            nx, nz = x + dx, z + dz
            for dy in (0, 1, -1, -2):
                ny = y + dy
                if dy == 1 and not is_walkthrough(block_at(x, y + 2, z)):
                    continue
                if can_stand(nx, ny, nz):
                    nxt = (nx, ny, nz)
                    if nxt not in visited:
                        visited.add(nxt)
                        queue.append(nxt)
                    break
                if (
                    dy == 0
                    and is_solid_footing(block_at(nx, ny - 1, nz))
                    and is_walkthrough(block_at(nx, ny, nz))
                    and not is_walkthrough(block_at(nx, ny + 1, nz))
                ):
                    low_headroom.add((nx, ny, nz))

    target_list = [(int(t[0]), int(t[1]), int(t[2])) for t in (targets or ())]
    reachable_targets = [list(t) for t in target_list if t in visited]
    unreachable_targets = [list(t) for t in target_list if t not in visited]
    ok = len(visited) > 0 and len(unreachable_targets) == 0
    return {
        "ok": ok,
        "reachable_count": len(visited),
        "reachable_targets": reachable_targets,
        "unreachable_targets": unreachable_targets,
        "low_headroom_cells": [list(c) for c in sorted(low_headroom)[:32]],
    }


def diff_blueprint_vs_volume(
    blueprint: dict[str, Any] | list[dict[str, Any]],
    origin: tuple[int, int, int] | dict[str, int],
    volume: VolumeGrid,
    *,
    min_interior_block_light: int = 1,
) -> dict[str, Any]:
    """Compares expected blueprint voxels against a live `VolumeGrid` and scans dark interior spots."""
    if isinstance(origin, dict):
        ox, oy, oz = int(origin["x"]), int(origin["y"]), int(origin["z"])
    else:
        ox, oy, oz = int(origin[0]), int(origin[1]), int(origin[2])

    voxels = blueprint["voxels"] if isinstance(blueprint, dict) else blueprint
    matched = 0
    unloaded = 0
    missing: list[dict[str, Any]] = []
    mismatched_blocks: list[dict[str, Any]] = []
    mismatched_states: list[dict[str, Any]] = []
    expected_coords: dict[tuple[int, int, int], str] = {}

    for v in voxels:
        wx = ox + int(v["dx"])
        wy = oy + int(v["dy"])
        wz = oz + int(v["dz"])
        expected_block = str(v["block"])
        expected_props = v.get("properties") or {}
        expected_coords[(wx, wy, wz)] = expected_block

        actual_block = volume.block(wx, wy, wz)
        if actual_block is None:
            unloaded += 1
            continue
        if actual_block != expected_block:
            entry = {
                "pos": [wx, wy, wz],
                "expected": expected_block,
                "actual": actual_block,
            }
            if is_air(actual_block) and not is_air(expected_block):
                missing.append(entry)
            else:
                mismatched_blocks.append(entry)
            continue

        if expected_props:
            actual_props = volume.state(wx, wy, wz)
            diffs = {
                k: {"expected": val, "actual": actual_props.get(k)}
                for k, val in expected_props.items()
                if str(actual_props.get(k)).lower() != str(val).lower()
            }
            if diffs:
                mismatched_states.append(
                    {"pos": [wx, wy, wz], "block": expected_block, "diffs": diffs}
                )
                continue
        matched += 1

    # Detect dark enclosed interior floor cells (solid floor below, roof above, block_light < min).
    dark_interior_cells: list[dict[str, Any]] = []
    if expected_coords and volume._light is not None:
        xs = [p[0] for p in expected_coords]
        ys = [p[1] for p in expected_coords]
        zs = [p[2] for p in expected_coords]
        min_x, max_x = min(xs), max(xs)
        min_y, max_y = min(ys), max(ys)
        min_z, max_z = min(zs), max(zs)
        for wy in range(min_y + 1, max_y):
            for wz in range(min_z + 1, max_z):
                for wx in range(min_x + 1, max_x):
                    if not volume.in_bounds(wx, wy, wz):
                        continue
                    under = volume.block(wx, wy - 1, wz)
                    feet = volume.block(wx, wy, wz)
                    head = volume.block(wx, wy + 1, wz)
                    if not (is_solid_footing(under) and is_air(feet) and is_air(head)):
                        continue
                    has_roof = any(
                        not is_air(volume.block(wx, ry, wz))
                        for ry in range(wy + 2, max_y + 1)
                        if volume.in_bounds(wx, ry, wz)
                    )
                    if not has_roof:
                        continue
                    light = volume.light(wx, wy, wz)
                    if light is not None and light[1] < min_interior_block_light:
                        dark_interior_cells.append(
                            {"pos": [wx, wy, wz], "sky_light": light[0], "block_light": light[1]}
                        )

    total = len(voxels)
    ok = (
        unloaded == 0
        and len(missing) == 0
        and len(mismatched_blocks) == 0
        and len(mismatched_states) == 0
    )
    return {
        "ok": ok,
        "matched": matched,
        "total": total,
        "unloaded": unloaded,
        "missing_count": len(missing),
        "mismatched_block_count": len(mismatched_blocks),
        "mismatched_state_count": len(mismatched_states),
        "dark_interior_count": len(dark_interior_cells),
        "missing": missing[:32],
        "mismatched_blocks": mismatched_blocks[:32],
        "mismatched_states": mismatched_states[:32],
        "dark_interior_cells": dark_interior_cells[:32],
    }


def _parse_xyz(raw: str) -> tuple[int, int, int]:
    parts = [p.strip() for p in raw.split(",")]
    if len(parts) != 3:
        raise argparse.ArgumentTypeError(f"Expected x,y,z coordinate, got '{raw}'")
    return (int(parts[0]), int(parts[1]), int(parts[2]))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="mc_toolkit.py",
        description="Minecraft 3D volume inspection, walkability check, and blueprint diff CLI.",
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_walk = sub.add_parser("walkability", help="Run 3D flood-fill walkability check on a blueprint JSON.")
    p_walk.add_argument("blueprint_json", help="Path to blueprint JSON containing a `voxels` list.")
    p_walk.add_argument("--start", type=_parse_xyz, action="append", required=True, help="Start x,y,z cell.")
    p_walk.add_argument("--target", type=_parse_xyz, action="append", default=[], help="Target x,y,z cell.")

    p_diff = sub.add_parser("diff", help="Diff blueprint voxels against a saved volume JSON snapshot.")
    p_diff.add_argument("blueprint_json", help="Path to blueprint JSON containing `voxels`.")
    p_diff.add_argument("volume_json", help="Path to saved query(kind='volume') JSON snapshot.")
    p_diff.add_argument("--origin", type=_parse_xyz, required=True, help="World origin x,y,z of blueprint.")

    args = parser.parse_args(argv)
    if args.cmd == "walkability":
        bp = json.loads(Path(args.blueprint_json).read_text(encoding="utf-8"))
        res = check_walkability(bp["voxels"] if isinstance(bp, dict) else bp, args.start, args.target)
        print(json.dumps(res, indent=2))
        return 0 if res["ok"] else 1
    if args.cmd == "diff":
        bp = json.loads(Path(args.blueprint_json).read_text(encoding="utf-8"))
        vol = load_volume(args.volume_json)
        res = diff_blueprint_vs_volume(bp, args.origin, vol)
        print(json.dumps(res, indent=2))
        return 0 if res["ok"] else 1
    return 1


if __name__ == "__main__":
    sys.exit(main())
