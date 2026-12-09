# 0004 — Decoupled zero-ML protocol SDK with per-adapter isolated environments

## Status

Accepted
Class: architecture

## Context and Problem Statement

O-Machine's first-party embodied extension (`extensions/embodied` / `om-ext-embodied`) is deliberately domain-agnostic and ships zero game mods, physics simulators, robot hardware drivers, or ML inference runtimes. External Body Adapters and remote Cerebellum servers live in diverse ecosystems — Python MuJoCo/LIBERO/LeRobot simulators, PyTorch/MLX/CUDA VLA servers, Node/TypeScript Mineflayer or Three.js web bridges, Java Minecraft Fabric mods, C# Terraria tModLoader mods, and C++ ROS 2 robot controllers.

Putting all reference adapters into one shared virtual environment or bundling simulator/ML dependencies into the protocol SDK creates severe dependency conflicts (e.g., `robosuite`/`LIBERO` vs `lerobot[smolvla]` vs `torch`/`mlx` version constraints) and forces lightweight game or hardware authors to download gigabytes of unrelated ML packages just to implement `om-body/0-alpha`.

## Decision Drivers

- Keep `o-machine` core 100% pure Rust with zero Python/JS/3D-asset bloat by housing ecosystem references in a standalone sibling repository (`o-machine-embodied`).
- Give multi-language authors (Java, C#, C++, TypeScript, Python) a language-agnostic wire specification, JSON Schemas, and byte-level `OMBF` v1 test vectors (`protocol/`).
- Keep `om-body-sdk` (`sdks/python/`) ultra-lightweight with zero ML or physics dependencies so any Python Body or Cerebellum author can install it in seconds.
- Isolate every Body Adapter (`bodies/*`) and every remote Cerebellum server (`cerebellums/*`) into its own independent package manifest (`pyproject.toml` / `package.json`) with an identical symmetrical file skeleton so contributors can copy a template and extend cleanly.

## Considered Options

1. **Standalone sibling repository with four decoupled layers (`protocol/`, zero-ML `sdks/`, isolated per-adapter `bodies/*`, isolated per-server `cerebellums/*`)** (Chosen)
2. **Single monolithic Python package combining `om-body-sdk`, `LIBERO`, `MuJoCo`, and `SmolVLA` in one shared `pyproject.toml`**
3. **Place all Python Body and Cerebellum examples directly inside the `o-machine` Rust repository**

## Decision Outcome

Chosen option: **Option 1** — organize `o-machine-embodied` into four orthogonal layers:

1. **`protocol/`**: Language-agnostic `om-body/0-alpha` & Cerebellum HTTP specs, JSON Schemas, and `OMBF` v1 binary test vectors.
2. **`sdks/python/` (`om-body-sdk`)**: Pure protocol SDK (core dependencies strictly `websockets` + `pydantic`, with optional `[cerebellum]` extras for FastAPI/Uvicorn/httpx and `[media]` extras for Pillow — zero `torch`/`mujoco`/`robosuite`/`lerobot`/`mlx`), providing `BodyAdapter`, `ReverseWsClient`, `StdioRunner`, `OMBF` v1 codec, `ActionChunkPolicy` FastAPI server shell, `DualBrainVideoRecorder`, and the `om-body-check` conformance validator. Symmetric **`sdks/typescript/` (`@omachine/body-sdk`)** (`ws` + `zod` only) powers Node/Mineflayer and browser adapters.
3. **`bodies/*`**: One directory per Body Adapter with independent `pyproject.toml` and symmetrical 5-file skeleton (`main.py`, `adapter.py`, `world.py`, `tools.py`, `SKILL.md`), starting with `bodies/template-python/` (blank starter) and `bodies/libero-kitchen/` (flagship MuJoCo LIBERO 3D household robot).
4. **`cerebellums/*`**: One directory per remote Cerebellum server with independent `pyproject.toml` and symmetrical 4-file skeleton (`main.py`, `policy.py`, `preprocess.py`, `config.py`), starting with `cerebellums/template-python/` and `cerebellums/smolvla/` (`HuggingFaceVLA/smolvla_libero`).

### Positive Consequences

- Zero dependency collisions between `LIBERO` (`robosuite`/`mujoco`) and `SmolVLA` (`lerobot`/`torch`/`mlx`) or future adapters.
- Third-party authors implementing Minecraft, Terraria, or real physical arms can copy `bodies/template-python/` or follow `protocol/` without touching ML or simulator stacks.
- Every package works locally via `uv` relative path dependencies (`../../sdks/python`) with zero pre-publishing friction, and later publishes independently to PyPI/npm.

### Negative Consequences

- Wire protocol updates to `o-machine/extensions/embodied/src/contract/mod.rs` must be mirrored into `sdks/python/src/om_body_sdk/contract.py`, `sdks/typescript/src/contract.ts`, and `protocol/` in a coordinated commit, mitigated by shared golden vectors (`protocol/vectors/`) and conformance checks.
- Running both `bodies/libero-kitchen` and `cerebellums/smolvla` locally manages two lightweight `uv` virtual environments instead of one, automated via `bodies/libero-kitchen/scripts/run-libero-smolvla.sh`.

## Pros and Cons of the Options

### Option 1: Standalone sibling repo with decoupled SDK and per-adapter isolated packages

- Good, because it preserves Rust core purity in `o-machine`, eliminates cross-ecosystem Python/JS/Java/C# dependency hell, keeps `om-body-sdk` instant to install, and establishes a copy-friendly template layout.
- Bad, because protocol changes span two sibling repositories until `om-body/0-alpha` freezes at v1.

### Option 2: Single monolithic Python package with shared dependencies

- Good, because a single `uv sync` installs everything at once.
- Bad, because `robosuite`/`LIBERO` and `lerobot[smolvla]` frequently pin conflicting `numpy`/`gymnasium`/`python` versions, and lightweight game/hardware adapters inherit gigabytes of PyTorch/MuJoCo bloat.

### Option 3: House Python/JS/3D adapters directly inside `o-machine`

- Good, because Rust and Python contract changes land in one commit.
- Bad, because it violates `o-machine`'s Spec 0025 non-goals, pollutes Rust CI and repository boundaries with multi-language toolchains, and requires repository extraction before public ecosystem release.

## Links

- O-Machine governing ADR & Spec: `o-machine` ADR 0025 (`docs/decisions/0025-embodied-extension-architecture.md`) & Spec 0025 (`docs/specs/0025-embodied-extension.md`)
- External references:
  - Hugging Face LeRobot & SmolVLA (`arXiv:2506.01844`, `HuggingFaceVLA/smolvla_libero`): https://huggingface.co/HuggingFaceVLA/smolvla_libero
  - LIBERO lifelong robot learning benchmark (`robosuite` / `MuJoCo`): https://github.com/Lifelong-Robot-Learning/LIBERO
  - Physical Intelligence Real-Time Chunking (RTC, `arXiv:2506.07339`): https://arxiv.org/abs/2506.07339
