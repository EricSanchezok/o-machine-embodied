#!/usr/bin/env python3
"""Zero-dependency S3 / Aliyun OSS / Tencent COS / Cloudflare R2 content-addressed mirror sync.

Mirrors heavy managed assets from `latest-index.json` into a public-read object storage bucket at
immutable content-addressed keys:

    <prefix>/<algorithm>/<hash>

Because keys are addressed strictly by cryptographic hash (e.g. Modrinth SHA-512), assets are
deduplicated forever across all pack versions and remain 100% zero-trust: `om-client-updater.jar`
still verifies every downloaded byte against the official SHA-512/SHA-256 and automatically falls
back to official upstream URLs on any error or mismatch.

Compatible with any S3-compatible endpoint (AWS SigV4):
  - Aliyun OSS (S3-compatible endpoint: `https://oss-cn-shanghai.aliyuncs.com` or bucket virtual host)
  - Tencent COS (`https://cos.ap-shanghai.myqcloud.com`)
  - Cloudflare R2 (`https://<accountid>.r2.cloudflarestorage.com`)
  - MinIO / AWS S3

Environment variables (read only when invoking this script; never committed to Git):
  OMACHINE_MIRROR_S3_ENDPOINT      e.g. https://oss-cn-shanghai.aliyuncs.com
  OMACHINE_MIRROR_S3_REGION        e.g. oss-cn-shanghai (or auto for R2)
  OMACHINE_MIRROR_S3_BUCKET        e.g. my-companion-smp-mirror
  OMACHINE_MIRROR_S3_PREFIX        optional key prefix (default: companion-smp)
  OMACHINE_MIRROR_S3_ACCESS_KEY    S3/OSS access key ID
  OMACHINE_MIRROR_S3_SECRET_KEY    S3/OSS secret access key
  OMACHINE_MIRROR_S3_PATH_STYLE    "1" to force path-style URLs (default: virtual-hosted for OSS/S3)
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import hmac
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

USER_AGENT = "o-machine-asset-mirror-sync/1.0 (+https://github.com/EricSanchezok/o-machine-embodied)"


def _hmac_sha256(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _verify_hash(data: bytes, algorithm: str, expected: str) -> bool:
    algo = algorithm.lower()
    if algo == "sha512":
        actual = hashlib.sha512(data).hexdigest()
    elif algo == "sha256":
        actual = hashlib.sha256(data).hexdigest()
    else:
        raise ValueError(f"Unsupported hash algorithm: {algorithm}")
    return actual.lower() == expected.lower()


def _build_s3_request(
    *,
    method: str,
    endpoint: str,
    region: str,
    bucket: str,
    key: str,
    access_key: str,
    secret_key: str,
    path_style: bool,
    payload: bytes = b"",
    extra_headers: dict[str, str] | None = None,
) -> urllib.request.Request:
    parsed = urllib.parse.urlparse(endpoint.rstrip("/"))
    scheme = parsed.scheme or "https"
    netloc = parsed.netloc
    encoded_key = "/".join(
        urllib.parse.quote(p, safe="") for p in key.lstrip("/").split("/")
    )

    if path_style:
        host = netloc
        canonical_uri = f"/{urllib.parse.quote(bucket, safe='')}/{encoded_key}"
    else:
        host = f"{bucket}.{netloc}"
        canonical_uri = f"/{encoded_key}"

    url = f"{scheme}://{host}{canonical_uri}"
    now = dt.datetime.now(dt.UTC)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = now.strftime("%Y%m%d")
    payload_hash = _sha256_hex(payload)

    headers: dict[str, str] = {
        "host": host,
        "x-amz-content-sha256": payload_hash,
        "x-amz-date": amz_date,
    }
    if extra_headers:
        for k, v in extra_headers.items():
            headers[k.lower()] = v.strip()

    signed_keys = sorted(headers.keys())
    canonical_headers = "".join(f"{k}:{headers[k]}\n" for k in signed_keys)
    signed_headers = ";".join(signed_keys)
    canonical_request = f"{method.upper()}\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    credential_scope = f"{date_stamp}/{region}/s3/aws4_request"
    string_to_sign = (
        f"AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n"
        f"{_sha256_hex(canonical_request.encode('utf-8'))}"
    )

    k_date = _hmac_sha256(("AWS4" + secret_key).encode("utf-8"), date_stamp)
    k_region = _hmac_sha256(k_date, region)
    k_service = _hmac_sha256(k_region, "s3")
    k_signing = _hmac_sha256(k_service, "aws4_request")
    signature = hmac.new(
        k_signing, string_to_sign.encode("utf-8"), hashlib.sha256
    ).hexdigest()

    auth_header = (
        f"AWS4-HMAC-SHA256 Credential={access_key}/{credential_scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )

    req_headers = {
        "User-Agent": USER_AGENT,
        "Authorization": auth_header,
        "x-amz-content-sha256": payload_hash,
        "x-amz-date": amz_date,
    }
    if extra_headers:
        req_headers.update(extra_headers)
    return urllib.request.Request(
        url,
        data=payload if method.upper() == "PUT" else None,
        headers=req_headers,
        method=method.upper(),
    )


def _object_exists(
    *,
    endpoint: str,
    region: str,
    bucket: str,
    key: str,
    access_key: str,
    secret_key: str,
    path_style: bool,
) -> bool:
    req = _build_s3_request(
        method="HEAD",
        endpoint=endpoint,
        region=region,
        bucket=bucket,
        key=key,
        access_key=access_key,
        secret_key=secret_key,
        path_style=path_style,
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return 200 <= resp.status < 300
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return False
        raise


def _upload_object(
    *,
    endpoint: str,
    region: str,
    bucket: str,
    key: str,
    payload: bytes,
    access_key: str,
    secret_key: str,
    path_style: bool,
) -> None:
    req = _build_s3_request(
        method="PUT",
        endpoint=endpoint,
        region=region,
        bucket=bucket,
        key=key,
        access_key=access_key,
        secret_key=secret_key,
        path_style=path_style,
        payload=payload,
        extra_headers={
            "Content-Type": "application/octet-stream",
            "Cache-Control": "public, max-age=31536000, immutable",
        },
    )
    with urllib.request.urlopen(req, timeout=300) as resp:
        if not (200 <= resp.status < 300):
            raise RuntimeError(f"PUT {key} failed with HTTP {resp.status}")


def _download_upstream(url: str, algorithm: str, expected_hash: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=300) as resp:
        data = resp.read()
    if not _verify_hash(data, algorithm, expected_hash):
        raise ValueError(
            f"Upstream checksum mismatch for {url} (expected {algorithm}={expected_hash[:12]}...)"
        )
    return data


def sync_index_to_mirror(
    *,
    index_path: Path,
    min_size_bytes: int,
    endpoint: str,
    region: str,
    bucket: str,
    prefix: str,
    access_key: str,
    secret_key: str,
    path_style: bool,
    dry_run: bool,
) -> tuple[int, int]:
    index: dict[str, Any] = json.loads(index_path.read_text(encoding="utf-8"))
    files = index.get("files", [])
    clean_prefix = prefix.strip("/")
    uploaded = 0
    skipped = 0

    for item in files:
        size = int(item.get("size", 0))
        if size < min_size_bytes:
            continue
        algo = str(item.get("algorithm", "")).lower()
        digest = str(item.get("hash", "")).lower()
        url = str(item.get("url", ""))
        rel = str(item.get("path", ""))
        if algo not in ("sha512", "sha256") or not digest or not url:
            continue

        key = f"{clean_prefix}/{algo}/{digest}" if clean_prefix else f"{algo}/{digest}"
        if dry_run:
            print(
                f"[sync-mirror] DRY-RUN would mirror {rel} ({size / 1048576:.1f} MiB) -> {key}"
            )
            uploaded += 1
            continue

        if _object_exists(
            endpoint=endpoint,
            region=region,
            bucket=bucket,
            key=key,
            access_key=access_key,
            secret_key=secret_key,
            path_style=path_style,
        ):
            print(f"[sync-mirror] SKIP (exists) {rel} -> {key}")
            skipped += 1
            continue

        print(f"[sync-mirror] FETCH & UPLOAD {rel} ({size / 1048576:.1f} MiB) -> {key}")
        data = _download_upstream(url, algo, digest)
        _upload_object(
            endpoint=endpoint,
            region=region,
            bucket=bucket,
            key=key,
            payload=data,
            access_key=access_key,
            secret_key=secret_key,
            path_style=path_style,
        )
        uploaded += 1

    return uploaded, skipped


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Mirror heavy Companion SMP assets to an S3/OSS/COS/R2 content-addressed bucket."
    )
    parser.add_argument(
        "--index",
        type=Path,
        default=Path(__file__).resolve().parent.parent
        / "update-feed"
        / "latest-index.json",
        help="Path to latest-index.json",
    )
    parser.add_argument(
        "--min-size-mb",
        type=float,
        default=5.0,
        help="Minimum asset size in MiB to mirror (default 5.0; pass 0 for all files)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print planned uploads without touching S3/OSS",
    )
    args = parser.parse_args()

    endpoint = os.environ.get("OMACHINE_MIRROR_S3_ENDPOINT", "").strip()
    region = os.environ.get("OMACHINE_MIRROR_S3_REGION", "auto").strip()
    bucket = os.environ.get("OMACHINE_MIRROR_S3_BUCKET", "").strip()
    prefix = os.environ.get("OMACHINE_MIRROR_S3_PREFIX", "companion-smp").strip()
    access_key = os.environ.get("OMACHINE_MIRROR_S3_ACCESS_KEY", "").strip()
    secret_key = os.environ.get("OMACHINE_MIRROR_S3_SECRET_KEY", "").strip()
    path_style = os.environ.get("OMACHINE_MIRROR_S3_PATH_STYLE", "0").strip() == "1"

    if not args.dry_run and not (endpoint and bucket and access_key and secret_key):
        print(
            "[sync-mirror] Missing OMACHINE_MIRROR_S3_{ENDPOINT,BUCKET,ACCESS_KEY,SECRET_KEY}; skipping.",
            file=sys.stderr,
        )
        return 2

    uploaded, skipped = sync_index_to_mirror(
        index_path=args.index,
        min_size_bytes=int(max(0.0, args.min_size_mb) * 1024 * 1024),
        endpoint=endpoint or "https://oss-cn-shanghai.aliyuncs.com",
        region=region,
        bucket=bucket or "dry-run-bucket",
        prefix=prefix,
        access_key=access_key,
        secret_key=secret_key,
        path_style=path_style,
        dry_run=args.dry_run,
    )
    print(f"[sync-mirror] Done (uploaded={uploaded}, skipped={skipped}).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
