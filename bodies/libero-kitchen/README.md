# `bodies/libero-kitchen` — Flagship 3D Household Robot Body (`MuJoCo` + `LIBERO`)

Connects the realistic 3D **LIBERO** household kitchen/study robot arm environment (`Franka Emika Panda` 7-DoF arm on `MuJoCo` / `robosuite`) to O-Machine via `om-body/0-alpha`, streaming dual cameras (`agentview` + `eye_in_hand`) over zero-Base64 `OMBF` v1 binary frames and recording annotated Dual-Brain HUD `.mp4` videos via `ffmpeg`.

## Validate Protocol Conformance

```bash
uv run --directory bodies/libero-kitchen om-body-check --module libero_kitchen.adapter
```

## Run Against `oms-ext-embodied` + `cerebellums/smolvla`

```bash
om embodied body add libero_kitchen --cerebellum smolvla_libero --max-rate-hz 10
om embodied body token-create libero_kitchen
export OM_LIBERO_TOKEN="<minted-token>"

uv run --directory bodies/libero-kitchen om-body-libero-kitchen \
  --transport reverse-ws \
  --ws-url ws://127.0.0.1:9470/v1/body \
  --token-env OM_LIBERO_TOKEN \
  --suite libero_spatial \
  --task-id 0 \
  --record-dir ./recordings
```
