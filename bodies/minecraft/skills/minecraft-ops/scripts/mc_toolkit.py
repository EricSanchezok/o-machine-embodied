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
import json
import os
import subprocess
import sys
import tempfile
from collections.abc import Iterable
from hashlib import sha256
from itertools import product
from pathlib import Path
from typing import Any

import mc_design as design
from mc_routes import check_walkability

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
    "_roots",
    "_vines",
    "_vines_plant",
    "_fungus",
    "_sprouts",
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
        "grass",
        "tall_grass",
        "fern",
        "large_fern",
        "dead_bush",
        "bush",
        "firefly_bush",
        "leaf_litter",
        "dandelion",
        "poppy",
        "blue_orchid",
        "allium",
        "azure_bluet",
        "oxeye_daisy",
        "cornflower",
        "lily_of_the_valley",
        "sunflower",
        "lilac",
        "rose_bush",
        "peony",
        "pink_petals",
        "torchflower",
        "pitcher_plant",
        "wither_rose",
        "closed_eyeblossom",
        "open_eyeblossom",
        "seagrass",
        "tall_seagrass",
        "glow_lichen",
        "sugar_cane",
        "wheat",
        "carrots",
        "potatoes",
        "beetroots",
        "red_mushroom",
        "brown_mushroom",
        "vine",
        "snow",
        "lever",
        "tripwire",
        "tripwire_hook",
        "string",
        "cobweb",
    }
)
HAZARD_BLOCKS = frozenset(
    {
        "water",
        "lava",
        "fire",
        "soul_fire",
        "campfire",
        "soul_campfire",
        "magma_block",
        "cactus",
        "sweet_berry_bush",
        "powder_snow",
        "wither_rose",
    }
)
NON_SOLID_UNDERFOOT = (
    AIR_BLOCKS
    | HAZARD_BLOCKS
    | frozenset({"iron_bars", "glass_pane", "chain", "lantern", "soul_lantern"})
)
UNSTANDABLE_SUPPORT_SUFFIXES = (
    "_fence",
    "_wall",
    "_fence_gate",
    "_door",
    "_trapdoor",
    "_pane",
)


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
    if block.endswith(UNSTANDABLE_SUPPORT_SUFFIXES):
        return False
    return (
        not is_walkthrough(block) or block.endswith("_carpet") or block == "scaffolding"
    )


def _json_bytes(envelope):
    for blob in envelope.get("blobs") or []:
        saved = blob.get("saved_path")
        if not saved or not str(blob.get("mime", "")).startswith("application/json"):
            continue
        payload = Path(saved).read_bytes()
        digest = envelope["data"].get("plan_hash")
        if digest and sha256(payload).hexdigest() != digest:
            raise ValueError("Compiled plan digest does not match the reviewed bytes")
        return payload
    raise ValueError(
        "Expected JSON attachment missing. Rerun with a writable save_blobs directory."
    )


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
    if (
        save_dir is None
        and args
        and (
            args.get("export_compiled")
            or (tool == "query" and args.get("kind") in ("volume", "terrain"))
        )
    ):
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
            envelope["blob_data"] = json.loads(_json_bytes(envelope))
        return envelope
    finally:
        if auto_temp_dir is not None:
            auto_temp_dir.cleanup()


def notify(
    message: str, *, blob_files: Iterable[str] = (), timeout: float = 30.0
) -> None:
    """Sends a concise asynchronous wakeup notification via `om-call notify`."""
    cmd = ["om-call", "notify"]
    for path in blob_files:
        cmd.extend(["--blob-file", path])
    cmd.extend(["--", message])
    proc = subprocess.run(
        cmd, text=True, capture_output=True, timeout=timeout, check=False
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"om-call notify failed: {proc.stderr.strip() or proc.stdout.strip()}"
        )


def _decode_rle(rle: list[int], expected_len: int) -> list[int]:
    out: list[int] = []
    if len(rle) % 2:
        raise ValueError("Incomplete RLE pair")
    it = iter(rle)
    for val, count in zip(it, it):
        if not isinstance(count, int) or count < 1 or count > expected_len - len(out):
            raise ValueError("Invalid run length")
        out.extend([int(val)] * count)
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
        if any(i < 0 or i >= len(self.palette) for i in self._voxels):
            raise ValueError("Unknown voxel palette index")
        self._shapes = payload.get("collision_palette", [])
        self._collision = (
            _decode_rle(payload["collision_rle"], self.voxel_count)
            if "collision_rle" in payload
            else None
        )
        if self._collision is not None and any(
            i < 0 or i >= len(self._shapes) for i in self._collision
        ):
            raise ValueError("Unknown collision palette index")
        self._state_palette: list[dict[str, Any]] = list(
            payload.get("state_palette") or []
        )
        self._state_overrides: dict[str, int] = dict(
            payload.get("state_overrides") or {}
        )
        light_rle = payload.get("light_rle")
        self._light = (
            _decode_rle(light_rle, self.voxel_count) if light_rle is not None else None
        )
        self._biome_palette: list[str] = list(payload.get("biome_palette") or [])
        self._column_biomes: list[int] | None = (
            list(payload["column_biomes"]) if "column_biomes" in payload else None
        )
        self.block_entities: list[dict[str, Any]] = list(
            payload.get("block_entities") or []
        )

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
        if not (
            0 <= dx < self.width and 0 <= dy < self.height and 0 <= dz < self.depth
        ):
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
        if idx is None:
            return {}
        if not 0 <= idx < len(self._state_palette):
            raise ValueError("Unknown state palette index")
        return dict(self._state_palette[idx])

    def collision(self, x, y, z):
        if not self.in_bounds(x, y, z) or self._collision is None:
            return None
        return self._shapes[self._collision[self._index(x, y, z)]]

    def is_standable(self, wx: int, wy: int, wz: int) -> bool:
        """Checks whether a 1.8m player can legally stand in `(wx, wy, wz)` using real
        exported collision AABBs when present (falling back cleanly to block-name rules)."""
        if not (
            self.in_bounds(wx, wy - 1, wz)
            and self.in_bounds(wx, wy, wz)
            and self.in_bounds(wx, wy + 1, wz)
        ):
            return False
        below = self.block(wx, wy - 1, wz)
        feet = self.block(wx, wy, wz)
        head = self.block(wx, wy + 1, wz)
        if below is None or feet is None or head is None:
            return False
        if (
            below in NON_SOLID_UNDERFOOT
            or feet in HAZARD_BLOCKS
            or head in HAZARD_BLOCKS
            or below.endswith(UNSTANDABLE_SUPPORT_SUFFIXES)
        ):
            return False
        if self._collision is None:
            return (
                is_solid_footing(below)
                and is_walkthrough(feet)
                and is_walkthrough(head)
            )
        below_boxes = self.collision(wx, wy - 1, wz) or []
        support_top = max(
            (
                b[4]
                for b in below_boxes
                if b[0] < 0.8 and b[3] > 0.2 and b[2] < 0.8 and b[5] > 0.2
            ),
            default=0.0,
        )
        if support_top <= 0.0 or support_top > 1.0:
            return False
        stand_h = wy - 1 + support_top
        for ky, name in ((wy, feet), (wy + 1, head)):
            if name.endswith(("_door", "_fence_gate")):
                if (
                    name == "iron_door"
                    and str(self.state(wx, ky, wz).get("open")).lower() != "true"
                ):
                    return False
                continue
            for b in self.collision(wx, ky, wz) or []:
                if not (b[0] < 0.8 and b[3] > 0.2 and b[2] < 0.8 and b[5] > 0.2):
                    continue
                if ky == wy and b[4] <= 0.125 and b[1] == 0:
                    stand_h = max(stand_h, wy + b[4])
                elif ky + b[1] < stand_h + 1.8:
                    return False
        return True

    def light(self, wx: int, wy: int, wz: int) -> tuple[int | None, int | None] | None:
        """Returns `(sky_light, block_light)` in 0..15, or None if unavailable."""
        if self._light is None or not self.in_bounds(wx, wy, wz):
            return None
        packed = self._light[self._index(wx, wy, wz)]
        if packed < 0:
            return None
        return (
            None if packed & 0x100 else (packed >> 4) & 0x0F,
            None if packed & 0x200 else packed & 0x0F,
        )

    def biome(self, wx: int, wz: int) -> str | None:
        if self._column_biomes is None:
            return None
        dx = wx - self.ox
        dz = wz - self.oz
        if not (0 <= dx < self.width and 0 <= dz < self.depth):
            return None
        b_idx = self._column_biomes[dz * self.width + dx]
        return (
            self._biome_palette[b_idx]
            if 0 <= b_idx < len(self._biome_palette)
            else None
        )


def load_volume(source: str | os.PathLike[str] | dict[str, Any]) -> VolumeGrid:
    """Loads a `VolumeGrid` from a JSON path, a `mc_call` envelope, or a raw volume dict."""
    if isinstance(source, (str, os.PathLike)):
        with open(source, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return load_volume(data)
    if "blob_data" in source and isinstance(source["blob_data"], dict):
        return VolumeGrid(source["blob_data"])
    if (
        "data" in source
        and isinstance(source["data"], dict)
        and "voxels_rle" in source["data"]
    ):
        return VolumeGrid(source["data"])
    if "voxels_rle" in source:
        return VolumeGrid(source)
    raise ValueError(
        "Source does not contain a decoded volume snapshot (`voxels_rle` missing); "
        "pass the saved JSON attachment path or `mc_call` envelope with `--save-blobs`."
    )


def review(path, name, origin, *, folder, **options):
    """Compile once without saving. Keep the exact draft, images and review receipt."""
    args = dict(
        options,
        name=name,
        origin=dict(zip("xyz", origin)),
        dry_run=True,
        export_compiled=True,
    )
    result = mc_call(
        "design_blueprint",
        args,
        blob_files={"blueprint_blob": str(path)},
        save_blobs=folder,
    )
    root = Path(folder)
    root.mkdir(parents=True, exist_ok=True)
    # A JSON round trip can change spacing, escapes and numeric representation.
    # Keep the original bytes so the file the player reviews matches the receipt.
    (root / "compiled.json").write_bytes(_json_bytes(result))
    receipt = {
        "args": args,
        "hash": result["data"]["review_hash"],
        "plan_hash": result["data"]["plan_hash"],
    }
    (root / "review.json").write_text(json.dumps(receipt), encoding="utf8")
    design.checkpoint(
        folder,
        "preview",
        plan=result["data"]["plan_hash"],
        total=result["data"]["total"],
    )
    return result


def save_review(path, folder):
    """Send the reviewed recipe again. The Body validates its revision and live site."""
    receipt = json.loads((Path(folder) / "review.json").read_text(encoding="utf8"))
    if (
        sha256((Path(folder) / "compiled.json").read_bytes()).hexdigest()
        != receipt["plan_hash"]
    ):
        raise ValueError(
            "Reviewed file changed. Edit the source recipe and run review again."
        )
    args = dict(
        receipt["args"],
        dry_run=False,
        export_compiled=False,
        preview=False,
        expected_review_hash=receipt["hash"],
    )
    result = mc_call("design_blueprint", args, blob_files={"blueprint_blob": str(path)})
    design.checkpoint(
        folder,
        "saved",
        revision=result["data"]["revision"],
        plan=result["data"]["plan_hash"],
    )
    return result["data"]


def survey(start, end, *, folder=None, limit=65536):
    """Read a half-open world box, checking overlap, origin and connection before joining tiles."""
    pieces = []
    for i, (a, b) in enumerate(design.tiles(start, end, limit)):
        request = {
            "kind": "volume",
            "center": dict(zip("xyz", a)),
            "end": dict(zip("xyz", b)),
        }
        tile = load_volume(mc_call("query", request))
        if (tile.ox, tile.oy, tile.oz) != a or tuple(tile.raw["size"]) != tuple(
            y - x for x, y in zip(a, b)
        ):
            raise ValueError("Survey response covers a different area")
        if folder:
            root = Path(folder)
            root.mkdir(parents=True, exist_ok=True)
            (root / f"survey-{i}.json").write_text(
                json.dumps(tile.raw), encoding="utf8"
            )
        pieces.append(tile)
    return pieces[0] if len(pieces) == 1 else merge_surveys(pieces, start, end)


def merge_surveys(pieces, start, end):
    """Stitch RLE tiles without treating an unseen cell as empty."""
    if not pieces:
        raise ValueError("Supply at least one survey tile")
    frame = ("dimension", "world", "connection", "registry_version")
    header = {k: pieces[0].raw.get(k) for k in frame}
    data = dict(
        header,
        kind="volume",
        origin=dict(zip("xyz", start)),
        size=[b - a for a, b in zip(start, end)],
        order="y_z_x",
        sources=[(v.raw.get("revision"), v.raw.get("read_at")) for v in pieces],
        palette=[None],
        voxels_rle=[],
        state_palette=[],
        state_overrides={},
        light_rle=[],
        collision_palette=[None],
        collision_rle=[],
        block_entities=[],
    )
    if not all("state_palette" in t.raw and "block_entities" in t.raw for t in pieces):
        raise ValueError("Survey all tiles with states and block entities enabled")
    sources = {}
    entities = {}
    for t in pieces:
        if any(t.raw.get(k) != header[k] for k in frame):
            raise ValueError("World changed between tiles. Survey again.")
        for entry in t.block_entities:
            pos = (entry["dx"] + t.ox, entry["dy"] + t.oy, entry["dz"] + t.oz)
            relative = dict(
                zip(("dx", "dy", "dz"), [x - a for x, a in zip(pos, start)])
            )
            record = {**entry, **relative}
            if pos in entities:
                if entities[pos] != record:
                    raise ValueError(f"Block entity changed at {pos}. Survey again.")
                continue
            entities[pos] = record
            data["block_entities"].append(record)
        for p in design.positions(
            (t.ox, t.oy, t.oz), (t.ox + t.width, t.oy + t.height, t.oz + t.depth)
        ):
            old = sources.get(p)
            if old and old.block(*p) is not None:
                if t.block(*p) is None:
                    continue
                if (old.block(*p), old.state(*p), old.light(*p), old.collision(*p)) != (
                    t.block(*p),
                    t.state(*p),
                    t.light(*p),
                    t.collision(*p),
                ):
                    raise ValueError(f"Conflicting observations at {p}. Survey again.")
            sources[p] = t

    def run(name, value):
        arr = data[name]
        if arr and arr[-2] == value:
            arr[-1] += 1
        else:
            arr.extend([value, 1])

    indices = {
        field: {json.dumps(v): i for i, v in enumerate(data[field])}
        for field in ("palette", "collision_palette", "state_palette")
    }

    def index(field, v):
        k = json.dumps(v, sort_keys=True)
        if k not in indices[field]:
            indices[field][k] = len(data[field])
            data[field].append(v)
        return indices[field][k]

    unknown = 0
    for x, y, z in (
        (x, y, z)
        for y in range(start[1], end[1])
        for z in range(start[2], end[2])
        for x in range(start[0], end[0])
    ):
        p = (x, y, z)
        t = sources.get(p)
        if not t:
            raise ValueError(f"Missing survey tile at {p}")
        n = t.block(*p)
        unknown += int(n is None)
        run("voxels_rle", index("palette", n))
        run("collision_rle", index("collision_palette", t.collision(*p)))
        run("light_rle", t._light[t._index(*p)] if t._light else -1)
        state = t.state(*p)
        if state:
            data["state_overrides"][",".join(str(v - a) for v, a in zip(p, start))] = (
                index("state_palette", state)
            )
    # Like the Body, sample column biomes at the bottom of the requested box.
    if all("column_biomes" in t.raw for t in pieces):
        data["biome_palette"] = []
        indices["biome_palette"] = {}
        data["column_biomes"] = [
            index("biome_palette", sources[x, start[1], z].biome(x, z))
            for z in range(start[2], end[2])
            for x in range(start[0], end[0])
        ]
    data["unknown_cells"] = unknown
    data["voxel_count"] = len(sources)
    return VolumeGrid(data)


def _unattributed_changes(expected, accounted, before, after):
    """Look for new block types inside the measured design bounds, without inferring ownership."""
    if not before:
        return 0, []
    ranges = []
    for axis, (coord, size) in enumerate(
        (("ox", "width"), ("oy", "height"), ("oz", "depth"))
    ):
        # Sparse projects can span continents. Iterate only the shared survey.
        lo = min(p[axis] for p in expected)
        hi = max(p[axis] for p in expected) + 1
        for grid in (before, after):
            start = getattr(grid, coord)
            lo = max(lo, start)
            hi = min(hi, start + getattr(grid, size))
        ranges.append(range(lo, hi))
    count = 0
    sample = []
    for pos in product(*ranges):
        if pos in expected or pos in accounted:
            continue
        old, new = before.block(*pos), after.block(*pos)
        if not old or not new or old == new or (is_air(old) and is_air(new)):
            continue
        count += 1
        if len(sample) < 16:
            sample.append({"pos": pos, "before": old, "after": new})
    return count, sample


def diff_blueprint_vs_volume(
    blueprint,
    origin,
    volume,
    *,
    min_interior_block_light=1,
    before=None,
    protected=(),
    temporary=(),
    owned=(),
):
    """Audit only the selected work. Unknown required evidence can never produce a pass."""
    cells = design.cells(blueprint)
    header = blueprint if isinstance(blueprint, dict) else {}

    def xyz(v):
        return tuple(v[k] for k in "xyz") if isinstance(v, dict) else tuple(v)

    origin = xyz(origin)
    if "origin" in header and xyz(header["origin"]) != origin:
        raise ValueError("Origin differs from the compiled plan")
    if "dimension" in header and header["dimension"] != volume.raw.get("dimension"):
        raise ValueError("Wrong dimension or unidentified survey")
    if before and any(
        before.raw.get(k) != volume.raw.get(k)
        for k in ("dimension", "world", "registry_version")
    ):
        raise ValueError(
            "Before and after surveys refer to different worlds or versions"
        )
    expected = {tuple(a + b for a, b in zip(origin, p)): v for p, v in cells.items()}
    signs = {
        (volume.ox + e["dx"], volume.oy + e["dy"], volume.oz + e["dz"]): e.get(
            "sign_text", []
        )
        for e in volume.block_entities
    }
    errors = {
        k: []
        for k in (
            "missing",
            "mismatched_blocks",
            "mismatched_states",
            "mismatched_signs",
            "dark_interior_cells",
            "protected_changes",
            "residue",
        )
    }
    gaps = set()
    missing = matched = 0
    floors = {}

    def lines(v):
        return "\n".join(v).rstrip("\n")

    for p, v in expected.items():
        x, y, z = p
        name = "air" if header.get("mode") == "demolish" else v["block"]
        observed = volume.block(*p)
        if not observed:
            missing += 1
            gaps.add(p)
            continue
        if not is_air(name) and is_solid_footing(name):
            floors.setdefault((x, z), []).append(y)
        if observed != name and not (is_air(observed) and is_air(name)):
            errors["missing" if is_air(observed) else "mismatched_blocks"].append(
                {"pos": p, "expected": name, "actual": observed}
            )
            continue
        if not is_air(name) and v.get("properties"):
            if "state_palette" not in volume.raw:
                gaps.add(p)
                continue
            actual = volume.state(*p)
            diffs = {
                k: {"expected": value, "actual": actual.get(k)}
                for k, value in v["properties"].items()
                if str(actual.get(k)).lower() != str(value).lower()
            }
            if diffs:
                errors["mismatched_states"].append(
                    {"pos": p, "block": name, "diffs": diffs}
                )
                continue
        if not is_air(name) and v.get("sign_text") is not None:
            if "block_entities" not in volume.raw:
                gaps.add(p)
                continue
            if lines(signs.get(p, [])) != lines(v["sign_text"]):
                errors["mismatched_signs"].append(p)
                continue
        matched += 1

    if min_interior_block_light is not None and min_interior_block_light > 0:
        for (x, z), levels in floors.items():
            ceiling = max(levels)
            for floor in levels:
                if ceiling - floor < 3:
                    continue
                feet = (x, floor + 1, z)
                space = (volume.block(*feet), volume.block(x, floor + 2, z))
                if None in space:
                    gaps.add(feet)
                    continue
                if not all(is_walkthrough(n) for n in space):
                    continue
                value = volume.light(*feet)
                if value is None or value[1] is None:
                    gaps.add(feet)
                elif value[1] < min_interior_block_light:
                    errors["dark_interior_cells"].append(
                        {"pos": feet, "block_light": value[1], "sky_light": value[0]}
                    )
    protected = set(map(tuple, protected))
    before_signs = (
        {
            (before.ox + e["dx"], before.oy + e["dy"], before.oz + e["dz"]): e.get(
                "sign_text", []
            )
            for e in before.block_entities
        }
        if before
        else {}
    )
    tracked = protected | (
        (set(map(tuple, temporary)) | set(map(tuple, owned))) - expected.keys()
    )
    for p in tracked:
        if not before or before.block(*p) is None or volume.block(*p) is None:
            gaps.add(p)
            continue
        if (
            before.block(*p) != volume.block(*p)
            or before.state(*p) != volume.state(*p)
            or signs.get(p) != before_signs.get(p)
        ):
            errors["protected_changes" if p in protected else "residue"].append(p)
    changes, sample = _unattributed_changes(expected, tracked, before, volume)
    status = (
        "failed"
        if any(errors.values())
        else "unverified"
        if gaps or changes
        else "passed"
    )
    return {
        "ok": status == "passed",
        "unattributed_count": changes,
        "unattributed_sample": sample,
        "status": status,
        "total": len(expected),
        "matched": matched,
        "unloaded": missing,
        "unknown_count": len(gaps),
        "unknown_sample": sorted(gaps)[:16],
        "missing_count": len(errors["missing"]),
        "mismatched_block_count": len(errors["mismatched_blocks"]),
        "mismatched_state_count": len(errors["mismatched_states"]),
        "dark_interior_count": len(errors["dark_interior_cells"]),
        **{k: v[:32] for k, v in errors.items()},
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

    p_walk = sub.add_parser(
        "walkability", help="Run 3D flood-fill walkability check on a blueprint JSON."
    )
    p_walk.add_argument(
        "blueprint_json", help="Path to blueprint JSON containing a `voxels` list."
    )
    p_walk.add_argument(
        "--start",
        type=_parse_xyz,
        action="append",
        required=True,
        help="Start x,y,z cell.",
    )
    p_walk.add_argument(
        "--target",
        type=_parse_xyz,
        action="append",
        default=[],
        help="Target x,y,z cell.",
    )

    p_diff = sub.add_parser(
        "diff", help="Diff blueprint voxels against a saved volume JSON snapshot."
    )
    p_diff.add_argument(
        "blueprint_json", help="Path to blueprint JSON containing `voxels`."
    )
    p_diff.add_argument(
        "volume_json", help="Path to saved query(kind='volume') JSON snapshot."
    )
    p_diff.add_argument(
        "--origin",
        type=_parse_xyz,
        required=True,
        help="World origin x,y,z of blueprint.",
    )

    args = parser.parse_args(argv)
    if args.cmd == "walkability":
        bp = json.loads(Path(args.blueprint_json).read_text(encoding="utf-8"))
        res = check_walkability(bp, args.start, args.target)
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
