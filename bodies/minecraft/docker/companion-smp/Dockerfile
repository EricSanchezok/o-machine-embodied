# syntax=docker/dockerfile:1.7
#
# Thin, self-contained Paper 1.21.4 + curated addons + first-party O-Machine plugins image for O-Machine Companion SMP.
# Build context: repository root (`o-machine-embodied/`).
#
# - `fetcher` stage downloads and cryptographically verifies Paper 1.21.4 + 22 ordered
#   datapacks + 34 Paper plugins (incl. Simple Voice Chat, Emotecraft, CDisc, Lootin,
#   CarryOnPaper, Sleeper, RealisticSeasons, MineChess, EmakiCooking) against `addons.manifest.json`.
# - `plugin_builder` stage compiles the zero-dependency first-party Paper 1.21.4 plugins:
#   - `plugins/paper-thought-bubble` -> `om-thought-bubble.jar`
#   - `plugins/paper-chat-style` -> `om-chat-style.jar`
#   - `plugins/paper-voice-bridge` -> `om-voice-bridge.jar`
# - Runtime stage contains zero secrets and zero world data; `/data` stays mounted as
#   an external persistent volume so worlds survive image rebuilds and host migrations.

FROM python:3.12-slim AS fetcher

WORKDIR /build
COPY bodies/minecraft/docker/companion-smp/addons.manifest.json bodies/minecraft/docker/companion-smp/scripts/fetch-addons.py ./
RUN python3 fetch-addons.py --manifest addons.manifest.json --output /opt/omachine-mc

FROM gradle:8.11-jdk21 AS plugin_builder

WORKDIR /plugins
COPY plugins/paper-thought-bubble ./paper-thought-bubble
COPY plugins/paper-chat-style ./paper-chat-style
COPY plugins/paper-voice-bridge ./paper-voice-bridge
RUN cd /plugins/paper-thought-bubble && gradle --no-daemon clean jar && \
    cd /plugins/paper-chat-style && gradle --no-daemon clean jar && \
    cd /plugins/paper-voice-bridge && gradle --no-daemon clean test jar

FROM itzg/minecraft-server:java21

LABEL org.opencontainers.image.title="O-Machine Minecraft Companion SMP (Paper 1.21.4)" \
      org.opencontainers.image.description="Pre-baked, cloud-agnostic Paper 1.21.4 + 22 datapacks + 37 plugins (incl. Simple Voice Chat, Emotecraft, CDisc, Lootin, CarryOnPaper, Sleeper, RealisticSeasons, MineChess, EmakiCooking & om-thought-bubble/om-chat-style/om-voice-bridge) thin image for O-Machine embodied Minecraft companion" \
      org.opencontainers.image.source="https://github.com/EricSanchezok/o-machine-embodied"

COPY --from=fetcher /opt/omachine-mc /opt/omachine-mc
COPY --from=plugin_builder /plugins/paper-thought-bubble/build/libs/om-thought-bubble.jar /opt/omachine-mc/plugins/om-thought-bubble.jar
COPY --from=plugin_builder /plugins/paper-chat-style/build/libs/om-chat-style.jar /opt/omachine-mc/plugins/om-chat-style.jar
COPY --from=plugin_builder /plugins/paper-voice-bridge/build/libs/om-voice-bridge.jar /opt/omachine-mc/plugins/om-voice-bridge.jar
RUN printf '%s\n' 'om-thought-bubble.jar' 'om-chat-style.jar' 'om-voice-bridge.jar' >> /opt/omachine-mc/plugins.list
COPY bodies/minecraft/docker/companion-smp/omachine-entrypoint.sh /usr/local/bin/omachine-entrypoint.sh
RUN chmod +x /usr/local/bin/omachine-entrypoint.sh

# Default to offline Paper launch from the pre-baked server JAR (no runtime downloads).
ENV TYPE="CUSTOM" \
    CUSTOM_SERVER="/opt/omachine-mc/server/paper-1.21.4-232.jar" \
    USE_AIKAR_FLAGS="true" \
    OMACHINE_SYNC_MANAGED_ADDONS="true"

ENTRYPOINT ["/usr/local/bin/omachine-entrypoint.sh"]
