# `cerebellums/template-python` — Canonical Remote Cerebellum Starter

Copy this directory to wrap any VLA, diffusion policy, RL model, or custom controller as a remote HTTP Cerebellum server for O-Machine.

## Run Locally

```bash
uv run --directory cerebellums/template-python om-cerebellum-template --port 8765
```

## Register with O-Machine

```bash
om embodied cerebellum add template_vla \
  --protocol action-chunk \
  --url http://127.0.0.1:8765 \
  --action-space-id template_7dof \
  --stateful
om embodied cerebellum test template_vla
```
