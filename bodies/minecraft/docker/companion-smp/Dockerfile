# syntax=docker/dockerfile:1.7
#
# Single-track, public, compliance-clean Paper 1.21.4 image for O-Machine Companion SMP.
# Build context: repository root (`o-machine-embodied/`).
#
# - `plugin_builder` stage compiles and unit-tests the zero-dependency first-party Paper 1.21.4 plugins:
#   - `plugins/paper-thought-bubble`  -> `om-thought-bubble.jar`
#   - `plugins/paper-chat-style`      -> `om-chat-style.jar`
#   - `plugins/paper-voice-bridge`    -> `om-voice-bridge.jar`
#   - `plugins/paper-gourmet-journal` -> `om-gourmet-journal.jar`
#   - `plugins/paper-race-defaults`   -> `om-race-defaults.jar`
#   - `plugins/paper-watch`           -> `om-watch.jar`
# - Runtime stage ships ONLY first-party O-Machine code, pinned SHA-256/SHA-512 manifests, and
#   idempotent auto-tuning scripts (zero redistributed third-party JARs, zero secrets, zero world data).
# - On first boot, `omachine-entrypoint.sh` fetches and cryptographically verifies Paper 1.21.4 +
#   24 ordered datapacks + 42 Paper plugins into `/data/.omachine-cache` (subsequent restarts hit
#   cache in <0.2 s with zero network traffic) and auto-applies conflict-free configs & permissions.

FROM --platform=$BUILDPLATFORM gradle:8.11-jdk21 AS plugin_builder

WORKDIR /plugins
COPY plugins/paper-thought-bubble ./paper-thought-bubble
COPY plugins/paper-chat-style ./paper-chat-style
COPY plugins/paper-voice-bridge ./paper-voice-bridge
COPY plugins/paper-gourmet-journal ./paper-gourmet-journal
COPY plugins/paper-race-defaults ./paper-race-defaults
COPY plugins/paper-watch ./paper-watch
RUN cd /plugins/paper-thought-bubble && gradle --no-daemon clean jar && \
    cd /plugins/paper-chat-style && gradle --no-daemon clean jar && \
    cd /plugins/paper-voice-bridge && gradle --no-daemon clean test jar && \
    cd /plugins/paper-gourmet-journal && gradle --no-daemon clean test jar && \
    cd /plugins/paper-race-defaults && gradle --no-daemon clean test jar && \
    cd /plugins/paper-watch && gradle --no-daemon clean test jar

FROM itzg/minecraft-server:java21

LABEL org.opencontainers.image.title="O-Machine Minecraft Companion SMP (Paper 1.21.4)" \
      org.opencontainers.image.description="Single-track, cloud-agnostic Paper 1.21.4 Companion SMP light image with pre-built O-Machine first-party plugins, SHA-512 first-boot addon cache, and zero-touch conflict-free auto-tuning" \
      org.opencontainers.image.source="https://github.com/EricSanchezok/o-machine-embodied" \
      org.opencontainers.image.licenses="MIT"

RUN apt-get update && \
    apt-get install -y --no-install-recommends python3 && \
    rm -rf /var/lib/apt/lists/*

RUN mkdir -p /opt/omachine-mc/first-party-plugins /opt/omachine-mc/scripts /opt/omachine-mc/config
COPY bodies/minecraft/docker/companion-smp/addons.manifest.json /opt/omachine-mc/addons.manifest.json
COPY bodies/minecraft/docker/companion-smp/config /opt/omachine-mc/config
COPY bodies/minecraft/docker/companion-smp/scripts/fetch-addons.py /opt/omachine-mc/scripts/fetch-addons.py
COPY bodies/minecraft/docker/companion-smp/scripts/apply-configs.py /opt/omachine-mc/scripts/apply-configs.py
COPY --from=plugin_builder /plugins/paper-thought-bubble/build/libs/om-thought-bubble.jar /opt/omachine-mc/first-party-plugins/om-thought-bubble.jar
COPY --from=plugin_builder /plugins/paper-chat-style/build/libs/om-chat-style.jar /opt/omachine-mc/first-party-plugins/om-chat-style.jar
COPY --from=plugin_builder /plugins/paper-voice-bridge/build/libs/om-voice-bridge.jar /opt/omachine-mc/first-party-plugins/om-voice-bridge.jar
COPY --from=plugin_builder /plugins/paper-gourmet-journal/build/libs/om-gourmet-journal.jar /opt/omachine-mc/first-party-plugins/om-gourmet-journal.jar
COPY --from=plugin_builder /plugins/paper-race-defaults/build/libs/om-race-defaults.jar /opt/omachine-mc/first-party-plugins/om-race-defaults.jar
COPY --from=plugin_builder /plugins/paper-watch/build/libs/om-watch.jar /opt/omachine-mc/first-party-plugins/om-watch.jar
COPY bodies/minecraft/docker/companion-smp/omachine-entrypoint.sh /usr/local/bin/omachine-entrypoint.sh
RUN chmod +x \
    /opt/omachine-mc/scripts/fetch-addons.py \
    /opt/omachine-mc/scripts/apply-configs.py \
    /usr/local/bin/omachine-entrypoint.sh

ENV TYPE="CUSTOM" \
    CUSTOM_SERVER="/data/.omachine-cache/server/paper-1.21.4-232.jar" \
    USE_AIKAR_FLAGS="true" \
    OMACHINE_SYNC_MANAGED_ADDONS="true" \
    OMACHINE_AUTO_TUNE="true"

ENTRYPOINT ["/usr/local/bin/omachine-entrypoint.sh"]
