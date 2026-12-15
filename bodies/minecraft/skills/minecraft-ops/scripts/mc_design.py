"""Small geometry and survey operations. All boxes are half-open, coordinates are X,Y,Z."""

from __future__ import annotations

import json
from itertools import product
from math import dist, prod
from pathlib import Path

FACING = [(0, -1), (1, 0), (0, 1), (-1, 0)]
NAMES = ("north", "east", "south", "west")


def frame(point, *, origin=(0, 0, 0), turns=0, mirror=False, facing=None):
    """Rotate clockwise around Y after an optional local X reflection."""
    x, y, z = point
    if mirror:
        x = -x
    for _ in range(turns % 4):
        x, z = -z, x
    pos = (origin[0] + x, origin[1] + y, origin[2] + z)
    if facing is None:
        return pos
    i = NAMES.index(facing)
    return pos, NAMES[((-i if mirror else i) + turns) % 4]


def repeat(points, count, step):
    """Translate any local point set, keeping its order."""
    base = list(points)
    return [
        tuple(c + i * d for c, d in zip(p, step)) for i in range(count) for p in base
    ]


def curve(a, control, b):
    """Rasterize a quadratic path. Fill diagonal gaps with face-connected steps."""
    steps = max(1, int(3 * (dist(a, control) + dist(control, b))))
    current = list(a)
    path = [tuple(a)]
    for n in range(1, steps + 1):
        t = n / steps
        for i in range(len(current)):
            dest = round(
                (1 - t) ** 2 * a[i] + 2 * (1 - t) * t * control[i] + t * t * b[i]
            )
            while current[i] != dest:
                current[i] += 1 if current[i] < dest else -1
                path.append(tuple(current))
    return path


def footprint(outline):
    """Fill an X,Z polygon by the even-odd rule at cell centres."""
    xs, zs = zip(*outline)
    if len(outline) < 3:
        raise ValueError("Supply three or more boundary points")
    for z in range(min(zs), max(zs)):
        row = z + 0.5
        cuts = sorted(
            x + (row - v) * (u - x) / (w - v)
            for (x, v), (u, w) in zip(outline, outline[1:] + outline[:1])
            if (v > row) != (w > row)
        )
        for x in range(min(xs), max(xs)):
            if sum(c > x + 0.5 for c in cuts) % 2:
                yield x, z


def surface(grid, columns, bottom, top):
    """Highest supporting Y in [bottom,top), keeping unknown columns separate."""
    result = {}
    for x, z in columns:
        result[x, z] = None
        for y in range(top - 1, bottom - 1, -1):
            name = grid.block(x, y, z)
            if name is None:
                break
            if grid.collision(x, y, z):
                result[x, z] = y
                break
    return result


def tiles(start, end, limit=65536):
    """Split the longest axis first. Include one shared seam for checking old data."""
    dims = [b - a for a, b in zip(start, end)]
    if len(dims) != 3 or min(dims) < 1 or limit < 8:
        raise ValueError("Use a nonempty half-open box and a limit >= 8")
    if prod(dims) <= limit:
        yield tuple(start), tuple(end)
        return
    i = dims.index(max(dims))
    left = list(end)
    left[i] = start[i] + (dims[i] + 1) // 2
    right = list(start)
    right[i] = left[i] - 1
    yield from tiles(start, left, limit)
    yield from tiles(right, end, limit)


def cells(plan):
    """Accept explicit cells or a full compiled attachment. Partial summaries cannot pass."""
    if isinstance(plan, dict):
        if any(key in plan for key in ("shapes", "layers", "cells")):
            raise ValueError(
                "Use the compiled JSON from design_blueprint(export_compiled=true)"
            )
        items = plan.get("voxels")
        if not items or len(items) != plan.get("total", len(items)):
            raise ValueError(
                "No complete cell set. Export the compiled plan and check its total."
            )
    else:
        items = plan
    if not items:
        raise ValueError("Cannot verify an empty plan")
    indexed = {(int(v["dx"]), int(v["dy"]), int(v["dz"])): v for v in items}
    if isinstance(plan, dict) and "total" in plan and len(indexed) != plan["total"]:
        raise ValueError("Corrupt plan: duplicate coordinates")
    return indexed


def section(plan, axis, level, *, bounds=None):
    """Fixed-frame section. X/Z faces show height upwards. Y slices face north."""
    i = "xyz".index(axis)
    a, b = [(2, 1), (0, 2), (0, 1)][i]
    blocks = cells(plan)
    if bounds is None:
        bounds = (
            min(p[a] for p in blocks),
            min(p[b] for p in blocks),
            max(p[a] for p in blocks) + 1,
            max(p[b] for p in blocks) + 1,
        )
    x, y, u, v = bounds
    if (u - x) * (v - y) > 8192:
        raise ValueError("Choose a closer section with bounds=(left,bottom,right,top)")
    glyphs = {"air": "·", "cave_air": "·", "void_air": "·"}
    keys = iter("123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz")
    grid = {}
    for p, item in blocks.items():
        if p[i] == level:
            name = item["block"]
            if name not in glyphs:
                glyphs[name] = next(keys, "?")
            grid[p[a], p[b]] = glyphs[name]
    rows = range(y, v) if i == 1 else reversed(range(y, v))
    return {
        "axis": axis,
        "level": level,
        "bounds": bounds,
        "legend": glyphs,
        "view": "\n".join(
            "".join(grid.get((col, row), " ") for col in range(x, u)) for row in rows
        ),
    }


def checkpoint(folder, stage, **evidence):
    """Keep review inputs, outcomes and changes outside model context."""
    root = Path(folder)
    root.mkdir(parents=True, exist_ok=True)
    with (root / "progress.jsonl").open("a", encoding="utf8") as f:
        f.write(json.dumps({"stage": stage, **evidence}, ensure_ascii=False) + "\n")


def positions(start, end):
    return product(*(range(a, b) for a, b in zip(start, end)))
