#!/usr/bin/env bash
set -euo pipefail

# Launch both the remote SmolVLA 450M Cerebellum server and the LIBERO 3D
# Household Kitchen Body Adapter against a running O-Machine (`oms`) instance.
#
# Required environment variable:
#   OMACHINE_BODY_TOKEN  - Scoped Bearer token minted by `om embodied body token-create libero_kitchen --json`
#
# Optional environment variables:
#   OMACHINE_BODY_WS_URL  - Reverse-WS endpoint (default: ws://127.0.0.1:9470/v1/body)
#   OMACHINE_BODY_ID      - Registered body id (default: libero_kitchen)
#   SMOLVLA_HOST       - Cerebellum bind host (default: 127.0.0.1)
#   SMOLVLA_PORT       - Cerebellum bind port (default: 8765)
#   SMOLVLA_DEVICE     - auto | mps | cuda | cpu (default: auto)
#   LIBERO_SUITE       - Initial LIBERO suite (default: libero_spatial)
#   LIBERO_TASK_ID     - Initial LIBERO task index (default: 0)
#   LIBERO_RECORD_DIR  - Optional directory for HUD-annotated MP4 episode recordings

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
export UV_LINK_MODE="${UV_LINK_MODE:-copy}"

if [[ -z "${OMACHINE_BODY_TOKEN:-}" ]]; then
  echo "error: OMACHINE_BODY_TOKEN must be set (run: export OMACHINE_BODY_TOKEN=\"\$(om embodied body token-create libero_kitchen --json)\")" >&2
  exit 1
fi

OMACHINE_BODY_WS_URL="${OMACHINE_BODY_WS_URL:-ws://127.0.0.1:9470/v1/body}"
OMACHINE_BODY_ID="${OMACHINE_BODY_ID:-libero_kitchen}"
SMOLVLA_HOST="${SMOLVLA_HOST:-127.0.0.1}"
SMOLVLA_PORT="${SMOLVLA_PORT:-8765}"
SMOLVLA_DEVICE="${SMOLVLA_DEVICE:-auto}"
LIBERO_SUITE="${LIBERO_SUITE:-libero_spatial}"
LIBERO_TASK_ID="${LIBERO_TASK_ID:-0}"

CEREBELLUM_PID=""
cleanup() {
  if [[ -n "${CEREBELLUM_PID}" ]] && kill -0 "${CEREBELLUM_PID}" 2>/dev/null; then
    kill "${CEREBELLUM_PID}" 2>/dev/null || true
    wait "${CEREBELLUM_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

echo "[run-libero-smolvla] Starting SmolVLA Cerebellum on http://${SMOLVLA_HOST}:${SMOLVLA_PORT} (device=${SMOLVLA_DEVICE})..."
uv run --directory "${ROOT_DIR}/cerebellums/smolvla" om-cerebellum-smolvla \
  --host "${SMOLVLA_HOST}" \
  --port "${SMOLVLA_PORT}" \
  --device "${SMOLVLA_DEVICE}" &
CEREBELLUM_PID=$!

echo "[run-libero-smolvla] Waiting for Cerebellum /health..."
for _ in $(seq 1 120); do
  if ! kill -0 "${CEREBELLUM_PID}" 2>/dev/null; then
    echo "error: SmolVLA Cerebellum exited unexpectedly during startup" >&2
    exit 1
  fi
  if curl -fsS "http://${SMOLVLA_HOST}:${SMOLVLA_PORT}/health" >/dev/null 2>&1; then
    echo "[run-libero-smolvla] SmolVLA Cerebellum is healthy."
    break
  fi
  sleep 1
done

if ! curl -fsS "http://${SMOLVLA_HOST}:${SMOLVLA_PORT}/health" >/dev/null 2>&1; then
  echo "error: timed out waiting for SmolVLA Cerebellum /health" >&2
  exit 1
fi

BODY_ARGS=(
  --transport reverse-ws
  --ws-url "${OMACHINE_BODY_WS_URL}"
  --body-id "${OMACHINE_BODY_ID}"
  --token-env OMACHINE_BODY_TOKEN
  --suite "${LIBERO_SUITE}"
  --task-id "${LIBERO_TASK_ID}"
)
if [[ -n "${LIBERO_RECORD_DIR:-}" ]]; then
  BODY_ARGS+=(--record-dir "${LIBERO_RECORD_DIR}")
fi

echo "[run-libero-smolvla] Connecting LIBERO Kitchen Body (${OMACHINE_BODY_ID}) to ${OMACHINE_BODY_WS_URL}..."
uv run --directory "${ROOT_DIR}/bodies/libero-kitchen" om-body-libero-kitchen "${BODY_ARGS[@]}"
