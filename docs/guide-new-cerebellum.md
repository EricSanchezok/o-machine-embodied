# Guide: Building a New Cerebellum Server

> Document type: **Tutorial** — step-by-step path to wrap a VLA, RL, diffusion, or rule-based motor policy as a remote API-first System-1 Cerebellum for O-Machine.

## Architecture at a glance

O-Machine separates System-2 strategic reasoning (the Brain LLM inside `oms`) from System-1 reactive motor execution (the Cerebellum driven by `oms-ext-embodied`). Any model that exposes the HTTP contract in [protocol/cerebellum-http-v1.md](../protocol/cerebellum-http-v1.md) can serve as a Cerebellum without touching `o-machine`'s Rust codebase.

Every Python Cerebellum isolates its ML runtime dependencies (`torch`, `lerobot`, `onnxruntime`, `mlx`, `jax`) under `cerebellums/<name>/` and mounts onto `om-body-sdk`'s FastAPI shell (`create_action_chunk_app`).

| File | Responsibility |
| --- | --- |
| `config.py` | Environment/CLI configuration, checkpoint ID, device resolution (`mps` / `cuda` / `cpu`), and chunk-horizon clamping. |
| `preprocess.py` | Converts incoming `CerebellumPerceptionPayload` (JPEG frames, `NamedTensor` proprioception, `directive.intent`) into model-specific input tensors. |
| `policy.py` | Subclasses `ActionChunkPolicy`, loads weights once at startup, and implements `predict_chunk(req)` plus `health_metadata()`. |
| `main.py` | CLI entry point serving the FastAPI app over `uvicorn`. |

## Step 1: Copy the starter template

```sh
cp -r cerebellums/template-python cerebellums/my-vla
```

Edit `cerebellums/my-vla/pyproject.toml` to name your package, pin Python if your ML runtime requires specific wheel versions (for example, `.python-version` set to `3.11`), and declare your ML framework dependencies while keeping `om-body-sdk` linked from `../../sdks/python`.

## Step 2: Implement preprocessing and inference (`preprocess.py`, `policy.py`)

Subclass `ActionChunkPolicy` from `om_body_sdk`:

- **`health_metadata()`**: Return `model`, `device`, `action_space_id`, and `chunk_size` so `GET /health` and `om embodied cerebellum test <id>` surface clear runtime diagnostics.
- **`predict_chunk(req: ActionChunkStepRequest) -> ActionChunkStepResponse`**:
  1. Read `req.directive.intent` (and optional `req.directive.constraints` / `req.directive.parameters`).
  2. Decode required streams from `req.perception.frames` (matching the `stream_id` names declared by the target Body) and extract proprioception vectors from `req.perception.tensors`.
  3. Honor `req.chunk_spec.horizon` and clamp output steps cleanly to your policy's native chunk horizon.
  4. Apply your model's native post-processing / unnormalization so emitted `steps: list[list[float]]` match the Body's declared `action_space_id`.
  5. Return a unique `chunk_id`, `action_space_id`, `dt_ms`, `steps`, and `valid_until_ms` (`int(time.time() * 1000) + horizon * dt_ms + margin_ms`).

If your inference runtime uses stateful caches or key-value buffers per session, isolate them by `req.session_id` and reset whenever `req.directive_revision` increments or `POST /reset` is called.

## Step 3: Verify locally with HTTP health and step requests

Start your server locally and verify both endpoints:

```sh
UV_LINK_MODE=copy uv run --directory cerebellums/my-vla om-cerebellum-my-vla --host 127.0.0.1 --port 8765
curl -s http://127.0.0.1:8765/health
```

Confirm that `POST /step` returns valid JSON matching [protocol/cerebellum-http-v1.md](../protocol/cerebellum-http-v1.md) within your target control budget (`timeout_ms`). Never log raw credentials, and keep downloaded model weights in external caches (`~/.cache/huggingface`, never inside the repository).

## Step 4: Register with O-Machine and pair with a Body

```sh
om embodied cerebellum add my_vla \
  --protocol action-chunk \
  --url http://127.0.0.1:8765 \
  --model org/my-vla-checkpoint \
  --vision \
  --stateful \
  --action-space-id my_action_space \
  --timeout-ms 5000

om embodied cerebellum test my_vla
om embodied body add my_robot --cerebellum my_vla --max-rate-hz 10
```

See [cerebellums/smolvla/](../cerebellums/smolvla/README.md) for a complete production reference wrapping `HuggingFaceVLA/smolvla_libero` on Apple Silicon MPS, CUDA, and CPU.
