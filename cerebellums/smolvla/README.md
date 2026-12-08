# `cerebellums/smolvla` — Lightweight Remote SmolVLA (450M) Cerebellum Server

Serves Hugging Face's open-source **SmolVLA 450M** (`HuggingFaceVLA/smolvla_libero`) as a remote O-Machine `action_chunk` Cerebellum over HTTP (`POST /step`, `POST /reset`, `GET /health`), running natively on **Apple Silicon MPS**, **CUDA**, or **CPU**.

## Run Locally

```bash
uv run --directory cerebellums/smolvla om-cerebellum-smolvla --port 8765 --device auto
```

## Register with O-Machine

```bash
om embodied cerebellum add smolvla_libero \
  --protocol action-chunk \
  --url http://127.0.0.1:8765 \
  --model HuggingFaceVLA/smolvla_libero \
  --vision --stateful \
  --action-space-id libero_7dof_ee \
  --timeout-ms 5000

om embodied cerebellum test smolvla_libero
```
