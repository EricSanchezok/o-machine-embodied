# Guide: Building a New Body Adapter

> Document type: **Tutorial** — step-by-step path from the blank template to a verified O-Machine Body Adapter (applicable to 3D simulators, real robotic arms, and game environments such as Minecraft or Terraria).

## Architecture at a glance

An O-Machine Body Adapter is an independent process that connects to `oms-ext-embodied` over `om-body/0-alpha` ([protocol/om-body-0-alpha.md](../protocol/om-body-0-alpha.md)). Every Python Body Adapter isolates its own heavy runtime dependencies (such as MuJoCo, ROS 2, LeRobot hardware drivers, or game mod bridges) in its own directory under `bodies/<name>/`, while depending on the zero-ML [om-body-sdk](../sdks/python/README.md) for wire framing, binary `OMBF` camera streaming, and conformance checking.

Every canonical Python Body Adapter follows the same 5-file layout:

| File | Responsibility |
| --- | --- |
| `main.py` | CLI entry point supporting `--transport reverse-ws` (remote/daemon) and `--transport stdio` (local spawn). |
| `adapter.py` | Implements `BodyAdapter` (`build_handshake()`, `on_sense()`, `on_execute()`, `on_stop()`, `on_invoke_tool()`, `run_background()`). |
| `world.py` | Owns the System-0 physical/simulated/game loop, sensor rendering, and local hard-safety watchdog (timeout-to-safe-stop if the control loop stalls). |
| `tools.py` | Declares System-2 domain tools with strict JSON Schema (`"additionalProperties": false`) and dispatches `body.tool_call`. |
| `SKILL.md` | Teaches the System-2 Brain LLM how to operate this specific body; synced automatically during `body.handshake`. |

## Step 1: Copy the starter template

Create a new directory under `bodies/` by copying [bodies/template-python/](../bodies/template-python/):

```sh
cp -r bodies/template-python bodies/my-robot
```

Update `bodies/my-robot/pyproject.toml` with your package name, CLI script name (`om-body-my-robot`), and runtime dependencies (for example, `mujoco`, `pyserial`, or a game bridge client). Leave `om-body-sdk` pointing to `../../sdks/python` during local workspace development.

## Step 2: Implement the System-0 world (`world.py`)

Isolate all simulator, hardware, or game APIs inside `world.py` so the protocol layer never imports heavy libraries directly:

- Expose a deterministic state snapshot returning structured JSON plus numeric proprioception tensors (`NamedTensor`) if your body pairs with a continuous `action_chunk` VLA cerebellum.
- Render camera frames as upright RGB/JPEG bytes whenever the body exposes vision streams.
- Implement a System-0 safe-stop hook (`safe_stop()`) that immediately halts actuators, drops queued chunks, and resets velocity commands to neutral when invoked by `body.stop` or a network disconnect.
- Detect high-signal events (task completion, collision, safety violation, low battery) and return them as `BodyEvent` alerts so `adapter.py` can emit `body.event` frames.

## Step 3: Declare the handshake & handlers (`adapter.py`)

Subclass `BodyAdapter` from `om_body_sdk`:

- **`build_handshake()`**: Return a `BodyHandshake` declaring a unique `body_id`, `action_schema` (`"additionalProperties": false`), optional `action_space` / `chunk_spec`, `perception_streams`, `tools`, and `skills` loaded from `SKILL.md` (`BodySkill`).
- **`on_sense(req)`**: Return `(BodyPerceptionFrame, list[BinaryMediaAttachment])` containing `state`, optional numeric `tensors`, and binary camera attachments (automatically transmitted as `OMBF` v1 binary frames over `ReverseWsClient`, or base64 over `StdioRunner`).
- **`on_execute(cmd)`**: Execute discrete high-level commands (`cmd.action`) or continuous multi-step trajectories (`cmd.chunk.steps`), respecting `directive_revision` and `valid_until_ms` so stale commands from a superseded Brain directive are dropped cleanly.
- **`on_stop(cmd)`**: Invoke `world.safe_stop()` immediately for both `soft_pause` and `emergency_hold`.
- **`on_invoke_tool(cmd, session)`**: Dispatch coarse System-2 domain tools (`body.invoke_tool`) and return `(BodyToolResult, list[BinaryMediaAttachment])`.
- **`run_background(ack, session, stop_event)`**: Push periodic `session.emit_perception(...)` snapshots (with `BinaryMediaAttachment` camera streams) and `session.emit_event(...)` alerts until disconnected.

## Step 4: Define System-2 tools and `SKILL.md` (`tools.py`, `SKILL.md`)

Reserve System-2 domain tools for coarse, strategic, or environment-management actions that do not belong in the fast motor loop (for example: listing tasks, loading scenes, querying inventory, opening a map, or triggering a calibration routine). Every tool schema must declare `"additionalProperties": false`.

Write `SKILL.md` as a concise operational runbook for the Brain LLM: list available tools, explain when to call `observe(include_media=true)`, describe the exact phrasing expected by the attached Cerebellum (if any), and state how to respond to `body.event` alerts and safe-stop conditions.

## Step 5: Run conformance checks

Before connecting to a live `oms` server, verify your adapter offline against the `om-body/0-alpha` contract:

```sh
UV_LINK_MODE=copy uv run --directory bodies/my-robot om-body-check --module my_robot.adapter
```

The checker validates `build_handshake()` against [protocol/schemas/body_handshake.schema.json](../protocol/schemas/body_handshake.schema.json), exercises `on_sense()`, `on_execute()`, `on_invoke_tool()`, and `on_stop()`, and confirms every schema uses strict `"additionalProperties": false`.

## Step 6: Register and connect to O-Machine

Register the body in your O-Machine instance, mint a scoped Bearer token, and launch the adapter:

```sh
om embodied body add my_robot --cerebellum my_cerebellum --max-rate-hz 10
export OM_BODY_TOKEN="$(om embodied body token-create my_robot --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["bearer_token"], end="")')"
UV_LINK_MODE=copy uv run --directory bodies/my-robot om-body-my-robot \
  --transport reverse-ws \
  --ws-url ws://127.0.0.1:9470/v1/body \
  --body-id my_robot \
  --token-env OM_BODY_TOKEN
```

For non-Python adapters (such as TypeScript/Mineflayer for Minecraft, C# for Terraria/Unity, or Rust for native hardware), implement the exact wire contract documented in [protocol/om-body-0-alpha.md](../protocol/om-body-0-alpha.md) and verify binary `OMBF` framing against [protocol/vectors/ombf_sample.json](../protocol/vectors/ombf_sample.json).
