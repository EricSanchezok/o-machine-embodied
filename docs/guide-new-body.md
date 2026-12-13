# Guide: Building a New Body Adapter

> Document type: **Tutorial** — step-by-step path from a blank template to a verified O-Machine Body Adapter (applicable to 3D simulators, real robotic arms, and game environments such as Minecraft or Terraria).

## Architecture at a glance

An O-Machine Body Adapter is an independent process that connects to `oms-ext-embodied` over `om-body/0-beta` ([protocol/om-body-0-beta.md](../protocol/om-body-0-beta.md)). Every Body Adapter isolates its own heavy runtime dependencies (such as MuJoCo, ROS 2, LeRobot hardware drivers, or Mineflayer) inside `bodies/<name>/`, while depending on a zero-ML SDK:

- **Python**: `om-body-sdk` ([sdks/python/](../sdks/python/README.md)) — core deps: `pydantic` + `websockets` only (optional `[media]` for Pillow HUD recording, `[cerebellum]` for FastAPI VLA servers).
- **TypeScript / Node.js**: `@omachine/body-sdk` ([sdks/typescript/](../sdks/typescript/README.md)) — core deps: `ws` + `zod` only.

Every canonical Python Body Adapter follows the same 5-file layout:

| File | Responsibility |
| --- | --- |
| `main.py` | CLI entry point supporting `--transport reverse-ws` (remote/daemon) and `--transport stdio` (local spawn). |
| `adapter.py` | Implements `BodyAdapter` (`build_handshake()`, `on_sense()`, `on_execute()`, `on_control()`, `on_invoke_tool()`, `run_background()`). |
| `world.py` | Owns the System-0 physical/simulated/game loop, sensor rendering, and local hard-safety watchdog (timeout-to-safe-stop if the control loop stalls). |
| `tools.py` | Declares System-2 domain tools with strict JSON Schema (`"additionalProperties": false`) and dispatches `body.invoke_tool`. |
| `SKILL.md` | Teaches the System-2 Brain LLM how to operate this specific body; synced automatically during `body.handshake`. |

## Step 1: Copy the starter template

Create a new directory under `bodies/` by copying [bodies/template-python/](../bodies/template-python/):

```sh
cp -r bodies/template-python bodies/my-robot
```

Update `bodies/my-robot/pyproject.toml` with your package name, CLI script name (`om-body-my-robot`), and runtime dependencies (add `om-body-sdk[media]` if using `DualBrainVideoRecorder`). Leave `om-body-sdk` pointing to `../../sdks/python` during local workspace development.

## Step 2: Implement the System-0 world (`world.py`)

Isolate all simulator, hardware, or game APIs inside `world.py` so the protocol layer never imports heavy libraries directly:

- Expose a deterministic state snapshot returning structured JSON plus numeric proprioception tensors (`NamedTensor`) if your body pairs with a continuous `action_chunk` VLA cerebellum, or discrete `options[]` (`DiscreteOption`) if your body pairs with a parallel decision protocol (`openrouter_decisions`, `typesafe_systemone`, `gemini_decisions`, `open_ai_decisions`, `decision_evaluate`) or `open_ai_chat`.
- Render camera frames as upright RGB/JPEG bytes whenever the body exposes vision streams.
- Implement a System-0 safe-stop hook (`safe_stop()`) that immediately halts actuators, cancels active navigation/pathfinding, and drops queued chunks when invoked by `body.control` or a network disconnect.
- Detect high-signal events (task completion, low health/battery, collision, stall) and return them as `BodyEvent` alerts so `adapter.py` can emit `body.event` frames.

## Step 3: Declare the handshake & handlers (`adapter.py`)

Subclass `BodyAdapter` from `om_body_sdk`:

- **`build_handshake()`**: Return a `BodyHandshake` declaring a unique `body_id`, `display_name`, `supported_action_modes` (`discrete_choice` / `structured_command` / `action_chunk`), optional `action_space_spec`, `media_streams`, `decision_axes`, `escalation_codes`, `domain_tools` (`CapabilitySpec`), and `skills` loaded from `SKILL.md` (`BodySkillSpec`).
- **`on_sense(req)`**: Return `(BodyPerceptionFrame, list[BinaryMediaAttachment])` containing `summary_text`, `state`, optional numeric `tensors`, discrete `options`, and binary camera attachments (automatically transmitted as `OMBF` v1 binary frames over `ReverseWsClient`, or base64 over `StdioRunner`).
- **`on_execute(cmd)`**: Inspect `cmd.payload` (`BodyExecuteDiscretePayload` with `option_id` / `axis_choices` / `params`, or `BodyExecuteActionChunkPayload` with `chunk_id` / `dt_ms` / `action_space_id` / `steps`), respecting `directive_revision` and `valid_until_ms` so stale commands from a superseded Brain directive are dropped cleanly.
- **`on_control(cmd)`**: Stop current work on pause or hold. Release permits fresh decisions only. Preserve local interlocks. See [control and evidence](../protocol/om-body-0-beta.md#control-and-evidence).
- **`on_invoke_tool(cmd, session)`**: Dispatch coarse System-2 domain tools (`body.invoke_tool`) and return `(BodyToolResult, list[BinaryMediaAttachment])`.
- **`run_background(ack, session, stop_event)`**: Push periodic `session.emit_perception(...)` snapshots (with `BinaryMediaAttachment` camera streams) and `session.emit_event(...)` alerts until disconnected. In `discrete_choice` mode, if the Body is in a lobby or disconnected from a world, emit `options=[]` — `oms-ext-embodied` will skip remote Cerebellum ticks cleanly without tripping circuit breakers.

## Step 4: Define System-2 tools and `SKILL.md` (`tools.py`, `SKILL.md`)

Reserve System-2 domain tools for coarse, strategic, or environment-management actions that do not belong in the fast reactive loop (for example: joining a server, crafting/building, loading scenes, querying inventory, or triggering a calibration routine). Every tool schema MUST declare `"additionalProperties": false`.

Write `SKILL.md` as a concise operational runbook for the Brain LLM: list available tools, explain when to call `observe(include_media=true)`, describe the exact phrasing expected by the attached Cerebellum (if any), and state how to respond to `body.event` alerts and safe-stop conditions.

## Step 5: Run conformance checks

Before connecting to a live `oms` server, statically validate your adapter's handshake and OMBF framing offline against `om-body/0-beta` rules:

```sh
UV_LINK_MODE=copy uv run --directory bodies/my-robot om-body-check --module my_robot.adapter
```

The checker statically validates `build_handshake()` (identifier format, `action_space_spec`, `decision_axes`, strict `"additionalProperties": false` on every `domain_tools` schema, and kebab-case `skills` names) and runs an `OMBF` v1 binary encode/decode round-trip self-test. Pair it with unit tests exercising `on_sense()`, `on_execute()`, `on_invoke_tool()`, and `on_control()`.

## Step 6: Register and connect to O-Machine

Choose the transport matching where your Body runs:

- **Option A — Auto-managed `stdio` (recommended for pure-software / co-located Bodies, identical to `om mcp add`)**: `oms-ext-embodied` launches and supervises the subprocess automatically — no separate terminal or token needed (`--command` infers `--transport stdio`):

  ```sh
  om embodied body add my_body \
    --cerebellum my_cerebellum \
    --max-rate-hz 5 \
    --command uv -- run --directory /path/to/bodies/my-robot om-body-my-robot --transport stdio --body-id my_body
  ```

- **Option B — Remote / Cloud-to-Edge `reverse-ws` (for physical hardware, edge SBCs, or local GPU simulators behind NAT)**:

  ```sh
  om embodied body add my_robot --cerebellum my_cerebellum --max-rate-hz 10
  export OMACHINE_BODY_TOKEN="$(om embodied body token-create my_robot --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["bearer_token"], end="")')"
  UV_LINK_MODE=copy uv run --directory bodies/my-robot om-body-my-robot \
    --transport reverse-ws \
    --ws-url ws://127.0.0.1:9470/v1/body \
    --body-id my_robot \
    --token-env OMACHINE_BODY_TOKEN
  ```

For non-Python adapters (such as TypeScript/Mineflayer for Minecraft, C# for Terraria/Unity, or Rust for native hardware), implement the exact wire contract documented in [protocol/om-body-0-beta.md](../protocol/om-body-0-beta.md) and verify against [protocol/vectors/ombf_sample.json](../protocol/vectors/ombf_sample.json), [protocol/vectors/handshake_sample.json](../protocol/vectors/handshake_sample.json), and [protocol/vectors/perception_sample.json](../protocol/vectors/perception_sample.json).
