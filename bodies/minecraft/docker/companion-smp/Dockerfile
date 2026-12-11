# syntax=docker/dockerfile:1.7
#
# Thin, self-contained Paper 1.21.4 + 44 curated addons image for O-Machine Companion SMP.
#
# - Build stage downloads and cryptographically verifies Paper 1.21.4 + 22 ordered
#   datapacks + 22 Paper plugins against `addons.manifest.json`.
# - Runtime stage contains zero secrets and zero world data; `/data` stays mounted as
#   an external persistent volume so worlds survive image rebuilds and host migrations.

FROM python:3.12-slim AS fetcher

WORKDIR /build
COPY addons.manifest.json scripts/fetch-addons.py ./
RUN python3 fetch-addons.py --manifest addons.manifest.json --output /opt/omachine-mc

FROM itzg/minecraft-server:java21

LABEL org.opencontainers.image.title="O-Machine Minecraft Companion SMP (Paper 1.21.4)" \
      org.opencontainers.image.description="Pre-baked, cloud-agnostic Paper 1.21.4 + 22 datapacks + 22 plugins thin image for O-Machine embodied Minecraft companion" \
      org.opencontainers.image.source="https://github.com/EricSanchezok/o-machine-embodied"

COPY --from=fetcher /opt/omachine-mc /opt/omachine-mc
COPY omachine-entrypoint.sh /usr/local/bin/omachine-entrypoint.sh
RUN chmod +x /usr/local/bin/omachine-entrypoint.sh

# Default to offline Paper launch from the pre-baked server JAR (no runtime downloads).
ENV TYPE="CUSTOM" \
    CUSTOM_SERVER="/opt/omachine-mc/server/paper-1.21.4-232.jar" \
    USE_AIKAR_FLAGS="true" \
    OMACHINE_SYNC_MANAGED_ADDONS="true"

ENTRYPOINT ["/usr/local/bin/omachine-entrypoint.sh"]
