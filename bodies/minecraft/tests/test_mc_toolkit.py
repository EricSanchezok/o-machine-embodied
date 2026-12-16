"""Unit tests for `bodies/minecraft/skills/minecraft-ops/scripts/mc_toolkit.py`."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch

SCRIPTS_DIR = (
    Path(__file__).resolve().parents[1] / "skills" / "minecraft-ops" / "scripts"
)
sys.path.insert(0, str(SCRIPTS_DIR))

import itertools

import mc_toolkit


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

        def draft():
            return [
                {
                    "dx": x,
                    "dy": y,
                    "dz": z,
                    "block": name,
                    "properties": {"facing": "east"} if name == "oak_stairs" else {},
                }
                for (x, y, z), name in voxels.items()
            ]

        ok_res = mc_toolkit.check_walkability(
            draft(), starts=[(0, 1, 1)], targets=[(5, 2, 1)]
        )
        self.assertTrue(ok_res["ok"])
        self.assertEqual(ok_res["reachable_targets"], [[5, 2, 1]])
        self.assertEqual(ok_res["unreachable_targets"], [])

        # Add a low beam at (1, 2, 1) blocking the corridor and sealing off (5, 2, 1).
        for z in range(3):
            voxels[(1, 2, z)] = "oak_log"
        blocked_res = mc_toolkit.check_walkability(
            draft(), starts=[(0, 1, 1)], targets=[(5, 2, 1)]
        )
        self.assertFalse(blocked_res["ok"])
        self.assertEqual(blocked_res["unreachable_targets"], [[5, 2, 1]])
        self.assertIn([1, 1, 1], blocked_res["low_headroom_cells"])

    def test_diff_blueprint_vs_volume_detects_missing_state_and_dark_spots(
        self,
    ) -> None:
        # Build a tiny enclosed 5x5x5 cabin (dy=0 floor, dy=1..3 walls, dy=4 roof).
        origin = (0, 64, 0)
        blueprint_voxels: list[dict[str, object]] = []
        world_blocks: dict[tuple[int, int, int], str] = {}
        world_states: dict[tuple[int, int, int], dict[str, object]] = {}
        world_lights: dict[tuple[int, int, int], tuple[int, int]] = {}

        for dx in range(5):
            for dz in range(5):
                # Floor & roof
                blueprint_voxels.append(
                    {"dx": dx, "dy": 0, "dz": dz, "block": "oak_planks"}
                )
                world_blocks[(dx, 64, dz)] = "oak_planks"
                blueprint_voxels.append(
                    {"dx": dx, "dy": 4, "dz": dz, "block": "spruce_planks"}
                )
                world_blocks[(dx, 68, dz)] = "spruce_planks"
                if dx in (0, 4) or dz in (0, 4):
                    for dy in (1, 2, 3):
                        blueprint_voxels.append(
                            {"dx": dx, "dy": dy, "dz": dz, "block": "cobblestone"}
                        )
                        world_blocks[(dx, 64 + dy, dz)] = "cobblestone"
                else:
                    # Interior standing cells have 0 block light (dark!).
                    world_lights[(dx, 65, dz)] = (0, 0)

        # Add a stair with expected facing=north, but world has facing=south.
        blueprint_voxels.append(
            {
                "dx": 2,
                "dy": 1,
                "dz": 0,
                "block": "oak_stairs",
                "properties": {"facing": "north"},
            }
        )
        world_blocks[(2, 65, 0)] = "oak_stairs"
        world_states[(2, 65, 0)] = {"facing": "south"}

        # Remove one roof voxel in world to test missing detection.
        del world_blocks[(2, 68, 2)]

        vol = mc_toolkit.load_volume(
            _make_sample_volume(
                origin, (5, 5, 5), world_blocks, world_states, world_lights
            )
        )
        diff = mc_toolkit.diff_blueprint_vs_volume(
            {"voxels": blueprint_voxels}, origin, vol
        )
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
            vol = _make_sample_volume(
                (0, 64, 0), (2, 3, 1), {(0, 64, 0): "stone", (1, 64, 0): "stone"}
            )
            vol_path.write_text(json.dumps(vol), encoding="utf-8")

            rc_walk = mc_toolkit.main(
                ["walkability", str(bp_path), "--start", "0,1,0", "--target", "1,1,0"]
            )
            self.assertEqual(rc_walk, 0)
            rc_diff = mc_toolkit.main(
                ["diff", str(bp_path), str(vol_path), "--origin", "0,64,0"]
            )
            self.assertEqual(rc_diff, 0)


class FieldChecks(unittest.TestCase):
    def test_receipt_matches_exact_bytes_and_rejects_modified_local_copy(self):
        with tempfile.TemporaryDirectory() as folder:
            attachment = Path(folder) / "plan.json"
            original = b'{"voxels":[{"dx":1,"dy":2,"dz":3,"block":"stone"}]}'
            attachment.write_bytes(original)
            result = {
                "ok": True,
                "data": {
                    "total": 1,
                    "exported_as_blob": True,
                    "plan_hash": sha256(original).hexdigest(),
                    "review_hash": "site",
                },
                "blobs": [{"mime": "application/json", "saved_path": str(attachment)}],
            }
            with patch.object(mc_toolkit.subprocess, "run") as run:
                run.return_value.returncode = 0
                run.return_value.stderr = ""
                run.return_value.stdout = json.dumps(result)
                mc_toolkit.review(attachment, "shelter", (0, 0, 0), folder=folder)
                copy = Path(folder) / "compiled.json"
                self.assertEqual(copy.read_bytes(), original)
                copy.write_text("{}")
                with self.assertRaisesRegex(ValueError, "Reviewed file changed"):
                    mc_toolkit.save_review(attachment, folder)
                run.assert_called_once()

    def test_untracked_interior_changes_are_evidence_not_demolition_targets(self):
        plan = [{"dx": x, "dy": 0, "dz": 0, "block": "stone"} for x in (0, 2)]
        before = mc_toolkit.load_volume(_make_sample_volume((0, 0, 0), (5, 1, 1), {}))
        blocks = {
            (0, 0, 0): "stone",
            (1, 0, 0): "dirt",
            (2, 0, 0): "stone",
            (4, 0, 0): "glass",
        }
        after = mc_toolkit.load_volume(
            _make_sample_volume((0, 0, 0), (5, 1, 1), blocks)
        )
        report = mc_toolkit.diff_blueprint_vs_volume(
            plan, (0, 0, 0), after, before=before
        )
        self.assertEqual(
            (report["status"], report["unattributed_count"]), ("unverified", 1)
        )
        self.assertEqual(report["unattributed_sample"][0]["pos"], (1, 0, 0))
        self.assertFalse(report["residue"])
        tracked = mc_toolkit.diff_blueprint_vs_volume(
            plan, (0, 0, 0), after, before=before, owned=[(1, 0, 0)]
        )
        self.assertEqual(
            (tracked["status"], tracked["residue"]), ("failed", [(1, 0, 0)])
        )

    def test_unsolved_shape_and_empty_do_not_pass(self):
        g = mc_toolkit.load_volume(_make_sample_volume((0, 0, 0), (5, 1, 5), {}))
        for partial in (
            {"shapes": [{}]},
            {"shapes": [{}], "voxels": []},
            {"voxels": []},
            {"cells": [{}], "total": 25},
        ):
            with self.assertRaises(ValueError):
                mc_toolkit.diff_blueprint_vs_volume(partial, (0, 0, 0), g)
        floor = [
            {"dx": x, "dy": 0, "dz": z, "block": "stone"}
            for x in range(5)
            for z in range(5)
        ]
        r = mc_toolkit.diff_blueprint_vs_volume(
            {"voxels": floor, "total": 25}, (0, 0, 0), g
        )
        self.assertEqual((r["status"], r["missing_count"]), ("failed", 25))
        with self.assertRaises(ValueError):
            mc_toolkit.diff_blueprint_vs_volume(
                {"voxels": floor[:3], "total": 25}, (0, 0, 0), g
            )

    def test_dark_missing_light_and_residue_are_distinct(self):
        blocks = {(0, 0, 0): "stone", (0, 3, 0): "stone"}
        bp = [
            {"dx": x, "dy": y, "dz": z, "block": b} for (x, y, z), b in blocks.items()
        ]
        raw = _make_sample_volume((0, 0, 0), (2, 4, 1), blocks)
        before = mc_toolkit.load_volume(raw)
        diff = mc_toolkit.diff_blueprint_vs_volume
        self.assertEqual(diff(bp, (0, 0, 0), before)["status"], "failed")
        g = mc_toolkit.load_volume(dict(raw, light_rle=[0x200 + 0xF0, 8]))
        self.assertEqual(g.light(0, 1, 0), (15, None))
        self.assertEqual(diff(bp, (0, 0, 0), g)["status"], "unverified")
        self.assertEqual(
            diff(bp, (0, 0, 0), g, min_interior_block_light=None)["status"], "passed"
        )
        blocks[1, 1, 0] = "dirt"
        after = mc_toolkit.load_volume(
            _make_sample_volume(
                (0, 0, 0), (2, 4, 1), blocks, lights={(0, 1, 0): (0, 8)}
            )
        )
        self.assertTrue(diff(bp, (0, 0, 0), after)["ok"])
        self.assertFalse(
            diff(bp, (0, 0, 0), after, before=before, temporary=[(1, 1, 0)])["ok"]
        )

    def test_unloaded_door_and_directed_stair(self):
        f = mc_toolkit.check_walkability

        def route(b, props):
            v = [{"dx": i, "dy": 0, "dz": 0, "block": "stone"} for i in range(3)]
            v.append({"dx": 1, "dy": 1, "dz": 0, "block": b, "properties": props})
            stair = b.endswith("stairs")
            if stair:
                v.append({"dx": 2, "dy": 1, "dz": 0, "block": "stone"})
            return f(v, [(0, 1, 0)], [(2, 2 if stair else 1, 0)])

        self.assertFalse(route("iron_door", {"open": False})["ok"])
        self.assertTrue(route("iron_door", {"open": True})["ok"])
        self.assertTrue(route("oak_stairs", {"facing": "east"})["ok"])
        self.assertFalse(route("oak_stairs", {"facing": "west"})["ok"])
        self.assertFalse(route("oak_stairs", {"facing": "east", "half": "top"})["ok"])
        g = mc_toolkit.load_volume(
            _make_sample_volume(
                (0, 0, 0),
                (3, 3, 1),
                {
                    (0, 0, 0): "stone",
                    (1, 0, 0): "stone",
                    (1, 1, 0): None,
                    (2, 0, 0): "stone",
                },
            )
        )
        self.assertEqual(f(g, [(0, 1, 0)], [(2, 1, 0)])["status"], "unverified")

    def test_no_return_and_closed_chest(self):
        v = {(0, 2, 0): "stone", (1, 0, 0): "stone"}
        r = mc_toolkit.check_walkability(v, [(0, 3, 0)], [(1, 1, 0)])
        self.assertIn("return", r["issues"][0]["problem"])
        v = {(0, 0, 0): "stone", (1, 1, 0): "chest", (1, 2, 0): "stone"}
        self.assertFalse(
            mc_toolkit.check_walkability(v, [(0, 1, 0)], fixtures=[(1, 1, 0)])["ok"]
        )

    def test_tiling_under_limit_and_conflict_detection(self):
        from math import prod

        for a, b in mc_toolkit.design.tiles((-54, 10, 1), (40, 52, 68)):
            self.assertLessEqual(prod(j - i for i, j in zip(a, b)), 65536)

        def g(x, n):
            return mc_toolkit.load_volume(
                _make_sample_volume((x, 0, 0), (2, 1, 1), {(1, 0, 0): n})
            )

        r = mc_toolkit.merge_surveys(
            [g(0, "stone"), g(1, "stone")], (0, 0, 0), (3, 1, 1)
        )
        self.assertEqual(r.block(1, 0, 0), "stone")
        self.assertEqual(r.biome(2, 0), "plains")
        self.assertEqual(r.raw["voxel_count"], 3)
        with self.assertRaises(ValueError):
            mc_toolkit.merge_surveys(
                [g(0, "stone"), g(1, "sand")], (0, 0, 0), (3, 1, 1)
            )
        with self.assertRaises(ValueError):
            mc_toolkit.merge_surveys([g(0, "stone")], (0, 0, 0), (3, 1, 1))

    def test_overlap_sign_and_protected_text(self):
        def sign(x, text):
            data = _make_sample_volume((x, 0, 0), (2, 1, 1), {(1, 0, 0): "oak_sign"})
            data["block_entities"] = [
                {"dx": 1 - x, "dy": 0, "dz": 0, "sign_text": [text]}
            ]
            return mc_toolkit.load_volume(data)

        a, b = sign(0, "pier"), sign(1, "pier")
        union = mc_toolkit.merge_surveys([a, b], (0, 0, 0), (3, 1, 1))
        self.assertEqual(len(union.block_entities), 1)
        changed = sign(0, "changed")
        with self.assertRaises(ValueError):
            mc_toolkit.merge_surveys([b, changed], (0, 0, 0), (3, 1, 1))
        report = mc_toolkit.diff_blueprint_vs_volume(
            [{"dx": 0, "dy": 0, "dz": 0, "block": "air"}],
            (0, 0, 0),
            changed,
            before=a,
            protected=[(1, 0, 0)],
        )
        self.assertEqual(report["protected_changes"], [(1, 0, 0)])

    def test_orientation_outline_and_curve(self):
        geometry = mc_toolkit.design
        self.assertEqual(
            geometry.frame((1, 0, 0), turns=1, mirror=True, facing="east"),
            ((0, 0, -1), "north"),
        )
        self.assertEqual(
            len(list(geometry.footprint([(0, 0), (4, 0), (4, 2), (0, 2)]))), 8
        )
        path = geometry.curve((0, 0), (3, 4), (8, -2))
        self.assertTrue(
            all(
                sum(abs(i - j) for i, j in zip(a, b)) == 1
                for a, b in itertools.pairwise(path)
            )
        )

    def test_sign_text_and_wrong_origin(self):
        v = mc_toolkit.load_volume(
            _make_sample_volume((3, 4, 5), (1, 1, 1), {(3, 4, 5): "oak_sign"})
        )
        bp = {
            "origin": {"x": 3, "y": 4, "z": 5},
            "voxels": [
                {"dx": 0, "dy": 0, "dz": 0, "block": "oak_sign", "sign_text": ["港口"]}
            ],
        }
        self.assertFalse(mc_toolkit.diff_blueprint_vs_volume(bp, (3, 4, 5), v)["ok"])
        with self.assertRaises(ValueError):
            mc_toolkit.diff_blueprint_vs_volume(bp, (0, 0, 0), v)

    def test_standability_rejects_fences_walls_and_flowers(self) -> None:
        # Fences/walls are 1.5 blocks tall and flowers have no collision; neither is valid footing.
        for non_footing in (
            "spruce_fence",
            "cobblestone_wall",
            "oak_fence_gate",
            "spruce_door",
            "oxeye_daisy",
            "cornflower",
            "allium",
            "pink_petals",
            "large_fern",
            "lantern",
        ):
            self.assertFalse(
                mc_toolkit.is_solid_footing(non_footing),
                f"expected is_solid_footing({non_footing!r}) to be False",
            )
        for flower in (
            "oxeye_daisy",
            "cornflower",
            "allium",
            "lily_of_the_valley",
            "pink_petals",
        ):
            self.assertTrue(
                mc_toolkit.is_walkthrough(flower),
                f"expected is_walkthrough({flower!r}) to be True",
            )
        self.assertTrue(mc_toolkit.is_solid_footing("grass_block"))
        self.assertTrue(mc_toolkit.is_solid_footing("yellow_carpet"))

        raw = _make_sample_volume(
            (0, 75, 0),
            (4, 5, 1),
            {
                (0, 75, 0): "grass_block",
                (0, 76, 0): "oxeye_daisy",
                (1, 75, 0): "grass_block",
                (1, 76, 0): "spruce_fence",
                (2, 75, 0): "oak_planks",
                (2, 76, 0): "yellow_carpet",
            },
        )
        grid = mc_toolkit.load_volume({"ok": True, "data": raw})
        # Standing IN the oxeye_daisy cell above grass_block is valid; standing ON TOP of it is NOT!
        self.assertTrue(grid.is_standable(0, 76, 0))
        self.assertFalse(grid.is_standable(0, 77, 0))
        # Standing ON TOP of a 1.5-tall spruce_fence is NOT valid!
        self.assertFalse(grid.is_standable(1, 77, 0))
        # Standing on yellow_carpet over oak_planks IS valid!
        self.assertTrue(grid.is_standable(2, 76, 0))


if __name__ == "__main__":
    unittest.main()
