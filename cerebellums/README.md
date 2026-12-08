# Remote Cerebellum Inference Servers (`cerebellums/`)

Each directory under `cerebellums/` is an independent remote HTTP System-1 **Cerebellum** server speaking O-Machine's [`cerebellum-http-v1`](../protocol/cerebellum-http-v1.md) contract so it can run on a MacBook, local workstation, or remote cloud GPU without touching `oms` or `oms-ext-embodied`.

## Available Servers

| Directory | Model / Policy | Protocol | Hardware Target |
| --- | --- | --- | --- |
| [`template-python/`](template-python/) | Starter stub | `action_chunk` | Any CPU (zero ML deps) |
| [`smolvla/`](smolvla/) | `HuggingFaceVLA/smolvla_libero` (450M) | `action_chunk` (with vision + stateful `/reset`) | Apple Silicon MPS / CUDA / CPU |

## Canonical Cerebellum Server Skeleton

- `src/<pkg>/main.py` — CLI + Uvicorn entrypoint (`--host`, `--port`, `--device`).
- `src/<pkg>/policy.py` — `ActionChunkPolicy` subclass (`predict_chunk`, `reset_session`, `health_metadata`).
- `src/<pkg>/preprocess.py` — Optional vision/state/RTC preprocessing (used by ML policies like `smolvla`).
- `src/<pkg>/config.py` — Device auto-detection & model hyperparameters.
