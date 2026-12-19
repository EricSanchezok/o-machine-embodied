package dev.omachine.voice;

import de.maxhenkel.voicechat.api.Entity;
import de.maxhenkel.voicechat.api.Position;
import de.maxhenkel.voicechat.api.ServerLevel;
import de.maxhenkel.voicechat.api.ServerPlayer;
import de.maxhenkel.voicechat.api.VoicechatApi;
import de.maxhenkel.voicechat.api.VoicechatConnection;
import de.maxhenkel.voicechat.api.VoicechatPlugin;
import de.maxhenkel.voicechat.api.VoicechatServerApi;
import de.maxhenkel.voicechat.api.VolumeCategory;
import de.maxhenkel.voicechat.api.audiochannel.EntityAudioChannel;
import de.maxhenkel.voicechat.api.audiochannel.StaticAudioChannel;
import de.maxhenkel.voicechat.api.events.EventRegistration;
import de.maxhenkel.voicechat.api.events.VoicechatServerStartedEvent;
import de.maxhenkel.voicechat.api.opus.OpusEncoder;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.LockSupport;
import java.util.logging.Level;
import org.bukkit.Bukkit;
import org.bukkit.Location;
import org.bukkit.World;
import org.bukkit.entity.Player;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Simple Voice Chat plugin & streaming 3D audio router for {@code om-voice-bridge}.
 *
 * <p>Acoustic routing:
 * <ul>
 *   <li>Public speech within {@code entityDistance} (same world): {@link EntityAudioChannel}
 *       anchored to the speaking entity with OpenAL attenuation radius
 *       {@code entityAttenuationDistance} so client-side {@code Sound Physics Remastered} renders
 *       true 3D direction, cave reverb, and wall occlusion while meeting {@code radioGain} cleanly
 *       at the handoff boundary (zero dead zone, zero volume cliff).</li>
 *   <li>Public speech beyond {@code entityDistance} or in another dimension: automatic 2D
 *       {@link StaticAudioChannel} walkie-talkie fallback for opted-in listeners (zero duplicates).</li>
 *   <li>Private whispers ({@code /msg}, {@code /r}): strictly delivered only to the single
 *       recipient (3D filtered if nearby, 2D static if distant), never heard by bystanders.</li>
 * </ul>
 */
public final class VoiceBridgeService implements VoicechatPlugin {
    public static final String PLUGIN_ID = "om_voice_bridge";
    public static final String VOLUME_CATEGORY_ID = "omachine_ai";
    private static final short[] END_OF_STREAM = new short[0];
    private static final short[] SILENT_FRAME = new short[Pcm24kTo48kResampler.SVC_FRAME_SAMPLES];
    private static final long FRAME_DURATION_NS = 20_000_000L; // 20 ms

    private record SpokenUtterance(
        String speakerKey,
        UUID speakerUuid,
        String speakerName,
        String voice,
        double speechRate,
        String text,
        UUID privateTargetUuid,
        boolean forceStaticOnly,
        long enqueuedAtMs
    ) {
    }

    private static final class ActivePlayback {
        final AtomicBoolean cancelled = new AtomicBoolean(false);
        final Set<UUID> skippedListeners = ConcurrentHashMap.newKeySet();
    }

    private final class SpeakerWorker {
        final String speakerKey;
        final Deque<SpokenUtterance> queue = new ArrayDeque<>();
        boolean running = false;
        volatile ActivePlayback active = null;

        SpeakerWorker(String speakerKey) {
            this.speakerKey = speakerKey;
        }
    }

    private final JavaPlugin plugin;
    private final VoiceConfig config;
    private final DashScopeTtsClient ttsClient;
    private final AtomicReference<VoicechatServerApi> serverApiRef = new AtomicReference<>();
    private final ConcurrentHashMap<String, SpeakerWorker> speakerWorkers = new ConcurrentHashMap<>();
    private final ExecutorService playbackExecutor;
    private final ExecutorService ttsExecutor;
    private final AtomicBoolean shuttingDown = new AtomicBoolean(false);

    public VoiceBridgeService(JavaPlugin plugin, VoiceConfig config, DashScopeTtsClient ttsClient) {
        this.plugin = plugin;
        this.config = config;
        this.ttsClient = ttsClient;
        this.playbackExecutor = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "om-voice-pacer");
            t.setDaemon(true);
            return t;
        });
        this.ttsExecutor = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "om-voice-tts");
            t.setDaemon(true);
            return t;
        });
    }

    @Override
    public String getPluginId() {
        return PLUGIN_ID;
    }

    @Override
    public void initialize(VoicechatApi api) {
        // Server API becomes available in VoicechatServerStartedEvent.
    }

    @Override
    public void registerEvents(EventRegistration registration) {
        registration.registerEvent(VoicechatServerStartedEvent.class, this::onVoicechatServerStarted);
    }

    private void onVoicechatServerStarted(VoicechatServerStartedEvent event) {
        VoicechatServerApi api = event.getVoicechat();
        serverApiRef.set(api);
        try {
            VolumeCategory category = api.volumeCategoryBuilder()
                .setId(VOLUME_CATEGORY_ID)
                .setName("O-Machine 语音")
                .setDescription("O-Machine AI 伙伴 3D 空间语音与远距对讲机音量")
                .setIcon(buildSpeakerCategoryIcon())
                .build();
            api.registerVolumeCategory(category);
            plugin.getLogger().info("Connected to Simple Voice Chat API and registered volume category '" + VOLUME_CATEGORY_ID + "'.");
        } catch (Throwable t) {
            plugin.getLogger().log(Level.WARNING, "Connected to Simple Voice Chat API (volume category registration skipped)", t);
        }
    }

    public boolean isVoicechatReady() {
        return serverApiRef.get() != null;
    }

    public int countConnectedVoicePlayers() {
        VoicechatServerApi api = serverApiRef.get();
        if (api == null) {
            return 0;
        }
        int count = 0;
        for (Player p : Bukkit.getOnlinePlayers()) {
            VoicechatConnection conn = api.getConnectionOf(p.getUniqueId());
            if (conn != null && conn.isConnected()) {
                count++;
            }
        }
        return count;
    }

    /** Enqueues public chat speech for an enabled speaker. */
    public void enqueuePublicSpeech(Player speaker, String rawMessage) {
        VoiceConfig.Snapshot snap = config.snapshot();
        VoiceConfig.SpeakerSpec spec = snap.findSpeaker(speaker.getName());
        if (spec == null || !spec.enabled()) {
            return;
        }
        if (snap.resolveApiKey().isEmpty() || !isVoicechatReady()) {
            return;
        }
        String clean = SpeechTextSanitizer.sanitize(rawMessage);
        if (clean.isEmpty()) {
            return;
        }
        enqueueUtterance(new SpokenUtterance(
            speaker.getUniqueId().toString(),
            speaker.getUniqueId(),
            speaker.getName(),
            spec.voice(),
            spec.speechRate(),
            clean,
            null,
            false,
            System.currentTimeMillis()
        ), snap.maxQueueDepth());
    }

    /** Enqueues a private whisper strictly for {@code recipient} with zero third-party leakage. */
    public void enqueuePrivateWhisper(Player speaker, Player recipient, String rawMessage) {
        VoiceConfig.Snapshot snap = config.snapshot();
        VoiceConfig.SpeakerSpec spec = snap.findSpeaker(speaker.getName());
        if (spec == null || !spec.enabled()) {
            return;
        }
        if (snap.resolveApiKey().isEmpty() || !isVoicechatReady()) {
            return;
        }
        if (snap.isMuted(recipient.getUniqueId())) {
            return;
        }
        String clean = SpeechTextSanitizer.sanitize(rawMessage);
        if (clean.isEmpty()) {
            return;
        }
        enqueueUtterance(new SpokenUtterance(
            speaker.getUniqueId().toString(),
            speaker.getUniqueId(),
            speaker.getName(),
            spec.voice(),
            spec.speechRate(),
            clean,
            recipient.getUniqueId(),
            false,
            System.currentTimeMillis()
        ), snap.maxQueueDepth());
    }

    /** Plays a short personal voice preview exclusively in {@code viewer}'s ears. */
    public void enqueuePersonalPreview(Player viewer, String voiceId, double speechRate, String sampleText) {
        VoiceConfig.Snapshot snap = config.snapshot();
        if (snap.resolveApiKey().isEmpty() || !isVoicechatReady()) {
            return;
        }
        String key = "preview:" + viewer.getUniqueId();
        stopSpeakerKey(key);
        enqueueUtterance(new SpokenUtterance(
            key,
            viewer.getUniqueId(),
            viewer.getName(),
            voiceId,
            VoiceConfig.clampSpeechRate(speechRate),
            sampleText,
            viewer.getUniqueId(),
            true,
            System.currentTimeMillis()
        ), 1);
    }

    /** Stops currently active playback strictly for {@code listenerUuid} without interrupting other players. */
    public int stopForListener(UUID listenerUuid) {
        int stopped = 0;
        for (SpeakerWorker worker : speakerWorkers.values()) {
            ActivePlayback active = worker.active;
            if (active != null) {
                active.skippedListeners.add(listenerUuid);
                stopped++;
            }
        }
        stopSpeakerKey("preview:" + listenerUuid);
        return stopped;
    }

    /** Cancels all active and queued speech across all speakers (OP `/om-voice stop all` or shutdown). */
    public int stopAll() {
        int stopped = 0;
        for (SpeakerWorker worker : speakerWorkers.values()) {
            synchronized (worker) {
                if (worker.active != null) {
                    worker.active.cancelled.set(true);
                    stopped++;
                }
                worker.queue.clear();
            }
        }
        return stopped;
    }

    public void shutdown() {
        shuttingDown.set(true);
        stopAll();
        ttsExecutor.shutdownNow();
        playbackExecutor.shutdownNow();
    }

    private void stopSpeakerKey(String key) {
        SpeakerWorker worker = speakerWorkers.get(key);
        if (worker == null) {
            return;
        }
        synchronized (worker) {
            if (worker.active != null) {
                worker.active.cancelled.set(true);
            }
            worker.queue.clear();
        }
    }

    private void enqueueUtterance(SpokenUtterance utterance, int maxQueueDepth) {
        if (shuttingDown.get()) {
            return;
        }
        SpeakerWorker worker = speakerWorkers.computeIfAbsent(utterance.speakerKey(), SpeakerWorker::new);
        synchronized (worker) {
            while (worker.queue.size() >= maxQueueDepth) {
                worker.queue.pollFirst();
            }
            worker.queue.addLast(utterance);
            if (!worker.running) {
                worker.running = true;
                playbackExecutor.submit(() -> drainSpeakerQueue(worker));
            }
        }
    }

    private void drainSpeakerQueue(SpeakerWorker worker) {
        while (!shuttingDown.get()) {
            SpokenUtterance next;
            synchronized (worker) {
                next = worker.queue.pollFirst();
                if (next == null) {
                    worker.running = false;
                    worker.active = null;
                    return;
                }
            }
            VoiceConfig.Snapshot snap = config.snapshot();
            long ageMs = System.currentTimeMillis() - next.enqueuedAtMs();
            if (ageMs > snap.queueTtlSeconds() * 1000L) {
                continue;
            }
            ActivePlayback playback = new ActivePlayback();
            worker.active = playback;
            try {
                streamAndPlayUtterance(next, snap, playback);
            } catch (Throwable t) {
                plugin.getLogger().log(Level.WARNING, "Voice playback error for " + next.speakerName(), t);
            } finally {
                worker.active = null;
            }
        }
    }

    private record RoutingSnapshot(
        EntityAudioChannel nearChannel,
        Map<UUID, StaticAudioChannel> radioChannels,
        boolean hasAnyEligibleListener
    ) {
    }

    private void streamAndPlayUtterance(
        SpokenUtterance utterance,
        VoiceConfig.Snapshot snap,
        ActivePlayback playback
    ) {
        VoicechatServerApi api = serverApiRef.get();
        if (api == null) {
            return;
        }
        String apiKey = snap.resolveApiKey();
        if (apiKey.isEmpty()) {
            return;
        }

        RoutingSnapshot routing;
        try {
            if (Bukkit.isPrimaryThread()) {
                routing = buildRoutingChannels(api, utterance, snap, playback);
            } else {
                routing = Bukkit.getScheduler()
                    .callSyncMethod(plugin, () -> buildRoutingChannels(api, utterance, snap, playback))
                    .get(2, TimeUnit.SECONDS);
            }
        } catch (Exception e) {
            if (!shuttingDown.get()) {
                plugin.getLogger().log(Level.WARNING, "Failed to resolve audio routing channels", e);
            }
            return;
        }
        if (routing == null || !routing.hasAnyEligibleListener()) {
            return;
        }

        BlockingQueue<short[]> frameQueue = new LinkedBlockingQueue<>(250);
        Future<?> producerFuture = ttsExecutor.submit(() -> {
            Pcm24kTo48kResampler resampler = new Pcm24kTo48kResampler();
            try {
                for (String part : SpeechTextSanitizer.segments(utterance.text(), snap.maxSpokenChars())) {
                    if (playback.cancelled.get() || shuttingDown.get()) break;
                    ttsClient.streamPcm24k(
                        snap.endpoint(),
                        apiKey,
                        snap.model(),
                        utterance.voice(),
                        snap.languageType(),
                        utterance.speechRate(),
                        part,
                        playback.cancelled,
                        chunk -> {
                            if (!playback.cancelled.get()) {
                                resampler.feed24kPcmLe(chunk, frame -> offerFrame(frameQueue, frame, playback.cancelled));
                            }
                        }
                    );
                }
                if (!playback.cancelled.get()) {
                    resampler.finish(frame -> offerFrame(frameQueue, frame, playback.cancelled));
                }
            } catch (DashScopeTtsClient.TtsException e) {
                if (!playback.cancelled.get()) {
                    plugin.getLogger().warning(
                        "TTS synthesis failed for " + utterance.speakerName()
                            + " (voice=" + utterance.voice() + "): " + e.getMessage()
                    );
                }
            } finally {
                offerFrame(frameQueue, END_OF_STREAM, playback.cancelled);
            }
        });

        OpusEncoder nearEncoder = null;
        OpusEncoder radioEncoder = null;
        try {
            if (routing.nearChannel() != null) {
                nearEncoder = api.createEncoder();
            }
            if (!routing.radioChannels().isEmpty()) {
                radioEncoder = api.createEncoder();
            }

            // Wait for first audio frame, plus tiny 20ms jitter cushion for smooth streaming.
            short[] firstFrame = awaitFrame(frameQueue, playback.cancelled, snap.requestTimeoutMs());
            if (firstFrame == null || firstFrame.length == 0 || playback.cancelled.get()) {
                return;
            }
            if (frameQueue.isEmpty()) {
                Thread.sleep(20);
            }

            long nextSendNs = System.nanoTime();
            short[] frame = firstFrame;
            Set<UUID> flushedRadio = ConcurrentHashMap.newKeySet();
            float radioGain = utterance.forceStaticOnly() ? 1.0f : snap.radioGain();

            // Prime client Opus decoder, OpenAL source, and Sound Physics raytracer with 20 ms silence.
            encodeAndSendFrame(SILENT_FRAME, routing, nearEncoder, radioEncoder, radioGain, playback, flushedRadio);
            nextSendNs = paceNextFrame(nextSendNs);

            while (frame != null && frame.length > 0 && !playback.cancelled.get() && !shuttingDown.get()) {
                encodeAndSendFrame(frame, routing, nearEncoder, radioEncoder, radioGain, playback, flushedRadio);
                nextSendNs = paceNextFrame(nextSendNs);
                frame = awaitFrame(frameQueue, playback.cancelled, snap.requestTimeoutMs());
            }

            // Send 20 ms trailing silence before channel flush so Opus/OpenAL settles cleanly at zero.
            if (!shuttingDown.get()) {
                encodeAndSendFrame(SILENT_FRAME, routing, nearEncoder, radioEncoder, radioGain, playback, flushedRadio);
                paceNextFrame(nextSendNs);
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            playback.cancelled.set(true);
            producerFuture.cancel(true);
            if (routing.nearChannel() != null) {
                try {
                    routing.nearChannel().flush();
                } catch (Throwable ignored) {
                    // ignore flush error on shutdown
                }
            }
            for (StaticAudioChannel ch : routing.radioChannels().values()) {
                try {
                    ch.flush();
                } catch (Throwable ignored) {
                    // ignore flush error on shutdown
                }
            }
            if (nearEncoder != null) {
                try {
                    nearEncoder.close();
                } catch (Throwable ignored) {
                    // ignore native encoder close error
                }
            }
            if (radioEncoder != null) {
                try {
                    radioEncoder.close();
                } catch (Throwable ignored) {
                    // ignore native encoder close error
                }
            }
        }
    }

    private void encodeAndSendFrame(
        short[] frame,
        RoutingSnapshot routing,
        OpusEncoder nearEncoder,
        OpusEncoder radioEncoder,
        float radioGain,
        ActivePlayback playback,
        Set<UUID> flushedRadio
    ) {
        if (routing.nearChannel() != null && nearEncoder != null) {
            byte[] opusNear = nearEncoder.encode(frame);
            routing.nearChannel().send(opusNear);
        }
        if (!routing.radioChannels().isEmpty() && radioEncoder != null) {
            short[] radioPcm = Pcm24kTo48kResampler.scaleGain(frame, radioGain);
            byte[] opusRadio = radioEncoder.encode(radioPcm);
            for (Map.Entry<UUID, StaticAudioChannel> entry : routing.radioChannels().entrySet()) {
                UUID listenerId = entry.getKey();
                StaticAudioChannel ch = entry.getValue();
                if (playback.skippedListeners.contains(listenerId) || config.snapshot().isMuted(listenerId)) {
                    if (flushedRadio.add(listenerId)) {
                        ch.flush();
                    }
                    continue;
                }
                ch.send(opusRadio);
            }
        }
    }

    private static long paceNextFrame(long currentTargetNs) {
        long nextSendNs = currentTargetNs + FRAME_DURATION_NS;
        long sleepNs = nextSendNs - System.nanoTime();
        if (sleepNs > 0) {
            LockSupport.parkNanos(sleepNs);
        } else if (sleepNs < -200_000_000L) {
            // Re-anchor monotonic clock after any transient GC/network stall.
            nextSendNs = System.nanoTime();
        }
        return nextSendNs;
    }

    private RoutingSnapshot buildRoutingChannels(
        VoicechatServerApi api,
        SpokenUtterance utterance,
        VoiceConfig.Snapshot snap,
        ActivePlayback playback
    ) {
        Map<UUID, StaticAudioChannel> radioChannels = new HashMap<>();

        // Personal preview (or static-only target): always private StaticAudioChannel directly to target.
        if (utterance.forceStaticOnly() && utterance.privateTargetUuid() != null) {
            Player target = Bukkit.getPlayer(utterance.privateTargetUuid());
            if (target != null && target.isOnline()) {
                VoicechatConnection conn = api.getConnectionOf(target.getUniqueId());
                if (conn != null && conn.isConnected()) {
                    ServerLevel level = api.fromServerLevel(target.getWorld());
                    StaticAudioChannel ch = api.createStaticAudioChannel(UUID.randomUUID(), level, conn);
                    if (ch != null) {
                        ch.setCategory(VOLUME_CATEGORY_ID);
                        radioChannels.put(target.getUniqueId(), ch);
                    }
                }
            }
            return new RoutingSnapshot(null, radioChannels, !radioChannels.isEmpty());
        }

        Player speaker = Bukkit.getPlayer(utterance.speakerUuid());
        if (speaker == null || !speaker.isOnline()) {
            return new RoutingSnapshot(null, radioChannels, false);
        }

        World speakerWorld = speaker.getWorld();
        Location speakerLoc = speaker.getLocation();
        double maxDistSq = (double) snap.entityDistance() * (double) snap.entityDistance();
        boolean hasNearListener = false;

        List<Player> candidates = new ArrayList<>();
        if (utterance.privateTargetUuid() != null) {
            Player target = Bukkit.getPlayer(utterance.privateTargetUuid());
            if (target != null && target.isOnline()) {
                candidates.add(target);
            }
        } else {
            candidates.addAll(Bukkit.getOnlinePlayers());
        }

        for (Player listener : candidates) {
            UUID listenerId = listener.getUniqueId();
            if (listenerId.equals(utterance.speakerUuid()) && utterance.privateTargetUuid() == null) {
                continue;
            }
            if (snap.isMuted(listenerId)) {
                continue;
            }
            VoicechatConnection conn = api.getConnectionOf(listenerId);
            if (conn == null || !conn.isConnected()) {
                continue;
            }

            boolean sameWorld = listener.getWorld().equals(speakerWorld);
            boolean withinRange = sameWorld && listener.getLocation().distanceSquared(speakerLoc) <= maxDistSq;
            if (withinRange) {
                hasNearListener = true;
            } else if (utterance.privateTargetUuid() != null || snap.isRadioEnabled(listenerId)) {
                ServerLevel listenerLevel = api.fromServerLevel(listener.getWorld());
                StaticAudioChannel ch = api.createStaticAudioChannel(UUID.randomUUID(), listenerLevel, conn);
                if (ch != null) {
                    ch.setCategory(VOLUME_CATEGORY_ID);
                    radioChannels.put(listenerId, ch);
                }
            }
        }

        EntityAudioChannel nearChannel = null;
        if (hasNearListener) {
            Entity speakerEntity = api.fromEntity(speaker);
            nearChannel = api.createEntityAudioChannel(UUID.randomUUID(), speakerEntity);
            if (nearChannel != null) {
                float attenuationDistance = snap.entityAttenuationDistance();
                nearChannel.setDistance(attenuationDistance);
                nearChannel.setCategory(VOLUME_CATEGORY_ID);
                Set<UUID> farSet = Set.copyOf(radioChannels.keySet());
                UUID privateTarget = utterance.privateTargetUuid();
                UUID speakerId = utterance.speakerUuid();
                nearChannel.setFilter((ServerPlayer sp) -> {
                    if (playback.cancelled.get()) {
                        return false;
                    }
                    UUID id = sp.getUuid();
                    if (playback.skippedListeners.contains(id) || config.snapshot().isMuted(id)) {
                        return false;
                    }
                    if (farSet.contains(id)) {
                        return false;
                    }
                    if (privateTarget != null) {
                        return id.equals(privateTarget);
                    }
                    if (id.equals(speakerId)) {
                        return false;
                    }
                    // Guard live 3D range using the attenuation radius (not the 3D/2D handoff radius)
                    // so listeners stepping past entityDistance mid-utterance finish smoothly without cutoff.
                    Position lp = sp.getPosition();
                    Position spPos = speakerEntity.getPosition();
                    if (lp != null && spPos != null) {
                        double dx = lp.getX() - spPos.getX();
                        double dy = lp.getY() - spPos.getY();
                        double dz = lp.getZ() - spPos.getZ();
                        if (dx * dx + dy * dy + dz * dz > (double) attenuationDistance * (double) attenuationDistance + 4.0) {
                            return false;
                        }
                    }
                    return true;
                });
            }
        }

        boolean eligible = (nearChannel != null) || !radioChannels.isEmpty();
        return new RoutingSnapshot(nearChannel, radioChannels, eligible);
    }

    static short[] awaitFrame(BlockingQueue<short[]> frames, AtomicBoolean cancelled, int timeoutMs)
        throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs);
        while (!cancelled.get() && System.nanoTime() < deadline) {
            short[] frame = frames.poll(100, TimeUnit.MILLISECONDS);
            if (frame != null) return frame;
        }
        return null;
    }

    static void offerFrame(BlockingQueue<short[]> queue, short[] frame, AtomicBoolean cancelled) {
        while (!cancelled.get()) {
            try {
                if (queue.offer(frame, 100, TimeUnit.MILLISECONDS)) {
                    return;
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }

    /** Crisp 16x16 ARGB speaker icon displayed beside "O-Machine 语音" in the SVC volume mixer. */
    private static int[][] buildSpeakerCategoryIcon() {
        int[][] icon = new int[16][16];
        int bg = 0x00000000;
        int body = 0xFFE8A8C0; // Emily soft rose-pink accent
        int highlight = 0xFFF7DCE7;
        int wave = 0xFF8EC2E6;
        for (int y = 0; y < 16; y++) {
            for (int x = 0; x < 16; x++) {
                icon[x][y] = bg;
            }
        }
        // Speaker box & cone
        for (int y = 6; y <= 9; y++) {
            for (int x = 2; x <= 4; x++) {
                icon[x][y] = body;
            }
        }
        for (int y = 5; y <= 10; y++) icon[5][y] = body;
        for (int y = 4; y <= 11; y++) icon[6][y] = highlight;
        for (int y = 3; y <= 12; y++) icon[7][y] = body;
        // Sound wave arcs
        for (int y = 6; y <= 9; y++) icon[10][y] = wave;
        icon[9][5] = wave;
        icon[9][10] = wave;
        for (int y = 5; y <= 10; y++) icon[13][y] = wave;
        icon[12][4] = wave;
        icon[12][11] = wave;
        return icon;
    }

    /** Convenience diagnostic summary for `/om-voice status`. */
    public String formatStatusSummary() {
        VoiceConfig.Snapshot snap = config.snapshot();
        boolean hasKey = !snap.resolveApiKey().isEmpty();
        List<String> enabledSpeakers = new ArrayList<>();
        for (VoiceConfig.SpeakerSpec sp : snap.speakersByLowerName().values()) {
            if (sp.enabled()) {
                enabledSpeakers.add(
                    sp.canonicalName() + "→" + VoiceCatalog.describe(sp.voice())
                        + "@" + VoiceConfig.formatSpeechRate(sp.speechRate()) + "x"
                );
            }
        }
        return String.format(
            Locale.ROOT,
            "SVC=%s (在线语音=%d) | Key=%s (%s) | 模型=%s | 3D=%dm(衰减%dm) + 对讲机=%s | 已启用角色=%s",
            isVoicechatReady() ? "已连接" : "未连接",
            countConnectedVoicePlayers(),
            hasKey ? "已就绪" : "未配置",
            snap.apiKeyEnv(),
            snap.model(),
            Math.round(snap.entityDistance()),
            Math.round(snap.entityAttenuationDistance()),
            snap.radioFallbackEnabled()
                ? String.format(Locale.ROOT, "开(%d%%)", Math.round(snap.radioGain() * 100.0f))
                : "关",
            enabledSpeakers.isEmpty() ? "无" : String.join(", ", enabledSpeakers)
        );
    }
}
