package dev.omachine.packupdater.core;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;

/**
 * Reads the installed Companion SMP version from instance metadata and persists lightweight user
 * preferences ({@code skipped_version}, optional custom mirrors) in
 * {@code config/om-pack-updater-prefs.json} without ever colliding with pack-managed files.
 */
public final class UpdaterPrefs {
    public static final String PACK_STATE_FILE = ".omachine-pack-state.json";
    public static final String PACK_VERSION_CONFIG = "om-pack-updater.json";
    public static final String USER_PREFS_CONFIG = "om-pack-updater-prefs.json";

    private static final Gson GSON = new GsonBuilder().setPrettyPrinting().create();

    public record Prefs(String skippedVersion, String customMirror, String customAssetMirror) {
        public static Prefs empty() {
            return new Prefs("", "", "");
        }
    }

    private UpdaterPrefs() {}

    public static String detectInstalledVersion(Path gameDir) {
        if (gameDir == null) {
            return "";
        }
        // 1. Authoritative state written by om-client-updater.jar
        String fromState = readJsonStringField(gameDir.resolve(PACK_STATE_FILE), "installed_version");
        if (!fromState.isEmpty()) {
            return fromState;
        }
        // 2. Pack-managed config stamped by build-pack.py inside fresh .mrpack installs
        String fromConfig = readJsonStringField(
                gameDir.resolve("config").resolve(PACK_VERSION_CONFIG),
                "installed_version"
        );
        if (!fromConfig.isEmpty()) {
            return fromConfig;
        }
        // 3. Legacy v2.6.0 Modpack Update Checker fallback
        String fromLegacy = readJsonStringField(
                gameDir.resolve("config").resolve("modpack-update-checker").resolve("config.json"),
                "currentVersion"
        );
        if (!fromLegacy.isEmpty()) {
            return fromLegacy;
        }
        return "";
    }

    public static Prefs loadPrefs(Path configDir) {
        if (configDir == null) {
            return Prefs.empty();
        }
        Path file = configDir.resolve(USER_PREFS_CONFIG);
        if (!Files.isRegularFile(file)) {
            return Prefs.empty();
        }
        try {
            JsonObject obj = JsonParser.parseString(Files.readString(file, StandardCharsets.UTF_8)).getAsJsonObject();
            return new Prefs(
                    stringField(obj, "skipped_version"),
                    stringField(obj, "custom_mirror"),
                    stringField(obj, "custom_asset_mirror")
            );
        } catch (Exception ignored) {
            return Prefs.empty();
        }
    }

    public static void savePrefs(Path configDir, Prefs prefs) throws IOException {
        if (configDir == null || prefs == null) {
            return;
        }
        Files.createDirectories(configDir);
        JsonObject obj = new JsonObject();
        obj.addProperty("skipped_version", prefs.skippedVersion() == null ? "" : prefs.skippedVersion().trim());
        obj.addProperty("custom_mirror", prefs.customMirror() == null ? "" : prefs.customMirror().trim());
        obj.addProperty("custom_asset_mirror", prefs.customAssetMirror() == null ? "" : prefs.customAssetMirror().trim());
        Path dst = configDir.resolve(USER_PREFS_CONFIG);
        Path tmp = configDir.resolve(USER_PREFS_CONFIG + ".tmp");
        Files.writeString(tmp, GSON.toJson(obj) + "\n", StandardCharsets.UTF_8);
        try {
            Files.move(tmp, dst, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            Files.move(tmp, dst, StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private static String readJsonStringField(Path path, String key) {
        if (path == null || !Files.isRegularFile(path)) {
            return "";
        }
        try {
            JsonObject obj = JsonParser.parseString(Files.readString(path, StandardCharsets.UTF_8)).getAsJsonObject();
            return stringField(obj, key);
        } catch (Exception ignored) {
            return "";
        }
    }

    private static String stringField(JsonObject obj, String key) {
        if (obj == null || !obj.has(key) || obj.get(key).isJsonNull()) {
            return "";
        }
        try {
            return obj.get(key).getAsString().trim();
        } catch (Exception ignored) {
            return "";
        }
    }
}
