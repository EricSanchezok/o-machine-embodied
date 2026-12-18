#!/usr/bin/env bash
# Cloud-agnostic operator CLI for O-Machine Companion SMP (Paper 1.21.4).
#
# Run from `bodies/minecraft/docker/companion-smp/` (or anywhere — resolves own root).
# Requires: docker (with `docker compose`), and python3 for `init`.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${ROOT_DIR}"

if [[ -f ".env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source ".env"
  set +a
fi

IMAGE_TAG="${MC_IMAGE:-ghcr.io/ericsanchezok/omachine-mc-companion-smp:1.21.4}"
CONTAINER="${MC_CONTAINER_NAME:-omachine-mc-smp}"
BACKUP_CONTAINER="${MC_BACKUP_CONTAINER_NAME:-omachine-mc-smp-backups}"
DATA_DIR="${MC_DATA_DIR:-./data}"

require_env() {
  if [[ ! -f ".env" ]]; then
    echo "Error: .env not found in ${ROOT_DIR}." >&2
    echo "Run: cp env.example .env  (then set MC_RCON_PASSWORD, MC_OPS, MC_WHITELIST)" >&2
    exit 1
  fi
  if [[ "${MC_RCON_PASSWORD:-}" == "" || "${MC_RCON_PASSWORD:-}" == "CHANGE_ME_STRONG_RANDOM_RCON_PASSWORD" ]]; then
    echo "Error: please set a strong unique MC_RCON_PASSWORD in .env first." >&2
    exit 1
  fi
}

rcon() {
  docker exec -i "${CONTAINER}" rcon-cli "$@"
}

usage() {
  cat <<'EOF'
Usage: ./scripts/mc.sh <command> [args]

Build & Distribution:
  build [--platform <arch>]   Build the pre-baked thin image (e.g. --platform linux/amd64)
  export-image [file.tar.gz]  Export the built image as a single portable .tar.gz archive

Lifecycle:
  pull                        Pull the latest public Companion SMP image from GHCR
  up                          Start Minecraft server + RCON hot-backup sidecar (auto-tunes on first boot)
  upgrade                     Pull latest image and recreate container cleanly (preserves world & custom plugins)
  down                        Stop containers cleanly (keeps ./data and ./backups intact)
  restart                     Restart the Minecraft server container
  logs                        Tail live server logs (Ctrl-C to exit)
  status                      Show container health, resource usage, and online players

First-Boot & Operations:
  init [--waystones-only] [--authme-private]
                              Patch plugin configs, set gamerules & LuckPerms defaults, verify datapacks
  chunky [radius]             Pre-generate Overworld chunks around spawn (default radius: 3000)
  chunky-status               Show Chunky pre-generation progress
  backup                      Trigger an immediate RCON-safe hot backup via mc-backup
  console [rcon command...]   Run an RCON command (or open interactive RCON shell if omitted)
EOF
}

cmd="${1:-help}"
shift || true

case "${cmd}" in
  build)
    platform=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --platform)
          platform="${2:?missing platform value (e.g. linux/amd64)}"
          shift 2
          ;;
        *)
          echo "Unknown build option: $1" >&2
          exit 1
          ;;
      esac
    done
    repo_root="$(cd "${ROOT_DIR}/../../../.." && pwd)"
    if [[ -n "${platform}" ]]; then
      echo "[mc] building thin image ${IMAGE_TAG} for ${platform} ..."
      docker buildx build --platform "${platform}" --load -f "${ROOT_DIR}/Dockerfile" -t "${IMAGE_TAG}" "${repo_root}"
    else
      echo "[mc] building thin image ${IMAGE_TAG} for host architecture ..."
      docker build -f "${ROOT_DIR}/Dockerfile" -t "${IMAGE_TAG}" "${repo_root}"
    fi
    ;;

  export-image)
    out_file="${1:-omachine-mc-companion-smp-1.21.4.tar.gz}"
    echo "[mc] exporting ${IMAGE_TAG} -> ${out_file} ..."
    docker save "${IMAGE_TAG}" | gzip -c > "${out_file}"
    ls -lh "${out_file}"
    echo "[mc] on the target server run: gunzip -c $(basename "${out_file}") | docker load"
    ;;

  pull)
    docker compose pull minecraft
    ;;

  up)
    require_env
    mkdir -p "${DATA_DIR}" "${MC_BACKUP_DIR:-./backups}"
    docker compose up -d
    echo "[mc] stack started. First boot auto-hydrates /data/.omachine-cache and applies conflict-free configs & LuckPerms."
    echo "[mc] watch startup via './scripts/mc.sh logs'."
    ;;

  upgrade)
    require_env
    docker compose pull minecraft
    docker compose up -d minecraft
    echo "[mc] upgraded to latest ${IMAGE_TAG}. Watch startup via './scripts/mc.sh logs'."
    ;;

  down)
    docker compose down
    ;;

  restart)
    docker compose restart minecraft
    ;;

  logs)
    docker compose logs -f --tail=150 minecraft
    ;;

  status)
    docker compose ps
    echo "--- container resources ---"
    docker stats --no-stream "${CONTAINER}" "${BACKUP_CONTAINER}" 2>/dev/null || true
    echo "--- online players ---"
    rcon "list" 2>/dev/null || echo "(server not reachable via RCON yet)"
    ;;

  init)
    require_env
    extra_flags=()
    if [[ "${MC_AUTHME_PRIVATE:-false}" == "true" || "${MC_AUTHME_PRIVATE:-false}" == "TRUE" ]]; then
      extra_flags+=(--authme-private)
    fi
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --waystones-only)
          extra_flags+=(--waystones-only)
          shift
          ;;
        --authme-private)
          extra_flags+=(--authme-private)
          shift
          ;;
        *)
          echo "Unknown init option: $1" >&2
          exit 1
          ;;
      esac
    done

    echo "[mc] waiting for ${CONTAINER} to report healthy ..."
    for _ in $(seq 1 40); do
      health="$(docker inspect --format '{{.State.Health.Status}}' "${CONTAINER}" 2>/dev/null || echo "starting")"
      if [[ "${health}" == "healthy" ]]; then
        break
      fi
      sleep 5
    done

    echo "[mc] applying idempotent plugin configs in ${DATA_DIR} ..."
    python3 "${SCRIPT_DIR}/apply-configs.py" \
      --data-dir "${DATA_DIR}" \
      --bundle-config-dir "${SCRIPT_DIR}/../config" \
      --authme-max-reg-per-ip "${MC_AUTHME_MAX_REG_PER_IP:-20}" \
      --authme-max-login-per-ip "${MC_AUTHME_MAX_LOGIN_PER_IP:-20}" \
      --bluemap-threads "${MC_BLUEMAP_RENDER_THREADS:-2}" \
      --dhs-threads "${MC_DHS_THREADS:-2}" \
      --imageframe-public-url "${MC_IMAGEFRAME_PUBLIC_URL:-}" \
      --brewery-lang "${MC_BREWERY_LANG:-zh_CN}" \
      "${extra_flags[@]}"

    echo "[mc] applying recommended survival gamerules and non-OP LuckPerms defaults ..."
    rcon "gamerule playersSleepingPercentage 1" || true
    rcon "gamerule doFireTick false" || true
    rcon "gamerule disableElytraMovementCheck true" || true
    rcon "execute in minecraft:the_nether run gamerule doFireTick false" || true
    rcon "execute in minecraft:the_nether run gamerule disableElytraMovementCheck true" || true
    rcon "execute in minecraft:the_end run gamerule disableElytraMovementCheck true" || true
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
      "om.bubble" \
      "om.bubble.toggle" \
      "om.chat.self" \
      "om.voice.self" \
      "om.gourmet.use" \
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
      "hikarivehicle.drive" \
      "hikarivehicle.place" \
      "mtvehicles.menu" \
      "mtvehicles.limit.3" \
      "mtvehicles.ride" \
      "mtvehicles.oppakken" \
      "mtvehicles.kofferbak" \
      "mtvehicles.public" \
      "mtvehicles.private" \
      "mtvehicles.addmember" \
      "mtvehicles.addrider"; do
      rcon "lp group default permission set ${perm} true" >/dev/null || true
    done
    # Note: CarryOnPaper checks `carryon.carry.blocks` BEFORE `canCarryBlock()`; animals-only
    # enforcement uses `blocks.allow-all: false` + `blocks.whitelist: []` so EmakiCooking works.

    echo "[mc] verifying datapack load order (later packs override earlier packs):"
    rcon "datapack list enabled" || true

    echo "[mc] restarting minecraft once so patched plugin & Paper configs take effect ..."
    docker compose restart minecraft
    echo "[mc] init complete! Next: run './scripts/mc.sh chunky 3000' once to pre-generate world chunks."
    ;;

  chunky)
    radius="${1:-3000}"
    echo "[mc] starting Chunky pre-generation for 'world' (radius=${radius}) ..."
    rcon "chunky world world"
    rcon "chunky center 0 0"
    rcon "chunky radius ${radius}"
    rcon "chunky start"
    echo "[mc] pre-generation started in background. Check progress via './scripts/mc.sh chunky-status'."
    ;;

  chunky-status)
    rcon "chunky progress"
    ;;

  backup)
    echo "[mc] triggering immediate RCON-safe hot backup via ${BACKUP_CONTAINER} ..."
    docker exec "${BACKUP_CONTAINER}" backup now
    ls -lh "${MC_BACKUP_DIR:-./backups}" | tail -n 10
    ;;

  console)
    if [[ $# -eq 0 ]]; then
      docker exec -it "${CONTAINER}" rcon-cli
    else
      rcon "$*"
    fi
    ;;

  help|-h|--help)
    usage
    ;;

  *)
    echo "Unknown command: ${cmd}" >&2
    usage
    exit 1
    ;;
esac
