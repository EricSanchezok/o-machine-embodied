#!/usr/bin/env python3
"""Idempotent first-boot plugin config tuner for O-Machine Companion SMP.

Run after the server boots once and generates each plugin's default schema.
Creates a `.omachine.bak` backup the first time a file is touched and only
applies targeted, non-destructive edits.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
from pathlib import Path

_CHANGED_COUNT = 0


def _write_changed(path: Path, content: str, *, backup: bool = True) -> None:
    global _CHANGED_COUNT
    if backup and path.exists():
        _backup_once(path)
    path.write_text(content, encoding="utf-8")
    _CHANGED_COUNT += 1


def _backup_once(path: Path) -> None:
    backup = path.with_suffix(path.suffix + ".omachine.bak")
    if not backup.exists():
        shutil.copy2(path, backup)


def _patch_yaml_key_values(
    text: str,
    root_kv: dict[str, str],
    section_kv: dict[str, dict[str, str]],
) -> str:
    """Linear O(n) YAML key updater for top-level and immediate child keys."""
    lines = text.splitlines(keepends=True)
    current_section: str | None = None
    section_indent = 0
    out: list[str] = []
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            out.append(line)
            continue
        indent = len(line) - len(line.lstrip(" "))
        newline = "\n" if line.endswith("\n") else ""
        if indent == 0:
            current_section = None
            m = re.match(r"^([A-Za-z0-9_.-]+):(?:\s*(.*))?$", stripped)
            if m:
                key, rest = m.group(1), (m.group(2) or "").strip()
                if key in root_kv:
                    out.append(f"{key}: {root_kv[key]}{newline}")
                    continue
                if key in section_kv and (not rest or rest.startswith("#")):
                    current_section = key
                    section_indent = indent
            out.append(line)
            continue

        if current_section is not None:
            if indent <= section_indent:
                current_section = None
            else:
                m = re.match(r"^([A-Za-z0-9_.-]+):\s*.*$", stripped)
                if m and m.group(1) in section_kv[current_section]:
                    key = m.group(1)
                    val = section_kv[current_section][key]
                    # Only rewrite direct child keys (first indent level inside section).
                    if indent <= section_indent + 4:
                        out.append(f"{' ' * indent}{key}: {val}{newline}")
                        continue
        out.append(line)
    return "".join(out)


def _patch_authme(
    plugins_dir: Path,
    max_reg_per_ip: int,
    max_login_per_ip: int,
    private_server: bool,
) -> str:
    cfg = plugins_dir / "AuthMe" / "config.yml"
    if not cfg.exists():
        return "AuthMe: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = text
    updated = re.sub(
        r"^(\s*maxRegPerIp:\s*)\d+(\s*)$",
        rf"\g<1>{max_reg_per_ip}\g<2>",
        updated,
        count=1,
        flags=re.MULTILINE,
    )
    updated = re.sub(
        r"^(\s*maxLoginPerIp:\s*)\d+(\s*)$",
        rf"\g<1>{max_login_per_ip}\g<2>",
        updated,
        count=1,
        flags=re.MULTILINE,
    )
    updated = re.sub(
        r"^(\s*maxJoinPerIp:\s*)\d+(\s*)$",
        rf"\g<1>{max_login_per_ip}\g<2>",
        updated,
        count=1,
        flags=re.MULTILINE,
    )
    updated = re.sub(
        r"^(\s*minPasswordLength:\s*)\d+(\s*)$",
        r"\g<1>8\g<2>",
        updated,
        count=1,
        flags=re.MULTILINE,
    )
    # Allow Floodgate's single leading '.' prefix (e.g. `.Cool_Gamer`) while keeping strict charset.
    updated = re.sub(
        r"^(\s*allowedNicknameCharacters:\s*).*$",
        r"\g<1>'\\.?[a-zA-Z0-9_]*'",
        updated,
        count=1,
        flags=re.MULTILINE,
    )
    # Keep bedrockAutoLogin strictly false so offline/private AuthMe gating is never bypassed.
    updated = re.sub(
        r"^(\s*bedrockAutoLogin:\s*)(?:true|false)(\s*)$",
        r"\g<1>false\g<2>",
        updated,
        count=1,
        flags=re.MULTILINE,
    )
    updated = _patch_yaml_key_values(
        updated,
        root_kv={},
        section_kv={
            "Hooks": {
                "floodgate": "true",
                "ignoreBedrockNameCheck": "true",
            }
        },
    )
    updated = re.sub(
        r"(^    sessions:\n(?:        #.*\n)*        enabled:\s*)(?:true|false)(\s*$)",
        r"\g<1>true\g<2>",
        updated,
        count=1,
        flags=re.MULTILINE,
    )

    msg_changed = False
    if private_server:
        updated = re.sub(
            r"^(\s*kickNonRegistered:\s*)(?:true|false)(\s*)$",
            r"\g<1>true\g<2>",
            updated,
            count=1,
            flags=re.MULTILINE,
        )
        updated = re.sub(
            r"(^    registration:\n(?:        #.*\n)*        enabled:\s*)(?:true|false)(\s*$)",
            r"\g<1>false\g<2>",
            updated,
            count=1,
            flags=re.MULTILINE,
        )
        msg_file = plugins_dir / "AuthMe" / "messages" / "messages_en.yml"
        if msg_file.exists():
            mtext = msg_file.read_text(encoding="utf-8")
            mupdated = re.sub(
                r"^(\s*reg_only:\s*).*$",
                r"\g<1>'&cThis is a private server.'",
                mtext,
                count=1,
                flags=re.MULTILINE,
            )
            if mupdated != mtext:
                _write_changed(msg_file, mupdated)
                msg_changed = True

    mode_note = (
        ", private_server=true (kickNonRegistered+no-self-reg)"
        if private_server
        else ""
    )
    if updated == text and not msg_changed:
        return (
            f"AuthMe: already tuned (maxRegPerIp={max_reg_per_ip}, "
            f"maxLoginPerIp/maxJoinPerIp={max_login_per_ip}, sessions=true, "
            f"floodgate=true, bedrockAutoLogin=false{mode_note})"
        )
    if updated != text:
        _write_changed(cfg, updated)
    return (
        f"AuthMe: tuned maxRegPerIp={max_reg_per_ip}, "
        f"maxLoginPerIp/maxJoinPerIp={max_login_per_ip}, minPasswordLength=8, "
        f"sessions=true, floodgate=true, bedrockAutoLogin=false{mode_note}"
    )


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
    _write_changed(cfg, updated)
    return f"BlueMap: enabled accept-download=true and render-thread-count={render_threads}"


def _patch_excellent_enchants(plugins_dir: Path) -> str:
    ee_dir = plugins_dir / "ExcellentEnchants"
    if not ee_dir.exists():
        return "ExcellentEnchants: directory not generated yet (skipped)"

    changed: list[str] = []
    cfg = ee_dir / "config.yml"
    if cfg.exists():
        text = cfg.read_text(encoding="utf-8")
        # ExcellentEnchants 4.3.3 removes disabled enchants from loot/villagers via Disabled.List.
        if not re.search(r"^\s*-\s*veinminer\s*$", text, re.MULTILINE):
            updated = re.sub(
                r"^(\s*List:\s*\n)",
                r"\g<1>    - veinminer\n",
                text,
                count=1,
                flags=re.MULTILINE,
            )
            if updated != text:
                _write_changed(cfg, updated)
                changed.append("config.yml (Disabled.List += veinminer)")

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
                # Avoid leaving .omachine.bak inside enchants/ where plugin scanners may inspect it.
                _write_changed(yml, updated, backup=False)
                changed.append(yml.name)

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
    updated = re.sub(
        r"  - custom-rule: 'omachine-protect-named-elites'\n(?:    .*\n)*?(?=  - custom-rule:|\Z)",
        "",
        text,
    )
    # LevelledMobs v4 native default-rule: balanced bronze scaling + exclude named/tamed mobs.
    updated = re.sub(
        r"^(\s*)#- challenge-bronze\n(\s*)- challenge-silver\s*$",
        r"\g<1>- challenge-bronze\n\g<2>#- challenge-silver",
        updated,
        count=1,
        flags=re.MULTILINE,
    )
    updated = re.sub(
        r"^(\s*mob-customname-status:\s*)\S+\s*$",
        r"\g<1>NOT_NAMETAGGED",
        updated,
        count=1,
        flags=re.MULTILINE,
    )
    updated = re.sub(
        r"^(\s*mob-tamed-status:\s*)\S+\s*$",
        r"\g<1>NOT_TAMED",
        updated,
        count=1,
        flags=re.MULTILINE,
    )
    if updated == text:
        return "LevelledMobs: v4 rules already tuned (challenge-bronze, NOT_NAMETAGGED, NOT_TAMED)"
    _write_changed(rules, updated)
    return "LevelledMobs: set v4 default-rule challenge-bronze + NOT_NAMETAGGED + NOT_TAMED"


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
    _write_changed(cfg, updated)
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
    _write_changed(cfg, updated)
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
    _write_changed(cfg, updated)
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
    _write_changed(cfg, updated)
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
    _write_changed(cfg, updated)
    return "Chunky: set continue-on-restart=true and update-interval=15"


def _patch_yaml_paths(
    text: str,
    path_values: dict[str, str],
    *,
    replace_block_list_paths: set[str] | None = None,
) -> str:
    """Linear O(n) nested YAML scalar/inline-list updater preserving comments and order."""
    list_paths = replace_block_list_paths or set()
    lines = text.splitlines(keepends=True)
    stack: list[tuple[int, str]] = []
    out: list[str] = []
    skip_list_indent: int | None = None

    for line in lines:
        stripped = line.strip()
        indent = len(line) - len(line.lstrip(" "))

        if skip_list_indent is not None:
            if not stripped or stripped.startswith("#"):
                out.append(line)
                continue
            if indent > skip_list_indent and stripped.startswith("-"):
                continue
            skip_list_indent = None

        if not stripped or stripped.startswith(("#", "-")):
            out.append(line)
            continue

        m = re.match(r"^([A-Za-z0-9_.-]+):(?:\s*(.*))?$", stripped)
        if not m:
            out.append(line)
            continue

        key, rest = m.group(1), (m.group(2) or "").strip()
        while stack and stack[-1][0] >= indent:
            stack.pop()
        dotted = ".".join([k for _, k in stack] + [key])
        newline = "\n" if line.endswith("\n") else ""

        if dotted in path_values:
            out.append(f"{' ' * indent}{key}: {path_values[dotted]}{newline}")
            if dotted in list_paths and (not rest or rest.startswith("#")):
                skip_list_indent = indent
            continue

        if not rest or rest.startswith("#"):
            stack.append((indent, key))
        out.append(line)

    return "".join(out)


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
            _write_changed(pg, updated)
            changes.append("paper-global.yml (worker=2, io=2)")

    pw = data_dir / "config" / "paper-world-defaults.yml"
    if pw.exists():
        text = pw.read_text(encoding="utf-8")
        updated = _patch_yaml_paths(
            text,
            {
                "chunks.max-auto-save-chunks-per-tick": "8",
                "chunks.prevent-moving-into-unloaded-chunks": "true",
                "chunks.entity-per-chunk-save-limit.arrow": "16",
                "chunks.entity-per-chunk-save-limit.ender_pearl": "16",
                "chunks.entity-per-chunk-save-limit.experience_orb": "32",
                "chunks.entity-per-chunk-save-limit.fireball": "8",
                "chunks.entity-per-chunk-save-limit.small_fireball": "8",
                "chunks.entity-per-chunk-save-limit.snowball": "16",
                "collisions.max-entity-collisions": "2",
                "entities.armor-stands.do-collision-entity-lookups": "false",
                "environment.optimize-explosions": "true",
                "hopper.ignore-occluding-blocks": "true",
                "misc.redstone-implementation": "ALTERNATE_CURRENT",
                "misc.update-pathfinding-on-block-update": "false",
            },
        )
        if updated != text:
            _write_changed(pw, updated)
            changes.append(
                "paper-world-defaults.yml (autosave/collisions/hopper/pathfinding/save-limits)"
            )

    if changes:
        return f"Paper: tuned {', '.join(changes)}"
    return "Paper: runtime smoothness & entity tuning already applied"


def _patch_spigot_runtime(data_dir: Path) -> str:
    """Tune Spigot entity merge radii, activation/tracking ranges, and idle hopper scan cadence."""
    cfg = data_dir / "spigot.yml"
    if not cfg.exists():
        return "Spigot: spigot.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = _patch_yaml_paths(
        text,
        {
            "world-settings.default.merge-radius.item": "3.5",
            "world-settings.default.merge-radius.exp": "4.0",
            "world-settings.default.entity-activation-range.animals": "18",
            "world-settings.default.entity-activation-range.misc": "12",
            "world-settings.default.entity-activation-range.water": "12",
            "world-settings.default.entity-tracking-range.animals": "48",
            "world-settings.default.entity-tracking-range.monsters": "64",
            "world-settings.default.entity-tracking-range.misc": "48",
            "world-settings.default.ticks-per.hopper-check": "3",
        },
    )
    if updated == text:
        return (
            "Spigot: already tuned "
            "(merge item=3.5/exp=4.0, activation animals=18, tracking animals=48, hopper-check=3)"
        )
    _write_changed(cfg, updated)
    return (
        "Spigot: tuned merge-radius (item=3.5, exp=4.0), entity-activation-range "
        "(animals=18, misc/water=12), entity-tracking-range (animals/misc=48, monsters=64), hopper-check=3"
    )


def _patch_stackmob(plugins_dir: Path) -> str:
    """Tune StackMob 5.10.4 for farm-livestock-only stacking with vanilla pen aesthetics & companion parity.

    Key safety guarantees verified against StackMob 5.10.4 bytecode:
    - Whitelist strictly `[CHICKEN, SHEEP, COW, PIG]` via `types-blacklist-invert: true`.
    - `stack.threshold.amount: 8` preserves casual wild/yard animals completely unstacked.
    - `stack.line-of-sight: true` isolates separate pens AND avoids 5.10.4's `line-of-sight: false` bug.
    - `display-name.visibility: NEARBY` + `armorstand.enabled: true` uses native 1.21.4 TextDisplay,
      leaving `entity.customName` null so companion pet-protection & LevelledMobs stay unaffected.
    - `death.SINGLE.priority: 1` ensures exactly 1 animal dies per kill; nametag/breed/dye slice cleanly.
    """
    cfg = plugins_dir / "StackMob" / "config.yml"
    if not cfg.exists():
        return "StackMob: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = _patch_yaml_paths(
        text,
        {
            "stack.max-size": "24",
            "stack.interval": "100",
            "stack.merge-range": "[7, 4, 7]",
            "stack.threshold.enabled": "true",
            "stack.threshold.amount": "8",
            "stack.on-spawn": "false",
            "stack.line-of-sight": "true",
            "types-blacklist": "[CHICKEN, SHEEP, COW, PIG]",
            "types-blacklist-invert": "true",
            "reason-blacklist": "[SHOULDER_ENTITY]",
            "reason-blacklist-invert": "false",
            "display-name.format": "'&#F5D76E%type% &7×%size%'",
            "display-name.visibility": "NEARBY",
            "display-name.nearby.radius": "20",
            "display-name.nearby.armorstand.enabled": "true",
            "display-name.threshold": "1",
            "events.nametag.mode": "SLICE",
            "events.breed.mode": "SPLIT",
            "events.dye.mode": "SPLIT",
            "events.shear.mode": "MULTIPLY",
            "events.multiply.drops": "true",
            "death.skip-animation": "false",
            "death.SINGLE.priority": "1",
            "death.STEP.priority": "2",
            "death.ALL.priority": "3",
            "death.STEP_DAMAGE.priority": "4",
        },
        replace_block_list_paths={"types-blacklist", "reason-blacklist"},
    )
    if updated == text:
        return (
            "StackMob: already tuned "
            "(livestock-only threshold=8 max=24, TextDisplay NEARBY, death=SINGLE, nametag/breed/dye=SPLIT)"
        )
    _write_changed(cfg, updated)
    return (
        "StackMob: tuned livestock-only [CHICKEN, SHEEP, COW, PIG] "
        "(threshold=8, max-size=24, merge-range=[7,4,7], line-of-sight=true, death=SINGLE, nametag/breed/dye=SPLIT)"
    )


def _patch_voicechat(plugins_dir: Path) -> str:
    cfg = plugins_dir / "voicechat" / "voicechat-server.properties"
    if not cfg.exists():
        return (
            "SimpleVoiceChat: voicechat-server.properties not generated yet (skipped)"
        )
    text = cfg.read_text(encoding="utf-8")
    updated = text
    replacements = [
        (r"^(\s*port\s*=\s*)\d+(\s*)$", r"\g<1>24454\g<2>"),
        (r"^(\s*max_voice_distance\s*=\s*)[0-9.]+(\s*)$", r"\g<1>72.0\g<2>"),
        (r"^(\s*codec\s*=\s*)\S+(\s*)$", r"\g<1>VOIP\g<2>"),
        (r"^(\s*allow_recording\s*=\s*)(?:true|false)(\s*)$", r"\g<1>true\g<2>"),
    ]
    for pattern, repl in replacements:
        updated = re.sub(pattern, repl, updated, count=1, flags=re.MULTILINE)
    if updated == text:
        return "SimpleVoiceChat: already tuned (port=24454, max_voice_distance=72.0, codec=VOIP)"
    _write_changed(cfg, updated)
    return "SimpleVoiceChat: tuned port=24454, max_voice_distance=72.0, codec=VOIP, allow_recording=true"


def _patch_om_voice_bridge(plugins_dir: Path) -> str:
    cfg = plugins_dir / "om-voice-bridge" / "config.yml"
    if not cfg.exists():
        return "OMVoiceBridge: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    lines = text.splitlines(keepends=True)

    # Detect whether audio.entity_attenuation_distance is already configured so
    # explicit admin overrides are preserved intact.
    in_audio = False
    has_atten_key = False
    for line in lines:
        stripped = line.strip()
        if line and not line[0].isspace() and not stripped.startswith("#"):
            in_audio = stripped.rstrip(":") == "audio"
        elif in_audio and re.match(r"^[ \t]+entity_attenuation_distance:\s*", line):
            has_atten_key = True
            break

    in_audio = False
    out: list[str] = []
    for line in lines:
        stripped = line.strip()
        if line and not line[0].isspace() and not stripped.startswith("#"):
            in_audio = stripped.rstrip(":") == "audio"
        elif in_audio:
            # Migrate the legacy 0.8 / 0.80 default to 0.72 so 3D attenuation (75m)
            # meets 2D walkie-talkie gain cleanly at 48m without clobbering custom values.
            m_gain = re.match(r"^([ \t]+radio_gain:\s*)0\.80?(\s*)$", line)
            if m_gain:
                line = f"{m_gain.group(1)}0.72{m_gain.group(2)}"
                if not line.endswith("\n"):
                    line += "\n"
            out.append(line)
            if not has_atten_key and re.match(r"^[ \t]+entity_distance:\s*", line):
                indent = line[: len(line) - len(line.lstrip())]
                out.append(f"{indent}entity_attenuation_distance: 0.0\n")
                has_atten_key = True
            continue
        out.append(line)

    updated = "".join(out)
    if updated == text:
        return "OMVoiceBridge: already tuned (C0 3D/2D continuity enabled)"
    _write_changed(cfg, updated)
    return "OMVoiceBridge: enabled C0 3D/2D continuity (entity_attenuation_distance=0.0, radio_gain=0.72)"


def _patch_carryonpaper(plugins_dir: Path) -> str:
    cfg = plugins_dir / "CarryOnPaper" / "config.yml"
    if not cfg.exists():
        return "CarryOnPaper: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    lines = text.splitlines(keepends=True)
    out: list[str] = []
    section = ""
    in_blocks_whitelist = False
    in_entities_blacklist = False
    seen_entities_bl: set[str] = set()
    required_entity_bl = ("VILLAGER", "WANDERING_TRADER", "ARMOR_STAND")

    def flush_entity_blacklist() -> None:
        for mob in required_entity_bl:
            if mob not in seen_entities_bl:
                out.append(f"    - {mob}\n")
                seen_entities_bl.add(mob)

    for line in lines:
        stripped = line.strip()
        is_top_level = (
            bool(line) and not line[0].isspace() and not stripped.startswith("#")
        )

        if in_blocks_whitelist:
            if re.match(r"^[ \t]+-\s+\S+", line):
                continue
            in_blocks_whitelist = False

        if in_entities_blacklist:
            m_item = re.match(r"^[ \t]+-\s+(\S+)\s*$", line)
            if m_item:
                seen_entities_bl.add(m_item.group(1))
                out.append(line)
                continue
            flush_entity_blacklist()
            in_entities_blacklist = False

        if is_top_level:
            section = stripped.rstrip(":")

        if re.match(r"^carry-speed-modifier:\s*", line):
            out.append("carry-speed-modifier: 0.0\n")
            continue
        if re.match(r"^block-actions-while-carrying:\s*", line):
            out.append("block-actions-while-carrying: false\n")
            continue

        if section == "blocks":
            if re.match(r"^[ \t]+allow-all:\s*", line):
                out.append("  allow-all: false\n")
                continue
            if re.match(r"^[ \t]+whitelist:\s*(?:\[\])?\s*$", line):
                out.append("  whitelist: []\n")
                in_blocks_whitelist = True
                continue
        elif section == "entities":
            if re.match(r"^[ \t]+blacklist:\s*$", line):
                out.append(line)
                in_entities_blacklist = True
                seen_entities_bl = set()
                continue
        elif section == "update-checker" and re.match(r"^[ \t]+enabled:\s*", line):
            out.append("  enabled: false\n")
            continue

        out.append(line)

    if in_entities_blacklist:
        flush_entity_blacklist()

    updated = "".join(out)
    if updated == text:
        return "CarryOnPaper: already tuned (animals-only, zero slowness, villagers/armor_stands excluded)"
    _write_changed(cfg, updated)
    return "CarryOnPaper: tuned animals-only (blocks.whitelist=[]), zero slowness, excluded VILLAGER/WANDERING_TRADER/ARMOR_STAND"


def _patch_cdisc(plugins_dir: Path) -> str:
    cdisc_dir = plugins_dir / "CDisc"
    cfg = cdisc_dir / "config.yml"
    sources = cdisc_dir / "sources.yml"
    if not cfg.exists():
        return "CDisc: config.yml not generated yet (skipped)"
    changes: list[str] = []
    text = cfg.read_text(encoding="utf-8")
    updated = re.sub(
        r"^(\s*voice-backend:\s*)\S+(\s*)$",
        r"\g<1>simplevoicechat\g<2>",
        text,
        count=1,
        flags=re.MULTILINE,
    )
    updated = re.sub(
        r"(^svc-config:\n(?:[ \t]+.*\n)*?[ \t]+distance:\s*)[0-9.]+(\s*$)",
        r"\g<1>48.0\g<2>",
        updated,
        count=1,
        flags=re.MULTILINE,
    )
    if updated != text:
        _write_changed(cfg, updated)
        changes.append("config.yml (simplevoicechat, distance=48.0)")
    if sources.exists():
        stext = sources.read_text(encoding="utf-8")
        supdated = re.sub(
            r"^([ \t]*http:\s*)(?:true|false)(\s*)$",
            r"\g<1>true\g<2>",
            stext,
            count=1,
            flags=re.MULTILINE,
        )
        if supdated != stext:
            _write_changed(sources, supdated)
            changes.append("sources.yml (http=true)")
    if changes:
        return f"CDisc: tuned {', '.join(changes)}"
    return "CDisc: already tuned (simplevoicechat, distance=48.0, http=true)"


def _patch_realistic_seasons(plugins_dir: Path) -> str:
    cfg = plugins_dir / "RealisticSeasons" / "config.yml"
    if not cfg.exists():
        return "RealisticSeasons: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = text
    replacements = [
        (r"^(\s*seasonDuration:\s*)\d+(\s*)$", r"\g<1>10\g<2>"),
        (r"^(\s*extremeColdThreshold:\s*)-?[0-9.]+(\s*)$", r"\g<1>-25.0\g<2>"),
        (r"^(\s*extremeHeatThreshold:\s*)-?[0-9.]+(\s*)$", r"\g<1>45.0\g<2>"),
        (r"^(\s*winterGrowthMultiplier:\s*)[0-9.]+(\s*)$", r"\g<1>0.65\g<2>"),
    ]
    for pattern, repl in replacements:
        updated = re.sub(pattern, repl, updated, count=1, flags=re.MULTILINE)
    if updated == text:
        return "RealisticSeasons: already tuned (10d seasons, gentle temp -25..45C, winterCrop=0.65)"
    _write_changed(cfg, updated)
    return "RealisticSeasons: tuned seasonDuration=10, gentle extreme thresholds (-25..45C), winterGrowthMultiplier=0.65"


def _patch_sleeper(plugins_dir: Path) -> str:
    cfg = plugins_dir / "Sleeper" / "config.yml"
    if not cfg.exists():
        return "Sleeper: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = text
    replacements = [
        (r"^(\s*CheckForUpdates:\s*)(?:true|false)(\s*)$", r"\g<1>false\g<2>"),
        (r"^(\s*UseAnimation:\s*)(?:true|false)(\s*)$", r"\g<1>true\g<2>"),
        (r"^(\s*ActionbarMessages:\s*)(?:true|false)(\s*)$", r"\g<1>true\g<2>"),
        (r"^(\s*GSitPoseToSleep:\s*)(?:true|false)(\s*)$", r"\g<1>true\g<2>"),
        (r"^(\s*IgnoreAFKPlayers:\s*)(?:true|false)(\s*)$", r"\g<1>true\g<2>"),
    ]
    for pattern, repl in replacements:
        updated = re.sub(pattern, repl, updated, count=1, flags=re.MULTILINE)
    if updated == text:
        return "Sleeper: already tuned (smooth animation, actionbar, GSit+AFK aware)"
    _write_changed(cfg, updated)
    return "Sleeper: tuned UseAnimation=true, ActionbarMessages=true, GSitPoseToSleep=true, IgnoreAFKPlayers=true"


def _patch_commands_yml(data_dir: Path) -> str:
    cfg = data_dir / "commands.yml"
    if not cfg.exists():
        _write_changed(
            cfg,
            "command-block-overrides: []\n"
            "ignore-vanilla-permissions: false\n"
            "aliases:\n"
            "  co:\n"
            "  - coreprotect:co $1-\n"
            "  t:\n"
            "  - essentials:msg $1-\n"
            "  icanhasbukkit:\n"
            "  - version $1-\n",
            backup=False,
        )
        return "Paper commands.yml: created with /co -> coreprotect:co and /t -> essentials:msg"
    text = cfg.read_text(encoding="utf-8")
    updated = text
    added: list[str] = []
    if not re.search(r"^\s*co:\s*\n\s*-\s*coreprotect:co\b", updated, re.MULTILINE):
        next_text = re.sub(
            r"^(aliases:\s*\n)",
            r"\g<1>  co:\n  - coreprotect:co $1-\n",
            updated,
            count=1,
            flags=re.MULTILINE,
        )
        if next_text != updated:
            updated = next_text
            added.append("/co -> coreprotect:co")
    if not re.search(r"^\s*t:\s*\n\s*-\s*essentials:msg\b", updated, re.MULTILINE):
        next_text = re.sub(
            r"^(aliases:\s*\n)",
            r"\g<1>  t:\n  - essentials:msg $1-\n",
            updated,
            count=1,
            flags=re.MULTILINE,
        )
        if next_text != updated:
            updated = next_text
            added.append("/t -> essentials:msg")
    if updated == text:
        return "Paper commands.yml: /co and /t aliases already pinned"
    _write_changed(cfg, updated)
    return f"Paper commands.yml: pinned {', '.join(added)}"


def _patch_minechess(plugins_dir: Path) -> str:
    cfg = plugins_dir / "MineChess" / "config.yml"
    if not cfg.exists():
        return "MineChess: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = text
    changes: list[str] = []

    wanted = ('"/om-bubble"', '"/msg"')
    missing = [
        cmd
        for cmd in wanted
        if not re.search(
            rf"^\s*-\s*['\"]?{re.escape(cmd.strip('"'))}['\"]?\s*$",
            updated,
            re.MULTILINE,
        )
    ]
    if missing:
        anchor = re.search(r"^(commands_whitelist:\s*\n)", updated, re.MULTILINE)
        if anchor:
            insert = "".join(f"  - {cmd}\n" for cmd in missing)
            updated = updated[: anchor.end()] + insert + updated[anchor.end() :]
            changes.append(f"commands_whitelist += {', '.join(missing)}")

    # Bump default 15-block piece selection reach to 35 so elevated diagonal viewing across
    # a 24x24 board never clips far-rank squares for players or companions.
    m_dist = re.search(
        r"^(\s*select_piece_max_distance:\s*)(\d+)(\s*)$", updated, re.MULTILINE
    )
    if m_dist and int(m_dist.group(2)) < 35:
        updated = (
            updated[: m_dist.start()]
            + f"{m_dist.group(1)}35{m_dist.group(3)}"
            + updated[m_dist.end() :]
        )
        changes.append("select_piece_max_distance=35")

    if not changes:
        return "MineChess: already tuned (commands_whitelist allows /om-bubble+/msg, select_piece_max_distance>=35)"
    _write_changed(cfg, updated)
    return f"MineChess: tuned {'; '.join(changes)}"


def _patch_emotecraft(data_dir: Path) -> str:
    cfg = data_dir / "config" / "emotecraft.json"
    if not cfg.exists():
        return "Emotecraft: config/emotecraft.json not generated yet (skipped)"
    raw = cfg.read_text(encoding="utf-8")
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return "Emotecraft: config/emotecraft.json invalid JSON (skipped)"
    if not isinstance(parsed, dict):
        return "Emotecraft: unexpected config/emotecraft.json structure (skipped)"
    changed = False
    if parsed.get("debug") is not False:
        parsed["debug"] = False
        changed = True
    if parsed.get("emotesFolderOnLogicalServer") is not True:
        parsed["emotesFolderOnLogicalServer"] = True
        changed = True
    if not changed:
        return "Emotecraft: already configured (debug=false, emotesFolderOnLogicalServer=true)"
    _write_changed(cfg, json.dumps(parsed, indent=2) + "\n")
    return "Emotecraft: set debug=false and emotesFolderOnLogicalServer=true"


def _patch_geyser(plugins_dir: Path) -> str:
    """Tune Geyser-Spigot 2.12+ Sponge Configurate config.yml for Floodgate + Amplified Nether."""
    cfg = plugins_dir / "Geyser-Spigot" / "config.yml"
    if not cfg.exists():
        return "Geyser-Spigot: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = _patch_yaml_key_values(
        text,
        root_kv={
            "notify-on-new-bedrock-update": "false",
            "enable-metrics": "false",
        },
        section_kv={
            "bedrock": {
                "port": "19132",
                "webrtc-port": "19133",
                "transport": "both",
                "clone-remote-port": "false",
            },
            "java": {
                "auth-type": "floodgate",
            },
            "motd": {
                "passthrough-motd": "true",
                "passthrough-player-counts": "true",
                "integrated-ping-passthrough": "true",
            },
            "gameplay": {
                "show-coordinates": "true",
                "nether-roof-workaround": "true",
            },
        },
    )
    if updated == text:
        return "Geyser-Spigot: already tuned (floodgate, transport=both 19132/19133, nether-roof-workaround=true, no updates/metrics)"
    _write_changed(cfg, updated)
    return "Geyser-Spigot: tuned auth-type=floodgate, transport=both (port=19132, webrtc-port=19133), motd passthrough, show-coordinates=true, nether-roof-workaround=true, updates/metrics disabled"


def _patch_mtvehicles(plugins_dir: Path) -> str:
    """Tune MTVehicles 2.5+ for safe, zero-grief survival SMP driving (no auto-update, no TNT/explosions, no Vault fuel lock)."""
    cfg = plugins_dir / "MTVehicles" / "config.yml"
    if not cfg.exists():
        return "MTVehicles: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = _patch_yaml_key_values(
        text,
        root_kv={
            "autoUpdate": "false",
            "trunkEnabled": "true",
            "putOneselfAsOwner": "false",
            "damageEnabled": "false",
            "explodingVehicle": "false",
            "destructibleVehicle": "false",
            "extremeHelicopterFall": "false",
            "airplaneTNT": "false",
            "tankTNT": "false",
            "fuelEnabled": "false",
            "driveUp": "'both'",
            "driveOnCarpets": "true",
        },
        section_kv={},
    )
    if updated == text:
        return "MTVehicles: already tuned (autoUpdate=false, fuelEnabled=false, zero explosions/TNT)"
    _write_changed(cfg, updated)
    return "MTVehicles: tuned autoUpdate=false, fuelEnabled=false, trunkEnabled=true, zero damage/explosions/TNT"


def _patch_hikarivehicle(plugins_dir: Path) -> str:
    """Tune HikariVehicle 1.1+ for crisp cross-platform karting with zero accidental NPC/companion collision damage."""
    cfg = plugins_dir / "HikariVehicle" / "config.yml"
    if not cfg.exists():
        return "HikariVehicle: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = _patch_yaml_key_values(
        text,
        root_kv={
            "language": "zh_cn",
        },
        section_kv={
            "movement": {
                "max-speed": "14.0",
            },
            "terrain": {
                "step-height": "1.0",
            },
            "collision": {
                "enabled": "false",
            },
        },
    )
    if updated == text:
        return "HikariVehicle: already tuned (zh_cn, max-speed=14.0, step-height=1.0, collision=false)"
    _write_changed(cfg, updated)
    return "HikariVehicle: tuned language=zh_cn, max-speed=14.0, step-height=1.0, collision.enabled=false"


def _patch_worldedit(plugins_dir: Path) -> str:
    """Guard WorldEdit default block change limit against accidental massive edits on OP accounts."""
    cfg = plugins_dir / "WorldEdit" / "config.yml"
    if not cfg.exists():
        return "WorldEdit: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = re.sub(
        r"(^limits:\n(?:[ \t]+.*\n)*?[ \t]+max-blocks-changed:\n[ \t]+default:\s*)-?\d+(\s*$)",
        r"\g<1>50000\g<2>",
        text,
        count=1,
        flags=re.MULTILINE,
    )
    if updated == text:
        return "WorldEdit: already guarded (limits.max-blocks-changed.default=50000)"
    _write_changed(cfg, updated)
    return "WorldEdit: set limits.max-blocks-changed.default=50000"


def _patch_floodgate(plugins_dir: Path) -> str:
    """Tune Floodgate 2.2+ config.yml for safe offline/AuthMe isolation ('.' prefix, no global link)."""
    cfg = plugins_dir / "floodgate" / "config.yml"
    if not cfg.exists():
        return "Floodgate: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    updated = _patch_yaml_key_values(
        text,
        root_kv={
            "username-prefix": '"."',
            "replace-spaces": "true",
        },
        section_kv={
            "player-link": {
                "enable-global-linking": "false",
            },
            "metrics": {
                "enabled": "false",
            },
        },
    )
    if updated == text:
        return "Floodgate: already tuned (prefix='.', replace-spaces=true, global-linking=false, metrics=false)"
    _write_changed(cfg, updated)
    return "Floodgate: tuned username-prefix='.', replace-spaces=true, enable-global-linking=false, metrics.enabled=false"


def _patch_disable_update_checks(plugins_dir: Path) -> str:
    """Disable noisy runtime update checkers across all pinned plugins."""
    simple_rules: list[tuple[str, str, str]] = [
        (
            "ArmorStandEditor/config.yml",
            r"^(\s*runTheUpdateChecker:\s*)true(\s*)$",
            r"\g<1>false\g<2>",
        ),
        (
            "AuraSkills/config.yml",
            r"^(\s*check_for_updates:\s*)true(\s*)$",
            r"\g<1>false\g<2>",
        ),
        (
            "AuthMe/config.yml",
            r"^(\s*checkForUpdates:\s*)true(\s*)$",
            r"\g<1>false\g<2>",
        ),
        (
            "BreweryX/config.yml",
            r"^(\s*resolveUpdatesFrom:\s*)(?!None\b)\S+(\s*)$",
            r"\g<1>None\g<2>",
        ),
        (
            "ClickVillagers/config.yml",
            r"^(\s*check_updates:\s*)true(\s*)$",
            r"\g<1>false\g<2>",
        ),
        (
            "CoreProtect/config.yml",
            r"^(\s*check-updates:\s*)true(\s*)$",
            r"\g<1>false\g<2>",
        ),
        (
            "Essentials/config.yml",
            r"^(\s*update-check:\s*)true(\s*)$",
            r"\g<1>false\g<2>",
        ),
        (
            "GSit/config.yml",
            r"^(\s*check-for-update:\s*)true(\s*)$",
            r"\g<1>false\g<2>",
        ),
        ("ImageFrame/config.yml", r"^(\s*Updater:\s*)true(\s*)$", r"\g<1>false\g<2>"),
        (
            "MineChess/config.yml",
            r"^(\s*update_notify:\s*)true(\s*)$",
            r"\g<1>false\g<2>",
        ),
        (
            "packetevents/config.yml",
            r"^(\s*check-for-updates:\s*)true(\s*)$",
            r"\g<1>false\g<2>",
        ),
        (
            "PacketEvents/config.yml",
            r"^(\s*check-for-updates:\s*)true(\s*)$",
            r"\g<1>false\g<2>",
        ),
        (
            "ViaVersion/config.yml",
            r"^(\s*check-for-updates:\s*)true(\s*)$",
            r"\g<1>false\g<2>",
        ),
    ]
    changed: list[str] = []
    for rel, pattern, repl in simple_rules:
        cfg = plugins_dir / rel
        if not cfg.exists():
            continue
        text = cfg.read_text(encoding="utf-8")
        updated = re.sub(pattern, repl, text, count=1, flags=re.MULTILINE)
        if updated != text:
            _write_changed(cfg, updated)
            changed.append(cfg.parent.name)

    # SkinsRestorer 15.x officially suppresses auto-updates via an empty noautoupdate.txt marker.
    sr_dir = plugins_dir / "SkinsRestorer"
    sr_marker = sr_dir / "noautoupdate.txt"
    if sr_dir.is_dir() and not sr_marker.exists():
        _write_changed(sr_marker, "", backup=False)
        changed.append("SkinsRestorer")

    # Section-scoped update-notifier / update-checker blocks (linear O(n), zero backtracking).
    section_rules: list[tuple[str, str, tuple[str, ...]]] = [
        ("AxGraves/config.yml", "update-notifier", ("enabled", "on-join")),
        ("CDisc/config.yml", "update-checker", ("enabled", "notify-ops")),
    ]
    for rel, sec_name, keys in section_rules:
        cfg = plugins_dir / rel
        if not cfg.exists():
            continue
        text = cfg.read_text(encoding="utf-8")
        lines = text.splitlines(keepends=True)
        in_sec = False
        out: list[str] = []
        for line in lines:
            stripped = line.strip()
            if line and not line[0].isspace() and not stripped.startswith("#"):
                in_sec = stripped.rstrip(":") == sec_name
            elif in_sec:
                for key in keys:
                    if re.match(rf"^[ \t]+{re.escape(key)}:\s*true\s*$", line):
                        indent = line[: len(line) - len(line.lstrip())]
                        line = f"{indent}{key}: false\n"
                        break
            out.append(line)
        updated = "".join(out)
        if updated != text:
            _write_changed(cfg, updated)
            changed.append(cfg.parent.name)

    if changed:
        return f"UpdateCheckers: disabled in {', '.join(sorted(set(changed)))}"
    return "UpdateCheckers: all plugin update checkers already disabled"


def _patch_imageframe(plugins_dir: Path, public_url: str) -> str:
    cfg = plugins_dir / "ImageFrame" / "config.yml"
    if not cfg.exists():
        return "ImageFrame: config.yml not generated yet (skipped)"
    text = cfg.read_text(encoding="utf-8")
    clean_url = public_url.strip().rstrip("/")
    lines = text.splitlines(keepends=True)
    in_upload = False
    out: list[str] = []
    for line in lines:
        stripped = line.strip()
        if line and not line[0].isspace() and not stripped.startswith("#"):
            in_upload = stripped == "UploadService:"
        elif in_upload:
            if re.match(r"^  Enabled:\s*(true|false)\s*$", line):
                want = "true" if clean_url else "false"
                line = f"  Enabled: {want}\n"
            elif clean_url and re.match(r"^  DisplayURL:\s*.*$", line):
                line = f"  DisplayURL: {clean_url}\n"
        out.append(line)
    updated = "".join(out)
    if updated != text:
        _write_changed(cfg, updated)
        if clean_url:
            return f"ImageFrame: enabled UploadService with DisplayURL={clean_url}"
        return "ImageFrame: disabled UploadService (no MC_IMAGEFRAME_PUBLIC_URL configured)"
    if clean_url:
        return f"ImageFrame: UploadService already configured ({clean_url})"
    return "ImageFrame: UploadService already disabled"


def _parse_breweryx_recipe_blocks(raw_text: str) -> list[tuple[str, str]]:
    """Split top-level 2-space-indented recipe entries from breweryx-expansion-recipes.yml."""
    blocks: list[tuple[str, str]] = []
    current_key: str | None = None
    current_lines: list[str] = []
    for line in raw_text.splitlines(keepends=True):
        m = re.match(r"^  ([a-zA-Z0-9_-]+):\s*$", line)
        if m:
            if current_key is not None:
                blocks.append((current_key, "".join(current_lines).rstrip() + "\n"))
            current_key = m.group(1)
            current_lines = [line]
        elif current_key is not None:
            if line.strip().startswith("# ====="):
                continue
            current_lines.append(line)
    if current_key is not None:
        blocks.append((current_key, "".join(current_lines).rstrip() + "\n"))
    return blocks


def _patch_breweryx(
    plugins_dir: Path, bundle_config_dir: Path, brewery_lang: str
) -> str:
    """Tune BreweryX language and idempotently merge curated tavern/cafe recipes."""
    bx_dir = plugins_dir / "BreweryX"
    if not bx_dir.exists():
        return "BreweryX: directory not generated yet (skipped)"

    changes: list[str] = []
    lang_code = "zh" if brewery_lang.strip().lower().startswith("zh") else "en"
    cfg = bx_dir / "config.yml"
    if cfg.exists():
        text = cfg.read_text(encoding="utf-8")
        updated = re.sub(
            r"^(language:\s*)\S+(\s*)$",
            rf"\g<1>{lang_code}\g<2>",
            text,
            count=1,
            flags=re.MULTILINE,
        )
        if updated != text:
            _write_changed(cfg, updated)
            changes.append(f"config.yml (language={lang_code})")

    recipes_file = bx_dir / "recipes.yml"
    expansion_src = bundle_config_dir / "breweryx-expansion-recipes.yml"
    if recipes_file.exists() and expansion_src.exists():
        rtext = recipes_file.read_text(encoding="utf-8")
        blocks = _parse_breweryx_recipe_blocks(
            expansion_src.read_text(encoding="utf-8")
        )
        installed = dict(_parse_breweryx_recipe_blocks(rtext))
        for key, block in blocks:
            # BreweryX rewrites ordering and quotes when saving YAML. Only
            # add the absent key on a matching recipe and retain its contents.
            current = installed.get(key)
            if not current or re.search(
                r"^    (?:customModelData|itemModel):", current, re.MULTILINE
            ):
                continue
            model = re.search(r"^    customModelData: (\d+)$", block, re.MULTILINE)
            name = re.search(r'^    name: "(.+)"$', block, re.MULTILINE)
            live = re.search(r"^    name: (.+)$", current, re.MULTILINE)
            if model and name and live and name[1] == live[1].strip().strip("\"'"):
                header = f"  {key}:\n"
                rtext = rtext.replace(
                    header, header + f"    customModelData: {model[1]}\n", 1
                )
                changes.append(f"{key} model")
        if rtext != recipes_file.read_text(encoding="utf-8"):
            _write_changed(recipes_file, rtext)
        missing: list[tuple[str, str]] = [
            (key, block)
            for key, block in blocks
            if not re.search(rf"^  {re.escape(key)}:\s*$", rtext, re.MULTILINE)
        ]
        if missing:
            addition = "\n" + "\n".join(block for _, block in missing)
            if not rtext.endswith("\n"):
                rtext += "\n"
            if re.search(r"^recipes:\s*$", rtext, re.MULTILINE):
                rupdated = rtext + addition
            else:
                rupdated = rtext + "\nrecipes:\n" + addition
            _write_changed(recipes_file, rupdated)
            changes.append(f"recipes.yml (+{len(missing)} curated drinks)")

    if changes:
        return f"BreweryX: updated {', '.join(changes)}"
    return f"BreweryX: already tuned (language={lang_code}, curated tavern recipes present)"


def _patch_emakicooking_recipes(plugins_dir: Path, bundle_config_dir: Path) -> str:
    """Idempotently install curated EmakiCooking 2.0 physical kitchen recipes without clobbering edits."""
    ec_recipes = plugins_dir / "EmakiCooking" / "recipes"
    src_root = bundle_config_dir / "emakicooking-expansion"
    if not ec_recipes.exists() or not src_root.is_dir():
        return "EmakiCooking: recipes directory not generated yet (skipped)"
    added: list[str] = []
    for src_file in sorted(src_root.rglob("*.yml")):
        rel = src_file.relative_to(src_root)
        dst = ec_recipes / rel
        content = src_file.read_text(encoding="utf-8")
        if dst.exists():
            # Upgrade only an exact copy of the old bundled recipe.
            old = re.sub(
                r"(?m)^( +)om_model: [0-9]+\n\1structured_presentation:\n"
                r"\1  base_name_policy: EXPLICIT_TEMPLATE\n\1  base_name_template: [^\n]+\n",
                "",
                content,
            )
            if content == old or dst.read_text(encoding="utf-8") != old:
                continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        _write_changed(dst, content, backup=dst.exists())
        added.append(str(rel))
    if added:
        return f"EmakiCooking: installed {len(added)} curated kitchen recipes"
    return "EmakiCooking: all curated kitchen recipes already installed"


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
    parser.add_argument(
        "--bundle-config-dir",
        type=Path,
        default=Path(__file__).resolve().parent.parent / "config",
        help="Path to bundled Companion SMP declarative config/recipe expansions",
    )
    parser.add_argument("--authme-max-reg-per-ip", type=int, default=20)
    parser.add_argument("--authme-max-login-per-ip", type=int, default=20)
    parser.add_argument(
        "--authme-private",
        action="store_true",
        help="Disable self-registration and kick unregistered logins immediately (admin-registered accounts only)",
    )
    parser.add_argument("--bluemap-threads", type=int, default=2)
    parser.add_argument("--dhs-threads", type=int, default=2)
    parser.add_argument(
        "--imageframe-public-url",
        default="",
        help="Public base URL for ImageFrame web upload service (e.g. http://<server-ip>:8517); empty disables UploadService",
    )
    parser.add_argument(
        "--brewery-lang",
        default="zh_CN",
        help="Locale for BreweryX (`zh_CN` or `en_US`)",
    )
    parser.add_argument(
        "--waystones-only",
        action="store_true",
        help="Disable EssentialsX /sethome & /home so teleportation uses physical TeaWaystones",
    )
    parser.add_argument(
        "--exit-code-on-change",
        action="store_true",
        help="Exit with code 10 when one or more configuration files were modified (0 when unchanged)",
    )
    args = parser.parse_args()

    global _CHANGED_COUNT
    _CHANGED_COUNT = 0

    plugins_dir = args.data_dir / "plugins"
    plugins_dir.mkdir(parents=True, exist_ok=True)

    results = [
        _patch_authme(
            plugins_dir,
            args.authme_max_reg_per_ip,
            args.authme_max_login_per_ip,
            args.authme_private,
        ),
        _patch_axgraves(plugins_dir),
        _patch_bluemap(plugins_dir, args.bluemap_threads),
        _patch_breweryx(plugins_dir, args.bundle_config_dir, args.brewery_lang),
        _patch_chunky(plugins_dir),
        _patch_dh_support(plugins_dir, args.dhs_threads),
        _patch_emakicooking_recipes(plugins_dir, args.bundle_config_dir),
        _patch_essentials_protect(plugins_dir),
        _patch_excellent_enchants(plugins_dir),
        _patch_levelled_mobs(plugins_dir),
        _patch_voicechat(plugins_dir),
        _patch_om_voice_bridge(plugins_dir),
        _patch_carryonpaper(plugins_dir),
        _patch_cdisc(plugins_dir),
        _patch_emotecraft(args.data_dir),
        _patch_minechess(plugins_dir),
        _patch_realistic_seasons(plugins_dir),
        _patch_sleeper(plugins_dir),
        _patch_geyser(plugins_dir),
        _patch_floodgate(plugins_dir),
        _patch_worldedit(plugins_dir),
        _patch_hikarivehicle(plugins_dir),
        _patch_mtvehicles(plugins_dir),
        _patch_stackmob(plugins_dir),
        _patch_imageframe(plugins_dir, args.imageframe_public_url),
        _patch_disable_update_checks(plugins_dir),
        _patch_commands_yml(args.data_dir),
        _patch_paper_runtime(args.data_dir),
        _patch_spigot_runtime(args.data_dir),
    ]
    if args.waystones_only:
        results.append(_patch_essentials_waystones_only(plugins_dir))

    print(f"[apply-configs] summary (modified_files={_CHANGED_COUNT}):")
    for line in results:
        print(f"  - {line}")
    if args.exit_code_on_change and _CHANGED_COUNT > 0:
        return 10
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
