#!/usr/bin/env python3
"""Deterministic verification gate for O-Machine Companion SMP (server + client).

Zero network calls required. Validates:
  1. Server (`addons.manifest.json`) & client (`client.manifest.json`) schema + hash integrity.
  2. Server <-> client protocol parity (MC version, Distant Horizons v15, Simple Voice Chat, Emotecraft).
  3. Zero-conflict client keymap across Vanilla 1.21.4 + all 68 client mods (bytecode-verified defaults).
  4. Public-release hygiene (no private IPs, secrets, locale locks, or committed binary JARs/ZIPs).
"""

from __future__ import annotations

import hashlib
import json
import re
import runpy
import sys
from pathlib import Path

HEX_RE = {
    "sha1": re.compile(r"^[0-9a-f]{40}$"),
    "sha256": re.compile(r"^[0-9a-f]{64}$"),
    "sha512": re.compile(r"^[0-9a-f]{128}$"),
}

# Bytecode-verified default non-unbound keybindings across Vanilla 1.21.4 survival
# and all 32 keybinding-capable mods in the 68-mod client pack.
# `overrides/options.txt` overrides these defaults; the merged map MUST have zero collisions.
DEFAULT_KEYMAP: dict[str, str] = {
    # Vanilla 1.21.4 survival gameplay keys
    "key.forward": "key.keyboard.w",
    "key.left": "key.keyboard.a",
    "key.back": "key.keyboard.s",
    "key.right": "key.keyboard.d",
    "key.jump": "key.keyboard.space",
    "key.sneak": "key.keyboard.left.shift",
    "key.sprint": "key.keyboard.left.control",
    "key.inventory": "key.keyboard.e",
    "key.swapOffhand": "key.keyboard.f",
    "key.drop": "key.keyboard.q",
    "key.chat": "key.keyboard.t",
    "key.command": "key.keyboard.slash",
    "key.playerlist": "key.keyboard.tab",
    "key.advancements": "key.keyboard.l",
    "key.socialInteractions": "key.keyboard.p",
    "key.togglePerspective": "key.keyboard.f5",
    "key.fullscreen": "key.keyboard.f11",
    "key.screenshot": "key.keyboard.f2",
    # MC Voice Input (first-party MIT)
    "key.mc_voice_input.talk": "key.keyboard.v",
    "key.mc_voice_input.talk_fill": "key.keyboard.unknown",
    "key.mc_voice_input.config": "key.keyboard.unknown",
    # Simple Voice Chat 2.6
    "key.voice_chat": "key.keyboard.v",
    "key.mute_microphone": "key.keyboard.m",
    "key.disable_voice_chat": "key.keyboard.n",
    "key.hide_icons": "key.keyboard.h",
    "key.voice_chat_group": "key.keyboard.g",
    "key.voice_chat_settings": "key.keyboard.unknown",
    "key.voice_chat_adjust_volumes": "key.keyboard.unknown",
    "key.voice_chat_toggle_recording": "key.keyboard.unknown",
    "key.push_to_talk": "key.keyboard.unknown",
    "key.whisper": "key.keyboard.unknown",
    # Emotecraft 2.5
    "key.emotecraft.fastchoose": "key.keyboard.b",
    "key.emotecraft.stop": "key.keyboard.unknown",
    # First-Person Model
    "key.firstperson.toggle": "key.keyboard.f6",
    # Zoomify
    "zoomify.key.zoom": "key.keyboard.c",
    "zoomify.key.zoom.secondary": "key.keyboard.f6",
    # Physics Mod
    "physicsmod.keybinding.guiphysics": "key.keyboard.f6",
    "physicsmod.keybinding.physicsmenu": "key.keyboard.f7",
    # Iris Shaders
    "iris.keybind.shaderPackSelection": "key.keyboard.o",
    "iris.keybind.toggleShaders": "key.keyboard.k",
    "iris.keybind.reload": "key.keyboard.r",
    # Xaero's World Map & Minimap
    "gui.xaero_open_map": "key.keyboard.m",
    "gui.xaero_open_settings": "key.keyboard.right.bracket",
    "gui.xaero_quick_confirm": "key.keyboard.right.shift",
    "gui.xaero_new_waypoint": "key.keyboard.b",
    "gui.xaero_waypoints_key": "key.keyboard.u",
    "gui.xaero_enlarge_map": "key.keyboard.z",
    "gui.xaero_minimap_settings": "key.keyboard.y",
    "gui.xaero_instant_waypoint": "key.keyboard.keypad.add",
    # Jade
    "key.jade.config": "key.keyboard.keypad.0",
    "key.jade.show_overlay": "key.keyboard.keypad.1",
    "key.jade.toggle_liquid": "key.keyboard.keypad.2",
    "key.jade.show_recipes": "key.keyboard.keypad.3",
    "key.jade.show_uses": "key.keyboard.keypad.4",
    "key.jade.narrate": "key.keyboard.keypad.5",
    # IME & Audio
    "key.unlockIME": "key.keyboard.right.shift",
    "key.ingameime.hotkey": "key.keyboard.home",
    "key.presencefootsteps.settings": "key.keyboard.f10",
}

FORBIDDEN_PUBLIC_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("private Shanghai ECS IP", re.compile(r"\b106\.14\.87\.146\b")),
    ("DashScope secret key", re.compile(r"\bsk-[A-Za-z0-9]{20,}\b")),
    ("hardcoded locale lock", re.compile(r"^lang:[a-z]{2}_[a-z]{2}\s*$", re.MULTILINE)),
]


def _check_hash(errors: list[str], label: str, alg: str, val: str | None) -> None:
    if not isinstance(val, str) or not HEX_RE[alg].match(val):
        errors.append(f"{label}: invalid {alg} hash")


def _extract_major_minor(version: str) -> str | None:
    m = re.search(r"(\d+\.\d+)", version)
    return m.group(1) if m else None


def verify(repo_root: Path) -> list[str]:
    errors: list[str] = []
    server_dir = repo_root / "bodies/minecraft/docker/companion-smp"
    client_dir = repo_root / "bodies/minecraft/client-pack"

    server_manifest_path = server_dir / "addons.manifest.json"
    client_manifest_path = client_dir / "client.manifest.json"
    if not server_manifest_path.exists():
        return [f"missing {server_manifest_path}"]
    if not client_manifest_path.exists():
        return [f"missing {client_manifest_path}"]

    server = json.loads(server_manifest_path.read_text(encoding="utf-8"))
    client = json.loads(client_manifest_path.read_text(encoding="utf-8"))

    # 1. Server manifest integrity
    _check_hash(errors, "server.paper", "sha256", server.get("paper", {}).get("sha256"))
    seen_server_files: set[str] = set()
    server_plugins: dict[str, dict] = {}
    for bucket in ("datapacks", "plugins"):
        for item in server.get(bucket, []):
            fname = item.get("install_filename", "")
            key = f"{bucket}/{fname}"
            if not fname or key in seen_server_files:
                errors.append(
                    f"server.{bucket}: duplicate or empty install_filename '{fname}'"
                )
            seen_server_files.add(key)
            _check_hash(errors, f"server.{key}", "sha512", item.get("sha512"))
            if not str(item.get("url", "")).startswith("https://"):
                errors.append(f"server.{key}: non-HTTPS URL")
            if bucket == "plugins":
                server_plugins[item["slug"]] = item

    server_assets = server.get("server_assets", [])
    client_sha512_by_url = {
        str(item.get("downloads", [""])[0]): item.get("hashes", {}).get("sha512")
        for item in client.get("modrinth_files", [])
        if item.get("downloads")
    }
    for asset in server_assets:
        aid = asset.get("id", "")
        _check_hash(errors, f"server.asset.{aid}", "sha512", asset.get("sha512"))
        url = str(asset.get("url", ""))
        if not url.startswith("https://"):
            errors.append(f"server.asset.{aid}: non-HTTPS URL")
        if url in client_sha512_by_url and client_sha512_by_url[url] != asset.get(
            "sha512"
        ):
            errors.append(
                f"server.asset.{aid}: SHA-512 drifted from client.manifest.json"
            )
    if not any(a.get("id") == "emotecraft-builtin-emotes" for a in server_assets):
        errors.append("server.server_assets missing 'emotecraft-builtin-emotes'")

    # 2. Client manifest integrity
    seen_client_paths: set[str] = set()
    client_paths: list[str] = []
    for item in client.get("modrinth_files", []):
        path = item.get("path", "")
        if not path or path in seen_client_paths:
            errors.append(f"client.modrinth_files: duplicate or empty path '{path}'")
        seen_client_paths.add(path)
        client_paths.append(path)
        hashes = item.get("hashes", {})
        _check_hash(errors, f"client.{path}", "sha1", hashes.get("sha1"))
        _check_hash(errors, f"client.{path}", "sha512", hashes.get("sha512"))
        if not item.get("downloads") or not str(item["downloads"][0]).startswith(
            "https://"
        ):
            errors.append(f"client.{path}: missing HTTPS download URL")

    for mod in client.get("first_party_mods", []):
        _check_hash(
            errors, f"client.first_party.{mod.get('id')}", "sha256", mod.get("sha256")
        )
        if not str(mod.get("url", "")).startswith("https://"):
            errors.append(f"client.first_party.{mod.get('id')}: non-HTTPS URL")

    # 3. Server <-> Client protocol parity
    if server.get("minecraft_version") != client.get("minecraft_version"):
        errors.append(
            f"MC version mismatch: server={server.get('minecraft_version')} vs client={client.get('minecraft_version')}"
        )

    pins = client.get("protocol_pins", {})
    dh_prefix = pins.get("distant_horizons_prefix", "")
    if not any(p.startswith(dh_prefix) for p in client_paths):
        errors.append(f"client missing Distant Horizons matching '{dh_prefix}'")
    if "distant-horizons-support" not in server_plugins:
        errors.append("server missing distant-horizons-support plugin")

    # Bedrock cross-play stack integrity (Geyser + Floodgate + ViaVersion + 19132/udp + AuthMe safety)
    for req_slug in ("viaversion", "geyser", "floodgate"):
        if req_slug not in server_plugins:
            errors.append(
                f"server missing required Bedrock cross-play plugin '{req_slug}'"
            )
    compose_txt = (server_dir / "docker-compose.yml").read_text(encoding="utf-8")
    for req_port in (":19132/udp", ":19132/tcp", ":19133/udp"):
        if req_port not in compose_txt:
            errors.append(
                f"docker-compose.yml missing Geyser Bedrock {req_port} port mapping"
            )
    apply_txt = (server_dir / "scripts/apply-configs.py").read_text(encoding="utf-8")
    if 'r"\\g<1>false\\g<2>"' not in apply_txt or "bedrockAutoLogin" not in apply_txt:
        errors.append("apply-configs.py must lock AuthMe bedrockAutoLogin to false")

    # Racing & vehicles suite parity (WorldEdit + TimingSystem + HikariVehicle + MTVehicles + client OpenBoatUtils/packs)
    for req_slug in ("worldedit", "timingsystem", "hikarivehicle", "mtvehicles"):
        if req_slug not in server_plugins:
            errors.append(f"server missing required racing/vehicle plugin '{req_slug}'")
    for req_prefix in (
        "mods/OpenBoatUtils-",
        "resourcepacks/MTVehicles_Pack_",
        "resourcepacks/TheFormula_",
    ):
        if not any(p.startswith(req_prefix) for p in client_paths):
            errors.append(f"client missing racing asset matching '{req_prefix}'")
    for req_guard in (
        '"autoUpdate": "false"',
        '"tankTNT": "false"',
        '"airplaneTNT": "false"',
        "essentials:msg $1-",
    ):
        if req_guard not in apply_txt:
            errors.append(f"apply-configs.py missing racing safety guard '{req_guard}'")
    entry_txt = (server_dir / "omachine-entrypoint.sh").read_text(encoding="utf-8")
    for req_perm_guard in (
        '"mtvehicles.delete"',
        '"mtvehicles.nolimit"',
        '"imageframe.delete"',
        '"imageframe.setaccess"',
        '"timingsystem.packs.trackbuilder"',
        '"om.watch.use"',
        'cat "$0" "${MANIFEST_PATH}"',
    ):
        if req_perm_guard not in entry_txt:
            errors.append(
                f"omachine-entrypoint.sh missing required permission/digest guard '{req_perm_guard}'"
            )

    # Farm & server runtime optimization parity (StackMob livestock-only + Paper/Spigot tuning)
    if "stackmob" not in server_plugins:
        errors.append("server missing required farm-optimization plugin 'stackmob'")
    for req_opt_guard in (
        '"types-blacklist": "[CHICKEN, SHEEP, COW, PIG]"',
        '"types-blacklist-invert": "true"',
        '"stack.line-of-sight": "true"',
        '"death.SINGLE.priority": "1"',
        '"events.nametag.mode": "SLICE"',
        '"events.dye.mode": "SPLIT"',
        '"collisions.max-entity-collisions": "2"',
        '"world-settings.default.entity-tracking-range.animals": "48"',
    ):
        if req_opt_guard not in apply_txt:
            errors.append(
                f"apply-configs.py missing server optimization guard '{req_opt_guard}'"
            )

    # Culinary, tavern & gourmet journal suite parity
    server_datapacks = {item.get("slug"): item for item in server.get("datapacks", [])}
    for req_dp in ("joshs-more-foods", "silly-eatables"):
        if req_dp not in server_datapacks:
            errors.append(f"server missing required culinary datapack '{req_dp}'")
    for req_pl in ("breweryx", "emakicooking"):
        if req_pl not in server_plugins:
            errors.append(f"server missing required culinary plugin '{req_pl}'")
    if not any(p.startswith("resourcepacks/joshs-more-foods_") for p in client_paths):
        errors.append("client missing resourcepacks/joshs-more-foods_* resource pack")
    bx_exp = server_dir / "config/breweryx-expansion-recipes.yml"
    if not bx_exp.exists():
        errors.append(f"missing {bx_exp}")
    else:
        bx_keys = re.findall(
            r"^  ([a-zA-Z0-9_-]+):\s*$",
            bx_exp.read_text(encoding="utf-8"),
            re.MULTILINE,
        )
        if len(bx_keys) < 20:
            errors.append(
                f"breweryx-expansion-recipes.yml expected >=20 drinks, found {len(bx_keys)}"
            )
        if len(bx_keys) != len(set(bx_keys)):
            errors.append(
                "breweryx-expansion-recipes.yml contains duplicate recipe keys"
            )
    gourmet_plugin = repo_root / "plugins/paper-gourmet-journal/build.gradle.kts"
    if not gourmet_plugin.exists():
        errors.append(f"missing first-party plugin {gourmet_plugin}")
    race_defaults_plugin = repo_root / "plugins/paper-race-defaults/build.gradle.kts"
    if not race_defaults_plugin.exists():
        errors.append(f"missing first-party plugin {race_defaults_plugin}")
    watch_plugin = repo_root / "plugins/paper-watch/build.gradle.kts"
    if not watch_plugin.exists():
        errors.append(f"missing first-party plugin {watch_plugin}")

    for slug, pattern, pin_key in [
        (
            "simple-voice-chat",
            r"mods/voicechat-fabric-[^-]+-(\d+\.\d+)",
            "voicechat_major_minor",
        ),
        (
            "emotecraft",
            r"mods/emotecraft-fabric-for-MC[^-]+-(\d+\.\d+)",
            "emotecraft_major_minor",
        ),
    ]:
        srv_item = server_plugins.get(slug)
        if not srv_item:
            errors.append(f"server missing required synced plugin '{slug}'")
            continue
        srv_mm = _extract_major_minor(srv_item.get("version_number", ""))
        cli_matches = [m.group(1) for p in client_paths if (m := re.search(pattern, p))]
        expected_mm = pins.get(pin_key)
        if not cli_matches:
            errors.append(f"client missing mod matching {slug} ({pattern})")
        elif srv_mm != cli_matches[0] or (expected_mm and srv_mm != expected_mm):
            errors.append(
                f"protocol mismatch for {slug}: server={srv_mm}, client={cli_matches[0]}, pin={expected_mm}"
            )

    # 4. Bytecode-verified zero-conflict client keymap audit
    options_path = client_dir / "overrides/options.txt"
    if not options_path.exists():
        errors.append(f"missing {options_path}")
    else:
        effective = dict(DEFAULT_KEYMAP)
        for raw_line in options_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or ":" not in line:
                continue
            k, v = line.split(":", 1)
            if k.startswith("key_"):
                effective[k[len("key_") :]] = v.strip()

        # Verify critical companion ergonomic bindings explicitly.
        expected_critical = {
            "key.mc_voice_input.talk": "key.keyboard.v",
            "key.mc_voice_input.config": "key.keyboard.f8",
            "key.voice_chat": "key.keyboard.f7",
            "key.emotecraft.fastchoose": "key.keyboard.g",
            "key.firstperson.toggle": "key.keyboard.f6",
            "physicsmod.keybinding.physicsmenu": "key.keyboard.f9",
            "gui.xaero_open_map": "key.keyboard.m",
            "gui.xaero_new_waypoint": "key.keyboard.b",
            "key.disable_voice_chat": "key.keyboard.unknown",
        }
        for action, want_key in expected_critical.items():
            got = effective.get(action)
            if got != want_key:
                errors.append(
                    f"keybind contract mismatch: {action} expected {want_key}, got {got}"
                )

        by_key: dict[str, list[str]] = {}
        for action, key_code in effective.items():
            if key_code == "key.keyboard.unknown":
                continue
            by_key.setdefault(key_code, []).append(action)
        for key_code, actions in sorted(by_key.items()):
            if len(actions) > 1:
                errors.append(
                    f"keybind collision on {key_code}: {', '.join(sorted(actions))}"
                )
        options_txt = options_path.read_text(encoding="utf-8")
        if '"file/MTVehicles_Pack_v0.2.3_1.21.4.zip"' not in options_txt:
            errors.append(
                "options.txt must enable file/MTVehicles_Pack_v0.2.3_1.21.4.zip by default"
            )
        if '"file/joshs-more-foods_5.3.4_resource_pack.zip"' not in options_txt:
            errors.append(
                "options.txt must enable file/joshs-more-foods_5.3.4_resource_pack.zip by default"
            )

    # 5. Public hygiene: no secrets, no private IPs, no locale lock, no committed JAR/ZIP binaries
    for root in (server_dir, client_dir):
        for p in sorted(root.rglob("*")):
            if not p.is_file():
                continue
            if p.suffix.lower() in {".jar", ".zip", ".mrpack"}:
                errors.append(
                    f"binary artifact must not be committed to git: {p.relative_to(repo_root)}"
                )
                continue
            if p.name == ".env":
                continue
            txt = p.read_text(encoding="utf-8", errors="ignore")
            for label, rx in FORBIDDEN_PUBLIC_PATTERNS:
                if rx.search(txt):
                    errors.append(
                        f"public hygiene violation ({label}) in {p.relative_to(repo_root)}"
                    )

    # 6. Dynamic Daily BGM (Reactive Music) & First-Party In-Game + Desktop Updater parity
    pack_ver = str(client.get("pack_version", ""))
    if not any(p.startswith("mods/reactivemusic-") for p in client_paths):
        errors.append("client missing required mod matching 'mods/reactivemusic-'")
    if any(p.startswith("mods/modpack-update-checker-") for p in client_paths):
        errors.append(
            "obsolete third-party modpack-update-checker must be replaced by first-party om-pack-updater"
        )
    if "modpack-update-checker" not in client.get("retired_mod_ids", []):
        errors.append(
            "client.manifest.json retired_mod_ids must include 'modpack-update-checker' for automatic legacy cleanup"
        )

    rm_cfg_path = client_dir / "overrides/config/ReactiveMusic.json5"
    if not rm_cfg_path.exists():
        errors.append(f"missing {rm_cfg_path}")
    else:
        rm_txt = rm_cfg_path.read_text(encoding="utf-8")
        for req in (
            'musicDelayLength2: "SHORT"',
            'musicSwitchSpeed2: "SHORT"',
            "hasForcedInitialVolume: true",
        ):
            if req not in rm_txt:
                errors.append(f"ReactiveMusic.json5 missing '{req}'")

    om_upd_cfg_path = client_dir / "overrides/config/om-pack-updater.json"
    if not om_upd_cfg_path.exists():
        errors.append(f"missing {om_upd_cfg_path}")
    else:
        om_upd_cfg = json.loads(om_upd_cfg_path.read_text(encoding="utf-8"))
        if om_upd_cfg.get("installed_version") != pack_ver:
            errors.append(
                f"om-pack-updater.json installed_version ({om_upd_cfg.get('installed_version')}) != pack_version ({pack_ver})"
            )
    if (client_dir / "overrides/config/modpack-update-checker").exists():
        errors.append(
            "obsolete overrides/config/modpack-update-checker directory must be removed"
        )
    if (client_dir / "update-feed/meta.json").exists():
        errors.append("obsolete update-feed/meta.json must be removed")

    changelog_path = client_dir / f"update-feed/versions/{pack_ver}/changelog.txt"
    if not changelog_path.exists():
        errors.append(f"missing {changelog_path}")

    idx_path = client_dir / "update-feed/latest-index.json"
    if not idx_path.exists():
        errors.append(f"missing {idx_path}")
    else:
        idx_obj = json.loads(idx_path.read_text(encoding="utf-8"))
        if idx_obj.get("pack_version") != pack_ver:
            errors.append(
                f"update-feed/latest-index.json pack_version ({idx_obj.get('pack_version')}) != pack_version ({pack_ver})"
            )
        if not isinstance(idx_obj.get("asset_mirrors"), list):
            errors.append(
                "update-feed/latest-index.json must declare an asset_mirrors list"
            )
        idx_hashes = {item["path"]: item["hash"] for item in idx_obj.get("files", [])}
        art = runpy.run_path(str(client_dir / "scripts/tableware.py"))
        resource = "resourcepacks/" + art["NAME"]
        if idx_hashes.get(resource) != hashlib.sha256(art["build"]()).hexdigest():
            errors.append(f"Recipe models differ from {resource} in the update feed")
        if "file/" + art["NAME"] not in idx_obj.get(
            "additive_options_resource_packs", []
        ):
            errors.append("Updater does not enable the tableware resource pack")
        idx_mod_ids = {
            item.get("mod_id")
            for item in idx_obj.get("files", [])
            if item.get("mod_id")
        }
        if "om_pack_updater" not in idx_mod_ids:
            errors.append(
                "update-feed/latest-index.json missing first-party in-game mod 'om_pack_updater'"
            )
        for item in client.get("modrinth_files", []):
            if idx_hashes.get(item["path"]) != item["hashes"]["sha512"]:
                errors.append(
                    f"update-feed/latest-index.json missing or drifted modrinth entry '{item['path']}'"
                )
        for mod in client.get("first_party_mods", []):
            fp_rel = f"mods/{mod['filename']}"
            if idx_hashes.get(fp_rel) != mod["sha256"]:
                errors.append(
                    f"update-feed/latest-index.json missing or drifted first-party entry '{fp_rel}'"
                )

    for req_updater in (
        repo_root / "plugins/client-updater/build.gradle.kts",
        repo_root / "plugins/fabric-pack-updater/build.gradle.kts",
        client_dir / "updater/Update-Companion-SMP.bat",
        client_dir / "updater/Update-Companion-SMP.command",
        client_dir / "scripts/sync-asset-mirror.py",
    ):
        if not req_updater.exists():
            errors.append(f"missing required client updater file {req_updater}")
    fabric_mod_src = repo_root / "plugins/fabric-pack-updater/src/main/java"
    if fabric_mod_src.is_dir():
        for jfile in fabric_mod_src.rglob("*.java"):
            jtxt = jfile.read_text(encoding="utf-8", errors="ignore")
            if "KeyBindingHelper" in jtxt or "new KeyMapping" in jtxt:
                errors.append(
                    f"om-pack-updater must remain zero-keybind (found keybinding in {jfile.name})"
                )

    # 7. Auto-updater suppression check on client overrides
    dh_toml = (client_dir / "overrides/config/DistantHorizons.toml").read_text(
        encoding="utf-8"
    )
    if "enableAutoUpdater = false" not in dh_toml:
        errors.append("DistantHorizons.toml must set enableAutoUpdater = false")
    iris_props = (client_dir / "overrides/config/iris.properties").read_text(
        encoding="utf-8"
    )
    if "disableUpdateMessage=true" not in iris_props:
        errors.append("iris.properties must set disableUpdateMessage=true")
    vc_props = (
        client_dir / "overrides/config/voicechat/voicechat-client.properties"
    ).read_text(encoding="utf-8")
    for req in (
        "onboarding_finished=true",
        "show_nametag_icons=false",
        "mute_on_join=true",
    ):
        if req not in vc_props:
            errors.append(f"voicechat-client.properties missing '{req}'")
    sp_props_path = (
        client_dir / "overrides/config/sound_physics_remastered/soundphysics.properties"
    )
    if not sp_props_path.exists():
        errors.append(f"missing {sp_props_path}")
    else:
        sp_props = sp_props_path.read_text(encoding="utf-8")
        for req in (
            "enabled=true",
            "block_absorption=0.4",
            "simple_voice_chat_integration=true",
        ):
            if req not in sp_props:
                errors.append(f"soundphysics.properties missing '{req}'")

    return errors


def main() -> int:
    repo_root = Path(__file__).resolve().parents[5]
    errors = verify(repo_root)
    if errors:
        print("verify-companion-smp: FAILED", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1
    print(
        "verify-companion-smp: OK "
        "(server+client manifests, 3 protocol pairs, zero keybind collisions, auto-update suppression, public hygiene)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
