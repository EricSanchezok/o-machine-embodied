#!/usr/bin/env bash
# Pre-start entrypoint wrapper for O-Machine Companion SMP thin image.
#
# Runs BEFORE upstream `itzg/minecraft-server` `/start` so that:
# 1. All 23 ordered worldgen/structure/gameplay datapacks are synced into
#    `/data/${LEVEL:-world}/datapacks` BEFORE Paper generates chunk (0, 0).
# 2. All 22 managed Paper plugins are synced into `/data/plugins` without
#    touching plugin config directories or extra user-added plugins.
# 3. Runtime requires zero outbound internet calls to PaperMC or Modrinth.

set -euo pipefail

BUNDLE_DIR="/opt/omachine-mc"
DATA_DIR="${DATA_DIR:-/data}"
WORLD_NAME="${LEVEL:-world}"
MC_UID="${UID:-1000}"
MC_GID="${GID:-1000}"

sync_managed_dir() {
  local src_dir="$1"
  local dst_dir="$2"
  local list_file="$3"
  local state_file="${dst_dir}/.omachine-managed.list"

  mkdir -p "${dst_dir}"

  # Remove only previously managed artifacts that were removed from a newer image.
  if [[ -f "${state_file}" ]]; then
    while IFS= read -r prev_file; do
      [[ -z "${prev_file}" ]] && continue
      if ! grep -Fxq "${prev_file}" "${list_file}"; then
        rm -f "${dst_dir}/${prev_file}"
      fi
    done < "${state_file}"
  fi

  # Copy current managed artifacts cleanly (overwrite updated pinned jars/zips).
  while IFS= read -r filename; do
    [[ -z "${filename}" ]] && continue
    cp -f "${src_dir}/${filename}" "${dst_dir}/${filename}"
  done < "${list_file}"

  cp -f "${list_file}" "${state_file}"
}

if [[ "${OMACHINE_SYNC_MANAGED_ADDONS:-true}" == "true" ]]; then
  echo "[omachine-mc] syncing managed plugins into ${DATA_DIR}/plugins ..."
  sync_managed_dir \
    "${BUNDLE_DIR}/plugins" \
    "${DATA_DIR}/plugins" \
    "${BUNDLE_DIR}/plugins.list"

  echo "[omachine-mc] syncing ordered datapacks into ${DATA_DIR}/${WORLD_NAME}/datapacks ..."
  sync_managed_dir \
    "${BUNDLE_DIR}/datapacks" \
    "${DATA_DIR}/${WORLD_NAME}/datapacks" \
    "${BUNDLE_DIR}/datapacks.list"

  if [[ "$(id -u)" == "0" ]]; then
    chown -R "${MC_UID}:${MC_GID}" \
      "${DATA_DIR}/plugins" \
      "${DATA_DIR}/${WORLD_NAME}" 2>/dev/null || true
  fi
else
  echo "[omachine-mc] OMACHINE_SYNC_MANAGED_ADDONS=false; skipping managed addon sync."
fi

exec /start "$@"
