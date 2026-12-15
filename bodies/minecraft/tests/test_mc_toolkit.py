"""Unit tests for `bodies/minecraft/skills/minecraft-ops/scripts/mc_toolkit.py`."""

from __future__ import annotations

import json
from pathlib import Path
import sys
import tempfile
import unittest

SCRIPTS_DIR = (
    Path(__file__).resolve().parents[1] / "skills" / "minecraft-ops" / "scripts"
)
sys.path.insert(0, str(SCRIPTS_DIR))

import mc_toolkit  # noqa: E402


def _make_sample_volume(
    origin: tuple[int, int, int],
    size: tuple[int, int, int],
    blocks: dict[tuple[int, int, int], str],
    states: dict[tuple[int, int, int], dict[str, object]] | None = None,
    lights: dict[tuple[int, int, int], tuple[int, int]] | None = None,
) -> dict[str, object]:
    ox, oy, oz = origin
    w, h, d = size
    palette: list[str | None] = [None, "air"]
    p_idx: dict[str | None, int] = {None: 0, "air": 1}
    voxels_rle: list[int] = []
    light_rle: list[int] = []
    state_palette: list[dict[str, object]] = []
    state_overrides: dict[str, int] = {}

    def push_rle(arr: list[int], val: int) -> None:
        if len(arr) >= 2 and arr[-2] == val:
            arr[-1] += 1
        else:
            arr.extend([val, 1])

    for dy in range(h):
        for dz in range(d):
            for dx in range(w):
                pos = (ox + dx, oy + dy, oz + dz)
                blk = blocks.get(pos, "air")
                if blk not in p_idx:
                    p_idx[blk] = len(palette)
                    palette.append(blk)
                push_rle(voxels_rle, p_idx[blk])
                if states and pos in states:
                    s_idx = len(state_palette)
                    state_palette.append(states[pos])
                    state_overrides[f"{dx},{dy},{dz}"] = s_idx
                sky, blk_l = (lights or {}).get(pos, (15, 0))
                push_rle(light_rle, ((sky & 0xF) << 4) | (blk_l & 0xF))

    return {
        "kind": "volume",
        "origin": {"x": ox, "y": oy, "z": oz},
        "size": [w, h, d],
        "order": "y_z_x",
        "palette": palette,
        "voxels_rle": voxels_rle,
        "state_palette": state_palette,
        "state_overrides": state_overrides,
        "light_rle": light_rle,
        "biome_palette": ["plains"],
        "column_biomes": [0] * (w * d),
        "block_entities": [],
    }


class TestMcToolkit(unittest.TestCase):
    def test_load_volume_roundtrip(self) -> None:
        raw = _make_sample_volume(
            (10, 64, -5),
            (4, 3, 4),
            {(11, 64, -4): "oak_planks", (11, 65, -4): "oak_stairs"},
            states={(11, 65, -4): {"facing": "east", "half": "bottom"}},
            lights={(12, 65, -3): (12, 9)},
        )
        grid = mc_toolkit.load_volume({"ok": True, "data": raw})
        self.assertEqual(grid.block(11, 64, -4), "oak_planks")
        self.assertEqual(grid.block(11, 65, -4), "oak_stairs")
        self.assertEqual(grid.block(10, 64, -5), "air")
        self.assertEqual(grid.state(11, 65, -4), {"facing": "east", "half": "bottom"})
        self.assertEqual(grid.light(12, 65, -3), (12, 9))
        self.assertEqual(grid.biome(10, -5), "plains")
        self.assertFalse(grid.in_bounds(9, 64, -5))

    def test_check_walkability_doors_stairs_and_low_headroom(self) -> None:
        # 6x4x3 corridor: floor at y=0, step up at x=3 (y=1), door at x=2 (y=1), low beam blocking x=4.
        voxels: dict[tuple[int, int, int], str] = {}
        for x in range(6):
            for z in range(3):
                voxels[(x, 0, z)] = "stone_bricks"
        voxels[(2, 1, 1)] = "oak_door"
        voxels[(3, 1, 1)] = "oak_stairs"
        voxels[(4, 1, 1)] = "oak_planks"
        voxels[(5, 1, 1)] = "oak_planks"

        ok_res = mc_toolkit.check_walkability(voxels, starts=[(0, 1, 1)], targets=[(5, 2, 1)])
        self.assertTrue(ok_res["ok"])
        self.assertEqual(ok_res["reachable_targets"], [[5, 2, 1]])
        self.assertEqual(ok_res["unreachable_targets"], [])

        # Add a low beam at (1, 2, 1) blocking the corridor and sealing off (5, 2, 1).
        for z in range(3):
            voxels[(1, 2, z)] = "oak_log"
        blocked_res = mc_toolkit.check_walkability(voxels, starts=[(0, 1, 1)], targets=[(5, 2, 1)])
        self.assertFalse(blocked_res["ok"])
        self.assertEqual(blocked_res["unreachable_targets"], [[5, 2, 1]])
        self.assertIn([1, 1, 1], blocked_res["low_headroom_cells"])

    def test_diff_blueprint_vs_volume_detects_missing_state_and_dark_spots(self) -> None:
        # Build a tiny enclosed 5x5x5 cabin (dy=0 floor, dy=1..3 walls, dy=4 roof).
        origin = (0, 64, 0)
        blueprint_voxels: list[dict[str, object]] = []
        world_blocks: dict[tuple[int, int, int], str] = {}
        world_states: dict[tuple[int, int, int], dict[str, object]] = {}
        world_lights: dict[tuple[int, int, int], tuple[int, int]] = {}

        for dx in range(5):
            for dz in range(5):
                # Floor & roof
                blueprint_voxels.append({"dx": dx, "dy": 0, "dz": dz, "block": "oak_planks"})
                world_blocks[(dx, 64, dz)] = "oak_planks"
                blueprint_voxels.append({"dx": dx, "dy": 4, "dz": dz, "block": "spruce_planks"})
                world_blocks[(dx, 68, dz)] = "spruce_planks"
                if dx in (0, 4) or dz in (0, 4):
                    for dy in (1, 2, 3):
                        blueprint_voxels.append({"dx": dx, "dy": dy, "dz": dz, "block": "cobblestone"})
                        world_blocks[(dx, 64 + dy, dz)] = "cobblestone"
                else:
                    # Interior standing cells have 0 block light (dark!).
                    world_lights[(dx, 65, dz)] = (0, 0)

        # Add a stair with expected facing=north, but world has facing=south.
        blueprint_voxels.append(
            {"dx": 2, "dy": 1, "dz": 0, "block": "oak_stairs", "properties": {"facing": "north"}}
        )
        world_blocks[(2, 65, 0)] = "oak_stairs"
        world_states[(2, 65, 0)] = {"facing": "south"}

        # Remove one roof voxel in world to test missing detection.
        del world_blocks[(2, 68, 2)]

        vol = mc_toolkit.load_volume(
            _make_sample_volume(origin, (5, 5, 5), world_blocks, world_states, world_lights)
        )
        diff = mc_toolkit.diff_blueprint_vs_volume({"voxels": blueprint_voxels}, origin, vol)
        self.assertFalse(diff["ok"])
        self.assertEqual(diff["missing_count"], 1)
        self.assertEqual(diff["mismatched_state_count"], 1)
        self.assertGreater(diff["dark_interior_count"], 0)

    def test_cli_walkability_and_diff_subcommands(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bp_path = Path(tmp) / "bp.json"
            vol_path = Path(tmp) / "vol.json"
            bp = {
                "voxels": [
                    {"dx": 0, "dy": 0, "dz": 0, "block": "stone"},
                    {"dx": 1, "dy": 0, "dz": 0, "block": "stone"},
                ]
            }
            bp_path.write_text(json.dumps(bp), encoding="utf-8")
            vol = _make_sample_volume((0, 64, 0), (2, 3, 1), {(0, 64, 0): "stone", (1, 64, 0): "stone"})
            vol_path.write_text(json.dumps(vol), encoding="utf-8")

            rc_walk = mc_toolkit.main(
                ["walkability", str(bp_path), "--start", "0,1,0", "--target", "1,1,0"]
            )
            self.assertEqual(rc_walk, 0)
            rc_diff = mc_toolkit.main(["diff", str(bp_path), str(vol_path), "--origin", "0,64,0"])
            self.assertEqual(rc_diff, 0)


if __name__ == "__main__":
    unittest.main()
