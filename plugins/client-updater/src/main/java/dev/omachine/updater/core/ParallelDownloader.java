package dev.omachine.updater.core;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.LongConsumer;

/**
 * High-throughput resilient downloader with:
 * <ul>
 *   <li>Multi-socket {@code HTTP/1.1} parallel byte-range chunking (4–6 independent TCP streams
 *       for large assets &ge; 8 MiB) with crash-safe {@code .part.chunks} resume.</li>
 *   <li>Automatic multi-source failover for GitHub manifests/configs (Direct &rarr; gh-proxy.com
 *       &rarr; jsDelivr CDN) so players in restricted networks require zero manual setup.</li>
 *   <li>Zero-trust content-addressed domestic asset mirror fallback (e.g. Aliyun OSS / Tencent COS
 *       / Cloudflare R2) with mandatory cryptographic SHA-512 / SHA-256 verification before atomic
 *       installation.</li>
 * </ul>
 */
public final class ParallelDownloader {
    public static final String USER_AGENT =
            "O-Machine-Companion-Updater/2.7 (+https://github.com/EricSanchezok/o-machine-embodied)";
    public static final String AUTO_MIRROR_TOKEN = "auto";
    public static final String DEFAULT_GH_PROXY = "https://gh-proxy.com/";
    public static final long DEFAULT_CHUNK_THRESHOLD_BYTES = 8L * 1024L * 1024L;

    private static final int MAX_ATTEMPTS = 3;
    private static final int DEFAULT_MAX_CHUNKS = 6;
    private static final int CHUNK_STATE_FLUSH_BYTES = 512 * 1024;

    private final HttpClient http;
    private final HttpClient chunkHttp;
    private final boolean autoMirrorMode;
    private final String explicitGithubMirrorPrefix;
    private final String explicitAssetMirrorBase;
    private final long chunkThresholdBytes;
    private final int configuredMaxChunks;
    private volatile String activeGithubMirrorPrefix = "";

    public ParallelDownloader(String githubMirrorPrefix) {
        this(githubMirrorPrefix, "", DEFAULT_MAX_CHUNKS, DEFAULT_CHUNK_THRESHOLD_BYTES);
    }

    public ParallelDownloader(String githubMirrorPrefix, String assetMirrorBase, int maxChunks) {
        this(githubMirrorPrefix, assetMirrorBase, maxChunks, DEFAULT_CHUNK_THRESHOLD_BYTES);
    }

    public ParallelDownloader(
            String githubMirrorPrefix,
            String assetMirrorBase,
            int maxChunks,
            long chunkThresholdBytes
    ) {
        String rawMirror = githubMirrorPrefix == null ? "" : githubMirrorPrefix.trim();
        this.autoMirrorMode = AUTO_MIRROR_TOKEN.equalsIgnoreCase(rawMirror);
        this.explicitGithubMirrorPrefix = autoMirrorMode ? "" : normalizeMirror(rawMirror);
        this.activeGithubMirrorPrefix = this.explicitGithubMirrorPrefix;
        this.explicitAssetMirrorBase = normalizeAssetMirrorBase(assetMirrorBase);
        this.configuredMaxChunks = Math.max(1, Math.min(8, maxChunks));
        this.chunkThresholdBytes = Math.max(64 * 1024L, chunkThresholdBytes);

        this.http = HttpClient.newBuilder()
                .followRedirects(HttpClient.Redirect.NORMAL)
                .connectTimeout(Duration.ofSeconds(12))
                .build();
        // Dedicated HTTP/1.1 client guarantees genuinely independent TCP sockets for parallel chunks
        // instead of HTTP/2 multiplexing all chunks over a single congested TCP connection.
        this.chunkHttp = HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1)
                .followRedirects(HttpClient.Redirect.NORMAL)
                .connectTimeout(Duration.ofSeconds(12))
                .build();
    }

    public static String normalizeMirror(String raw) {
        if (raw == null) {
            return "";
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || AUTO_MIRROR_TOKEN.equalsIgnoreCase(trimmed)) {
            return "";
        }
        return trimmed.endsWith("/") ? trimmed : trimmed + "/";
    }

    public static String normalizeAssetMirrorBase(String raw) {
        if (raw == null) {
            return "";
        }
        String trimmed = raw.trim();
        while (trimmed.endsWith("/")) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        return trimmed;
    }

    public String activeGithubMirrorPrefix() {
        return activeGithubMirrorPrefix;
    }

    public String rewriteUrl(String originalUrl) {
        return rewriteWithPrefix(originalUrl, activeGithubMirrorPrefix);
    }

    public static String rewriteWithPrefix(String originalUrl, String mirrorPrefix) {
        if (mirrorPrefix == null || mirrorPrefix.isEmpty() || originalUrl == null) {
            return originalUrl;
        }
        String lower = originalUrl.toLowerCase(Locale.ROOT);
        if (lower.startsWith("https://github.com/") || lower.startsWith("https://raw.githubusercontent.com/")) {
            return mirrorPrefix + originalUrl;
        }
        return originalUrl;
    }

    /**
     * Converts a {@code raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>} URL into a
     * globally CDN-cached {@code cdn.jsdelivr.net/gh/<owner>/<repo>@<ref>/<path>} fallback URL.
     */
    public static String toJsDelivrUrl(String rawGithubUrl) {
        if (rawGithubUrl == null) {
            return null;
        }
        String prefix = "https://raw.githubusercontent.com/";
        if (!rawGithubUrl.startsWith(prefix)) {
            return null;
        }
        String rest = rawGithubUrl.substring(prefix.length());
        String[] parts = rest.split("/", 4);
        if (parts.length < 4) {
            return null;
        }
        return "https://cdn.jsdelivr.net/gh/" + parts[0] + "/" + parts[1] + "@" + parts[2] + "/" + parts[3];
    }

    /**
     * Builds an ordered failover URL list for fetching GitHub-hosted manifests or configs.
     */
    public List<String> buildMetadataCandidates(String originalUrl) {
        Set<String> urls = new LinkedHashSet<>();
        if (!explicitGithubMirrorPrefix.isEmpty()) {
            urls.add(rewriteWithPrefix(originalUrl, explicitGithubMirrorPrefix));
            urls.add(originalUrl);
        } else if (autoMirrorMode) {
            if (!activeGithubMirrorPrefix.isEmpty()) {
                urls.add(rewriteWithPrefix(originalUrl, activeGithubMirrorPrefix));
            }
            urls.add(originalUrl);
            urls.add(rewriteWithPrefix(originalUrl, DEFAULT_GH_PROXY));
            String jsd = toJsDelivrUrl(originalUrl);
            if (jsd != null) {
                urls.add(jsd);
            }
        } else {
            urls.add(originalUrl);
        }
        return new ArrayList<>(urls);
    }

    /**
     * Builds a zero-trust ordered candidate URL chain for managed binary assets:
     * user {@code --asset-mirror} &rarr; index {@code asset_mirrors[]} &rarr; official URL
     * (with GitHub failover if hosted on GitHub).
     */
    public List<String> buildAssetCandidates(
            String officialUrl,
            String algorithm,
            String hash,
            List<ReleaseIndex.AssetMirror> indexMirrors
    ) {
        Set<String> urls = new LinkedHashSet<>();
        if (!explicitAssetMirrorBase.isEmpty() && algorithm != null && hash != null && !hash.isBlank()) {
            String customUrl = new ReleaseIndex.AssetMirror("Custom", explicitAssetMirrorBase, "auto")
                    .resolveAssetUrl(algorithm, hash);
            if (customUrl != null) {
                urls.add(customUrl);
            }
        }
        if (indexMirrors != null) {
            for (ReleaseIndex.AssetMirror m : indexMirrors) {
                String resolved = m.resolveAssetUrl(algorithm, hash);
                if (resolved != null) {
                    urls.add(resolved);
                }
            }
        }
        String lower = officialUrl == null ? "" : officialUrl.toLowerCase(Locale.ROOT);
        if (lower.startsWith("https://github.com/") || lower.startsWith("https://raw.githubusercontent.com/")) {
            urls.addAll(buildMetadataCandidates(officialUrl));
        } else if (officialUrl != null && !officialUrl.isBlank()) {
            urls.add(officialUrl);
        }
        return new ArrayList<>(urls);
    }

    public String fetchText(String url) throws IOException, InterruptedException {
        return fetchTextWithFailover(buildMetadataCandidates(url));
    }

    public String fetchTextWithFailover(List<String> candidateUrls) throws IOException, InterruptedException {
        IOException lastErr = null;
        for (String candidate : candidateUrls) {
            try {
                String body = fetchTextSingle(candidate);
                if (autoMirrorMode && candidate.startsWith(DEFAULT_GH_PROXY)) {
                    this.activeGithubMirrorPrefix = DEFAULT_GH_PROXY;
                }
                return body;
            } catch (IOException e) {
                lastErr = e;
            }
        }
        throw lastErr != null ? lastErr : new IOException("All metadata sources failed");
    }

    private String fetchTextSingle(String url) throws IOException, InterruptedException {
        IOException lastErr = null;
        int attempts = autoMirrorMode ? 2 : MAX_ATTEMPTS;
        for (int attempt = 1; attempt <= attempts; attempt++) {
            try {
                HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                        .header("User-Agent", USER_AGENT)
                        .timeout(Duration.ofSeconds(15))
                        .GET()
                        .build();
                HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
                if (resp.statusCode() >= 200 && resp.statusCode() < 300) {
                    return resp.body();
                }
                lastErr = new IOException("HTTP " + resp.statusCode() + " fetching " + url);
            } catch (IOException e) {
                lastErr = e;
            }
            if (attempt < attempts) {
                Thread.sleep(350L * attempt);
            }
        }
        throw lastErr != null ? lastErr : new IOException("Failed to fetch " + url);
    }

    /**
     * Backward-compatible single-URL verified download entry point.
     */
    public void downloadVerified(
            String url,
            Path target,
            String algorithm,
            String expectedHash,
            LongConsumer deltaBytesCallback
    ) throws IOException, InterruptedException {
        downloadVerifiedWithFallback(
                buildAssetCandidates(url, algorithm, expectedHash, List.of()),
                target,
                algorithm,
                expectedHash,
                -1L,
                deltaBytesCallback
        );
    }

    /**
     * Downloads from the first healthy URL in {@code candidateUrls}, automatically upgrading large
     * Range-capable files (&ge; 8 MiB) to multi-socket {@code HTTP/1.1} parallel chunking with
     * crash-safe {@code .part.chunks} resume and mandatory cryptographic verification.
     */
    public String downloadVerifiedWithFallback(
            List<String> candidateUrls,
            Path target,
            String algorithm,
            String expectedHash,
            long expectedSize,
            LongConsumer deltaBytesCallback
    ) throws IOException, InterruptedException {
        if (target.getParent() != null) {
            Files.createDirectories(target.getParent());
        }
        Path part = target.resolveSibling(target.getFileName().toString() + ".part");
        Path chunksState = target.resolveSibling(target.getFileName().toString() + ".part.chunks");

        IOException lastErr = null;
        for (int idx = 0; idx < candidateUrls.size(); idx++) {
            String url = candidateUrls.get(idx);
            boolean hasFallback = idx + 1 < candidateUrls.size();
            try {
                downloadFromSingleSource(
                        url,
                        target,
                        part,
                        chunksState,
                        algorithm,
                        expectedHash,
                        expectedSize,
                        hasFallback ? 2 : MAX_ATTEMPTS,
                        deltaBytesCallback
                );
                return url;
            } catch (IOException e) {
                lastErr = e;
                // Only wipe partial artifacts when switching away from a failing/corrupt candidate
                // (preserve resumable .part/.part.chunks if this was the final candidate and user cancels/retries).
                if (hasFallback) {
                    Files.deleteIfExists(part);
                    Files.deleteIfExists(chunksState);
                }
            }
        }
        throw lastErr != null ? lastErr : new IOException("Download failed for " + target.getFileName());
    }

    private void downloadFromSingleSource(
            String url,
            Path target,
            Path part,
            Path chunksState,
            String algorithm,
            String expectedHash,
            long expectedSize,
            int maxAttempts,
            LongConsumer deltaBytesCallback
    ) throws IOException, InterruptedException {
        // Check if eligible for multi-socket HTTP/1.1 parallel byte-range chunking.
        if (configuredMaxChunks > 1 && (expectedSize < 0 || expectedSize >= chunkThresholdBytes)) {
            RangeProbe probe = probeRangeSupport(url);
            if (probe.supported() && probe.contentLength() >= chunkThresholdBytes) {
                int chunks = computeChunkCount(probe.contentLength(), configuredMaxChunks);
                if (chunks > 1) {
                    downloadChunkedHttp11(
                            url,
                            target,
                            part,
                            chunksState,
                            probe.contentLength(),
                            chunks,
                            algorithm,
                            expectedHash,
                            deltaBytesCallback
                    );
                    return;
                }
            }
        }

        // Standard single-stream resumable .part download for smaller files or non-Range servers.
        Files.deleteIfExists(chunksState);
        downloadSingleStream(url, target, part, algorithm, expectedHash, maxAttempts, deltaBytesCallback);
    }

    public static int computeChunkCount(long contentLength, int maxChunks) {
        if (maxChunks <= 1 || contentLength <= 0) {
            return 1;
        }
        int target;
        if (contentLength >= 100L * 1024L * 1024L) {
            target = Math.min(6, maxChunks);
        } else {
            target = Math.min(4, maxChunks);
        }
        long minChunkBytes = 2L * 1024L * 1024L;
        int bySize = (int) Math.max(1L, Math.min(target, contentLength / minChunkBytes));
        return Math.max(1, Math.min(maxChunks, bySize));
    }

    private record RangeProbe(boolean supported, long contentLength) {}

    private RangeProbe probeRangeSupport(String url) {
        try {
            HttpRequest head = HttpRequest.newBuilder(URI.create(url))
                    .header("User-Agent", USER_AGENT)
                    .timeout(Duration.ofSeconds(10))
                    .method("HEAD", HttpRequest.BodyPublishers.noBody())
                    .build();
            HttpResponse<Void> resp = chunkHttp.send(head, HttpResponse.BodyHandlers.discarding());
            if (resp.statusCode() >= 200 && resp.statusCode() < 300) {
                String acceptRanges = resp.headers().firstValue("accept-ranges").orElse("");
                long len = resp.headers().firstValueAsLong("content-length").orElse(-1L);
                if ("bytes".equalsIgnoreCase(acceptRanges.trim()) && len > 0) {
                    return new RangeProbe(true, len);
                }
            }
        } catch (Exception ignored) {
            // Fall back cleanly to single-stream download.
        }
        return new RangeProbe(false, -1L);
    }

    private void downloadChunkedHttp11(
            String url,
            Path target,
            Path part,
            Path chunksState,
            long totalSize,
            int chunkCount,
            String algorithm,
            String expectedHash,
            LongConsumer deltaBytesCallback
    ) throws IOException, InterruptedException {
        long[] starts = new long[chunkCount];
        long[] ends = new long[chunkCount];
        long[] done = new long[chunkCount];

        long baseSlice = totalSize / chunkCount;
        for (int i = 0; i < chunkCount; i++) {
            starts[i] = i * baseSlice;
            ends[i] = (i == chunkCount - 1) ? (totalSize - 1) : ((i + 1) * baseSlice - 1);
        }

        // Load crash-safe resume progress if matching an existing .part + .part.chunks pair.
        boolean resumed = false;
        if (Files.isRegularFile(part) && Files.size(part) == totalSize && Files.isRegularFile(chunksState)) {
            long[] saved = readChunkState(chunksState, totalSize, expectedHash, chunkCount);
            if (saved != null) {
                System.arraycopy(saved, 0, done, 0, chunkCount);
                resumed = true;
            }
        }

        if (!resumed) {
            Files.deleteIfExists(chunksState);
            try (RandomAccessFile raf = new RandomAccessFile(part.toFile(), "rw")) {
                raf.setLength(totalSize);
            }
            writeChunkState(chunksState, totalSize, expectedHash, done);
        } else if (deltaBytesCallback != null) {
            long already = 0;
            for (long d : done) {
                already += d;
            }
            if (already > 0) {
                deltaBytesCallback.accept(already);
            }
        }

        Object stateLock = new Object();
        ExecutorService pool = Executors.newFixedThreadPool(chunkCount);
        try (FileChannel channel = FileChannel.open(part, StandardOpenOption.READ, StandardOpenOption.WRITE)) {
            List<Future<Void>> futures = new ArrayList<>();
            for (int i = 0; i < chunkCount; i++) {
                final int chunkIdx = i;
                final long chunkStart = starts[i];
                final long chunkEnd = ends[i];
                final long chunkLen = chunkEnd - chunkStart + 1;
                if (done[chunkIdx] >= chunkLen) {
                    continue;
                }
                Callable<Void> task = () -> {
                    downloadOneChunk(
                            url,
                            channel,
                            chunkStart,
                            chunkEnd,
                            chunkIdx,
                            done,
                            totalSize,
                            expectedHash,
                            chunksState,
                            stateLock,
                            deltaBytesCallback
                    );
                    return null;
                };
                futures.add(pool.submit(task));
            }
            for (Future<Void> f : futures) {
                try {
                    f.get();
                } catch (ExecutionException e) {
                    Throwable cause = e.getCause();
                    if (cause instanceof IOException ioe) {
                        throw ioe;
                    }
                    if (cause instanceof InterruptedException ie) {
                        Thread.currentThread().interrupt();
                        throw ie;
                    }
                    throw new IOException("Chunked download failed: " + cause.getMessage(), cause);
                }
            }
        } finally {
            pool.shutdownNow();
        }

        if (!HashUtil.matchesHash(part, algorithm, expectedHash)) {
            String actual = HashUtil.digestHex(part, algorithm);
            Files.deleteIfExists(part);
            Files.deleteIfExists(chunksState);
            throw new IOException(
                    "Checksum mismatch for " + target.getFileName()
                            + " (expected " + algorithm + "=" + expectedHash.substring(0, Math.min(12, expectedHash.length()))
                            + "..., got " + actual.substring(0, Math.min(12, actual.length())) + "...)"
            );
        }

        Files.deleteIfExists(chunksState);
        atomicMove(part, target);
    }

    private void downloadOneChunk(
            String url,
            FileChannel channel,
            long chunkStart,
            long chunkEnd,
            int chunkIdx,
            long[] done,
            long totalSize,
            String expectedHash,
            Path chunksState,
            Object stateLock,
            LongConsumer deltaBytesCallback
    ) throws IOException, InterruptedException {
        long chunkLen = chunkEnd - chunkStart + 1;
        IOException lastErr = null;
        for (int attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            long currentDone;
            synchronized (stateLock) {
                currentDone = done[chunkIdx];
            }
            if (currentDone >= chunkLen) {
                return;
            }
            long reqStart = chunkStart + currentDone;
            try {
                HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                        .header("User-Agent", USER_AGENT)
                        .header("Range", "bytes=" + reqStart + "-" + chunkEnd)
                        .timeout(Duration.ofMinutes(10))
                        .GET()
                        .build();
                HttpResponse<InputStream> resp = chunkHttp.send(req, HttpResponse.BodyHandlers.ofInputStream());
                int code = resp.statusCode();
                if (code != 206) {
                    resp.body().close();
                    throw new IOException("Expected HTTP 206 for range chunk, got HTTP " + code);
                }
                long writePos = reqStart;
                long remaining = chunkEnd - reqStart + 1;
                long unflushed = 0;
                try (InputStream in = resp.body()) {
                    byte[] buf = new byte[65536];
                    while (remaining > 0) {
                        if (Thread.currentThread().isInterrupted()) {
                            throw new InterruptedException("Chunk download cancelled");
                        }
                        int toRead = (int) Math.min(buf.length, remaining);
                        int n = in.read(buf, 0, toRead);
                        if (n <= 0) {
                            break;
                        }
                        ByteBuffer bb = ByteBuffer.wrap(buf, 0, n);
                        while (bb.hasRemaining()) {
                            writePos += channel.write(bb, writePos);
                        }
                        remaining -= n;
                        unflushed += n;
                        synchronized (stateLock) {
                            done[chunkIdx] = writePos - chunkStart;
                            if (unflushed >= CHUNK_STATE_FLUSH_BYTES || remaining == 0) {
                                writeChunkState(chunksState, totalSize, expectedHash, done);
                                unflushed = 0;
                            }
                        }
                        if (deltaBytesCallback != null) {
                            deltaBytesCallback.accept(n);
                        }
                    }
                }
                if (remaining == 0) {
                    return;
                }
                lastErr = new IOException("Truncated chunk " + chunkIdx + " (remaining=" + remaining + ")");
            } catch (IOException e) {
                lastErr = e;
            }
            if (attempt < MAX_ATTEMPTS) {
                Thread.sleep(500L * attempt);
            }
        }
        throw lastErr != null ? lastErr : new IOException("Chunk " + chunkIdx + " failed for " + url);
    }

    private static long[] readChunkState(Path stateFile, long expectedTotal, String expectedHash, int chunkCount) {
        try {
            List<String> lines = Files.readAllLines(stateFile, StandardCharsets.UTF_8);
            if (lines.size() < 3) {
                return null;
            }
            long total = Long.parseLong(lines.get(0).trim());
            String hash = lines.get(1).trim();
            if (total != expectedTotal || !hash.equalsIgnoreCase(expectedHash)) {
                return null;
            }
            String[] parts = lines.get(2).trim().split(",");
            if (parts.length != chunkCount) {
                return null;
            }
            long[] out = new long[chunkCount];
            for (int i = 0; i < chunkCount; i++) {
                out[i] = Math.max(0L, Long.parseLong(parts[i].trim()));
            }
            return out;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static void writeChunkState(Path stateFile, long totalSize, String expectedHash, long[] done) {
        try {
            StringBuilder sb = new StringBuilder();
            sb.append(totalSize).append('\n');
            sb.append(expectedHash).append('\n');
            for (int i = 0; i < done.length; i++) {
                if (i > 0) {
                    sb.append(',');
                }
                sb.append(done[i]);
            }
            sb.append('\n');
            Files.writeString(stateFile, sb.toString(), StandardCharsets.UTF_8);
        } catch (IOException ignored) {
            // Best-effort resume metadata
        }
    }

    private void downloadSingleStream(
            String url,
            Path target,
            Path part,
            String algorithm,
            String expectedHash,
            int maxAttempts,
            LongConsumer deltaBytesCallback
    ) throws IOException, InterruptedException {
        IOException lastErr = null;
        AtomicLong reportedResume = new AtomicLong(0);

        for (int attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                long existingLen = Files.isRegularFile(part) ? Files.size(part) : 0L;
                HttpRequest.Builder rb = HttpRequest.newBuilder(URI.create(url))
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
                    if (deltaBytesCallback != null && reportedResume.compareAndSet(0, existingLen)) {
                        deltaBytesCallback.accept(existingLen);
                    }
                } else if (code == 200) {
                    append = false;
                    Files.deleteIfExists(part);
                } else if (code == 416 && existingLen > 0) {
                    resp.body().close();
                    if (HashUtil.matchesHash(part, algorithm, expectedHash)) {
                        atomicMove(part, target);
                        if (deltaBytesCallback != null && reportedResume.compareAndSet(0, existingLen)) {
                            deltaBytesCallback.accept(existingLen);
                        }
                        return;
                    }
                    Files.deleteIfExists(part);
                    throw new IOException("Stale .part checksum mismatch for " + target.getFileName());
                } else {
                    resp.body().close();
                    throw new IOException("HTTP " + code + " downloading " + url);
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
                if (attempt < maxAttempts) {
                    Thread.sleep(600L * attempt);
                }
            }
        }
        throw lastErr != null ? lastErr : new IOException("Download failed: " + url);
    }

    private static void atomicMove(Path src, Path dst) throws IOException {
        try {
            Files.move(src, dst, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            Files.move(src, dst, StandardCopyOption.REPLACE_EXISTING);
        }
    }
}
