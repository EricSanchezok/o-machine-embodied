# syntax=docker/dockerfile:1.7
#
# Thin, self-contained Paper 1.21.4 + curated addons + om-thought-bubble image for O-Machine Companion SMP.
# Build context: repository root (`o-machine-embodied/`).
#
# - `fetcher` stage downloads and cryptographically verifies Paper 1.21.4 + 22 ordered
#   datapacks + 22 Paper plugins against `addons.manifest.json`.
# - `bubble_builder` stage compiles the zero-dependency first-party Paper 1.21.4 overhead
#   thought-bubble plugin (`plugins/paper-thought-bubble` -> `om-thought-bubble.jar`).
# - Runtime stage contains zero secrets and zero world data; `/data` stays mounted as
#   an external persistent volume so worlds survive image rebuilds and host migrations.

FROM python:3.12-slim AS fetcher

WORKDIR /build
COPY bodies/minecraft/docker/companion-smp/addons.manifest.json bodies/minecraft/docker/companion-smp/scripts/fetch-addons.py ./
RUN python3 fetch-addons.py --manifest addons.manifest.json --output /opt/omachine-mc

FROM gradle:8.11-jdk21 AS bubble_builder

WORKDIR /plugin
COPY plugins/paper-thought-bubble ./
RUN gradle --no-daemon clean jar

FROM itzg/minecraft-server:java21

LABEL org.opencontainers.image.title="O-Machine Minecraft Companion SMP (Paper 1.21.4)" \
      org.opencontainers.image.description="Pre-baked, cloud-agnostic Paper 1.21.4 + 22 datapacks + 23 plugins (incl. om-thought-bubble) thin image for O-Machine embodied Minecraft companion" \
      org.opencontainers.image.source="https://github.com/EricSanchezok/o-machine-embodied"

COPY --from=fetcher /opt/omachine-mc /opt/omachine-mc
COPY --from=bubble_builder /plugin/build/libs/om-thought-bubble.jar /opt/omachine-mc/plugins/om-thought-bubble.jar
RUN printf '%s\n' 'om-thought-bubble.jar' >> /opt/omachine-mc/plugins.list
COPY bodies/minecraft/docker/companion-smp/omachine-entrypoint.sh /usr/local/bin/omachine-entrypoint.sh
RUN chmod +x /usr/local/bin/omachine-entrypoint.sh

# Default to offline Paper launch from the pre-baked server JAR (no runtime downloads).
ENV TYPE="CUSTOM" \
    CUSTOM_SERVER="/opt/omachine-mc/server/paper-1.21.4-232.jar" \
    USE_AIKAR_FLAGS="true" \
    OMACHINE_SYNC_MANAGED_ADDONS="true"

ENTRYPOINT ["/usr/local/bin/omachine-entrypoint.sh"]
