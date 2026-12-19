package dev.omachine.packupdater.core;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Fetches {@code update-feed/latest-index.json} using automatic multi-source failover (Direct
 * GitHub Raw &rarr; gh-proxy.com &rarr; jsDelivr CDN) and computes a fast local diff summary for
 * the in-game update modal.
 */
public final class IndexFetcher {
    public static final String USER_AGENT =
            "O-Machine-Pack-Updater/1.0 (+https://github.com/EricSanchezok/o-machine-embodied)";
    public static final String DEFAULT_INDEX_URL =
            "https://raw.githubusercontent.com/EricSanchezok/o-machine-embodied/main/bodies/minecraft/client-pack/update-feed/latest-index.json";
    public static final String DEFAULT_GH_PROXY = "https://gh-proxy.com/";
    public static final String DEFAULT_JSDELIVR_URL =
            "https://cdn.jsdelivr.net/gh/EricSanchezok/o-machine-embodied@main/bodies/minecraft/client-pack/update-feed/latest-index.json";

    public record UpdaterBinaryInfo(String filename, String url, String sha256, long size) {}

    public record UpdateCheckResult(
            String installedVersion,
            String remoteVersion,
            boolean updateAvailable,
            String releaseUrl,
            String changelogZh,
            String changelogEn,
            int estimatedFileCount,
            long estimatedDownloadBytes,
            String winningMirrorPrefix,
            UpdaterBinaryInfo updaterBinary
    ) {}

    private final HttpClient http;

    public IndexFetcher() {
        this.http = HttpClient.newBuilder()
                .followRedirects(HttpClient.Redirect.NORMAL)
                .connectTimeout(Duration.ofSeconds(10))
                .build();
    }

    public List<String> buildDefaultIndexCandidates(String customMirror) {
        Set<String> urls = new LinkedHashSet<>();
        String cleanMirror = normalizeMirror(customMirror);
        if (!cleanMirror.isEmpty()) {
            urls.add(cleanMirror + DEFAULT_INDEX_URL);
        }
        urls.add(DEFAULT_INDEX_URL);
        urls.add(DEFAULT_GH_PROXY + DEFAULT_INDEX_URL);
        urls.add(DEFAULT_JSDELIVR_URL);
        return new ArrayList<>(urls);
    }

    public UpdateCheckResult checkForUpdates(Path gameDir, UpdaterPrefs.Prefs prefs)
            throws IOException, InterruptedException {
        List<String> candidates = buildDefaultIndexCandidates(prefs != null ? prefs.customMirror() : "");
        return checkFromCandidates(gameDir, candidates);
    }

    public UpdateCheckResult checkFromCandidates(Path gameDir, List<String> candidateUrls)
            throws IOException, InterruptedException {
        IOException lastErr = null;
        String body = null;
        String winner = "";
        for (String url : candidateUrls) {
            try {
                HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                        .header("User-Agent", USER_AGENT)
                        .timeout(Duration.ofSeconds(12))
                        .GET()
                        .build();
                HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
                if (resp.statusCode() >= 200 && resp.statusCode() < 300) {
                    body = resp.body();
                    winner = url;
                    break;
                }
                lastErr = new IOException("HTTP " + resp.statusCode() + " from " + url);
            } catch (IOException e) {
                lastErr = e;
            }
        }
        if (body == null) {
            throw lastErr != null ? lastErr : new IOException("Unable to reach update index");
        }

        String winningMirror = extractWinningMirror(winner);
        return parseAndEstimate(gameDir, body, winningMirror);
    }

    public static UpdateCheckResult parseAndEstimate(Path gameDir, String rawJson, String winningMirrorPrefix) {
        JsonObject root = JsonParser.parseString(rawJson).getAsJsonObject();
        String remoteVer = str(root, "pack_version", "0.0.0");
        String installedVer = UpdaterPrefs.detectInstalledVersion(gameDir);
        boolean available = SemverUtil.isNewer(remoteVer, installedVer);
        String releaseUrl = str(root, "release_url", "");
        String changelogZh = str(root, "changelog_zh", "");
        String changelogEn = str(root, "changelog_en", "");

        UpdaterBinaryInfo updaterInfo = null;
        if (root.has("updater") && root.get("updater").isJsonObject()) {
            JsonObject u = root.getAsJsonObject("updater");
            String uUrl = str(u, "url", "");
            String uSha = str(u, "sha256", "");
            if (!uUrl.isEmpty() && !uSha.isEmpty()) {
                updaterInfo = new UpdaterBinaryInfo(
                        str(u, "filename", "om-client-updater.jar"),
                        uUrl,
                        uSha,
                        num(u, "size", 0L)
                );
            }
        }

        int estFiles = 0;
        long estBytes = 0L;
        if (gameDir != null && root.has("files") && root.get("files").isJsonArray()) {
            JsonArray files = root.getAsJsonArray("files");
            for (JsonElement el : files) {
                if (!el.isJsonObject()) {
                    continue;
                }
                JsonObject f = el.getAsJsonObject();
                String rel = str(f, "path", "").replace('\\', '/');
                long size = num(f, "size", 0L);
                if (rel.isEmpty() || rel.contains("..")) {
                    continue;
                }
                Path local = gameDir.resolve(rel);
                boolean presentSameSize = false;
                if (Files.isRegularFile(local)) {
                    try {
                        presentSameSize = size <= 0 || Files.size(local) == size;
                    } catch (IOException ignored) {
                        presentSameSize = false;
                    }
                }
                if (!presentSameSize) {
                    estFiles++;
                    estBytes += Math.max(0L, size);
                }
            }
        }

        return new UpdateCheckResult(
                installedVer.isEmpty() ? "unknown" : installedVer,
                remoteVer,
                available,
                releaseUrl,
                changelogZh,
                changelogEn,
                estFiles,
                estBytes,
                winningMirrorPrefix,
                updaterInfo
        );
    }

    public static String formatBytes(long bytes) {
        if (bytes < 1024L) {
            return Math.max(0L, bytes) + " B";
        }
        double kb = bytes / 1024.0;
        if (kb < 1024.0) {
            return String.format(Locale.ROOT, "%.1f KB", kb);
        }
        double mb = kb / 1024.0;
        if (mb < 1024.0) {
            return String.format(Locale.ROOT, "%.1f MB", mb);
        }
        return String.format(Locale.ROOT, "%.2f GB", mb / 1024.0);
    }

    public static String normalizeMirror(String raw) {
        if (raw == null) {
            return "";
        }
        String t = raw.trim();
        if (t.isEmpty() || "auto".equalsIgnoreCase(t)) {
            return "";
        }
        return t.endsWith("/") ? t : t + "/";
    }

    private static String extractWinningMirror(String winningUrl) {
        if (winningUrl == null) {
            return "auto";
        }
        int rawIdx = winningUrl.indexOf("https://raw.githubusercontent.com/");
        if (rawIdx > 0) {
            return winningUrl.substring(0, rawIdx);
        }
        return "auto";
    }

    private static String str(JsonObject obj, String key, String def) {
        if (obj == null || !obj.has(key) || obj.get(key).isJsonNull()) {
            return def;
        }
        try {
            return obj.get(key).getAsString().trim();
        } catch (Exception ignored) {
            return def;
        }
    }

    private static long num(JsonObject obj, String key, long def) {
        if (obj == null || !obj.has(key) || obj.get(key).isJsonNull()) {
            return def;
        }
        try {
            return obj.get(key).getAsLong();
        } catch (Exception ignored) {
            return def;
        }
    }
}
