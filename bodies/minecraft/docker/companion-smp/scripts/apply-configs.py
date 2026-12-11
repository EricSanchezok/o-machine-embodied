#!/usr/bin/env python3
"""Idempotent first-boot plugin config tuner for O-Machine Companion SMP.

Run after the server boots once and generates each plugin's default schema.
Creates a `.omachine.bak` backup the first time a file is touched and only
applies targeted, non-destructive edits.
"""

from __future__ import annotations

import argparse
import re
import shutil
from pathlib import Path


def _backup_once(path: Path) -> None:
    backup = path.with_suffix(path.suffix + ".omachine.bak")
    if not backup.exists():
        shutil.copy2(path, backup)


def _patch_authme(plugins_dir: Path, max_reg_per_ip: int) -> str:
    cfg = plugins_dir / "AuthMe" / "config.yml"
    if not cfg.exists():
        return "AuthMe: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    pattern = re.compile(r"^(\s*maxRegPerIp:\s*)\d+(\s*)$", re.MULTILINE)
    if not pattern.search(text):
        return "AuthMe: maxRegPerIp key not found (check plugins/AuthMe/config.yml manually)"
    updated = pattern.sub(rf"\g<1>{max_reg_per_ip}\g<2>", text, count=1)
    if updated == text:
        return f"AuthMe: already maxRegPerIp={max_reg_per_ip}"
    _backup_once(cfg)
    cfg.write_text(updated, encoding="utf-8")
    return f"AuthMe: set maxRegPerIp={max_reg_per_ip}"


def _patch_bluemap(plugins_dir: Path, render_threads: int) -> str:
    cfg = plugins_dir / "BlueMap" / "core.conf"
    if not cfg.exists():
        return "BlueMap: core.conf not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = re.sub(
        r"^(\s*accept-download:\s*)false(\s*)$",
        r"\g<1>true\g<2>",
        text,
        flags=re.MULTILINE,
    )
    updated = re.sub(
        r"^(\s*render-thread-count:\s*)-?\d+(\s*)$",
        rf"\g<1>{render_threads}\g<2>",
        updated,
        flags=re.MULTILINE,
    )
    if updated == text:
        return f"BlueMap: already accept-download=true, render-thread-count={render_threads}"
    _backup_once(cfg)
    cfg.write_text(updated, encoding="utf-8")
    return f"BlueMap: enabled accept-download=true and render-thread-count={render_threads}"


def _patch_excellent_enchants(plugins_dir: Path) -> str:
    ee_dir = plugins_dir / "ExcellentEnchants"
    if not ee_dir.exists():
        return "ExcellentEnchants: directory not generated yet (skipped)"

    # ExcellentEnchants v5 stores per-enchantment files or a disabled list in config.yml.
    changed: list[str] = []
    for target in ("veinminer", "treecapitator", "tree_feller", "timber"):
        for yml in ee_dir.rglob(f"*{target}*.yml"):
            text = yml.read_text(encoding="utf-8")
            updated = re.sub(
                r"^(\s*Enabled:\s*)true(\s*)$",
                r"\g<1>false\g<2>",
                text,
                flags=re.MULTILINE | re.IGNORECASE,
            )
            if updated != text:
                _backup_once(yml)
                yml.write_text(updated, encoding="utf-8")
                changed.append(yml.name)

    cfg = ee_dir / "config.yml"
    if not changed and cfg.exists():
        text = cfg.read_text(encoding="utf-8")
        # Also support `Disabled:` list in config.yml when per-file Enabled toggle is absent.
        if "veinminer" not in text.lower() and re.search(
            r"^\s*Disabled:\s*\[\s*\]\s*$", text, re.MULTILINE
        ):
            updated = re.sub(
                r"^(\s*)Disabled:\s*\[\s*\]\s*$",
                r"\g<1>Disabled:\n\g<1>- veinminer\n\g<1>- treecapitator",
                text,
                count=1,
                flags=re.MULTILINE,
            )
            if updated != text:
                _backup_once(cfg)
                cfg.write_text(updated, encoding="utf-8")
                changed.append("config.yml (Disabled list)")

    if changed:
        return f"ExcellentEnchants: disabled duplicate enchantments in {', '.join(changed)}"
    return (
        "ExcellentEnchants: no duplicate veinminer/treecapitator toggle needed changes"
    )


def _patch_levelled_mobs(plugins_dir: Path) -> str:
    rules = plugins_dir / "LevelledMobs" / "rules.yml"
    if not rules.exists():
        return "LevelledMobs: rules.yml not generated yet (skipped)"
    text = rules.read_text(encoding="utf-8")
    marker = "omachine-protect-named-elites"
    if marker in text:
        return "LevelledMobs: custom named-elite exclusion already present"
    if not re.search(r"^custom-rules:\s*$", text, re.MULTILINE):
        return "LevelledMobs: custom-rules section not found (check rules.yml manually)"

    snippet = (
        "custom-rules:\n"
        f"  - custom-rule: '{marker}'\n"
        "    is-enabled: true\n"
        "    use-preset: allowed_to_be_levelled\n"
        "    conditions:\n"
        "      apply-above-y: -64\n"
        "      excluded-entities:\n"
        "        - CUSTOM_NAMED\n"
        "        - NAMED\n"
        "    apply-settings:\n"
        "      multipliers:\n"
        "        max-health: 0.65\n"
        "        attack-damage: 0.55\n"
    )
    updated = re.sub(
        r"^custom-rules:\s*$", snippet.rstrip("\n"), text, count=1, flags=re.MULTILINE
    )
    if updated == text:
        return "LevelledMobs: unchanged"
    _backup_once(rules)
    rules.write_text(updated, encoding="utf-8")
    return (
        "LevelledMobs: added named-elite protection and companion-friendly scaling rule"
    )


def _patch_essentials_waystones_only(plugins_dir: Path) -> str:
    cfg = plugins_dir / "Essentials" / "config.yml"
    if not cfg.exists():
        return "EssentialsX: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    if re.search(r"^\s*-\s*sethome\s*$", text, re.MULTILINE):
        return "EssentialsX: sethome/home already disabled for Waystones-first travel"
    pattern = re.compile(r"^(disabled-commands:\s*)$", re.MULTILINE)
    if not pattern.search(text):
        return "EssentialsX: disabled-commands section not found (skipped)"
    updated = pattern.sub(
        "disabled-commands:\n  - sethome\n  - home\n  - delhome",
        text,
        count=1,
    )
    _backup_once(cfg)
    cfg.write_text(updated, encoding="utf-8")
    return "EssentialsX: disabled /sethome & /home (kept /tpa, /back, /spawn for Waystones travel)"


def _patch_dh_support(plugins_dir: Path, scheduler_threads: int) -> str:
    cfg = plugins_dir / "DHSupport" / "config.yml"
    if not cfg.exists():
        return "DHSupport: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = re.sub(
        r"^#?generate_new_chunks:\s*(?:true|false)\s*$",
        "generate_new_chunks: false",
        text,
        flags=re.MULTILINE,
    )
    updated = re.sub(
        r"^scheduler_threads:\s*\d+\s*$",
        f"scheduler_threads: {scheduler_threads}",
        updated,
        flags=re.MULTILINE,
    )
    updated = re.sub(
        r"^(\s*)#?scan_to_sea_level:\s*(?:true|false)\s*$",
        r"\g<1>scan_to_sea_level: true",
        updated,
        flags=re.MULTILINE,
    )
    updated = re.sub(
        r"^#?check_for_updates:\s*(?:true|false)\s*$",
        "check_for_updates: false",
        updated,
        flags=re.MULTILINE,
    )
    updated = re.sub(
        r"(world_nether:\n(?:\s+#.*\n|\s*\n)*\s+render_distance:\s*)\d+",
        r"\g<1>96",
        updated,
    )
    if updated == text:
        return (
            "DHSupport: already tuned "
            f"(generate_new_chunks=false, scheduler_threads={scheduler_threads}, scan_to_sea_level=true, nether_rd=96)"
        )
    _backup_once(cfg)
    cfg.write_text(updated, encoding="utf-8")
    return (
        "DHSupport: set generate_new_chunks=false, "
        f"scheduler_threads={scheduler_threads}, scan_to_sea_level=true, nether_rd=96"
    )


def _patch_axgraves(plugins_dir: Path) -> str:
    cfg = plugins_dir / "AxGraves" / "config.yml"
    if not cfg.exists():
        return "AxGraves: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = re.sub(
        r"^despawn-time-seconds:\s*-?\d+\s*$",
        "despawn-time-seconds: -1",
        text,
        flags=re.MULTILINE,
    )
    if updated == text:
        return "AxGraves: already despawn-time-seconds=-1 (never despawn)"
    _backup_once(cfg)
    cfg.write_text(updated, encoding="utf-8")
    return "AxGraves: set despawn-time-seconds=-1 (gravestones persist until claimed)"


def _patch_essentials_protect(plugins_dir: Path) -> str:
    cfg = plugins_dir / "Essentials" / "config.yml"
    if not cfg.exists():
        return "EssentialsProtect: Essentials/config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = text
    for key in (
        "fire-spread",
        "lava-fire-spread",
        "lightning-fire-spread",
        "fireball-explosion",
        "fireball-fire",
        "creeper-blockdamage",
        "enderdragon-blockdamage",
        "enderman-pickup",
    ):
        updated = re.sub(
            rf"^(\s*{key}:\s*)(?:true|false)\s*$",
            r"\g<1>true",
            updated,
            flags=re.MULTILINE,
        )
    if updated == text:
        return "EssentialsProtect: anti-grief rules already active"
    _backup_once(cfg)
    cfg.write_text(updated, encoding="utf-8")
    return (
        "EssentialsProtect: disabled creeper/enderman/ghast/dragon block grief & fire spread "
        "(villagers/piglins/TNT intact)"
    )


def _patch_chunky(plugins_dir: Path) -> str:
    cfg = plugins_dir / "Chunky" / "config.yml"
    if not cfg.exists():
        return "Chunky: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = re.sub(
        r"^continue-on-restart:\s*(?:true|false)\s*$",
        "continue-on-restart: true",
        text,
        flags=re.MULTILINE,
    )
    updated = re.sub(
        r"^update-interval:\s*\d+\s*$",
        "update-interval: 15",
        updated,
        flags=re.MULTILINE,
    )
    if updated == text:
        return "Chunky: already continue-on-restart=true, update-interval=15"
    _backup_once(cfg)
    cfg.write_text(updated, encoding="utf-8")
    return "Chunky: set continue-on-restart=true and update-interval=15"


def _patch_paper_runtime(data_dir: Path) -> str:
    changes: list[str] = []
    pg = data_dir / "config" / "paper-global.yml"
    if pg.exists():
        text = pg.read_text(encoding="utf-8")
        updated = re.sub(
            r"^(\s*worker-threads:\s*)-?\d+\s*$",
            r"\g<1>2",
            text,
            flags=re.MULTILINE,
        )
        updated = re.sub(
            r"^(\s*io-threads:\s*)-?\d+\s*$",
            r"\g<1>2",
            updated,
            flags=re.MULTILINE,
        )
        if updated != text:
            _backup_once(pg)
            pg.write_text(updated, encoding="utf-8")
            changes.append("paper-global.yml (worker=2, io=2)")

    pw = data_dir / "config" / "paper-world-defaults.yml"
    if pw.exists():
        text = pw.read_text(encoding="utf-8")
        updated = re.sub(
            r"^(\s*max-auto-save-chunks-per-tick:\s*)\d+\s*$",
            r"\g<1>8",
            text,
            flags=re.MULTILINE,
        )
        updated = re.sub(
            r"^(\s*prevent-moving-into-unloaded-chunks:\s*)(?:true|false)\s*$",
            r"\g<1>true",
            updated,
            flags=re.MULTILINE,
        )
        updated = re.sub(
            r"^(\s*optimize-explosions:\s*)(?:true|false)\s*$",
            r"\g<1>true",
            updated,
            flags=re.MULTILINE,
        )
        updated = re.sub(
            r"^(\s*redstone-implementation:\s*)\S+\s*$",
            r"\g<1>ALTERNATE_CURRENT",
            updated,
            flags=re.MULTILINE,
        )
        if updated != text:
            _backup_once(pw)
            pw.write_text(updated, encoding="utf-8")
            changes.append("paper-world-defaults.yml (smooth autosave/elytra/redstone)")

    if changes:
        return f"Paper: tuned {', '.join(changes)}"
    return "Paper: runtime smoothness tuning already applied"


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Apply safe, idempotent plugin configuration overrides after first boot."
    )
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=Path("data"),
        help="Path to the mounted Minecraft /data directory",
    )
    parser.add_argument("--authme-max-reg-per-ip", type=int, default=10)
    parser.add_argument("--bluemap-threads", type=int, default=2)
    parser.add_argument("--dhs-threads", type=int, default=2)
    parser.add_argument(
        "--waystones-only",
        action="store_true",
        help="Disable EssentialsX /sethome & /home so teleportation uses physical TeaWaystones",
    )
    args = parser.parse_args()

    plugins_dir = args.data_dir / "plugins"
    if not plugins_dir.exists():
        print(
            f"[apply-configs] {plugins_dir} does not exist yet; boot the server once first."
        )
        return 1

    results = [
        _patch_authme(plugins_dir, args.authme_max_reg_per_ip),
        _patch_axgraves(plugins_dir),
        _patch_bluemap(plugins_dir, args.bluemap_threads),
        _patch_chunky(plugins_dir),
        _patch_dh_support(plugins_dir, args.dhs_threads),
        _patch_essentials_protect(plugins_dir),
        _patch_excellent_enchants(plugins_dir),
        _patch_levelled_mobs(plugins_dir),
        _patch_paper_runtime(args.data_dir),
    ]
    if args.waystones_only:
        results.append(_patch_essentials_waystones_only(plugins_dir))

    print("[apply-configs] summary:")
    for line in results:
        print(f"  - {line}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
