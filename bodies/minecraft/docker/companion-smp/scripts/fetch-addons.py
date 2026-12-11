#!/usr/bin/env python3
"""Download and cryptographically verify Paper + pinned Modrinth addons.

Standard-library only so it runs inside minimal Docker build stages and on
any host without installing Python packages.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

USER_AGENT = "o-machine-embodied-companion-smp/1.0 (+https://github.com/EricSanchezok/o-machine-embodied)"


def _hash_file(path: Path, algorithm: str) -> str:
    digest = hashlib.new(algorithm)
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 64), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _download_verified(
    *,
    label: str,
    url: str,
    dest: Path,
    expected_hash: str,
    algorithm: str,
    retries: int,
    timeout: float,
) -> tuple[str, int]:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and _hash_file(dest, algorithm) == expected_hash:
        return (label, dest.stat().st_size)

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
            return (label, dest.stat().st_size)
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
            last_error = exc
            tmp_path.unlink(missing_ok=True)
            if attempt < retries:
                time.sleep(min(2.0 * attempt, 8.0))
    raise RuntimeError(
        f"failed to fetch {label} after {retries} attempts: {last_error}"
    )


def _build_jobs(manifest: dict[str, Any], output_dir: Path) -> list[dict[str, Any]]:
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
                "url": entry["url"],
                "dest": output_dir / "datapacks" / entry["install_filename"],
                "expected_hash": entry["sha512"],
                "algorithm": "sha512",
            }
        )
    for entry in manifest["plugins"]:
        jobs.append(
            {
                "label": f"plugin:{entry['install_filename']}",
                "url": entry["url"],
                "dest": output_dir / "plugins" / entry["install_filename"],
                "expected_hash": entry["sha512"],
                "algorithm": "sha512",
            }
        )
    return jobs


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Fetch and verify pinned Paper + Modrinth addons."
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
        help="Destination directory (creates server/, plugins/, datapacks/)",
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
    jobs = _build_jobs(manifest, args.output)
    print(
        f"[fetch-addons] fetching {len(jobs)} verified artifacts into {args.output} ..."
    )

    total_bytes = 0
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
                _, size = future.result()
                total_bytes += size
                print(f"  [ok] {label} ({size / 1024:.1f} KiB)")
            except Exception as exc:  # noqa: BLE001
                failed.append(f"{label}: {exc}")
                print(f"  [FAIL] {label}: {exc}", file=sys.stderr)

    if failed:
        print(f"[fetch-addons] {len(failed)} download(s) failed.", file=sys.stderr)
        return 1

    # Write deterministic managed-file lists so runtime entrypoint cleans stale managed artifacts only.
    (args.output / "plugins.list").write_text(
        "\n".join(entry["install_filename"] for entry in manifest["plugins"]) + "\n",
        encoding="utf-8",
    )
    (args.output / "datapacks.list").write_text(
        "\n".join(entry["install_filename"] for entry in manifest["datapacks"]) + "\n",
        encoding="utf-8",
    )
    print(
        f"[fetch-addons] OK: {len(jobs)} artifacts verified ({total_bytes / (1024 * 1024):.1f} MiB total)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
