#!/usr/bin/env python3
"""Deterministic builder for the O-Machine Companion SMP Fabric 1.21.4 client pack.

Builds:
  1. `OMachine-Companion-SMP-<mc>-v<ver>.mrpack` (compatible with Prism Launcher,
     Modrinth App, HMCL, and PCL2 — zero binary JARs committed to Git; first-party
     MIT mods like `mc-voice-input` are fetched and SHA-256 verified at build time).
  2. Optional `--diff-from <prev-client.manifest.json>` thin upgrade patch `.zip`
     containing only added/changed mods and non-personal configs (never overwrites
     `options.txt`, `servers.dat`, or `xaero/` map data).
  3. `SHA256SUMS.txt` covering every emitted artifact.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

USER_AGENT = "o-machine-embodied-client-pack/2.2 (+https://github.com/EricSanchezok/o-machine-embodied)"
FIXED_ZIP_TIME = (2026, 1, 1, 0, 0, 0)
PERSONAL_OVERRIDE_SKIP = {"options.txt", "servers.dat"}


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


def _write_zip_entry(zf: zipfile.ZipFile, arcname: str, data: bytes) -> None:
    info = zipfile.ZipInfo(filename=arcname, date_time=FIXED_ZIP_TIME)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = 0o644 << 16
    zf.writestr(info, data)


def build_mrpack(
    *,
    pack_dir: Path,
    manifest: dict[str, Any],
    output_dir: Path,
    cache_dir: Path,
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
        for src in override_files:
            rel = src.relative_to(overrides_dir).as_posix()
            _write_zip_entry(zf, f"overrides/{rel}", src.read_bytes())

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

    return out_path


def build_diff_patch(
    *,
    pack_dir: Path,
    prev_manifest: dict[str, Any],
    curr_manifest: dict[str, Any],
    output_dir: Path,
    cache_dir: Path,
    version_override: str | None = None,
) -> Path | None:
    prev_ver = prev_manifest["pack_version"]
    curr_ver = version_override or curr_manifest["pack_version"]
    mc_ver = curr_manifest["minecraft_version"]

    prev_modrinth = {
        f["path"]: f["hashes"]["sha512"] for f in prev_manifest["modrinth_files"]
    }
    curr_modrinth = {f["path"]: f for f in curr_manifest["modrinth_files"]}
    added_or_changed = [
        entry
        for path, entry in sorted(curr_modrinth.items())
        if prev_modrinth.get(path) != entry["hashes"]["sha512"]
    ]
    removed_paths = sorted(set(prev_modrinth) - set(curr_modrinth))

    prev_fp = {
        m["filename"]: m["sha256"] for m in prev_manifest.get("first_party_mods", [])
    }
    changed_fp = [
        m
        for m in curr_manifest.get("first_party_mods", [])
        if prev_fp.get(m["filename"]) != m["sha256"]
    ]

    if not added_or_changed and not changed_fp and not removed_paths:
        return None

    patch_name = f"OMachine-Companion-SMP-{mc_ver}-patch-v{prev_ver}-to-v{curr_ver}.zip"
    out_path = output_dir / patch_name

    notes = [
        f"O-Machine Companion SMP {mc_ver} — Upgrade Patch v{prev_ver} -> v{curr_ver}",
        "=" * 68,
        "",
        "Extract this zip directly into your existing Minecraft instance folder",
        "(the folder containing `mods/`, `config/`, `shaderpacks/`).",
        "Safe by design: NEVER overwrites `options.txt`, `servers.dat`, or `xaero/` maps.",
        "",
    ]
    if added_or_changed or changed_fp:
        notes.append("Added / Updated:")
        for entry in added_or_changed:
            notes.append(f"  + {entry['path']}")
        for mod in changed_fp:
            notes.append(f"  + mods/{mod['filename']}")
        notes.append("")
    if removed_paths:
        notes.append("Please delete these superseded files from your instance folder:")
        for r in removed_paths:
            notes.append(f"  - {r}")
        notes.append("")

    overrides_dir = pack_dir / "overrides"
    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for entry in added_or_changed:
            raw = _download_verified(
                entry["downloads"][0],
                cache_dir / "modrinth" / entry["path"],
                expected_hash=entry["hashes"]["sha512"],
                algorithm="sha512",
            )
            _write_zip_entry(zf, entry["path"], raw)

        for mod in changed_fp:
            raw = _download_verified(
                mod["url"],
                cache_dir / "first-party" / mod["filename"],
                expected_hash=mod["sha256"],
                algorithm="sha256",
            )
            _write_zip_entry(zf, f"mods/{mod['filename']}", raw)

        # Include non-personal config overrides so updated voice/emote/shader defaults apply cleanly.
        for src in sorted(overrides_dir.rglob("*")):
            if not src.is_file() or src.name.startswith(".DS_Store"):
                continue
            rel = src.relative_to(overrides_dir).as_posix()
            if rel in PERSONAL_OVERRIDE_SKIP:
                continue
            _write_zip_entry(zf, rel, src.read_bytes())

        _write_zip_entry(
            zf, "README-UPGRADE.txt", ("\n".join(notes) + "\n").encode("utf-8")
        )

    return out_path


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Build O-Machine Companion SMP .mrpack (and optional diff upgrade patch)."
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
        help="Output directory for .mrpack, optional patch .zip, and SHA256SUMS.txt",
    )
    parser.add_argument(
        "--cache-dir",
        type=Path,
        default=Path(
            os.environ.get(
                "OMACHINE_CLIENT_PACK_CACHE", "/tmp/omachine-client-pack-cache"
            )
        ),
        help="Local download cache directory for first-party & diff-patch JARs",
    )
    parser.add_argument(
        "--version",
        type=str,
        default=None,
        help="Optional release version override (defaults to client.manifest.json pack_version)",
    )
    parser.add_argument(
        "--diff-from",
        type=Path,
        default=None,
        help="Optional path to a previous client.manifest.json to also emit a thin upgrade patch .zip",
    )
    args = parser.parse_args()

    manifest_path = args.pack_dir / "client.manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    artifacts: list[Path] = []
    mrpack = build_mrpack(
        pack_dir=args.pack_dir,
        manifest=manifest,
        output_dir=args.output,
        cache_dir=args.cache_dir,
        version_override=args.version,
    )
    artifacts.append(mrpack)
    print(f"[build-pack] built {mrpack.name} ({mrpack.stat().st_size / 1024:.1f} KiB)")

    if args.diff_from:
        prev_manifest = json.loads(args.diff_from.read_text(encoding="utf-8"))
        patch = build_diff_patch(
            pack_dir=args.pack_dir,
            prev_manifest=prev_manifest,
            curr_manifest=manifest,
            output_dir=args.output,
            cache_dir=args.cache_dir,
            version_override=args.version,
        )
        if patch:
            artifacts.append(patch)
            print(
                f"[build-pack] built {patch.name} ({patch.stat().st_size / (1024 * 1024):.2f} MiB)"
            )
        else:
            print(
                "[build-pack] no mod changes vs previous manifest; skipped diff patch."
            )

    sums_lines = [f"{_sha256_file(p)}  {p.name}" for p in artifacts]
    sums_path = args.output / "SHA256SUMS.txt"
    sums_path.write_text("\n".join(sums_lines) + "\n", encoding="utf-8")
    print(f"[build-pack] wrote {sums_path.name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
