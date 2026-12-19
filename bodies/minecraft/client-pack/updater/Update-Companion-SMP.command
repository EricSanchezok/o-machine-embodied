#!/usr/bin/env bash
# One-click macOS launcher for O-Machine Companion SMP Client Updater.
# Automatically locates Java 21 across macOS JVMs, Homebrew, Prism Launcher, Modrinth App, and HMCL.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
JAR="${SCRIPT_DIR}/om-client-updater.jar"

if [[ ! -f "${JAR}" ]]; then
  osascript -e 'display alert "O-Machine Updater" message "Missing om-client-updater.jar next to Update-Companion-SMP.command." as critical' 2>/dev/null || \
    echo "[O-Machine Updater] Missing ${JAR}" >&2
  exit 1
fi

is_java21_plus() {
  local bin="$1"
  [[ -x "${bin}" ]] || return 1
  local major
  major="$("${bin}" -version 2>&1 | sed -n 's/.*version "\([0-9][0-9]*\).*/\1/p' | head -n 1 || true)"
  [[ -n "${major}" && "${major}" -ge 21 ]]
}

find_java21() {
  local cand=""
  if [[ -n "${JAVA_HOME:-}" ]] && is_java21_plus "${JAVA_HOME}/bin/java"; then
    echo "${JAVA_HOME}/bin/java"
    return 0
  fi
  if command -v /usr/libexec/java_home >/dev/null 2>&1; then
    cand="$(/usr/libexec/java_home -v 21+ 2>/dev/null || true)"
    if [[ -n "${cand}" ]] && is_java21_plus "${cand}/bin/java"; then
      echo "${cand}/bin/java"
      return 0
    fi
  fi
  if command -v java >/dev/null 2>&1; then
    cand="$(command -v java)"
    if is_java21_plus "${cand}"; then
      echo "${cand}"
      return 0
    fi
  fi
  local search_roots=(
    "/opt/homebrew/opt/openjdk@21/bin/java"
    "/usr/local/opt/openjdk@21/bin/java"
    "${HOME}/Library/Application Support/PrismLauncher/java"
    "${HOME}/Library/Application Support/ModrinthApp/meta/java_versions"
    "${HOME}/.hmcl/java"
    "/Library/Java/JavaVirtualMachines"
  )
  for root in "${search_roots[@]}"; do
    if [[ -f "${root}" ]] && is_java21_plus "${root}"; then
      echo "${root}"
      return 0
    fi
    if [[ -d "${root}" ]]; then
      while IFS= read -r bin; do
        if is_java21_plus "${bin}"; then
          echo "${bin}"
          return 0
        fi
      done < <(find "${root}" -maxdepth 5 -type f -name java 2>/dev/null | sort -r)
    fi
  done
  return 1
}

JAVA_BIN="$(find_java21 || true)"
if [[ -z "${JAVA_BIN}" ]]; then
  osascript -e 'display alert "O-Machine Updater" message "Java 21 was not found automatically. Please install Java 21 (Eclipse Temurin / Adoptium) or launch Minecraft 1.21.4 once first." as critical' 2>/dev/null || \
    echo "[O-Machine Updater] Java 21 not found." >&2
  exit 1
fi

exec "${JAVA_BIN}" -Dsun.java2d.metal=true -Dapple.awt.application.name="O-Machine Updater" -jar "${JAR}" "$@"
