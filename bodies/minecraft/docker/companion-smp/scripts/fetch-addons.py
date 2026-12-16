#!/usr/bin/env python3
"""Download and cryptographically verify Paper + pinned Modrinth addons.

Standard-library only so it runs inside minimal Docker runtimes and on
any host without installing Python packages.

Supports incremental SHA-256 / SHA-512 caching in the destination directory
(zero network traffic when hashes already match) and an optional Modrinth CDN
base URL override (`--modrinth-cdn` / `OMACHINE_MODRINTH_CDN`) while always
enforcing exact cryptographic checksum verification against the manifest.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

USER_AGENT = "o-machine-embodied-companion-smp/2.2 (+https://github.com/EricSanchezok/o-machine-embodied)"
DEFAULT_MODRINTH_CDN = "https://cdn.modrinth.com"


def _hash_file(path: Path, algorithm: str) -> str:
    digest = hashlib.new(algorithm)
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 64), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _rewrite_url(url: str, modrinth_cdn: str) -> str:
    cdn = modrinth_cdn.strip().rstrip("/")
    if not cdn or cdn == DEFAULT_MODRINTH_CDN:
        return url
    if url.startswith(DEFAULT_MODRINTH_CDN + "/"):
        return cdn + url[len(DEFAULT_MODRINTH_CDN) :]
    return url


def _download_verified(
    *,
    label: str,
    url: str,
    dest: Path,
    expected_hash: str,
    algorithm: str,
    retries: int,
    timeout: float,
) -> tuple[str, int, bool]:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and _hash_file(dest, algorithm) == expected_hash:
        return (label, dest.stat().st_size, True)

    tmp_path = dest.with_suffix(dest.suffix + ".part")
    last_error: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with (
                urllib.request.urlopen(req, timeout=timeout) as resp,
                tmp_path.open("wb") as out,
            ):
                while True:
                    block = resp.read(1024 * 64)
                    if not block:
                        break
                    out.write(block)
            actual = _hash_file(tmp_path, algorithm)
            if actual != expected_hash:
                tmp_path.unlink(missing_ok=True)
                raise ValueError(
                    f"checksum mismatch for {label}: expected {algorithm}={expected_hash[:16]}..., got {actual[:16]}..."
                )
            tmp_path.replace(dest)
            return (label, dest.stat().st_size, False)
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
            last_error = exc
            tmp_path.unlink(missing_ok=True)
            if attempt < retries:
                time.sleep(min(2.0 * attempt, 8.0))
    raise RuntimeError(
        f"failed to fetch {label} after {retries} attempts: {last_error}"
    )


def _build_jobs(
    manifest: dict[str, Any], output_dir: Path, modrinth_cdn: str
) -> list[dict[str, Any]]:
    paper = manifest["paper"]
    jobs: list[dict[str, Any]] = [
        {
            "label": f"paper:{paper['filename']}",
            "url": paper["url"],
            "dest": output_dir / "server" / paper["filename"],
            "expected_hash": paper["sha256"],
            "algorithm": "sha256",
        }
    ]
    for entry in manifest["datapacks"]:
        jobs.append(
            {
                "label": f"datapack:{entry['install_filename']}",
                "url": _rewrite_url(entry["url"], modrinth_cdn),
                "dest": output_dir / "datapacks" / entry["install_filename"],
                "expected_hash": entry["sha512"],
                "algorithm": "sha512",
            }
        )
    for entry in manifest["plugins"]:
        jobs.append(
            {
                "label": f"plugin:{entry['install_filename']}",
                "url": _rewrite_url(entry["url"], modrinth_cdn),
                "dest": output_dir / "plugins" / entry["install_filename"],
                "expected_hash": entry["sha512"],
                "algorithm": "sha512",
            }
        )
    for entry in manifest.get("server_assets", []):
        jobs.append(
            {
                "label": f"asset:{entry['id']}",
                "url": _rewrite_url(entry["url"], modrinth_cdn),
                "dest": output_dir / "assets" / entry["cache_filename"],
                "expected_hash": entry["sha512"],
                "algorithm": "sha512",
            }
        )
    return jobs


def _extract_server_assets(manifest: dict[str, Any], output_dir: Path) -> None:
    grouped: dict[str, list[str]] = {}
    for entry in manifest.get("server_assets", []):
        archive = output_dir / "assets" / entry["cache_filename"]
        prefix = str(entry["extract_prefix"])
        suffix = str(entry.get("extract_suffix", ""))
        target_dir = str(entry["target_dir"]).strip("/")
        dest_dir = output_dir / target_dir
        dest_dir.mkdir(parents=True, exist_ok=True)
        extracted = grouped.setdefault(target_dir, [])
        with zipfile.ZipFile(archive) as zf:
            for member in sorted(zf.namelist()):
                if not member.startswith(prefix) or member.endswith("/"):
                    continue
                if suffix and not member.endswith(suffix):
                    continue
                basename = Path(member).name
                if not basename or basename in {".", ".."}:
                    continue
                payload = zf.read(member)
                out_file = dest_dir / basename
                if not out_file.exists() or out_file.read_bytes() != payload:
                    out_file.write_bytes(payload)
                if basename not in extracted:
                    extracted.append(basename)
    for target_dir, names in grouped.items():
        (output_dir / f"{target_dir}.list").write_text(
            "\n".join(sorted(names)) + "\n",
            encoding="utf-8",
        )


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Fetch and cryptographically verify pinned Paper + Modrinth addons."
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        default=Path("addons.manifest.json"),
        help="Path to addons.manifest.json",
    )
    parser.add_argument(
        "--output",
        type=Path,
        required=True,
        help="Destination cache directory (creates server/, plugins/, datapacks/)",
    )
    parser.add_argument(
        "--first-party-dir",
        type=Path,
        default=None,
        help="Optional directory of pre-built first-party JARs to include in plugins.list",
    )
    parser.add_argument(
        "--modrinth-cdn",
        type=str,
        default=os.environ.get("OMACHINE_MODRINTH_CDN", ""),
        help="Optional Modrinth CDN base URL mirror (SHA-512 verification is always enforced)",
    )
    parser.add_argument(
        "--workers", type=int, default=6, help="Parallel download worker count"
    )
    parser.add_argument("--retries", type=int, default=4, help="Retries per artifact")
    parser.add_argument(
        "--timeout", type=float, default=60.0, help="Per-request timeout seconds"
    )
    args = parser.parse_args()

    manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    jobs = _build_jobs(manifest, args.output, args.modrinth_cdn)
    cdn_note = (
        f" (mirror={args.modrinth_cdn.strip().rstrip('/')})"
        if args.modrinth_cdn.strip()
        else ""
    )
    print(
        f"[fetch-addons] verifying {len(jobs)} pinned artifacts in {args.output}{cdn_note} ..."
    )

    total_bytes = 0
    cached_count = 0
    downloaded_count = 0
    failed: list[str] = []
    with concurrent.futures.ThreadPoolExecutor(
        max_workers=max(1, args.workers)
    ) as pool:
        future_map = {
            pool.submit(
                _download_verified,
                label=job["label"],
                url=job["url"],
                dest=job["dest"],
                expected_hash=job["expected_hash"],
                algorithm=job["algorithm"],
                retries=args.retries,
                timeout=args.timeout,
            ): job["label"]
            for job in jobs
        }
        for future in concurrent.futures.as_completed(future_map):
            label = future_map[future]
            try:
                _, size, cached = future.result()
                total_bytes += size
                if cached:
                    cached_count += 1
                else:
                    downloaded_count += 1
                    print(f"  [fetched] {label} ({size / 1024:.1f} KiB)")
            except Exception as exc:  # noqa: BLE001
                failed.append(f"{label}: {exc}")
                print(f"  [FAIL] {label}: {exc}", file=sys.stderr)

    if failed:
        print(f"[fetch-addons] {len(failed)} download(s) failed.", file=sys.stderr)
        return 1

    plugin_names = [entry["install_filename"] for entry in manifest["plugins"]]
    if args.first_party_dir and args.first_party_dir.exists():
        for jar in sorted(args.first_party_dir.glob("*.jar")):
            if jar.name not in plugin_names:
                plugin_names.append(jar.name)

    (args.output / "plugins.list").write_text(
        "\n".join(plugin_names) + "\n",
        encoding="utf-8",
    )
    (args.output / "datapacks.list").write_text(
        "\n".join(entry["install_filename"] for entry in manifest["datapacks"]) + "\n",
        encoding="utf-8",
    )
    _extract_server_assets(manifest, args.output)
    print(
        f"[fetch-addons] OK: {len(jobs)} artifacts verified "
        f"({cached_count} cached, {downloaded_count} downloaded, "
        f"{total_bytes / (1024 * 1024):.1f} MiB total)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
