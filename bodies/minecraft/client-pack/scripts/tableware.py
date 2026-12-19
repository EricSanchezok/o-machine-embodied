"""Generate the culinary resource pack from the configured model keys and original cuboids."""

import io
import json
import re
import zipfile
from pathlib import Path

PACK = Path(__file__).resolve().parents[1]
CONFIG = PACK.parent / "docker/companion-smp/config"
NAME = "om-tableware.zip"

# Asset palette. Keys belong to recipe results and can be reused across menus.
FOODS = {
    48101: ("plate", "red_concrete", "lime_terracotta"),
    48102: ("bowl", "birch_planks", "orange_terracotta"),
    48103: ("pie", "orange_concrete", "sandstone_top"),
    48104: ("pie", "oak_planks", "brown_terracotta"),
    48105: ("bowl", "orange_concrete", "gold_block"),
    48106: ("bowl", "snow", "quartz_block_top"),
    48107: ("pie", "hay_block_top", "spruce_planks"),
    48108: ("basket", "sandstone_top", "yellow_terracotta"),
    48109: ("plate", "pink_terracotta", "green_wool"),
    48110: ("pot", "brown_terracotta", "yellow_terracotta"),
    48111: ("pot", "sandstone_top", "pink_concrete"),
}
DRINKS = {
    48201: "cup",
    48202: "tall",
    48203: "cup",
    48204: "cup",
    48205: "stem",
    48206: "tall",
    48207: "cup",
    48208: "cup",
    48209: "jar",
    48210: "jar",
    48211: "jar",
    48212: "jar",
    48213: "stem",
    48214: "tall",
    48215: "cup",
    48216: "tall",
    48217: "cup",
    48218: "stem",
    48219: "stem",
    48220: "tall",
    48221: "jar",
    48222: "stem",
    48223: "stem",
    48224: "tall",
}


def geometry(shape, filling, garnish):
    elements = []
    textures = {}

    def box(texture, x, y, z, width, height, depth):
        textures[texture] = "minecraft:block/" + texture
        face = {"texture": "#" + texture, "uv": [2, 2, 14, 14]}
        if texture == "white_concrete":
            face["tintindex"] = 0
        elements.append(
            {
                "from": [x, y, z],
                "to": [x + width, y + height, z + depth],
                "faces": {
                    side: face
                    for side in ("up", "down", "east", "west", "south", "north")
                },
            }
        )

    def disc(texture, y, radius, height=1):
        box(texture, 8 - radius, y, 9 - radius, radius * 2, height, radius * 2 - 2)
        for z in (8 - radius, 7 + radius):
            box(texture, 9 - radius, y, z, radius * 2 - 2, height, 1)

    if shape in ("plate", "basket", "pie", "bowl", "pot"):
        base = {
            "basket": "bamboo_planks",
            "pot": "cauldron_side",
            "bowl": "spruce_planks",
        }.get(shape, "quartz_block_top")
        height = 4 if shape in ("bowl", "pot", "basket") else 2
        disc(base, 4, 5)
        disc(base, 5, 6, height)
        disc(filling, 5 + height, 5)
        if shape == "pot":
            for x in (0, 14):
                box(base, x, 7, 6, 2, 1, 4)
        if shape == "basket":
            disc("oak_planks", 7, 6)
        for x, z in ((5, 6), (9, 8), (6, 10)):
            box(garnish, x, 6 + height, z, 2, 1 if shape != "basket" else 2, 2)
    else:
        rim = "birch_planks" if shape == "cup" else "quartz_block_top"
        bottom = {"cup": 4, "jar": 2, "stem": 7, "tall": 2}[shape]
        h = {"cup": 6, "jar": 8, "stem": 5, "tall": 10}[shape]
        if shape == "stem":
            disc(rim, 1, 3)
            box(rim, 7, 2, 7, 2, 5, 2)
        disc(rim, bottom, 4)
        disc("white_concrete", bottom + 1, 4, h)
        disc(rim, bottom + h + 1, 4)
        disc("white_concrete", bottom + h + 2, 3)
        if shape == "cup":
            for y in (5, 9):
                box(rim, 12, y, 7, 3, 1, 2)
            box(rim, 14, 6, 7, 1, 3, 2)
        if shape == "jar":
            disc("spruce_planks", 12, 3, 2)
            disc("gold_block", 6, 4)
        if shape == "tall":
            box("bamboo_planks", 9, 14, 8, 1, 2, 1)
        if shape == "stem":
            box("lime_wool", 5, 13, 6, 2, 2, 2)
    textures["particle"] = next(iter(textures.values()))
    return {
        "parent": "minecraft:block/block",
        "textures": textures,
        "elements": elements,
    }


def assets():
    yield (
        "pack.mcmeta",
        {
            "pack": {
                "pack_format": 46,
                "description": "Companion SMP · Kitchen & tavern",
            }
        },
    )
    bindings = {}
    for path in (CONFIG / "emakicooking-expansion").rglob("*.yml"):
        text = path.read_text(encoding="utf8").split("result:", 1)[1]
        for source, code in re.findall(
            r'source: "minecraft-(\w+)"\s+amount: \d+\s+om_model: (\d+)', text
        ):
            bindings.setdefault(source, {})[int(code)] = FOODS[int(code)]
    drinks = (CONFIG / "breweryx-expansion-recipes.yml").read_text(encoding="utf8")
    for code in re.findall(r"customModelData: (\d+)", drinks):
        bindings.setdefault("potion", {})[int(code)] = (DRINKS[int(code)], None, None)
    seen = set()
    for source, models in sorted(bindings.items()):

        def model(ref, drink=source == "potion"):
            result = {"type": "minecraft:model", "model": ref}
            if drink:
                result["tints"] = [{"type": "minecraft:potion", "default": -13083194}]
            return result

        fallback = model("minecraft:item/" + source)
        entries = {}
        for code, style in sorted(models.items()):
            if code not in seen:
                yield f"assets/omtable/models/item/{code}.json", geometry(*style)
                seen.add(code)
            entries[code] = model(f"omtable:item/{code}")
            entries[code + 1] = fallback
        yield (
            f"assets/minecraft/items/{source}.json",
            {
                "model": {
                    "type": "minecraft:range_dispatch",
                    "property": "minecraft:custom_model_data",
                    "fallback": fallback,
                    "entries": [
                        {"threshold": k, "model": v} for k, v in sorted(entries.items())
                    ],
                }
            },
        )
    if seen != FOODS.keys() | DRINKS.keys():
        raise ValueError("Recipe keys and tableware assets disagree")


def build():
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        for name, obj in assets():
            info = zipfile.ZipInfo(name)
            info.create_system = 3
            archive.writestr(
                info,
                json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode(),
                compress_type=zipfile.ZIP_STORED,
            )
    return out.getvalue()
