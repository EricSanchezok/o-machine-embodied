package dev.omachine.watch;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.bukkit.GameMode;
import org.bukkit.configuration.ConfigurationSection;
import org.bukkit.configuration.file.YamlConfiguration;

/**
 * Atomic YAML persistence for active watch origins ({@code sessions.yml}) and per-player opt-out
 * preferences ({@code privacy.yml}).
 */
public final class WatchStorage {
    private final Path sessionsFile;
    private final Path privacyFile;

    public WatchStorage(Path dataDir) {
        this.sessionsFile = dataDir.resolve("sessions.yml");
        this.privacyFile = dataDir.resolve("privacy.yml");
    }

    public Map<UUID, WatchOrigin> loadOrigins() {
        Map<UUID, WatchOrigin> out = new LinkedHashMap<>();
        if (!Files.isRegularFile(sessionsFile)) {
            return out;
        }
        YamlConfiguration yml = YamlConfiguration.loadConfiguration(sessionsFile.toFile());
        ConfigurationSection sec = yml.getConfigurationSection("origins");
        if (sec == null) {
            return out;
        }
        for (String key : sec.getKeys(false)) {
            try {
                UUID id = UUID.fromString(key);
                ConfigurationSection entry = sec.getConfigurationSection(key);
                if (entry == null) {
                    continue;
                }
                GameMode gm;
                try {
                    gm = GameMode.valueOf(entry.getString("gameMode", "SURVIVAL"));
                } catch (IllegalArgumentException ignored) {
                    gm = GameMode.SURVIVAL;
                }
                if (gm == GameMode.SPECTATOR) {
                    gm = GameMode.SURVIVAL;
                }
                out.put(id, new WatchOrigin(
                        entry.getString("world", "world"),
                        entry.getDouble("x", 0.0),
                        entry.getDouble("y", 64.0),
                        entry.getDouble("z", 0.0),
                        (float) entry.getDouble("yaw", 0.0),
                        (float) entry.getDouble("pitch", 0.0),
                        gm,
                        entry.getBoolean("allowFlight", false),
                        entry.getBoolean("flying", false)
                ));
            } catch (IllegalArgumentException ignored) {
                // Skip malformed UUID entries cleanly.
            }
        }
        return out;
    }

    public void saveOrigins(Map<UUID, WatchOrigin> origins) throws IOException {
        YamlConfiguration yml = new YamlConfiguration();
        for (Map.Entry<UUID, WatchOrigin> e : origins.entrySet()) {
            String base = "origins." + e.getKey();
            WatchOrigin o = e.getValue();
            yml.set(base + ".world", o.worldName());
            yml.set(base + ".x", o.x());
            yml.set(base + ".y", o.y());
            yml.set(base + ".z", o.z());
            yml.set(base + ".yaw", (double) o.yaw());
            yml.set(base + ".pitch", (double) o.pitch());
            yml.set(base + ".gameMode", o.gameMode().name());
            yml.set(base + ".allowFlight", o.allowFlight());
            yml.set(base + ".flying", o.flying());
        }
        writeAtomic(sessionsFile, yml.saveToString());
    }

    public Set<UUID> loadOptOutPlayers() {
        Set<UUID> out = new LinkedHashSet<>();
        if (!Files.isRegularFile(privacyFile)) {
            return out;
        }
        YamlConfiguration yml = YamlConfiguration.loadConfiguration(privacyFile.toFile());
        for (String raw : yml.getStringList("blocked")) {
            try {
                out.add(UUID.fromString(raw));
            } catch (IllegalArgumentException ignored) {
                // Ignore malformed UUIDs
            }
        }
        return out;
    }

    public void saveOptOutPlayers(Set<UUID> blocked) throws IOException {
        YamlConfiguration yml = new YamlConfiguration();
        List<String> list = new ArrayList<>();
        for (UUID id : blocked) {
            list.add(id.toString());
        }
        yml.set("blocked", list);
        writeAtomic(privacyFile, yml.saveToString());
    }

    private static void writeAtomic(Path dst, String content) throws IOException {
        if (dst.getParent() != null) {
            Files.createDirectories(dst.getParent());
        }
        Path tmp = dst.resolveSibling(dst.getFileName().toString() + ".tmp");
        Files.writeString(tmp, content, StandardCharsets.UTF_8);
        try {
            Files.move(tmp, dst, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            Files.move(tmp, dst, StandardCopyOption.REPLACE_EXISTING);
        }
    }
}
