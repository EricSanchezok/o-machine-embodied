# `om-body-sdk` (Python)

Lightweight, zero-ML/zero-simulator Python protocol SDK for building external O-Machine **Body Adapters** (`om-body/0-alpha`) and **Remote Cerebellum HTTP Servers** (`action_chunk`).

## Features

- **1:1 Pydantic v2 wire contracts** (`contract.py`) matching `o-machine/extensions/embodied/src/contract.rs`.
- **Zero-Base64 `OMBF` v1 binary media codec** (`ombf.py`).
- **Dual Body transports** (`body_runtime.py`): `ReverseWsClient` (Bearer auth, automatic reconnect, heartbeat pong, binary `OMBF` frames) and `StdioRunner` (line-delimited NDJSON with inline base64 media fallback).
- **Remote Cerebellum FastAPI shell** (`cerebellum_server.py`) for `POST /step`, `POST /reset`, `GET /health`.
- **Dual-Brain HUD MP4 recorder** (`video.py`) streaming composed RGB frames directly to `ffmpeg`.
- **Conformance checker** (`om-body-check`) verifying handshake schemas, `"additionalProperties": false`, `Skill` naming, and `OMBF` round-trips.

## Run tests

```bash
uv run --directory sdks/python pytest -v
```
