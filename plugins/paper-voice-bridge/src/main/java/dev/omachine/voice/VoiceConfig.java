package dev.omachine.voice;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.OptionalDouble;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import org.bukkit.configuration.ConfigurationSection;
import org.bukkit.configuration.file.FileConfiguration;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Lock-free atomic configuration holder for {@code om-voice-bridge}.
 *
 * <p>API keys are resolved strictly from process environment variables and are NEVER written into
 * {@code config.yml} so world backups can never leak credentials.
 */
public final class VoiceConfig {
    public static final double MIN_SPEECH_RATE = 0.5;
    public static final double MAX_SPEECH_RATE = 2.0;
    public static final double DEFAULT_SPEECH_RATE = 1.0;
    public static final double DEFAULT_EMILY_SPEECH_RATE = 1.15;

    public record SpeakerSpec(String canonicalName, boolean enabled, String voice, double speechRate) {
    }

    public record Snapshot(
        String endpoint,
        String model,
        String languageType,
        String apiKeyEnv,
        int connectTimeoutMs,
        int requestTimeoutMs,
        float entityDistance,
        boolean radioFallbackEnabled,
        float radioGain,
        int maxSpokenChars,
        int maxQueueDepth,
        int queueTtlSeconds,
        int previewCooldownSeconds,
        Map<String, SpeakerSpec> speakersByLowerName,
        Set<UUID> mutedListeners,
        Set<UUID> radioDisabledListeners
    ) {
        public SpeakerSpec findSpeaker(String username) {
            if (username == null || username.isBlank()) {
                return null;
            }
            return speakersByLowerName.get(username.trim().toLowerCase(Locale.ROOT));
        }

        public boolean isMuted(UUID listenerUuid) {
            return mutedListeners.contains(listenerUuid);
        }

        public boolean isRadioEnabled(UUID listenerUuid) {
            return radioFallbackEnabled && !radioDisabledListeners.contains(listenerUuid);
        }

        public String resolveApiKey() {
            String primary = System.getenv(apiKeyEnv);
            if (primary != null && !primary.isBlank()) {
                return primary.trim();
            }
            if (!"DASHSCOPE_API_KEY".equals(apiKeyEnv)) {
                String fallback = System.getenv("DASHSCOPE_API_KEY");
                if (fallback != null && !fallback.isBlank()) {
                    return fallback.trim();
                }
            }
            return "";
        }
    }

    private static final String DEFAULT_ENDPOINT =
        "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation";
    private static final String DEFAULT_MODEL = "qwen3-tts-flash";
    private static final String DEFAULT_VOICE = "Maia";

    private final JavaPlugin plugin;
    private final AtomicReference<Snapshot> ref = new AtomicReference<>();

    public VoiceConfig(JavaPlugin plugin) {
        this.plugin = plugin;
        reload();
    }

    public Snapshot snapshot() {
        return ref.get();
    }

    public synchronized void reload() {
        plugin.reloadConfig();
        FileConfiguration cfg = plugin.getConfig();

        String endpoint = cfg.getString("provider.endpoint", DEFAULT_ENDPOINT);
        if (endpoint == null || endpoint.isBlank()) {
            endpoint = DEFAULT_ENDPOINT;
        }
        String model = cfg.getString("provider.model", DEFAULT_MODEL);
        if (model == null || model.isBlank()) {
            model = DEFAULT_MODEL;
        }
        String languageType = cfg.getString("provider.language_type", "Auto");
        String apiKeyEnv = cfg.getString("provider.api_key_env", "OM_VOICE_API_KEY");
        if (apiKeyEnv == null || apiKeyEnv.isBlank()) {
            apiKeyEnv = "OM_VOICE_API_KEY";
        }
        int connectTimeoutMs = Math.max(1_000, cfg.getInt("provider.connect_timeout_ms", 5_000));
        int requestTimeoutMs = Math.max(5_000, cfg.getInt("provider.request_timeout_ms", 25_000));

        float entityDistance = (float) Math.max(8.0, Math.min(256.0, cfg.getDouble("audio.entity_distance", 48.0)));
        boolean radioFallback = cfg.getBoolean("audio.radio_fallback_enabled", true);
        float radioGain = (float) Math.max(0.1, Math.min(1.2, cfg.getDouble("audio.radio_gain", 0.80)));
        int maxSpokenChars = Math.max(24, Math.min(300, cfg.getInt("audio.max_spoken_chars", 110)));
        int maxQueueDepth = Math.max(1, Math.min(8, cfg.getInt("audio.max_queue_depth", 2)));
        int queueTtlSeconds = Math.max(3, Math.min(60, cfg.getInt("audio.queue_ttl_seconds", 12)));
        int previewCooldownSeconds = Math.max(0, Math.min(60, cfg.getInt("audio.preview_cooldown_seconds", 5)));

        Map<String, SpeakerSpec> speakers = new LinkedHashMap<>();
        ConfigurationSection speakersSec = cfg.getConfigurationSection("speakers");
        if (speakersSec != null) {
            for (String key : speakersSec.getKeys(false)) {
                ConfigurationSection sub = speakersSec.getConfigurationSection(key);
                if (sub == null) {
                    continue;
                }
                boolean enabled = sub.getBoolean("enabled", false);
                String rawVoice = sub.getString("voice", DEFAULT_VOICE);
                String voice = VoiceCatalog.resolveVoiceId(rawVoice).orElse(DEFAULT_VOICE);
                double speechRate = clampSpeechRate(sub.getDouble("speech_rate", DEFAULT_SPEECH_RATE));
                speakers.put(key.toLowerCase(Locale.ROOT), new SpeakerSpec(key, enabled, voice, speechRate));
            }
        }
        if (speakers.isEmpty()) {
            speakers.put("emily", new SpeakerSpec("Emily", true, DEFAULT_VOICE, DEFAULT_EMILY_SPEECH_RATE));
        }

        Set<UUID> muted = parseUuidList(cfg.getStringList("listeners.muted"));
        Set<UUID> radioDisabled = parseUuidList(cfg.getStringList("listeners.radio_disabled"));

        ref.set(new Snapshot(
            endpoint.trim(),
            model.trim(),
            languageType == null ? "Auto" : languageType.trim(),
            apiKeyEnv.trim(),
            connectTimeoutMs,
            requestTimeoutMs,
            entityDistance,
            radioFallback,
            radioGain,
            maxSpokenChars,
            maxQueueDepth,
            queueTtlSeconds,
            previewCooldownSeconds,
            Collections.unmodifiableMap(speakers),
            Collections.unmodifiableSet(muted),
            Collections.unmodifiableSet(radioDisabled)
        ));
    }

    public synchronized SpeakerSpec setSpeakerVoice(String playerName, String voiceId, Double optionalSpeechRate) {
        Snapshot cur = ref.get();
        String lower = playerName.trim().toLowerCase(Locale.ROOT);
        SpeakerSpec existing = cur.speakersByLowerName().get(lower);
        String canonical = existing != null ? existing.canonicalName() : playerName.trim();
        boolean enabled = existing != null ? existing.enabled() : true;
        double speechRate = optionalSpeechRate != null
            ? clampSpeechRate(optionalSpeechRate)
            : (existing != null ? existing.speechRate() : DEFAULT_SPEECH_RATE);
        SpeakerSpec updated = new SpeakerSpec(canonical, enabled, voiceId, speechRate);

        Map<String, SpeakerSpec> nextMap = new LinkedHashMap<>(cur.speakersByLowerName());
        nextMap.put(lower, updated);
        updateSnapshotAndPersist(cur, nextMap, cur.mutedListeners(), cur.radioDisabledListeners());
        return updated;
    }

    public synchronized SpeakerSpec setSpeakerSpeechRate(String playerName, double speechRate) {
        Snapshot cur = ref.get();
        String lower = playerName.trim().toLowerCase(Locale.ROOT);
        SpeakerSpec existing = cur.speakersByLowerName().get(lower);
        String canonical = existing != null ? existing.canonicalName() : playerName.trim();
        boolean enabled = existing != null ? existing.enabled() : true;
        String voice = existing != null ? existing.voice() : DEFAULT_VOICE;
        SpeakerSpec updated = new SpeakerSpec(canonical, enabled, voice, clampSpeechRate(speechRate));

        Map<String, SpeakerSpec> nextMap = new LinkedHashMap<>(cur.speakersByLowerName());
        nextMap.put(lower, updated);
        updateSnapshotAndPersist(cur, nextMap, cur.mutedListeners(), cur.radioDisabledListeners());
        return updated;
    }

    public synchronized SpeakerSpec setSpeakerEnabled(String playerName, boolean enabled) {
        Snapshot cur = ref.get();
        String lower = playerName.trim().toLowerCase(Locale.ROOT);
        SpeakerSpec existing = cur.speakersByLowerName().get(lower);
        String canonical = existing != null ? existing.canonicalName() : playerName.trim();
        String voice = existing != null ? existing.voice() : DEFAULT_VOICE;
        double speechRate = existing != null ? existing.speechRate() : DEFAULT_SPEECH_RATE;
        SpeakerSpec updated = new SpeakerSpec(canonical, enabled, voice, speechRate);

        Map<String, SpeakerSpec> nextMap = new LinkedHashMap<>(cur.speakersByLowerName());
        nextMap.put(lower, updated);
        updateSnapshotAndPersist(cur, nextMap, cur.mutedListeners(), cur.radioDisabledListeners());
        return updated;
    }

    public synchronized boolean toggleMute(UUID listenerUuid) {
        Snapshot cur = ref.get();
        Set<UUID> nextMuted = new HashSet<>(cur.mutedListeners());
        boolean nowMuted;
        if (nextMuted.contains(listenerUuid)) {
            nextMuted.remove(listenerUuid);
            nowMuted = false;
        } else {
            nextMuted.add(listenerUuid);
            nowMuted = true;
        }
        updateSnapshotAndPersist(cur, cur.speakersByLowerName(), nextMuted, cur.radioDisabledListeners());
        return nowMuted;
    }

    public synchronized boolean setRadioEnabled(UUID listenerUuid, boolean enabled) {
        Snapshot cur = ref.get();
        Set<UUID> nextDisabled = new HashSet<>(cur.radioDisabledListeners());
        if (enabled) {
            nextDisabled.remove(listenerUuid);
        } else {
            nextDisabled.add(listenerUuid);
        }
        updateSnapshotAndPersist(cur, cur.speakersByLowerName(), cur.mutedListeners(), nextDisabled);
        return enabled;
    }

    private void updateSnapshotAndPersist(
        Snapshot cur,
        Map<String, SpeakerSpec> speakers,
        Set<UUID> muted,
        Set<UUID> radioDisabled
    ) {
        Snapshot next = new Snapshot(
            cur.endpoint(),
            cur.model(),
            cur.languageType(),
            cur.apiKeyEnv(),
            cur.connectTimeoutMs(),
            cur.requestTimeoutMs(),
            cur.entityDistance(),
            cur.radioFallbackEnabled(),
            cur.radioGain(),
            cur.maxSpokenChars(),
            cur.maxQueueDepth(),
            cur.queueTtlSeconds(),
            cur.previewCooldownSeconds(),
            Collections.unmodifiableMap(new LinkedHashMap<>(speakers)),
            Collections.unmodifiableSet(new HashSet<>(muted)),
            Collections.unmodifiableSet(new HashSet<>(radioDisabled))
        );
        ref.set(next);

        FileConfiguration cfg = plugin.getConfig();
        // Scrub any stray secret field if someone manually edited config.yml.
        cfg.set("provider.api_key", null);
        cfg.set("speakers", null);
        for (SpeakerSpec spec : speakers.values()) {
            String base = "speakers." + spec.canonicalName();
            cfg.set(base + ".enabled", spec.enabled());
            cfg.set(base + ".voice", spec.voice());
            cfg.set(base + ".speech_rate", spec.speechRate());
        }
        cfg.set("listeners.muted", toSortedUuidStrings(muted));
        cfg.set("listeners.radio_disabled", toSortedUuidStrings(radioDisabled));
        plugin.saveConfig();
    }

    private static Set<UUID> parseUuidList(List<String> raw) {
        Set<UUID> out = new HashSet<>();
        if (raw == null) {
            return out;
        }
        for (String item : raw) {
            if (item == null || item.isBlank()) {
                continue;
            }
            try {
                out.add(UUID.fromString(item.trim()));
            } catch (IllegalArgumentException ignored) {
                // skip malformed UUID entry
            }
        }
        return out;
    }

    private static List<String> toSortedUuidStrings(Set<UUID> uuids) {
        List<String> list = new ArrayList<>(uuids.size());
        for (UUID u : uuids) {
            list.add(u.toString());
        }
        Collections.sort(list);
        return list;
    }

    /** Clamps and rounds speech rate safely into DashScope's native [0.5, 2.0] range. */
    public static double clampSpeechRate(double rate) {
        if (!Double.isFinite(rate)) {
            return DEFAULT_SPEECH_RATE;
        }
        double clamped = Math.max(MIN_SPEECH_RATE, Math.min(MAX_SPEECH_RATE, rate));
        return Math.round(clamped * 100.0) / 100.0;
    }

    /** Strictly parses a user-supplied speech rate in [0.5, 2.0] (accepts optional trailing 'x'). */
    public static OptionalDouble parseSpeechRate(String raw) {
        if (raw == null || raw.isBlank()) {
            return OptionalDouble.empty();
        }
        String normalized = raw.trim().toLowerCase(Locale.ROOT);
        if (normalized.endsWith("x")) {
            normalized = normalized.substring(0, normalized.length() - 1).trim();
        }
        try {
            double parsed = Double.parseDouble(normalized);
            if (!Double.isFinite(parsed) || parsed < MIN_SPEECH_RATE || parsed > MAX_SPEECH_RATE) {
                return OptionalDouble.empty();
            }
            return OptionalDouble.of(Math.round(parsed * 100.0) / 100.0);
        } catch (NumberFormatException e) {
            return OptionalDouble.empty();
        }
    }

    /** Formats a speech rate cleanly with at most two decimal places (e.g. {@code 1.0}, {@code 1.15}). */
    public static String formatSpeechRate(double rate) {
        double normalized = clampSpeechRate(rate);
        long hundredths = Math.round(normalized * 100.0);
        if (hundredths % 10 == 0) {
            return String.format(Locale.ROOT, "%.1f", normalized);
        }
        return String.format(Locale.ROOT, "%.2f", normalized);
    }

    /** Pure helper for unit tests verifying speaker lookup without Bukkit runtime. */
    static Map<String, SpeakerSpec> defaultSpeakersMap() {
        Map<String, SpeakerSpec> map = new HashMap<>();
        map.put("emily", new SpeakerSpec("Emily", true, DEFAULT_VOICE, DEFAULT_EMILY_SPEECH_RATE));
        return map;
    }
}
