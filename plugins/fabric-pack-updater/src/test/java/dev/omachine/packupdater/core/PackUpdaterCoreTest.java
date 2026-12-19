package dev.omachine.packupdater.core;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

final class PackUpdaterCoreTest {

    @Test
    void semverComparesStandardAndLegacyVersions() {
        assertTrue(SemverUtil.isNewer("2.7.0", "2.6.0"));
        assertTrue(SemverUtil.isNewer("2.10.0", "2.9.9"));
        assertTrue(SemverUtil.isNewer("2.7.0", "2.3.x"));
        assertFalse(SemverUtil.isNewer("2.7.0", "2.7.0"));
        assertFalse(SemverUtil.isNewer("2.6.0", "2.7.0"));
    }

    @Test
    void prefsDetectInstalledVersionAndPersistSkip(@TempDir Path temp) throws IOException {
        Path configDir = temp.resolve("config");
        Files.createDirectories(configDir);
        Files.writeString(configDir.resolve("om-pack-updater.json"), "{\"installed_version\":\"2.7.0\"}\n");
        assertEquals("2.7.0", UpdaterPrefs.detectInstalledVersion(temp));

        // .omachine-pack-state.json takes priority over pack default config
        Files.writeString(temp.resolve(".omachine-pack-state.json"), "{\"installed_version\":\"2.8.0\"}\n");
        assertEquals("2.8.0", UpdaterPrefs.detectInstalledVersion(temp));

        UpdaterPrefs.savePrefs(configDir, new UpdaterPrefs.Prefs("2.8.0", "https://gh-proxy.com/", "https://oss.example/smp"));
        UpdaterPrefs.Prefs loaded = UpdaterPrefs.loadPrefs(configDir);
        assertEquals("2.8.0", loaded.skippedVersion());
        assertEquals("https://gh-proxy.com/", loaded.customMirror());
        assertEquals("https://oss.example/smp", loaded.customAssetMirror());
    }

    @Test
    void indexFetcherFailsOverAndEstimatesLocalDiff(@TempDir Path temp) throws Exception {
        Files.createDirectories(temp.resolve("mods"));
        Files.createDirectories(temp.resolve("config"));
        Files.writeString(temp.resolve("config/om-pack-updater.json"), "{\"installed_version\":\"2.7.0\"}\n");
        Files.write(temp.resolve("mods/existing.jar"), new byte[128]);

        String indexJson = """
                {
                  "schema_version": 1,
                  "pack_version": "2.8.0",
                  "release_url": "https://example.invalid/release",
                  "changelog_zh": "# v2.8.0\\n- 新增赛车声浪",
                  "changelog_en": "# v2.8.0\\n- Added racing engine audio",
                  "files": [
                    {"path": "mods/existing.jar", "size": 128},
                    {"path": "mods/new-mod.jar", "size": 20480}
                  ]
                }
                """;

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        int port = server.getAddress().getPort();
        server.createContext("/broken", ex -> {
            ex.sendResponseHeaders(503, -1);
            ex.close();
        });
        server.createContext("/ok", ex -> {
            byte[] b = indexJson.getBytes(StandardCharsets.UTF_8);
            ex.sendResponseHeaders(200, b.length);
            try (OutputStream os = ex.getResponseBody()) {
                os.write(b);
            }
            ex.close();
        });
        server.start();
        try {
            IndexFetcher fetcher = new IndexFetcher();
            IndexFetcher.UpdateCheckResult res = fetcher.checkFromCandidates(
                    temp,
                    List.of("http://127.0.0.1:" + port + "/broken", "http://127.0.0.1:" + port + "/ok")
            );
            assertEquals("2.7.0", res.installedVersion());
            assertEquals("2.8.0", res.remoteVersion());
            assertTrue(res.updateAvailable());
            assertEquals(1, res.estimatedFileCount());
            assertEquals(20480L, res.estimatedDownloadBytes());
        } finally {
            server.stop(0);
        }
    }

    @Test
    void handoffBootstrapsUpdaterJarRejectsBadShaAndBuildsCommand(@TempDir Path temp) throws Exception {
        byte[] goodJar = "MOCK_UPDATER_JAR_PAYLOAD_V27".getBytes(StandardCharsets.UTF_8);
        String goodSha = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(goodJar));

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        int port = server.getAddress().getPort();
        server.createContext("/good.jar", ex -> {
            ex.sendResponseHeaders(200, goodJar.length);
            try (OutputStream os = ex.getResponseBody()) {
                os.write(goodJar);
            }
            ex.close();
        });
        server.createContext("/bad.jar", ex -> {
            byte[] bad = "TAMPERED".getBytes(StandardCharsets.UTF_8);
            ex.sendResponseHeaders(200, bad.length);
            try (OutputStream os = ex.getResponseBody()) {
                os.write(bad);
            }
            ex.close();
        });
        server.start();
        try {
            // 1. Corrupt jar without local fallback throws IOException
            IndexFetcher.UpdaterBinaryInfo badInfo = new IndexFetcher.UpdaterBinaryInfo(
                    "om-client-updater.jar",
                    "http://127.0.0.1:" + port + "/bad.jar",
                    goodSha,
                    goodJar.length
            );
            assertThrows(IOException.class, () -> UpdaterHandoff.ensureLatestUpdaterJar(temp, badInfo, ""));

            // 2. Valid jar downloads and verifies strictly
            IndexFetcher.UpdaterBinaryInfo goodInfo = new IndexFetcher.UpdaterBinaryInfo(
                    "om-client-updater.jar",
                    "http://127.0.0.1:" + port + "/good.jar",
                    goodSha,
                    goodJar.length
            );
            Path installed = UpdaterHandoff.ensureLatestUpdaterJar(temp, goodInfo, "");
            assertTrue(UpdaterHandoff.matchesSha256(installed, goodSha));

            // 3. Verify detached handoff command arguments
            Path javaBin = UpdaterHandoff.resolveCurrentJavaExecutable();
            List<String> cmd = UpdaterHandoff.buildHandoffCommand(
                    javaBin,
                    installed,
                    temp,
                    42424L,
                    "zh",
                    "auto",
                    "https://oss.example/smp"
            );
            assertTrue(cmd.contains("--wait-pid"));
            assertTrue(cmd.contains("42424"));
            assertTrue(cmd.contains("--auto-update"));
            assertTrue(cmd.contains("--asset-mirror"));
            assertTrue(cmd.contains("https://oss.example/smp"));
        } finally {
            server.stop(0);
        }
    }
}
