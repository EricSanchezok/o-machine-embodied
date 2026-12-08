# o-machine-embodied

Official embodied ecosystem companion repository for [O-Machine](https://github.com/EricSanchezok/o-machine): language-agnostic `om-body/0-alpha` and Cerebellum HTTP protocol specs, a zero-ML Python SDK (`om-body-sdk`), blank starter templates, and flagship open-source 3D household robotics demos powered by dual-brain coordination (**System-2 Brain LLM** + **System-1 VLA Cerebellum** + **System-0 Body Adapter**).

## Repository layout

```text
o-machine-embodied/
├── protocol/                  # Wire specs (om-body/0-alpha, cerebellum-http-v1), JSON Schemas, OMBF test vectors
├── sdks/
│   ├── python/                # `om-body-sdk`: zero-ML Python SDK (ReverseWs, Stdio, OMBF v1, FastAPI shell, VideoFrameRecorder, om-body-check)
│   └── typescript/            # Symmetric TypeScript SDK landing zone (browser Three.js & Node/Mineflayer adapters)
├── bodies/                    # Independent Body Adapters (isolated pyproject.toml per body)
│   ├── template-python/       # Canonical 5-file blank starter (`main.py`, `adapter.py`, `world.py`, `tools.py`, `SKILL.md`)
│   └── libero-kitchen/        # Flagship 3D household kitchen/study MuJoCo LIBERO Franka Panda arm with dual OMBF cameras & MP4 HUD recorder
├── cerebellums/               # Independent remote System-1 Cerebellum HTTP servers
│   ├── template-python/       # Canonical 3-file blank ActionChunk policy starter (`main.py`, `policy.py`, `config.py`)
│   └── smolvla/               # Open-source 450M SmolVLA (`HuggingFaceVLA/smolvla_libero`) HTTP server (Apple Silicon MPS / CUDA / CPU)
├── docs/                      # Architecture map, MADR decisions, contributor workflow, and adapter guides
└── scripts/                   # Deterministic repo-seed gates and local launch helpers
```

See [docs/architecture.md](docs/architecture.md) for module seams and [docs/decisions/0004-isolated-multi-adapter-sdk-architecture.md](docs/decisions/0004-isolated-multi-adapter-sdk-architecture.md) for why every Body and Cerebellum maintains an isolated dependency tree.

## Quick start: LIBERO 3D Kitchen + SmolVLA 450M + O-Machine

Prerequisites:
- An `oms` server running with the `embodied` extension installed (`om-ext-embodied`) and `ws_listen_addr` enabled (default `127.0.0.1:9470`).
- `uv` >= 0.6 and Python 3.11 (for `torch` / `lerobot` / `mujoco` / `hf-libero` wheels).
- `ffmpeg` (optional, for annotated multi-panel `.mp4` recordings).

1. **Start the remote SmolVLA 450M System-1 Cerebellum** (auto-detects Apple Silicon `mps`, `cuda`, or `cpu`; weights cache in `~/.cache/huggingface`):

   ```sh
   UV_LINK_MODE=copy uv run --directory cerebellums/smolvla om-cerebellum-smolvla \
     --host 127.0.0.1 \
     --port 8765
   ```

2. **Register the Cerebellum and Body in O-Machine**:

   ```sh
   om embodied cerebellum add smolvla_libero \
     --protocol action-chunk \
     --url http://127.0.0.1:8765 \
     --model HuggingFaceVLA/smolvla_libero \
     --vision \
     --stateful \
     --action-space-id libero_7dof_ee \
     --timeout-ms 5000

   om embodied cerebellum test smolvla_libero
   om embodied body add libero_kitchen --cerebellum smolvla_libero --max-rate-hz 10
   ```

3. **Connect the LIBERO 3D Household Kitchen Body over Reverse-WS**:

   ```sh
   export OM_BODY_TOKEN="$(om embodied body token-create libero_kitchen --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["bearer_token"], end="")')"
   UV_LINK_MODE=copy uv run --directory bodies/libero-kitchen om-body-libero-kitchen \
     --transport reverse-ws \
     --ws-url ws://127.0.0.1:9470/v1/body \
     --body-id libero_kitchen \
     --token-env OM_BODY_TOKEN \
     --record-dir ./recordings
   ```

   Or launch both local processes together with [scripts/run-libero-smolvla.sh](scripts/run-libero-smolvla.sh).

4. **Command the dual-brain agent in natural language**:

   ```sh
   om ask "Inspect the kitchen robot's cameras, pick up the black bowl between the plate and the ramekin and place it on the plate, confirm visually that it succeeded, and then tidy up."
   ```

## Building your own Body or Cerebellum

- **Add a new simulator, game mod (Minecraft / Terraria), or real robot**: [docs/guide-new-body.md](docs/guide-new-body.md) and [bodies/template-python/](bodies/template-python/README.md).
- **Wrap a new VLA, diffusion, RL, or heuristic motor policy**: [docs/guide-new-cerebellum.md](docs/guide-new-cerebellum.md) and [cerebellums/template-python/](cerebellums/template-python/README.md).
- **Understand Brain / Cerebellum / Body coordination patterns**: [docs/dual-brain-patterns.md](docs/dual-brain-patterns.md).
- **Wire specifications**: [protocol/om-body-0-alpha.md](protocol/om-body-0-alpha.md) and [protocol/cerebellum-http-v1.md](protocol/cerebellum-http-v1.md).

## Verification & quality gates

```sh
UV_LINK_MODE=copy uv run --directory sdks/python pytest -v
UV_LINK_MODE=copy uv run --directory bodies/template-python om-body-check --module template_body.adapter
UV_LINK_MODE=copy uvx ruff check sdks bodies cerebellums && UV_LINK_MODE=copy uvx ruff format --check sdks bodies cerebellums
node scripts/run-gates.mjs
```

## License

MIT — see [LICENSE](LICENSE).
