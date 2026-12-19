package dev.omachine.packupdater.core;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Verifies or auto-refreshes {@code <gameDir>/om-client-updater.jar} with strict SHA-256
 * validation, resolves the exact Java 21 binary currently running Minecraft (preferring
 * {@code javaw.exe} on Windows for zero console flash), and spawns the detached desktop updater
 * with {@code --wait-pid <pid> --auto-update}.
 */
public final class UpdaterHandoff {
    public static final String UPDATER_JAR_NAME = "om-client-updater.jar";

    private UpdaterHandoff() {}

    /**
     * Ensures {@code <gameDir>/om-client-updater.jar} exists and matches the latest verified
     * SHA-256 from {@code latest-index.json} (downloading via failover mirrors if missing or stale).
     */
    public static Path ensureLatestUpdaterJar(
            Path gameDir,
            IndexFetcher.UpdaterBinaryInfo info,
            String mirrorHint
    ) throws IOException, InterruptedException {
        Path jarPath = gameDir.toAbsolutePath().normalize().resolve(UPDATER_JAR_NAME);
        if (info == null || info.url() == null || info.url().isBlank() || info.sha256() == null || info.sha256().isBlank()) {
            if (Files.isRegularFile(jarPath)) {
                return jarPath;
            }
            throw new IOException("om-client-updater.jar not found and index provides no updater artifact URL");
        }
        if (matchesSha256(jarPath, info.sha256())) {
            return jarPath;
        }

        List<String> candidates = buildUpdaterDownloadCandidates(info.url(), mirrorHint);
        HttpClient http = HttpClient.newBuilder()
                .followRedirects(HttpClient.Redirect.NORMAL)
                .connectTimeout(Duration.ofSeconds(12))
                .build();

        Path tmp = gameDir.toAbsolutePath().normalize().resolve(UPDATER_JAR_NAME + ".new");
        IOException lastErr = null;
        for (String url : candidates) {
            try {
                HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                        .header("User-Agent", IndexFetcher.USER_AGENT)
                        .timeout(Duration.ofSeconds(45))
                        .GET()
                        .build();
                HttpResponse<InputStream> resp = http.send(req, HttpResponse.BodyHandlers.ofInputStream());
                if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
                    resp.body().close();
                    lastErr = new IOException("HTTP " + resp.statusCode() + " fetching " + url);
                    continue;
                }
                try (InputStream in = resp.body()) {
                    Files.copy(in, tmp, StandardCopyOption.REPLACE_EXISTING);
                }
                if (!matchesSha256(tmp, info.sha256())) {
                    Files.deleteIfExists(tmp);
                    lastErr = new IOException("SHA-256 mismatch for om-client-updater.jar from " + url);
                    continue;
                }
                try {
                    Files.move(tmp, jarPath, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
                } catch (IOException e) {
                    Files.move(tmp, jarPath, StandardCopyOption.REPLACE_EXISTING);
                }
                return jarPath;
            } catch (IOException e) {
                Files.deleteIfExists(tmp);
                lastErr = e;
            }
        }
        // If we already have a working older local updater JAR and network failed, fall back to it cleanly.
        if (Files.isRegularFile(jarPath)) {
            return jarPath;
        }
        throw lastErr != null ? lastErr : new IOException("Failed to download om-client-updater.jar");
    }

    public static List<String> buildUpdaterDownloadCandidates(String officialUrl, String mirrorHint) {
        Set<String> urls = new LinkedHashSet<>();
        String cleanHint = IndexFetcher.normalizeMirror(mirrorHint);
        if (!cleanHint.isEmpty() && isGithubUrl(officialUrl)) {
            urls.add(cleanHint + officialUrl);
        }
        urls.add(officialUrl);
        if (isGithubUrl(officialUrl)) {
            urls.add(IndexFetcher.DEFAULT_GH_PROXY + officialUrl);
        }
        return new ArrayList<>(urls);
    }

    /**
     * Resolves the Java executable powering the current Minecraft process. On Windows, prefers
     * {@code javaw.exe} in the same bin directory so the desktop updater launches cleanly without
     * spawning a CMD terminal window.
     */
    public static Path resolveCurrentJavaExecutable() {
        boolean isWin = System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win");
        String javaHome = System.getProperty("java.home");
        if (javaHome != null && !javaHome.isBlank()) {
            Path bin = Path.of(javaHome, "bin");
            if (isWin) {
                Path javaw = bin.resolve("javaw.exe");
                if (Files.isRegularFile(javaw)) {
                    return javaw;
                }
                Path javaExe = bin.resolve("java.exe");
                if (Files.isRegularFile(javaExe)) {
                    return javaExe;
                }
            } else {
                Path java = bin.resolve("java");
                if (Files.isRegularFile(java)) {
                    return java;
                }
            }
        }
        return ProcessHandle.current()
                .info()
                .command()
                .map(Path::of)
                .orElse(Path.of(isWin ? "javaw.exe" : "java"));
    }

    public static List<String> buildHandoffCommand(
            Path javaExecutable,
            Path updaterJar,
            Path gameDir,
            long currentPid,
            String langCode,
            String mirrorMode,
            String customAssetMirror
    ) {
        List<String> cmd = new ArrayList<>();
        cmd.add(javaExecutable.toString());
        cmd.add("-jar");
        cmd.add(updaterJar.toAbsolutePath().normalize().toString());
        cmd.add("--instance");
        cmd.add(gameDir.toAbsolutePath().normalize().toString());
        if (currentPid > 0) {
            cmd.add("--wait-pid");
            cmd.add(String.valueOf(currentPid));
        }
        cmd.add("--auto-update");
        if (langCode != null && !langCode.isBlank()) {
            cmd.add("--lang");
            cmd.add(langCode);
        }
        if (mirrorMode != null && !mirrorMode.isBlank()) {
            cmd.add("--mirror");
            cmd.add(mirrorMode);
        }
        if (customAssetMirror != null && !customAssetMirror.isBlank()) {
            cmd.add("--asset-mirror");
            cmd.add(customAssetMirror.trim());
        }
        return cmd;
    }

    /**
     * Spawns the standalone desktop updater as a detached child process that outlives Minecraft
     * calling {@code Minecraft.getInstance().stop()}.
     */
    public static Process spawnDetached(List<String> command, Path workingDir) throws IOException {
        ProcessBuilder pb = new ProcessBuilder(command);
        if (workingDir != null && Files.isDirectory(workingDir)) {
            pb.directory(workingDir.toFile());
        }
        pb.redirectInput(ProcessBuilder.Redirect.PIPE);
        pb.redirectOutput(ProcessBuilder.Redirect.DISCARD);
        pb.redirectError(ProcessBuilder.Redirect.DISCARD);
        Process p = pb.start();
        try {
            p.getOutputStream().close();
        } catch (IOException ignored) {
            // Detached stdin closed cleanly
        }
        return p;
    }

    public static boolean matchesSha256(Path file, String expectedHex) {
        if (file == null || !Files.isRegularFile(file) || expectedHex == null || expectedHex.isBlank()) {
            return false;
        }
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            try (InputStream in = Files.newInputStream(file)) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) > 0) {
                    md.update(buf, 0, n);
                }
            }
            String actual = HexFormat.of().formatHex(md.digest());
            return actual.equalsIgnoreCase(expectedHex.trim());
        } catch (Exception ignored) {
            return false;
        }
    }

    private static boolean isGithubUrl(String url) {
        if (url == null) {
            return false;
        }
        String lower = url.toLowerCase(Locale.ROOT);
        return lower.startsWith("https://github.com/") || lower.startsWith("https://raw.githubusercontent.com/");
    }
}
