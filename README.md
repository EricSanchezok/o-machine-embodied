# o-machine-embodied

Official embodied ecosystem companion repository for [O-Machine](https://github.com/EricSanchezok/o-machine) (`om-ext-embodied`): language-agnostic `om-body/0-beta` and Cerebellum HTTP specifications, lightweight Python & TypeScript SDKs, blank starter templates, and flagship multi-domain Body Adapters & Cerebellum servers powered by dual-brain coordination (**System-2 Brain LLM** + **System-1 Cerebellum** + **System-0 Body Adapter**).

## Multi-Domain Catalog

| Category | Package / Path | Language | Action Mode & Typical Cerebellum | Status |
| --- | --- | --- | --- | --- |
| **Catalog Index** | [catalog.json](catalog.json) ([schema](protocol/schemas/catalog.schema.json)) | JSON | Client-ready Body & Cerebellum install presets mapped 1:1 to `embodied@1.0` RPCs | Active |
| **Protocol** | [protocol/](protocol/om-body-0-beta.md) | JSON / Binary (`OMBF v1`) | `om-body/0-beta`, `cerebellum-http-v1`, JSON Schemas, golden vectors, [compatibility matrix](protocol/compatibility.md) | Active |
| **Python SDK** | [sdks/python/](sdks/python/README.md) (`om-body-sdk`) | Python 3.10+ | Core `pydantic` + `websockets`; optional `[cerebellum]` & `[media]` extras | Active |
| **TypeScript SDK** | [sdks/typescript/](sdks/typescript/README.md) (`@omachine/body-sdk`) | TypeScript / Node 20+ | Core `ws` + `zod`; `ReverseWsClient`, `StdioTransport`, `OMBF v1`, `om-body-check` | Active |
| **Body — Robotics (3D)** | [bodies/libero-kitchen/](bodies/libero-kitchen/README.md) | Python (`MuJoCo` / `LIBERO`) | `action_chunk` + dual `OMBF` cameras (`cerebellums/smolvla`) | Flagship |
| **Body — Games (Sandbox)** | [bodies/minecraft/](bodies/minecraft/README.md) (`@omachine/body-minecraft`) | TypeScript (`Mineflayer`) | `discrete_choice` + parallel decision protocols (`openrouter-decisions` / `typesafe-systemone` / `gemini-decisions` / `openai-decisions`) + AuthMe / Offline / MSA login | Flagship |
| **Body — Template** | [bodies/template-python/](bodies/template-python/README.md) | Python | Canonical 5-file blank starter (`main.py`, `adapter.py`, `world.py`, `tools.py`, `SKILL.md`) | Starter |
| **Cerebellum — VLA** | [cerebellums/smolvla/](cerebellums/smolvla/README.md) | Python (`450M SmolVLA`) | Remote `action_chunk` HTTP server (Apple Silicon MPS / CUDA / CPU) | Flagship |
| **Cerebellum — Template** | [cerebellums/template-python/](cerebellums/template-python/README.md) | Python | Canonical 3-file blank `action_chunk` HTTP policy starter | Starter |

See [docs/architecture.md](docs/architecture.md) for module boundaries and [docs/decisions/0004-isolated-multi-adapter-sdk-architecture.md](docs/decisions/0004-isolated-multi-adapter-sdk-architecture.md) for why every Body and Cerebellum maintains an isolated dependency manifest.

## Quick start A: 3D Household Robotics (LIBERO Kitchen + SmolVLA 450M)

Prerequisites: running `oms` with `om-ext-embodied` installed (`ws_listen_addr` enabled, default `127.0.0.1:9470`), `uv` >= 0.6, Python 3.11, and optional `ffmpeg`.

```sh
# 1. Start the remote SmolVLA 450M System-1 Cerebellum (auto-detects mps / cuda / cpu)
UV_LINK_MODE=copy uv run --directory cerebellums/smolvla om-cerebellum-smolvla --host 127.0.0.1 --port 8765

# 2. Register Cerebellum & Body in O-Machine
om embodied cerebellum add smolvla_libero \
  --protocol action-chunk --url http://127.0.0.1:8765 \
  --model HuggingFaceVLA/smolvla_libero --vision --stateful \
  --action-space-id libero_7dof_ee --timeout-ms 5000
om embodied cerebellum test smolvla_libero
om embodied body add libero_kitchen --cerebellum smolvla_libero --max-rate-hz 10

# 3. Mint token & launch LIBERO Kitchen Body (or use bodies/libero-kitchen/scripts/run-libero-smolvla.sh)
export OMACHINE_BODY_TOKEN="$(om embodied body token-create libero_kitchen --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["bearer_token"], end="")')"
UV_LINK_MODE=copy uv run --directory bodies/libero-kitchen om-body-libero-kitchen \
  --transport reverse-ws --ws-url ws://127.0.0.1:9470/v1/body \
  --body-id libero_kitchen --token-env OMACHINE_BODY_TOKEN --record-dir ./recordings

# 4. Command via O-Machine Foreground
om ask "Inspect the kitchen robot's cameras, pick up the black bowl between the plate and the ramekin and place it on the plate, confirm visually that it succeeded, and then tidy up."
```

## Quick start B: Game Embodiment (Minecraft + TypeSafe `Jev`, Managed `stdio`)

For pure-software game bodies, `oms-ext-embodied` auto-manages the Body subprocess over `stdio` just like an MCP server — no manual daemon or token required:

```sh
# 1. Register TypeSafe AI SystemOne (`jev-latest`, endpoint & model default automatically)
export TYPESAFE_API_KEY="<your-typesafe-api-key>"
om embodied cerebellum add typesafe_jev \
  --protocol typesafe-systemone \
  --api-key-env TYPESAFE_API_KEY \
  --timeout-ms 5000 \
  --default-for-mode discrete-choice
om embodied cerebellum test typesafe_jev

# 2. Build and register the auto-managed `stdio` Minecraft Body (connects to servers dynamically via Brain tools)
(cd bodies/minecraft && npm install && npm run build)
om embodied body add minecraft \
  --cerebellum typesafe_jev \
  --max-rate-hz 5 \
  --command node -- "$(pwd)/bodies/minecraft/dist/main.js" --transport stdio --body-id minecraft --viewer-port 3007
```

*(For cloud `oms` connecting to a Body on a separate machine or edge robot behind NAT, use `reverse-ws` as shown in Quick start A and [bodies/minecraft/README.md](bodies/minecraft/README.md#remote--cloud-to-edge-mode-reverse-ws).)*

### One-Click Companion SMP Showcase (Public Server Image + Client `.mrpack`)

Want to run the **exact Minecraft 1.21.4 survival world, 3D voice, thought bubbles, shaders, and mods** shown in O-Machine demos with zero compiling or manual setup?

- **Public Server Image (GHCR, `amd64` + `arm64`)**: `ghcr.io/ericsanchezok/omachine-mc-companion-smp:1.21.4` — 3-step `docker compose up -d` auto-caches Paper 1.21.4 + 56 pinned addons and auto-applies conflict-free configs & permissions ([Server Guide](bodies/minecraft/docker/companion-smp/README.md)).
- **Public Fabric 1.21.4 Client Pack (`.mrpack`)**: download the latest `OMachine-Companion-SMP-1.21.4-vX.Y.Z.mrpack` from [GitHub Releases](https://github.com/EricSanchezok/o-machine-embodied/releases) and drag into Prism Launcher, Modrinth App, HMCL, or PCL2 — ships with bytecode-verified zero keybind conflicts (`V` push-to-talk, `F8` voice input config, `F7` 3D voice volumes, `G` 3D emotes; [Client Guide](bodies/minecraft/client-pack/README.md)).

## Building your own Body or Cerebellum

- **Add a new simulator, game mod (Minecraft / Terraria), or real robot**: [docs/guide-new-body.md](docs/guide-new-body.md) and [bodies/template-python/](bodies/template-python/README.md).
- **Wrap a new VLA, diffusion, RL, or heuristic motor policy**: [docs/guide-new-cerebellum.md](docs/guide-new-cerebellum.md) and [cerebellums/template-python/](cerebellums/template-python/README.md).
- **Dual-Brain coordination patterns**: [docs/dual-brain-patterns.md](docs/dual-brain-patterns.md).
- **Wire specifications & compatibility**: [protocol/om-body-0-beta.md](protocol/om-body-0-beta.md), [protocol/cerebellum-http-v1.md](protocol/cerebellum-http-v1.md), and [protocol/compatibility.md](protocol/compatibility.md).

## Verification & quality gates

```sh
UV_LINK_MODE=copy uv run --directory sdks/python pytest -v
UV_LINK_MODE=copy uv run --directory bodies/template-python om-body-check --module template_body.adapter
UV_LINK_MODE=copy uvx ruff check sdks bodies cerebellums && UV_LINK_MODE=copy uvx ruff format --check sdks bodies cerebellums
node scripts/run-gates.mjs
node protocol/validate-catalog.mjs
```

## License

MIT — see [LICENSE](LICENSE).
