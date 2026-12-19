package dev.omachine.updater.core;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.time.Duration;
import java.util.Locale;
import java.util.function.LongConsumer;

/**
 * Resilient HTTP/2 downloader with {@code .part} Range resume, 3x retry with backoff, optional
 * GitHub mirror rewriting, and strict SHA-512 / SHA-256 verification before atomic installation.
 */
public final class ParallelDownloader {
    public static final String USER_AGENT = "O-Machine-Companion-Updater/1.0 (+https://github.com/EricSanchezok/o-machine-embodied)";
    private static final int MAX_ATTEMPTS = 3;

    private final HttpClient http;
    private final String githubMirrorPrefix;

    public ParallelDownloader(String githubMirrorPrefix) {
        this.githubMirrorPrefix = normalizeMirror(githubMirrorPrefix);
        this.http = HttpClient.newBuilder()
                .followRedirects(HttpClient.Redirect.NORMAL)
                .connectTimeout(Duration.ofSeconds(20))
                .build();
    }

    public static String normalizeMirror(String raw) {
        if (raw == null) {
            return "";
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) {
            return "";
        }
        return trimmed.endsWith("/") ? trimmed : trimmed + "/";
    }

    public String rewriteUrl(String originalUrl) {
        if (githubMirrorPrefix.isEmpty()) {
            return originalUrl;
        }
        String lower = originalUrl.toLowerCase(Locale.ROOT);
        if (lower.startsWith("https://github.com/") || lower.startsWith("https://raw.githubusercontent.com/")) {
            return githubMirrorPrefix + originalUrl;
        }
        return originalUrl;
    }

    public String fetchText(String url) throws IOException, InterruptedException {
        String effective = rewriteUrl(url);
        IOException lastErr = null;
        for (int attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            try {
                HttpRequest req = HttpRequest.newBuilder(URI.create(effective))
                        .header("User-Agent", USER_AGENT)
                        .timeout(Duration.ofSeconds(25))
                        .GET()
                        .build();
                HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
                if (resp.statusCode() >= 200 && resp.statusCode() < 300) {
                    return resp.body();
                }
                lastErr = new IOException("HTTP " + resp.statusCode() + " fetching " + effective);
            } catch (IOException e) {
                lastErr = e;
            }
            if (attempt < MAX_ATTEMPTS) {
                Thread.sleep(500L * attempt);
            }
        }
        throw lastErr != null ? lastErr : new IOException("Failed to fetch " + effective);
    }

    /**
     * Downloads {@code url} into {@code target} using an adjacent {@code .part} file with HTTP
     * Range resume and mandatory cryptographic verification before atomic move.
     */
    public void downloadVerified(
            String url,
            Path target,
            String algorithm,
            String expectedHash,
            LongConsumer deltaBytesCallback
    ) throws IOException, InterruptedException {
        if (target.getParent() != null) {
            Files.createDirectories(target.getParent());
        }
        Path part = target.resolveSibling(target.getFileName().toString() + ".part");
        String effectiveUrl = rewriteUrl(url);
        IOException lastErr = null;

        for (int attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            try {
                long existingLen = Files.isRegularFile(part) ? Files.size(part) : 0L;
                HttpRequest.Builder rb = HttpRequest.newBuilder(URI.create(effectiveUrl))
                        .header("User-Agent", USER_AGENT)
                        .timeout(Duration.ofMinutes(10))
                        .GET();
                if (existingLen > 0) {
                    rb.header("Range", "bytes=" + existingLen + "-");
                }
                HttpResponse<InputStream> resp = http.send(rb.build(), HttpResponse.BodyHandlers.ofInputStream());
                int code = resp.statusCode();

                boolean append;
                if (code == 206 && existingLen > 0) {
                    append = true;
                    if (deltaBytesCallback != null) {
                        deltaBytesCallback.accept(existingLen);
                    }
                } else if (code == 200) {
                    append = false;
                    Files.deleteIfExists(part);
                } else if (code == 416 && existingLen > 0) {
                    // Already downloaded full length — fall straight into hash verification.
                    resp.body().close();
                    if (HashUtil.matchesHash(part, algorithm, expectedHash)) {
                        atomicMove(part, target);
                        if (deltaBytesCallback != null) {
                            deltaBytesCallback.accept(existingLen);
                        }
                        return;
                    }
                    Files.deleteIfExists(part);
                    throw new IOException("Stale .part checksum mismatch for " + target.getFileName());
                } else {
                    resp.body().close();
                    throw new IOException("HTTP " + code + " downloading " + effectiveUrl);
                }

                try (InputStream in = resp.body();
                     OutputStream out = append
                             ? Files.newOutputStream(part, StandardOpenOption.CREATE, StandardOpenOption.APPEND)
                             : Files.newOutputStream(part, StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        if (Thread.currentThread().isInterrupted()) {
                            throw new InterruptedException("Download cancelled");
                        }
                        out.write(buf, 0, n);
                        if (deltaBytesCallback != null) {
                            deltaBytesCallback.accept(n);
                        }
                    }
                }

                if (!HashUtil.matchesHash(part, algorithm, expectedHash)) {
                    String actual = HashUtil.digestHex(part, algorithm);
                    Files.deleteIfExists(part);
                    throw new IOException(
                            "Checksum mismatch for " + target.getFileName()
                                    + " (expected " + algorithm + "=" + expectedHash.substring(0, Math.min(12, expectedHash.length()))
                                    + "..., got " + actual.substring(0, Math.min(12, actual.length())) + "...)"
                    );
                }

                atomicMove(part, target);
                return;
            } catch (IOException e) {
                lastErr = e;
                if (attempt < MAX_ATTEMPTS) {
                    Thread.sleep(700L * attempt);
                }
            }
        }
        throw lastErr != null ? lastErr : new IOException("Download failed: " + effectiveUrl);
    }

    private static void atomicMove(Path src, Path dst) throws IOException {
        try {
            Files.move(src, dst, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            Files.move(src, dst, StandardCopyOption.REPLACE_EXISTING);
        }
    }
}
