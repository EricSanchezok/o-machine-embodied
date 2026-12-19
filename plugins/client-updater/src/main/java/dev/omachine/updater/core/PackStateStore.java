package dev.omachine.updater.core;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;

/**
 * Persists and reads {@code .omachine-pack-state.json} inside a Minecraft instance folder, and
 * detects legacy pre-v2.6.0 versions for seamless cross-version upgrades.
 */
public final class PackStateStore {
    public static final String STATE_FILENAME = ".omachine-pack-state.json";

    public record PackState(
            int schemaVersion,
            String installedVersion,
            String updatedAt,
            List<String> managedFiles
    ) {
        public static PackState empty() {
            return new PackState(1, null, null, List.of());
        }
    }

    private PackStateStore() {}

    public static PackState load(Path instanceDir) {
        Path stateFile = instanceDir.resolve(STATE_FILENAME);
        if (!Files.isRegularFile(stateFile)) {
            return PackState.empty();
        }
        try {
            String raw = Files.readString(stateFile, StandardCharsets.UTF_8);
            Map<String, Object> root = MinimalJson.parseObject(raw);
            int schema = (int) MinimalJson.asLong(root.get("schema_version"), 1);
            String ver = MinimalJson.asString(root.get("installed_version"), null);
            String updated = MinimalJson.asString(root.get("updated_at"), null);
            List<String> files = new ArrayList<>();
            for (Object item : MinimalJson.asArray(root.get("managed_files"))) {
                String p = ReleaseIndex.normalizeRelPath(MinimalJson.asString(item, ""));
                if (!p.isEmpty()) {
                    files.add(p);
                }
            }
            return new PackState(schema, ver, updated, List.copyOf(files));
        } catch (Exception ignored) {
            return PackState.empty();
        }
    }

    public static void save(Path instanceDir, String installedVersion, List<String> managedFiles) throws IOException {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("schema_version", 1);
        payload.put("installed_version", installedVersion);
        payload.put("updated_at", Instant.now().toString());
        payload.put("managed_files", managedFiles.stream().sorted().distinct().toList());

        Path stateFile = instanceDir.resolve(STATE_FILENAME);
        Path tmp = instanceDir.resolve(STATE_FILENAME + ".tmp");
        Files.writeString(tmp, MinimalJson.stringify(payload), StandardCharsets.UTF_8);
        try {
            Files.move(tmp, stateFile, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            Files.move(tmp, stateFile, StandardCopyOption.REPLACE_EXISTING);
        }
    }

    /**
     * Best-effort detection of the installed Companion SMP version, even for historical instances
     * created before {@code .omachine-pack-state.json} existed.
     */
    public static String detectInstalledVersion(Path instanceDir) {
        if (instanceDir == null || !Files.isDirectory(instanceDir)) {
            return null;
        }
        PackState state = load(instanceDir);
        if (state.installedVersion() != null && !state.installedVersion().isBlank()) {
            return state.installedVersion();
        }
        Path omUpdaterConfig = instanceDir.resolve("config").resolve("om-pack-updater.json");
        if (Files.isRegularFile(omUpdaterConfig)) {
            try {
                Map<String, Object> cfg = MinimalJson.parseObject(Files.readString(omUpdaterConfig, StandardCharsets.UTF_8));
                String cur = MinimalJson.asString(cfg.get("installed_version"), "").trim();
                if (!cur.isEmpty()) {
                    return cur;
                }
            } catch (Exception ignored) {
                // Fall through to legacy configs & fingerprints.
            }
        }
        Path mpucConfig = instanceDir.resolve("config").resolve("modpack-update-checker").resolve("config.json");
        if (Files.isRegularFile(mpucConfig)) {
            try {
                Map<String, Object> cfg = MinimalJson.parseObject(Files.readString(mpucConfig, StandardCharsets.UTF_8));
                String cur = MinimalJson.asString(cfg.get("currentVersion"), "").trim();
                if (!cur.isEmpty()) {
                    return cur;
                }
            } catch (Exception ignored) {
                // Fall through to legacy file fingerprints.
            }
        }
        // Heuristic detection for legacy v2.0 - v2.5 instances without state metadata.
        if (hasMatchingFile(instanceDir.resolve("resourcepacks"), "joshs-more-foods_")) {
            return "2.5.0";
        }
        if (hasMatchingFile(instanceDir.resolve("mods"), "OpenBoatUtils-")) {
            return "2.4.0";
        }
        if (hasMatchingFile(instanceDir.resolve("mods"), "DistantHorizons-")) {
            return "2.3.x";
        }
        return null;
    }

    private static boolean hasMatchingFile(Path dir, String prefix) {
        if (!Files.isDirectory(dir)) {
            return false;
        }
        try (Stream<Path> s = Files.list(dir)) {
            return s.anyMatch(p -> p.getFileName().toString().startsWith(prefix));
        } catch (IOException ignored) {
            return false;
        }
    }
}
