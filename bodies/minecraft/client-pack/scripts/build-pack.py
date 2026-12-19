#!/usr/bin/env python3
"""Deterministic builder for the O-Machine Companion SMP Fabric 1.21.4 client pack.

Builds:
  1. `OMachine-Companion-SMP-<mc>-v<ver>.mrpack` (compatible with Prism Launcher,
     Modrinth App, HMCL, and PCL2 — zero binary JARs committed to Git; bundles
     the first-party MIT `om-client-updater.jar` + 1-click OS launchers right
     inside the instance folder).
  2. `OMachine-Companion-SMP-Updater.zip` (~70 KB universal cross-version
     desktop updater that upgrades ANY historical version v2.0+ straight to
     latest while preserving `options.txt` settings, `servers.dat`, `xaero/`
     maps, Distant Horizons cache, Voice API key, and personal mods).
  3. `latest-index.json` (deterministic cross-version reconciliation manifest
     read by `om-client-updater.jar`, optionally synced back to
     `update-feed/latest-index.json`).
  4. `SHA256SUMS.txt` covering every emitted release artifact.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

import tableware

USER_AGENT = "o-machine-embodied-client-pack/2.8 (+https://github.com/EricSanchezok/o-machine-embodied)"
RAW_OVERRIDES_BASE = "https://raw.githubusercontent.com/EricSanchezok/o-machine-embodied/main/bodies/minecraft/client-pack/overrides"
RELEASE_BASE = "https://github.com/EricSanchezok/o-machine-embodied/releases"
FIXED_ZIP_TIME = (2026, 1, 1, 0, 0, 0)
PERSONAL_OVERRIDE_SKIP = {"options.txt", "servers.dat"}
ALWAYS_SYNC_CONFIGS = {
    "config/om-pack-updater.json",
}

# Offline Fabric mod-ID mapping for safe legacy-filename deduplication across multi-version upgrades.
KNOWN_MOD_ID_PREFIXES: tuple[tuple[str, str], ...] = (
    ("mods/fabric-api-", "fabric-api"),
    ("mods/sodium-fabric-", "sodium"),
    ("mods/sodium-extra-", "sodium-extra"),
    ("mods/reeses-sodium-options-", "reeses-sodium-options"),
    ("mods/iris-fabric-", "iris"),
    ("mods/DistantHorizons-", "distanthorizons"),
    ("mods/voicechat-fabric-", "voicechat"),
    ("mods/emotecraft-fabric-", "emotecraft"),
    ("mods/OpenBoatUtils-", "openboatutils"),
    ("mods/reactivemusic-", "reactivemusic"),
    ("mods/om-pack-updater-", "om_pack_updater"),
    ("mods/mc-voice-input-", "mc_voice_input"),
    ("mods/sound-physics-remastered-", "sound_physics_remastered"),
    ("mods/AmbientSounds_", "ambientsounds"),
    ("mods/PresenceFootsteps-", "presencefootsteps"),
    ("mods/Xaeros_Minimap_", "xaerominimap"),
    ("mods/XaerosWorldMap_", "xaeroworldmap"),
    ("mods/entity_model_features_", "entity_model_features"),
    ("mods/entity_texture_features_", "entity_texture_features"),
    ("mods/yet_another_config_lib_v3-", "yet_another_config_lib_v3"),
    ("mods/cloth-config-", "cloth-config"),
    ("mods/modmenu-", "modmenu"),
    ("mods/Zoomify-", "zoomify"),
    ("mods/firstperson-", "firstperson"),
    ("mods/physics-mod-", "physicsmod"),
)


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha512_bytes(data: bytes) -> str:
    return hashlib.sha512(data).hexdigest()


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _download_verified(
    url: str,
    dest: Path,
    *,
    expected_hash: str,
    algorithm: str,
    timeout: float = 60.0,
) -> bytes:
    if dest.exists():
        raw = dest.read_bytes()
        actual = _sha256_bytes(raw) if algorithm == "sha256" else _sha512_bytes(raw)
        if actual == expected_hash:
            return raw

    dest.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
    actual = _sha256_bytes(raw) if algorithm == "sha256" else _sha512_bytes(raw)
    if actual != expected_hash:
        raise ValueError(
            f"Checksum mismatch for {url}: expected {algorithm}={expected_hash[:16]}..., got {actual[:16]}..."
        )
    dest.write_bytes(raw)
    return raw


def _write_zip_entry(
    zf: zipfile.ZipFile, arcname: str, data: bytes, *, mode: int = 0o644
) -> None:
    info = zipfile.ZipInfo(filename=arcname, date_time=FIXED_ZIP_TIME)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = (mode & 0xFFFF) << 16
    zf.writestr(info, data)


def _infer_category(rel_path: str) -> str:
    lower = rel_path.lower()
    if "reactivemusic" in lower or "music" in lower:
        return "BGM"
    if lower.startswith("mods/"):
        return "MOD"
    if lower.startswith("resourcepacks/"):
        return "RP"
    if lower.startswith("shaderpacks/"):
        return "SHADER"
    return "CFG"


def _infer_mod_id(rel_path: str) -> str | None:
    for prefix, mod_id in KNOWN_MOD_ID_PREFIXES:
        if rel_path.startswith(prefix):
            return mod_id
    return None


def _extract_default_file_resource_packs(options_path: Path) -> list[str]:
    if not options_path.exists():
        return []
    for line in options_path.read_text(encoding="utf-8").splitlines():
        if line.startswith("resourcePacks:"):
            raw = line[len("resourcePacks:") :].strip()
            try:
                parsed = json.loads(raw)
            except json.JSONDecodeError:
                return []
            return [p for p in parsed if isinstance(p, str) and p.startswith("file/")]
    return []


def _prepare_override_bytes(rel: str, raw: bytes, version: str) -> bytes:
    if rel == "config/om-pack-updater.json":
        obj = json.loads(raw.decode("utf-8"))
        obj["installed_version"] = version
        return (json.dumps(obj, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    return raw


def build_release_index(
    *,
    pack_dir: Path,
    manifest: dict[str, Any],
    version: str,
    updater_jar: Path | None,
    fabric_updater_mod: Path | None,
    asset_mirror_url: str = "",
    asset_mirror_name: str = "Domestic Asset Mirror",
) -> dict[str, Any]:
    tag = f"smp-v{version}"
    files: list[dict[str, Any]] = []
    for entry in manifest["modrinth_files"]:
        rel = entry["path"]
        item: dict[str, Any] = {
            "path": rel,
            "url": entry["downloads"][0],
            "algorithm": "sha512",
            "hash": entry["hashes"]["sha512"],
            "size": entry["fileSize"],
            "category": _infer_category(rel),
        }
        mod_id = _infer_mod_id(rel)
        if mod_id:
            item["mod_id"] = mod_id
        files.append(item)

    for mod in manifest.get("first_party_mods", []):
        rel = f"mods/{mod['filename']}"
        item = {
            "path": rel,
            "url": mod["url"],
            "algorithm": "sha256",
            "hash": mod["sha256"],
            "size": mod["size"],
            "category": "MOD",
            "mod_id": mod["id"].replace("-", "_"),
        }
        files.append(item)

    if fabric_updater_mod and fabric_updater_mod.is_file():
        mod_name = fabric_updater_mod.name
        files.append(
            {
                "path": f"mods/{mod_name}",
                "url": f"{RELEASE_BASE}/download/{tag}/{urllib.request.quote(mod_name, safe='')}",
                "algorithm": "sha256",
                "hash": _sha256_file(fabric_updater_mod),
                "size": fabric_updater_mod.stat().st_size,
                "category": "MOD",
                "mod_id": "om_pack_updater",
            }
        )

    overrides_dir = pack_dir / "overrides"
    artwork = tableware.build()
    files.append(
        {
            "path": f"resourcepacks/{tableware.NAME}",
            "url": f"{RELEASE_BASE}/download/{tag}/{tableware.NAME}",
            "algorithm": "sha256",
            "hash": _sha256_bytes(artwork),
            "size": len(artwork),
            "category": "RP",
        }
    )
    managed_configs: list[dict[str, Any]] = []
    for src in sorted(overrides_dir.rglob("*")):
        if not src.is_file() or src.name.startswith(".DS_Store"):
            continue
        rel = src.relative_to(overrides_dir).as_posix()
        if rel in PERSONAL_OVERRIDE_SKIP:
            continue
        data = _prepare_override_bytes(rel, src.read_bytes(), version)
        encoded_rel = "/".join(
            urllib.request.quote(part, safe="") for part in rel.split("/")
        )
        managed_configs.append(
            {
                "path": rel,
                "url": f"{RAW_OVERRIDES_BASE}/{encoded_rel}",
                "sha256": _sha256_bytes(data),
                "size": len(data),
                "policy": (
                    "always_sync" if rel in ALWAYS_SYNC_CONFIGS else "create_if_missing"
                ),
            }
        )

    changelog_file = pack_dir / "update-feed" / "versions" / version / "changelog.txt"
    changelog_text = (
        changelog_file.read_text(encoding="utf-8").strip()
        if changelog_file.exists()
        else f"# O-Machine Companion SMP v{version}\n"
    )
    # Strip markdown links cleanly for plain-text desktop changelog tab while keeping URLs readable.
    plain_changelog = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r"\1 (\2)", changelog_text)

    updater_meta: dict[str, Any] | None = None
    if updater_jar and updater_jar.is_file():
        updater_meta = {
            "filename": "om-client-updater.jar",
            "url": f"{RELEASE_BASE}/download/{tag}/om-client-updater.jar",
            "sha256": _sha256_file(updater_jar),
            "size": updater_jar.stat().st_size,
        }

    asset_mirrors: list[dict[str, str]] = []
    clean_mirror = asset_mirror_url.strip().rstrip("/")
    if clean_mirror:
        asset_mirrors.append(
            {
                "name": asset_mirror_name.strip() or "Domestic Asset Mirror",
                "base_url": clean_mirror,
                "layout": "auto",
            }
        )

    payload: dict[str, Any] = {
        "schema_version": 1,
        "pack_version": version,
        "minecraft_version": manifest["minecraft_version"],
        "fabric_loader": manifest["fabric_loader"],
        "name": manifest["name"],
        "release_url": f"{RELEASE_BASE}/tag/{tag}",
        "changelog_zh": plain_changelog,
        "changelog_en": plain_changelog,
        "asset_mirrors": asset_mirrors,
        "files": files,
        "managed_configs": managed_configs,
        "additive_options_resource_packs": _extract_default_file_resource_packs(
            overrides_dir / "options.txt"
        ),
        "retired_mod_ids": manifest.get("retired_mod_ids", []),
    }
    if updater_meta:
        payload["updater"] = updater_meta
    return payload


def build_mrpack(
    *,
    pack_dir: Path,
    manifest: dict[str, Any],
    output_dir: Path,
    cache_dir: Path,
    updater_jar: Path | None,
    fabric_updater_mod: Path | None,
    version_override: str | None = None,
) -> Path:
    version = version_override or manifest["pack_version"]
    mc_ver = manifest["minecraft_version"]
    mrpack_name = f"OMachine-Companion-SMP-{mc_ver}-v{version}.mrpack"
    out_path = output_dir / mrpack_name
    output_dir.mkdir(parents=True, exist_ok=True)

    index_payload = {
        "formatVersion": 1,
        "game": "minecraft",
        "versionId": version,
        "name": f"{manifest['name']} v{version}",
        "summary": manifest["summary"],
        "dependencies": {
            "minecraft": mc_ver,
            "fabric-loader": manifest["fabric_loader"],
        },
        "files": manifest["modrinth_files"],
    }

    overrides_dir = pack_dir / "overrides"
    override_files = sorted(
        p
        for p in overrides_dir.rglob("*")
        if p.is_file() and not p.name.startswith(".DS_Store")
    )

    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        _write_zip_entry(
            zf,
            "modrinth.index.json",
            (json.dumps(index_payload, indent=2, ensure_ascii=False) + "\n").encode(
                "utf-8"
            ),
        )
        _write_zip_entry(
            zf, f"overrides/resourcepacks/{tableware.NAME}", tableware.build()
        )
        for src in override_files:
            rel = src.relative_to(overrides_dir).as_posix()
            data = _prepare_override_bytes(rel, src.read_bytes(), version)
            _write_zip_entry(zf, f"overrides/{rel}", data)

        for mod in manifest.get("first_party_mods", []):
            jar_bytes = _download_verified(
                mod["url"],
                cache_dir / "first-party" / mod["filename"],
                expected_hash=mod["sha256"],
                algorithm="sha256",
            )
            if len(jar_bytes) != mod["size"]:
                raise ValueError(
                    f"Size mismatch for {mod['filename']}: expected {mod['size']}, got {len(jar_bytes)}"
                )
            _write_zip_entry(zf, f"overrides/mods/{mod['filename']}", jar_bytes)

        if fabric_updater_mod and fabric_updater_mod.is_file():
            _write_zip_entry(
                zf,
                f"overrides/mods/{fabric_updater_mod.name}",
                fabric_updater_mod.read_bytes(),
            )

        # Bundle first-party 1-click desktop updater right inside every fresh instance.
        updater_dir = pack_dir / "updater"
        if updater_jar and updater_jar.is_file():
            _write_zip_entry(
                zf, "overrides/om-client-updater.jar", updater_jar.read_bytes()
            )
            bat = updater_dir / "Update-Companion-SMP.bat"
            cmd = updater_dir / "Update-Companion-SMP.command"
            if bat.is_file():
                _write_zip_entry(
                    zf, "overrides/Update-Companion-SMP.bat", bat.read_bytes()
                )
            if cmd.is_file():
                _write_zip_entry(
                    zf,
                    "overrides/Update-Companion-SMP.command",
                    cmd.read_bytes(),
                    mode=0o755,
                )

    return out_path


def build_updater_bundle(
    *,
    pack_dir: Path,
    updater_jar: Path,
    output_dir: Path,
    version: str,
) -> Path:
    out_path = output_dir / "OMachine-Companion-SMP-Updater.zip"
    updater_dir = pack_dir / "updater"
    readme = (
        f"O-Machine Companion SMP 1.21.4 — One-Click Cross-Version Updater (v{version})\n"
        + "=" * 74
        + "\n\n"
        "[中文使用说明]\n"
        "1. 将本压缩包解压到任意位置（或直接解压进你的游戏实例目录）；\n"
        "2. 先关闭正在运行的 Minecraft 窗口；\n"
        "3. 双击运行：\n"
        "   - Windows：Update-Companion-SMP.bat\n"
        "   - macOS：Update-Companion-SMP.command（首次如遇系统拦截，右键 → 打开 即可）\n"
        "4. 自动识别 Prism / Modrinth App / HMCL / PCL2 实例，点击「立即一键更新」即可\n"
        "   从任意旧版本（v2.0 ~ v2.5+）一步直达最新版！\n"
        "   * 绝不覆盖个人按键/画质设置、服务器列表、Xaero 地图、DH 缓存、语音 API Key 与自装 Mod。\n\n"
        "[English Instructions]\n"
        "1. Extract anywhere (or directly into your Minecraft instance folder).\n"
        "2. Close Minecraft if it is currently running.\n"
        "3. Double-click Update-Companion-SMP.bat (Windows) or Update-Companion-SMP.command (macOS).\n"
        "4. Confirm the detected instance and click 'Update Now' to reconcile from any version\n"
        "   straight to latest with parallel SHA-512 verified downloads & Range resume.\n"
    )
    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        _write_zip_entry(zf, "om-client-updater.jar", updater_jar.read_bytes())
        bat = updater_dir / "Update-Companion-SMP.bat"
        cmd = updater_dir / "Update-Companion-SMP.command"
        if bat.is_file():
            _write_zip_entry(zf, "Update-Companion-SMP.bat", bat.read_bytes())
        if cmd.is_file():
            _write_zip_entry(
                zf, "Update-Companion-SMP.command", cmd.read_bytes(), mode=0o755
            )
        _write_zip_entry(zf, "README-UPDATE.txt", readme.encode("utf-8"))
    return out_path


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Build O-Machine Companion SMP .mrpack, universal 1-click updater bundle, and release index."
    )
    parser.add_argument(
        "--pack-dir",
        type=Path,
        default=Path(__file__).resolve().parent.parent,
        help="Path to bodies/minecraft/client-pack",
    )
    parser.add_argument(
        "--output",
        type=Path,
        required=True,
        help="Output directory for .mrpack, updater bundle, latest-index.json, and SHA256SUMS.txt",
    )
    parser.add_argument(
        "--cache-dir",
        type=Path,
        default=Path(
            os.environ.get(
                "OMACHINE_CLIENT_PACK_CACHE", "/tmp/omachine-client-pack-cache"
            )
        ),
        help="Local download cache directory for first-party JARs",
    )
    parser.add_argument(
        "--updater-jar",
        type=Path,
        default=None,
        help="Path to compiled plugins/client-updater/build/libs/om-client-updater.jar",
    )
    parser.add_argument(
        "--fabric-updater-mod",
        type=Path,
        default=None,
        help="Path to compiled plugins/fabric-pack-updater/build/libs/om-pack-updater-*.jar",
    )
    parser.add_argument(
        "--asset-mirror-url",
        type=str,
        default=os.environ.get("OMACHINE_ASSET_MIRROR_BASE_URL", ""),
        help="Optional content-addressed domestic OSS/COS/R2 mirror base URL",
    )
    parser.add_argument(
        "--asset-mirror-name",
        type=str,
        default=os.environ.get("OMACHINE_ASSET_MIRROR_NAME", "Domestic Asset Mirror"),
        help="Display name for optional asset mirror",
    )
    parser.add_argument(
        "--write-repo-index",
        action="store_true",
        help="Also write generated latest-index.json into update-feed/latest-index.json",
    )
    parser.add_argument(
        "--version",
        type=str,
        default=None,
        help="Optional release version override (defaults to client.manifest.json pack_version)",
    )
    args = parser.parse_args()

    manifest_path = args.pack_dir / "client.manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    version = args.version or manifest["pack_version"]

    updater_jar = args.updater_jar
    if updater_jar is None:
        default_jar = (
            args.pack_dir.parents[2]
            / "plugins"
            / "client-updater"
            / "build"
            / "libs"
            / "om-client-updater.jar"
        )
        if default_jar.is_file():
            updater_jar = default_jar

    fabric_updater_mod = args.fabric_updater_mod
    if fabric_updater_mod is None:
        fabric_libs = (
            args.pack_dir.parents[2]
            / "plugins"
            / "fabric-pack-updater"
            / "build"
            / "libs"
        )
        if fabric_libs.is_dir():
            candidates = sorted(
                p
                for p in fabric_libs.glob("om-pack-updater-*.jar")
                if not p.name.endswith(("-sources.jar", "-dev.jar"))
            )
            if candidates:
                fabric_updater_mod = candidates[-1]

    args.output.mkdir(parents=True, exist_ok=True)
    artifacts: list[Path] = []

    mrpack = build_mrpack(
        pack_dir=args.pack_dir,
        manifest=manifest,
        output_dir=args.output,
        cache_dir=args.cache_dir,
        updater_jar=updater_jar,
        fabric_updater_mod=fabric_updater_mod,
        version_override=version,
    )
    artifacts.append(mrpack)
    artwork = args.output / tableware.NAME
    artwork.write_bytes(tableware.build())
    artifacts.append(artwork)
    print(f"[build-pack] built {mrpack.name} ({mrpack.stat().st_size / 1024:.1f} KiB)")

    if fabric_updater_mod and fabric_updater_mod.is_file():
        out_mod = args.output / fabric_updater_mod.name
        out_mod.write_bytes(fabric_updater_mod.read_bytes())
        artifacts.append(out_mod)
        print(
            f"[build-pack] staged {out_mod.name} ({out_mod.stat().st_size / 1024:.1f} KiB)"
        )

    if updater_jar and updater_jar.is_file():
        updater_zip = build_updater_bundle(
            pack_dir=args.pack_dir,
            updater_jar=updater_jar,
            output_dir=args.output,
            version=version,
        )
        artifacts.append(updater_zip)
        print(
            f"[build-pack] built {updater_zip.name} ({updater_zip.stat().st_size / 1024:.1f} KiB)"
        )
        standalone_jar = args.output / "om-client-updater.jar"
        standalone_jar.write_bytes(updater_jar.read_bytes())
        artifacts.append(standalone_jar)

    index_payload = build_release_index(
        pack_dir=args.pack_dir,
        manifest=manifest,
        version=version,
        updater_jar=updater_jar,
        fabric_updater_mod=fabric_updater_mod,
        asset_mirror_url=args.asset_mirror_url,
        asset_mirror_name=args.asset_mirror_name,
    )
    index_json = json.dumps(index_payload, indent=2, ensure_ascii=False) + "\n"
    out_index = args.output / "latest-index.json"
    out_index.write_text(index_json, encoding="utf-8")
    artifacts.append(out_index)
    print(
        f"[build-pack] wrote {out_index.name} "
        f"(files={len(index_payload['files'])}, configs={len(index_payload['managed_configs'])})"
    )

    if args.write_repo_index:
        repo_index = args.pack_dir / "update-feed" / "latest-index.json"
        repo_index.parent.mkdir(parents=True, exist_ok=True)
        repo_index.write_text(index_json, encoding="utf-8")
        print(f"[build-pack] synced {repo_index}")

    sums_lines = [f"{_sha256_file(p)}  {p.name}" for p in artifacts]
    sums_path = args.output / "SHA256SUMS.txt"
    sums_path.write_text("\n".join(sums_lines) + "\n", encoding="utf-8")
    print(f"[build-pack] wrote {sums_path.name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
