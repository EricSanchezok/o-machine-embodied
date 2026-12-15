package dev.omachine.chat;

import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import net.kyori.adventure.text.format.TextColor;
import org.bukkit.configuration.ConfigurationSection;
import org.bukkit.configuration.file.FileConfiguration;
import org.bukkit.plugin.java.JavaPlugin;
import org.jetbrains.annotations.Nullable;

/**
 * Thread-safe, hot-reloadable palette and speaker-style registry for {@code om-chat-style}.
 *
 * <p>Swaps an immutable {@link Snapshot} atomically on reload so {@code AsyncChatEvent} reads lock-free.
 */
public final class ChatPalette {
    public record SpeakerStyle(TextColor nameColor, TextColor bodyColor, @Nullable String roleLabel) {}

    public record Snapshot(
        String separator,
        TextColor separatorColor,
        boolean boldNames,
        ZoneId timezone,
        boolean timestampDefault,
        TextColor timestampColor,
        boolean highlightMentions,
        boolean mentionSound,
        boolean styleJoinQuit,
        TextColor joinPlusColor,
        String joinText,
        String quitText,
        TextColor mutedColor,
        String hoverHint,
        TextColor hoverHintColor,
        TextColor defaultBodyColor,
        Map<String, SpeakerStyle> presets,
        List<SpeakerStyle> fallbackWheel,
        Map<String, SpeakerStyle> players
    ) {}

    private static final TextColor FALLBACK_NAME = TextColor.color(0x94, 0xCF, 0xA8);
    private static final TextColor FALLBACK_BODY = TextColor.color(0xE8, 0xEC, 0xEF);
    private static final TextColor FALLBACK_SEPARATOR = TextColor.color(0x68, 0x70, 0x7D);
    private static final TextColor FALLBACK_TIMESTAMP = TextColor.color(0x5C, 0x63, 0x70);
    private static final TextColor FALLBACK_MUTED = TextColor.color(0x7D, 0x85, 0x90);
    private static final TextColor FALLBACK_JOIN = TextColor.color(0x7B, 0xC4, 0x94);
    private static final TextColor FALLBACK_HINT = TextColor.color(0x9D, 0xA5, 0xB4);

    private final JavaPlugin plugin;
    private final Map<UUID, Boolean> viewerTimestamps = new ConcurrentHashMap<>();
    private volatile Snapshot snapshot;

    public ChatPalette(JavaPlugin plugin) {
        this.plugin = plugin;
        this.snapshot = loadFromConfig(plugin.getConfig());
    }

    public Snapshot snapshot() {
        return snapshot;
    }

    public synchronized void reload() {
        plugin.reloadConfig();
        this.snapshot = loadFromConfig(plugin.getConfig());
    }

    public SpeakerStyle resolve(String username, @Nullable UUID uuid) {
        Snapshot snap = this.snapshot;
        SpeakerStyle explicit = snap.players().get(username.toLowerCase(Locale.ROOT));
        if (explicit != null) {
            return explicit;
        }
        List<SpeakerStyle> wheel = snap.fallbackWheel();
        if (wheel.isEmpty()) {
            return new SpeakerStyle(FALLBACK_NAME, snap.defaultBodyColor(), null);
        }
        int hash = uuid != null ? uuid.hashCode() : username.toLowerCase(Locale.ROOT).hashCode();
        int idx = Math.floorMod(hash, wheel.size());
        SpeakerStyle chosen = wheel.get(idx);
        return new SpeakerStyle(chosen.nameColor(), snap.defaultBodyColor(), null);
    }

    public boolean wantsTimestamp(UUID viewerId) {
        Boolean pref = viewerTimestamps.get(viewerId);
        return pref != null ? pref : snapshot.timestampDefault();
    }

    public void setViewerTimestamp(UUID viewerId, boolean enabled) {
        viewerTimestamps.put(viewerId, enabled);
    }

    public void clearViewerPreference(UUID viewerId) {
        viewerTimestamps.remove(viewerId);
    }

    public List<String> presetNames() {
        return List.copyOf(snapshot.presets().keySet());
    }

    /**
     * Updates a player's personal chat color from either a named preset (which pairs its curated
     * matching body tint) or a custom {@code #RRGGBB} hex string, persisting cleanly to {@code config.yml}.
     */
    public synchronized @Nullable SpeakerStyle setPlayerColor(String username, String colorSpec) {
        Snapshot snap = this.snapshot;
        String trimmed = colorSpec.trim();
        String lower = trimmed.toLowerCase(Locale.ROOT);

        SpeakerStyle preset = snap.presets().get(lower);
        TextColor nameColor;
        TextColor bodyColor;
        if (preset != null) {
            nameColor = preset.nameColor();
            bodyColor = preset.bodyColor();
        } else {
            TextColor parsed = parseHexColor(trimmed);
            if (parsed == null) {
                return null;
            }
            nameColor = parsed;
            SpeakerStyle existing = snap.players().get(username.toLowerCase(Locale.ROOT));
            bodyColor = existing != null ? existing.bodyColor() : snap.defaultBodyColor();
        }

        FileConfiguration cfg = plugin.getConfig();
        String key = findExistingConfigPlayerKey(cfg, username);
        String basePath = "players." + key;
        cfg.set(basePath + ".name", nameColor.asHexString().toUpperCase(Locale.ROOT));
        cfg.set(basePath + ".body", bodyColor.asHexString().toUpperCase(Locale.ROOT));
        plugin.saveConfig();
        this.snapshot = loadFromConfig(cfg);
        return resolve(username, null);
    }

    private static String findExistingConfigPlayerKey(FileConfiguration cfg, String username) {
        ConfigurationSection section = cfg.getConfigurationSection("players");
        if (section != null) {
            for (String existing : section.getKeys(false)) {
                if (existing.equalsIgnoreCase(username)) {
                    return existing;
                }
            }
        }
        return username;
    }

    public static @Nullable TextColor parseHexColor(@Nullable String raw) {
        if (raw == null) {
            return null;
        }
        String s = raw.trim();
        if (s.startsWith("#")) {
            s = s.substring(1);
        }
        if (s.length() != 6) {
            return null;
        }
        try {
            int rgb = Integer.parseInt(s, 16);
            return TextColor.color(rgb);
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    private static TextColor readColor(FileConfiguration cfg, String path, TextColor fallback) {
        TextColor parsed = parseHexColor(cfg.getString(path));
        return parsed != null ? parsed : fallback;
    }

    private static ZoneId readTimezone(FileConfiguration cfg) {
        String raw = cfg.getString("timezone", "Asia/Shanghai");
        if (raw == null || raw.isBlank()) {
            return ZoneId.of("Asia/Shanghai");
        }
        try {
            return ZoneId.of(raw.trim());
        } catch (Exception ignored) {
            return ZoneId.systemDefault();
        }
    }

    private static Snapshot loadFromConfig(FileConfiguration cfg) {
        String separator = cfg.getString("separator", "»");
        if (separator == null || separator.isBlank()) {
            separator = "»";
        }
        TextColor separatorColor = readColor(cfg, "separator-color", FALLBACK_SEPARATOR);
        boolean boldNames = cfg.getBoolean("bold-names", false);
        ZoneId timezone = readTimezone(cfg);
        boolean timestampDefault = cfg.getBoolean("timestamp-default", false);
        TextColor timestampColor = readColor(cfg, "timestamp-color", FALLBACK_TIMESTAMP);
        boolean highlightMentions = cfg.getBoolean("highlight-mentions", true);
        boolean mentionSound = cfg.getBoolean("mention-sound", false);
        boolean styleJoinQuit = cfg.getBoolean("style-join-quit", true);
        TextColor joinPlusColor = readColor(cfg, "join-plus-color", FALLBACK_JOIN);
        String joinText = cfg.getString("join-text", "进入了世界");
        String quitText = cfg.getString("quit-text", "离开了");
        TextColor mutedColor = readColor(cfg, "muted-color", FALLBACK_MUTED);
        String hoverHint = cfg.getString("hover-hint", "点击快速私聊");
        TextColor hoverHintColor = readColor(cfg, "hover-hint-color", FALLBACK_HINT);
        TextColor defaultBodyColor = readColor(cfg, "default-body-color", FALLBACK_BODY);

        Map<String, SpeakerStyle> presets = new LinkedHashMap<>();
        ConfigurationSection presetSection = cfg.getConfigurationSection("presets");
        if (presetSection != null) {
            for (String key : presetSection.getKeys(false)) {
                TextColor nameColor = parseHexColor(presetSection.getString(key + ".name"));
                if (nameColor == null) {
                    continue;
                }
                TextColor bodyColor = parseHexColor(presetSection.getString(key + ".body"));
                presets.put(
                    key.toLowerCase(Locale.ROOT),
                    new SpeakerStyle(nameColor, bodyColor != null ? bodyColor : defaultBodyColor, null)
                );
            }
        }
        if (presets.isEmpty()) {
            presets.put("gold", new SpeakerStyle(TextColor.color(0xE8, 0xC5, 0x7B), TextColor.color(0xF4, 0xF6, 0xF8), null));
            presets.put("rose", new SpeakerStyle(TextColor.color(0xE8, 0xA8, 0xC0), TextColor.color(0xDC, 0xD8, 0xE4), null));
            presets.put("sky", new SpeakerStyle(TextColor.color(0x8E, 0xC2, 0xE6), TextColor.color(0xD7, 0xE3, 0xEC), null));
            presets.put("sage", new SpeakerStyle(FALLBACK_NAME, defaultBodyColor, null));
        }

        List<SpeakerStyle> wheel = new ArrayList<>(presets.values());

        Map<String, SpeakerStyle> players = new LinkedHashMap<>();
        ConfigurationSection playerSection = cfg.getConfigurationSection("players");
        if (playerSection != null) {
            for (String playerName : playerSection.getKeys(false)) {
                TextColor nameColor = parseHexColor(playerSection.getString(playerName + ".name"));
                if (nameColor == null) {
                    continue;
                }
                TextColor bodyColor = parseHexColor(playerSection.getString(playerName + ".body"));
                String roleLabel = playerSection.getString(playerName + ".role-label");
                if (roleLabel != null && roleLabel.isBlank()) {
                    roleLabel = null;
                }
                players.put(
                    playerName.toLowerCase(Locale.ROOT),
                    new SpeakerStyle(nameColor, bodyColor != null ? bodyColor : defaultBodyColor, roleLabel)
                );
            }
        }

        return new Snapshot(
            separator.trim(),
            separatorColor,
            boldNames,
            timezone,
            timestampDefault,
            timestampColor,
            highlightMentions,
            mentionSound,
            styleJoinQuit,
            joinPlusColor,
            joinText != null ? joinText : "进入了世界",
            quitText != null ? quitText : "离开了",
            mutedColor,
            hoverHint != null ? hoverHint : "点击快速私聊",
            hoverHintColor,
            defaultBodyColor,
            Collections.unmodifiableMap(presets),
            Collections.unmodifiableList(wheel),
            Collections.unmodifiableMap(players)
        );
    }
}
