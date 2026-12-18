#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if command -v gradle >/dev/null 2>&1; then
  (cd "$SCRIPT_DIR" && gradle --no-daemon clean test jar)
else
  docker run --rm \
    -v "$SCRIPT_DIR:/work" \
    -v om-gradle-cache:/home/gradle/.gradle \
    -w /work \
    gradle:8.11-jdk21 \
    gradle --no-daemon clean test jar
fi

ls -lh "$SCRIPT_DIR/build/libs/om-gourmet-journal.jar"
