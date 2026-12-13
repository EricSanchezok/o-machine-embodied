# `bodies/template-python` — Canonical 5-File Body Starter

Copy this directory to implement a new external O-Machine Body Adapter (game bridge, 3D simulator, or physical robot controller) in minutes.

## Validate Protocol Conformance

```bash
uv run --directory bodies/template-python om-body-check --module template_body.adapter
```

## Run Against `oms-ext-embodied`

```bash
# Mode 1: Managed local subprocess (zero ports, zero tokens)
om embodied body add template_body --transport stdio \
  --command uv --arg run --arg --directory --arg $(pwd)/bodies/template-python --arg om-body-template --arg --transport --arg stdio

# Mode 2: Reverse WebSocket (for remote / NAT-behind devices)
om embodied body add template_body
om embodied body token-create template_body
export OMACHINE_BODY_TOKEN="<minted-token>"
uv run --directory bodies/template-python om-body-template \
  --transport reverse-ws --ws-url ws://127.0.0.1:9470/v1/body --token-env OMACHINE_BODY_TOKEN
```
