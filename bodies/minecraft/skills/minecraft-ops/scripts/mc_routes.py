"""Bidirectional, player-sized route audits. Confirm actual interactions in the world."""

from __future__ import annotations

import math
from collections import deque
from functools import lru_cache

from mc_design import FACING, NAMES, cells

FULL = [(0, 0, 0, 1, 1, 1)]
AIR = {"air", "void_air", "cave_air"}
DANGER = {
    "water",
    "lava",
    "fire",
    "soul_fire",
    "cactus",
    "magma_block",
    "powder_snow",
    "sweet_berry_bush",
    "campfire",
    "soul_campfire",
}


def check_walkability(
    voxels,
    starts,
    targets=None,
    *,
    default_floor_y=None,
    site=None,
    fixtures=(),
    max_nodes=32768,
):
    """Use relative standing cells for a draft, world cells for a survey. Return round trips and friction points."""
    live = hasattr(voxels, "block")
    project = voxels if isinstance(voxels, dict) and "voxels" in voxels else {}
    origin = tuple(project.get("origin", {}).get(k, 0) for k in "xyz")
    if site and site.raw.get("dimension") != project.get("dimension"):
        raise ValueError("Plan and site must be in the same dimension")
    palette = project.get("collision_palette")
    starts = list(map(tuple, starts))
    goals = list(map(tuple, targets or ()))
    fixtures = list(map(tuple, fixtures))
    if not starts:
        raise ValueError("Supply a standing cell at the start of the route")
    if live:
        site = voxels
        entries = {}
    elif isinstance(voxels, dict) and not project:
        if any(not isinstance(k, tuple) for k in voxels):
            raise ValueError("Export the compiled plan to check routes")
        entries = {p: {"block": name} for p, name in voxels.items()}
    else:
        entries = cells(voxels)
    observed_gaps = set()
    reasons = {}
    low = set()

    def add(p, d):
        return (p[0] + d[0], p[1] + d[1], p[2] + d[2])

    @lru_cache(maxsize=131072)
    def read(x, y, z):
        item = entries.get((x, y, z))
        if item:
            name = item["block"]
            props = item.get("properties", {})
            shape = (
                palette[item["collision"]] if palette and "collision" in item else None
            )
        elif site is not None:
            world = add((x, y, z), origin)
            name = site.block(*world)
            props = site.state(*world)
            shape = site.collision(*world)
        else:
            name = (
                "stone"
                if default_floor_y is not None and y == default_floor_y - 1
                else "air"
            )
            props = {}
            shape = None
        if name is None:
            observed_gaps.add((x, y, z))
            return name, props, None
        if name.endswith(("_door", "_fence_gate")):
            if name == "iron_door" and str(props.get("open")).lower() != "true":
                if "open" not in props and site is not None:
                    observed_gaps.add((x, y, z))
                reasons[x, y, z] = "iron door requires a verified opening mechanism"
                return name, props, FULL
            return name, props, []
        if (
            name in AIR
            or name
            in {"torch", "wall_torch", "rail", "short_grass", "tall_grass", "ladder"}
            or name.endswith(("_sign", "_banner", "_button"))
        ):
            return name, props, []
        if shape is None:
            if palette and item:
                observed_gaps.add((x, y, z))
                return name, props, None
            if name.endswith("_carpet"):
                shape = [(0, 0, 0, 1, 0.0625, 1)]
            elif name.endswith("_slab") and props.get("type") == "bottom":
                shape = [(0, 0, 0, 1, 0.5, 1)]
            else:
                shape = FULL
        return name, props, shape

    def intersects(box, x, z):
        return (
            box[0] < x + 0.3
            and box[3] > x - 0.3
            and box[2] < z + 0.3
            and box[5] > z - 0.3
        )

    @lru_cache(maxsize=65536)
    def standing(p):
        x, y, z = p
        name, _, boxes = read(x, y - 1, z)
        if (
            not boxes
            or name in DANGER
            or name.endswith(("_wall", "_fence", "_door", "_fence_gate"))
        ):
            return None
        support = max((b[4] for b in boxes if intersects(b, 0.5, 0.5)), default=0)
        if support <= 0 or support > 1:
            return None
        height = y - 1 + support
        for k in (y, y + 1):
            head, _, shape = read(x, k, z)
            if shape is None or head in DANGER:
                return None
            for box in shape:
                if not intersects(box, 0.5, 0.5):
                    continue
                if k == y and box[4] <= 0.125 and box[1] == 0:
                    height = max(height, y + box[4])
                elif k + box[1] < height + 1.8:
                    if k > y:
                        low.add(p)
                    reasons.setdefault((x, k, z), "insufficient clearance")
                    return None
        return height

    def edge(a, b):
        h1, h2 = standing(a), standing(b)
        if h1 is None or h2 is None or h2 - h1 > 1.25 or h1 - h2 > 2:
            return None
        lower, higher = (a, b) if h1 < h2 else (b, a)
        delta = abs(h2 - h1)
        if delta <= 0.6:
            return ""
        x, y, z = lower
        for k in range(y + 2, math.ceil(max(h1, h2) + 1.8)):
            _, _, shape = read(x, k, z)
            if shape is None or any(
                intersects(box, 0.5, 0.5) and k + box[1] < max(h1, h2) + 1.8
                for box in shape
            ):
                low.add(lower)
                reasons[x, k, z] = "low beam over level change"
                return None
        x, y, z = higher
        block, state, _ = read(x, y - 1, z)
        if block.endswith("_stairs"):
            direction = NAMES[FACING.index((x - lower[0], z - lower[2]))]
            if (
                state.get("half", "bottom") == "bottom"
                and state.get("facing") == direction
                and delta <= 1.1
            ):
                return ""
            return "check stair facing and half"
        return "jump required" if h2 > h1 else "abrupt drop"

    capped = False

    def flood(seeds, comfortable, reverse=False):
        nonlocal capped
        seen = {p: None for p in seeds if standing(p) is not None}
        queue = deque(seen)
        while queue:
            cur = queue.popleft()
            if len(seen) >= max_nodes:
                capped = True
                break
            for dx, dz in FACING:
                for dy in (0, 1, -1, 2 if reverse else -2):
                    p = add(cur, (dx, dy, dz))
                    if p in seen:
                        continue
                    reason = edge(p, cur) if reverse else edge(cur, p)
                    if reason is None or (comfortable and reason):
                        continue
                    queue.append(p)
                    seen[p] = (cur, reason)
        return seen

    forward = flood(starts, False)
    back = flood(starts, False, True)
    smooth = flood(starts, True)
    both = forward.keys() & back.keys()
    good = []
    unverified = []
    issues = []
    routes = []
    for target in goals:
        if target not in both:
            issues.append(
                {
                    "position": target,
                    "problem": "outbound blocked"
                    if target not in forward
                    else "no return path",
                }
            )
            continue
        good.append(target)
        path = []
        p = target
        tree = smooth if target in smooth else forward
        while p is not None:
            path.append(p)
            link = tree[p]
            if not link:
                break
            if link[1]:
                issues.append({"position": p, "problem": link[1]})
            p = link[0]
        path.reverse()
        for i in range(1, len(path) - 1):
            prev, cur, nxt = map(standing, path[i - 1 : i + 2])
            if (cur - prev) * (nxt - cur) < -0.12:
                issues.append(
                    {"position": path[i], "problem": "immediate rise and drop"}
                )
        routes.append(
            {"target": target, "steps": len(path) - 1, "comfortable": target in smooth}
        )
    for p in fixtures:
        x, y, z = p
        name, _, _ = read(*p)
        approaches = [
            q for q in both if abs(q[0] - x) + abs(q[2] - z) == 1 and abs(q[1] - y) <= 1
        ]
        if not name or name in AIR or not approaches:
            issues.append(
                {
                    "position": p,
                    "problem": "missing fixture or no adjacent usable approach",
                }
            )
        if name in ("chest", "trapped_chest"):
            above, _, shape = read(x, y + 1, z)
            if above is None:
                unverified.append(p)
            elif shape and list(map(tuple, shape)) == FULL and "glass" not in above:
                issues.append({"position": p, "problem": "chest lid obstructed"})
    unreachable = [p for p in goals if p not in both]
    incomplete = (
        capped
        or bool(unverified)
        or (bool(observed_gaps) and (bool(unreachable) or not forward))
    )
    if not forward:
        issues.append(
            {"position": starts[0], "problem": "invalid start or missing survey"}
        )
    status = "unverified" if incomplete else "failed" if issues else "passed"
    return {
        "ok": status == "passed",
        "status": status,
        "reachable_count": len(forward),
        "reachable_targets": list(map(list, good)),
        "unreachable_targets": list(map(list, unreachable)),
        "low_headroom_cells": list(map(list, sorted(low)[:24])),
        "routes": routes,
        "unknown_sample": sorted(observed_gaps)[:8],
        "issues": issues[:24],
        "obstructions": [
            {"position": p, "problem": reason}
            for p, reason in list(reasons.items())[:16]
        ]
        if issues
        else [],
    }
