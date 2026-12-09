"""Zero-Base64 `OMBF` v1 binary media frame codec.

Byte-for-byte compatible with `o-machine/extensions/embodied/src/body/transport/frame.rs`:

    [0..4]   magic       = b"OMBF"
    [4]      version     = 1 (uint8)
    [5]      media_kind  = MediaKindByte (uint8)
    [6..8]   header_len  = big-endian uint16
    [8..8+H] header_json = UTF-8 JSON MediaFrameHeader
    [8+H..]  payload     = raw binary bytes (<= 16 MiB)
"""

from __future__ import annotations

import json
import struct
from dataclasses import dataclass
from enum import IntEnum

from pydantic import BaseModel

from om_body_sdk.contract import MAX_MEDIA_FRAME_BYTES

OMBF_MAGIC = b"OMBF"
OMBF_VERSION = 1
_FIXED_HEADER_STRUCT = struct.Struct(">4sBBH")


class MediaKindByte(IntEnum):
    IMAGE = 1
    AUDIO = 2
    POINT_CLOUD = 3
    DEPTH = 4
    CUSTOM = 255


class MediaFrameHeader(BaseModel):
    frame_id: str
    stream_id: str
    sequence: int
    timestamp_ms: int
    mime: str
    width: int | None = None
    height: int | None = None


@dataclass(frozen=True, slots=True)
class DecodedMediaFrame:
    media_kind: MediaKindByte
    header: MediaFrameHeader
    payload: bytes


def encode_ombf_frame(
    media_kind: MediaKindByte,
    header: MediaFrameHeader,
    payload: bytes,
) -> bytes:
    """Encodes a media payload and header into an `OMBF` v1 binary WebSocket frame."""
    if len(payload) > MAX_MEDIA_FRAME_BYTES:
        raise ValueError(
            f"OMBF payload length {len(payload)} exceeds MAX_MEDIA_FRAME_BYTES "
            f"({MAX_MEDIA_FRAME_BYTES})"
        )
    header_bytes = json.dumps(
        header.model_dump(mode="json", exclude_none=True),
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    if len(header_bytes) > 0xFFFF:
        raise ValueError(f"OMBF header JSON exceeds uint16 max length: {len(header_bytes)}")
    prefix = _FIXED_HEADER_STRUCT.pack(
        OMBF_MAGIC,
        OMBF_VERSION,
        int(media_kind),
        len(header_bytes),
    )
    return prefix + header_bytes + payload


def decode_ombf_frame(raw: bytes) -> DecodedMediaFrame:
    """Decodes an `OMBF` v1 binary WebSocket frame and validates bounds."""
    if len(raw) < _FIXED_HEADER_STRUCT.size:
        raise ValueError(f"OMBF frame too short: {len(raw)} bytes")
    magic, version, kind_raw, header_len = _FIXED_HEADER_STRUCT.unpack_from(raw, 0)
    if magic != OMBF_MAGIC:
        raise ValueError(f"invalid OMBF magic: {magic!r}")
    if version != OMBF_VERSION:
        raise ValueError(f"unsupported OMBF version: {version}")
    try:
        media_kind = MediaKindByte(kind_raw)
    except ValueError as err:
        raise ValueError(f"unsupported OMBF media_kind byte: {kind_raw}") from err

    header_end = _FIXED_HEADER_STRUCT.size + header_len
    if header_end > len(raw):
        raise ValueError(
            f"OMBF header_len {header_len} exceeds remaining frame length {len(raw) - 8}"
        )
    header_json = raw[_FIXED_HEADER_STRUCT.size : header_end].decode("utf-8")
    header = MediaFrameHeader.model_validate_json(header_json)
    payload = raw[header_end:]
    if len(payload) > MAX_MEDIA_FRAME_BYTES:
        raise ValueError(
            f"OMBF payload length {len(payload)} exceeds MAX_MEDIA_FRAME_BYTES "
            f"({MAX_MEDIA_FRAME_BYTES})"
        )
    return DecodedMediaFrame(media_kind=media_kind, header=header, payload=payload)
