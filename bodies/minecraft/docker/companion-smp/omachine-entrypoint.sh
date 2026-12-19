#!/usr/bin/env bash
# Single-track entrypoint wrapper for O-Machine Companion SMP (Paper 1.21.4).
#
# Runs BEFORE upstream `itzg/minecraft-server` `/start` so that:
# 1. Paper 1.21.4 + 24 ordered datapacks + 42 Paper plugins are fetched and verified
#    by SHA-256 / SHA-512 into `/data/.omachine-cache` (subsequent restarts hit cache
#    in <0.2 s with zero network traffic).
# 2. All managed plugins (manifest plugins + pre-built first-party `om-*.jar` plugins)
#    and ordered datapacks are synced into `/data/plugins` and `/data/${LEVEL}/datapacks`
#    BEFORE Paper generates chunk (0, 0), without touching unmanaged user-added plugins
#    or existing plugin config directories.
# 3. When `OMACHINE_AUTO_TUNE=true` (default), conflict-free configs, update-check
#    suppression, survival gamerules, and non-OP LuckPerms defaults are applied
#    automatically on first boot and on manifest upgrades (stamped in
#    `/data/.omachine-tuned-digest` so steady-state restarts skip immediately).

set -euo pipefail

BUNDLE_DIR="/opt/omachine-mc"
FIRST_PARTY_DIR="${BUNDLE_DIR}/first-party-plugins"
MANIFEST_PATH="${BUNDLE_DIR}/addons.manifest.json"
DATA_DIR="${DATA_DIR:-/data}"
CACHE_DIR="${DATA_DIR}/.omachine-cache"
WORLD_NAME="${LEVEL:-world}"
MC_UID="${UID:-1000}"
MC_GID="${GID:-1000}"

# Resolve exact pinned Paper filename from manifest so CUSTOM_SERVER never drifts.
PAPER_FILENAME="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["paper"]["filename"])' "${MANIFEST_PATH}")"
export CUSTOM_SERVER="${CACHE_DIR}/server/${PAPER_FILENAME}"

sync_managed_dir() {
  local src_primary="$1"
  local src_secondary="$2"
  local dst_dir="$3"
  local list_file="$4"
  local state_file="${dst_dir}/.omachine-managed.list"

  mkdir -p "${dst_dir}"

  # Remove ONLY previously managed artifacts dropped from a newer manifest.
  # Unmanaged server-local plugins (e.g. custom private plugins) are never touched.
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
    if [[ -n "${src_secondary}" && -f "${src_secondary}/${filename}" ]]; then
      cp -f "${src_secondary}/${filename}" "${dst_dir}/${filename}"
    elif [[ -f "${src_primary}/${filename}" ]]; then
      cp -f "${src_primary}/${filename}" "${dst_dir}/${filename}"
    fi
  done < "${list_file}"

  cp -f "${list_file}" "${state_file}"
}

build_apply_args() {
  APPLY_ARGS=(
    --data-dir "${DATA_DIR}"
    --bundle-config-dir "${BUNDLE_DIR}/config"
    --authme-max-reg-per-ip "${MC_AUTHME_MAX_REG_PER_IP:-20}"
    --authme-max-login-per-ip "${MC_AUTHME_MAX_LOGIN_PER_IP:-20}"
    --bluemap-threads "${MC_BLUEMAP_RENDER_THREADS:-2}"
    --dhs-threads "${MC_DHS_THREADS:-2}"
    --imageframe-public-url "${MC_IMAGEFRAME_PUBLIC_URL:-}"
    --brewery-lang "${MC_BREWERY_LANG:-zh_CN}"
  )
  if [[ "${MC_AUTHME_PRIVATE:-false}" == "true" || "${MC_AUTHME_PRIVATE:-false}" == "TRUE" ]]; then
    APPLY_ARGS+=(--authme-private)
  fi
  if [[ "${MC_WAYSTONES_ONLY:-false}" == "true" || "${MC_WAYSTONES_ONLY:-false}" == "TRUE" ]]; then
    APPLY_ARGS+=(--waystones-only)
  fi
}

apply_rcon_defaults() {
  rcon-cli "gamerule playersSleepingPercentage 1" >/dev/null || true
  rcon-cli "gamerule doFireTick false" >/dev/null || true
  rcon-cli "gamerule disableElytraMovementCheck true" >/dev/null || true
  rcon-cli "execute in minecraft:the_nether run gamerule doFireTick false" >/dev/null || true
  rcon-cli "execute in minecraft:the_nether run gamerule disableElytraMovementCheck true" >/dev/null || true
  rcon-cli "execute in minecraft:the_end run gamerule disableElytraMovementCheck true" >/dev/null || true

  for perm in \
    "gsit.sit" \
    "gsit.lay" \
    "gsit.crawl" \
    "essentials.tpa" \
    "essentials.tpahere" \
    "essentials.tpaccept" \
    "essentials.tpdeny" \
    "essentials.tpacancel" \
    "essentials.back" \
    "essentials.spawn" \
    "essentials.msg" \
    "essentials.r" \
    "skinsrestorer.command.set" \
    "skinsrestorer.command.clear" \
    "axgraves.tp" \
    "teawaystones.use" \
    "teawaystones.craft" \
    "imageframe.create" \
    "imageframe.create.animated" \
    "imageframe.overlay" \
    "imageframe.clone" \
    "imageframe.playback" \
    "imageframe.select" \
    "imageframe.marker" \
    "imageframe.delete" \
    "imageframe.get" \
    "imageframe.rename" \
    "imageframe.refresh" \
    "imageframe.setaccess" \
    "asedit.copy" \
    "asedit.paste" \
    "om.bubble" \
    "om.bubble.toggle" \
    "om.chat.self" \
    "om.voice.self" \
    "om.gourmet.use" \
    "om.watch.use" \
    "voicechat.listen" \
    "voicechat.speak" \
    "voicechat.groups" \
    "carryon.use" \
    "carryon.carry.entities" \
    "carryon.carry.blocks" \
    "cdisc.create" \
    "cdisc.create.playlist" \
    "cdisc.player" \
    "cdisc.pair" \
    "cdisc.preset" \
    "cdisc.messages" \
    "cdisc.clear" \
    "cdisc.portable" \
    "cdisc.sneak_toggle" \
    "sleeper.sleep" \
    "sleeper.vote" \
    "minechess.join" \
    "minechess.leave" \
    "minechess.spectate" \
    "minechess.stats" \
    "emakicooking.use" \
    "emakicooking.station.chopping_board.use" \
    "emakicooking.station.chopping_board.cut" \
    "emakicooking.station.wok.use" \
    "emakicooking.station.wok.stir" \
    "emakicooking.station.wok.serve" \
    "emakicooking.station.grinder.use" \
    "emakicooking.station.steamer.use" \
    "emakicooking.station.steamer.fuel" \
    "emakicooking.station.steamer.moisture" \
    "emakicooking.recipe.*" \
    "emotes.play.player" \
    "emotes.stop.player" \
    "lootin.autoreplenish" \
    "timingsystem.packs.default" \
    "timingsystem.packs.racehoster" \
    "timingsystem.packs.trackbuilder" \
    "timingsystem.packs.eventhoster" \
    "timingsystem.packs.eventadmin" \
    "timingsystem.event.delete" \
    "timingsystem.heat.set.pushtopass" \
    "%permissionheat_set_pushtopass" \
    "timingsystem.heat.set.drs" \
    "timingsystem.heat.set.drsdowntime" \
    "timingsystem.heat.set.collision" \
    "timingsystem.heat.set.lonely" \
    "timingsystem.heat.set.reset" \
    "timingsystem.heat.set.lapreset" \
    "timingsystem.heat.set.ghostingdelta" \
    "timingsystem.heat.add.all" \
    "hikarivehicle.drive" \
    "hikarivehicle.place" \
    "mtvehicles.menu" \
    "mtvehicles.nolimit" \
    "mtvehicles.ride" \
    "mtvehicles.oppakken" \
    "mtvehicles.kofferbak" \
    "mtvehicles.delete" \
    "mtvehicles.setowner" \
    "mtvehicles.anwb" \
    "mtvehicles.repair" \
    "mtvehicles.refill" \
    "mtvehicles.benzine" \
    "mtvehicles.edit" \
    "mtvehicles.despawn"; do
    rcon-cli "lp group default permission set ${perm} true" >/dev/null || true
  done
  # Remove superseded limit/ghost nodes cleanly on upgrades from earlier Companion SMP releases.
  for obsolete_perm in \
    "mtvehicles.limit.3" \
    "mtvehicles.public" \
    "mtvehicles.private" \
    "mtvehicles.addmember" \
    "mtvehicles.addrider"; do
    rcon-cli "lp group default permission unset ${obsolete_perm}" >/dev/null || true
  done
  # Note: CarryOnPaper checks `carryon.carry.blocks` BEFORE `canCarryBlock()` and cancels every
  # empty-hand sneak-right-click on every block (blocking EmakiCooking stations) if denied.
  # Animals-only enforcement therefore relies on `blocks.allow-all: false` + `blocks.whitelist: []`.
}

if [[ "${OMACHINE_SYNC_MANAGED_ADDONS:-true}" == "true" ]]; then
  echo "[omachine-mc] hydrating SHA-512 addon cache in ${CACHE_DIR} ..."
  python3 "${BUNDLE_DIR}/scripts/fetch-addons.py" \
    --manifest "${MANIFEST_PATH}" \
    --output "${CACHE_DIR}" \
    --first-party-dir "${FIRST_PARTY_DIR}"

  echo "[omachine-mc] syncing managed plugins into ${DATA_DIR}/plugins ..."
  sync_managed_dir \
    "${CACHE_DIR}/plugins" \
    "${FIRST_PARTY_DIR}" \
    "${DATA_DIR}/plugins" \
    "${CACHE_DIR}/plugins.list"

  echo "[omachine-mc] syncing ordered datapacks into ${DATA_DIR}/${WORLD_NAME}/datapacks ..."
  sync_managed_dir \
    "${CACHE_DIR}/datapacks" \
    "" \
    "${DATA_DIR}/${WORLD_NAME}/datapacks" \
    "${CACHE_DIR}/datapacks.list"

  if [[ -f "${CACHE_DIR}/emotes.list" ]]; then
    echo "[omachine-mc] syncing Emotecraft server emotes into ${DATA_DIR}/emotes ..."
    sync_managed_dir \
      "${CACHE_DIR}/emotes" \
      "" \
      "${DATA_DIR}/emotes" \
      "${CACHE_DIR}/emotes.list"
  fi

  if [[ "$(id -u)" == "0" ]]; then
    chown -R "${MC_UID}:${MC_GID}" \
      "${CACHE_DIR}" \
      "${DATA_DIR}/plugins" \
      "${DATA_DIR}/emotes" \
      "${DATA_DIR}/${WORLD_NAME}" 2>/dev/null || true
  fi
else
  echo "[omachine-mc] OMACHINE_SYNC_MANAGED_ADDONS=false; skipping managed addon sync."
fi

if [[ "${OMACHINE_AUTO_TUNE:-true}" == "true" ]]; then
  build_apply_args
  # Pre-boot pass: ensures commands.yml pins /co -> coreprotect:co and tunes any existing configs.
  python3 "${BUNDLE_DIR}/scripts/apply-configs.py" "${APPLY_ARGS[@]}" || true
  if [[ "$(id -u)" == "0" && -f "${DATA_DIR}/commands.yml" ]]; then
    chown "${MC_UID}:${MC_GID}" "${DATA_DIR}/commands.yml" 2>/dev/null || true
  fi

  TUNED_DIGEST="$(
    {
      cat "$0" "${MANIFEST_PATH}" "${BUNDLE_DIR}/scripts/apply-configs.py"
      find "${BUNDLE_DIR}/config" -type f | sort | xargs -r cat 2>/dev/null || true
      printf '\n%s|%s|%s|%s|%s|%s|%s|%s\n' \
        "${MC_AUTHME_MAX_REG_PER_IP:-20}" \
        "${MC_AUTHME_MAX_LOGIN_PER_IP:-20}" \
        "${MC_AUTHME_PRIVATE:-false}" \
        "${MC_BLUEMAP_RENDER_THREADS:-2}" \
        "${MC_DHS_THREADS:-2}" \
        "${MC_WAYSTONES_ONLY:-false}" \
        "${MC_IMAGEFRAME_PUBLIC_URL:-}" \
        "${MC_BREWERY_LANG:-zh_CN}"
    } | sha256sum | awk '{print $1}'
  )"
  STAMP_FILE="${DATA_DIR}/.omachine-tuned-digest"
  PREV_DIGEST="$(cat "${STAMP_FILE}" 2>/dev/null || true)"

  if [[ "${PREV_DIGEST}" != "${TUNED_DIGEST}" ]]; then
    echo "[omachine-mc] scheduling post-boot auto-tune & LuckPerms sync (digest=${TUNED_DIGEST:0:12}) ..."
    (
      # Wait up to 300 s for Paper to finish booting and open RCON.
      ready=0
      for _ in $(seq 1 150); do
        if rcon-cli "list" >/dev/null 2>&1; then
          ready=1
          break
        fi
        sleep 2
      done
      if [[ "${ready}" != "1" ]]; then
        echo "[omachine-mc] auto-tune: timed out waiting for RCON; skipping this boot." >&2
        exit 0
      fi
      sleep 3

      build_apply_args
      rc=0
      python3 "${BUNDLE_DIR}/scripts/apply-configs.py" "${APPLY_ARGS[@]}" --exit-code-on-change || rc=$?
      if [[ "$(id -u)" == "0" ]]; then
        chown -R "${MC_UID}:${MC_GID}" "${DATA_DIR}/plugins" "${DATA_DIR}/config" "${DATA_DIR}/commands.yml" "${DATA_DIR}/spigot.yml" 2>/dev/null || true
      fi

      echo "[omachine-mc] auto-tune: applying survival gamerules and non-OP LuckPerms defaults ..."
      apply_rcon_defaults

      # Stamp BEFORE optional restart so we can never enter a restart loop.
      printf '%s\n' "${TUNED_DIGEST}" > "${STAMP_FILE}"
      if [[ "$(id -u)" == "0" ]]; then
        chown "${MC_UID}:${MC_GID}" "${STAMP_FILE}" 2>/dev/null || true
      fi

      if [[ "${rc}" == "10" && "${OMACHINE_AUTO_RESTART_ON_TUNE:-true}" == "true" ]]; then
        echo "[omachine-mc] auto-tune: newly generated plugin configs were patched; stopping once so container restarts cleanly with tuned settings ..."
        rcon-cli "stop" >/dev/null 2>&1 || true
      else
        echo "[omachine-mc] auto-tune: complete (rc=${rc}, no restart required)."
      fi
    ) &
  else
    echo "[omachine-mc] auto-tune: already up to date (digest=${TUNED_DIGEST:0:12})."
  fi
fi

exec /start "$@"
