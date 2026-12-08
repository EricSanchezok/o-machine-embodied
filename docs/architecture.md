# Architecture

This document is the ordered map of the repository: composition, modules, seams, and extension points. Read it before changing structure. Per-module detail lives in the owning module's own documentation; durable decision rationale lives in [docs/decisions/](../docs/decisions/).

## Repository map

`o-machine-embodied` decouples wire protocol contracts and lightweight SDKs from heavy simulation, game, robot hardware, and ML inference runtimes ([ADR 0004](decisions/0004-isolated-multi-adapter-sdk-architecture.md)):

```text
o-machine-embodied/
├── protocol/                  # Language-agnostic om-body/0-alpha & Cerebellum HTTP specs, JSON Schemas, OMBF byte vectors
├── sdks/
│   ├── python/                # `om-body-sdk`: zero-ML/zero-sim Python protocol SDK (ReverseWs, Stdio, OMBF v1, ActionChunk FastAPI shell, VideoFrameRecorder, om-body-check)
│   └── typescript/            # Symmetric TypeScript SDK landing zone for browser Three.js & Node/Mineflayer Body adapters
├── bodies/                    # Isolated external Body Adapters (one directory = one independent pyproject/manifest)
│   ├── template-python/       # Canonical 5-file blank starter (`main.py`, `adapter.py`, `world.py`, `tools.py`, `SKILL.md`)
│   └── libero-kitchen/        # Flagship 3D household kitchen/study MuJoCo LIBERO robot arm with dual OMBF cameras & HUD MP4 recorder
├── cerebellums/               # Isolated remote API-first System-1 Cerebellum inference servers
│   ├── template-python/       # Canonical 3-file blank HTTP policy server (`main.py`, `policy.py`, `config.py`)
│   └── smolvla/               # Lightweight 450M SmolVLA (`HuggingFaceVLA/smolvla_libero`) ActionChunk HTTP server (Apple Silicon MPS / CUDA / CPU)
├── docs/                      # Governance docs, MADR decisions, Specs, Postmortems, and developer guides (`guide-new-body.md`, `guide-new-cerebellum.md`, `dual-brain-patterns.md`)
└── scripts/                   # Repo-seed deterministic gates and local launch orchestration (`run-libero-smolvla.sh`)
```

## Seams and boundaries

1. **Zero-heavy-dependency SDK boundary**: `sdks/python` (`om-body-sdk`) depends strictly on lightweight networking, Pydantic validation, FastAPI/Uvicorn, and Pillow. It never imports `torch`, `mujoco`, `robosuite`, `lerobot`, or `mlx`.
2. **Per-adapter dependency isolation**: Every directory under `bodies/*` and `cerebellums/*` owns its own `pyproject.toml` (or language manifest) referencing `sdks/python` by path during local development, preventing version conflicts across simulators, game mods, robot hardware drivers, and VLA runtimes.
3. **Symmetric Body and Cerebellum skeletons**:
   - Every Python Body exposes `main.py` (CLI + `--transport reverse-ws|stdio`), `adapter.py` (`BodyAdapter` protocol bridge), `world.py` (System-0 local physics/hardware loop & safety watchdog), `tools.py` (strict `"additionalProperties": false` System-2 domain tools), and `SKILL.md` (synced automatically to O-Machine via `body.handshake.skills`).
   - Every Python Cerebellum exposes `main.py` (CLI + uvicorn), `policy.py` (`ActionChunkPolicy` / `CerebellumPolicy`), `preprocess.py` (optional vision/state/RTC transform), and `config.py` (device resolution & model settings).
4. **Protocol compatibility with `o-machine`**: Wire types in `sdks/python/src/om_body_sdk/contract.py` and `ombf.py` mirror `o-machine/extensions/embodied/src/{contract.rs, body/transport/frame.rs, cerebellum/driver/action_chunk.rs}` 1:1.

## Conventions

- New behavior goes on documented extension points; a decision record is required when a core-flow change chooses among meaningful alternatives.
- Explicit > implicit at boundaries: defaulting is an explicit step in the owning implementation, never a hidden fallback.
- Registrations are effects: every contribution goes through the owning registry and returns a disposer.
- Opaque cross-boundary identifiers are branded types, never bare strings.

## Change procedure

1. Trace the current owners of the flow you change.
2. For a risk-boundary change, obtain an Approved spec in [docs/specs/](../docs/specs/).
3. Record durable design choices in [docs/decisions/](../docs/decisions/) when genuine alternatives exist.
4. Update this document and the owning module docs in the same change.
5. Run the gates; add the smallest sufficient evidence for the behavior and risk, not tests for line count.
