package dev.omachine.updater.core;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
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
import java.time.Duration;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

final class UpdaterCoreTest {

    @Test
    void minimalJsonRoundTripsNestedStructuresAndUnicode() {
        String raw = "{\n"
                + "  \"name\": \"Companion " + "\\u" + "4e2d" + "\\u" + "6587\",\n"
                + "  \"ver\": 2,\n"
                + "  \"ok\": true,\n"
                + "  \"items\": [\"a\", \"b\\nc\", {\"k\": -42}]\n"
                + "}\n";
        Map<String, Object> parsed = MinimalJson.parseObject(raw);
        assertEquals("Companion 中文", parsed.get("name"));
        assertEquals(2L, parsed.get("ver"));
        assertEquals(Boolean.TRUE, parsed.get("ok"));

        String serialized = MinimalJson.stringify(parsed);
        Map<String, Object> reparsed = MinimalJson.parseObject(serialized);
        assertEquals("Companion 中文", reparsed.get("name"));
        assertEquals(3, MinimalJson.asArray(reparsed.get("items")).size());
    }

    @Test
    void optionsMergerAppendsMissingPacksWithoutTouchingUserSettings(@TempDir Path dir) throws IOException {
        Path opts = dir.resolve("options.txt");
        String initial = """
                fov:0.15
                lang:zh_cn
                soundCategory_master:0.9
                resourcePacks:["vanilla","fabric","file/SPBR_Legacy-261207.zip"]
                key_key.mc_voice_input.talk:key.keyboard.v
                """;
        Files.writeString(opts, initial, StandardCharsets.UTF_8);

        List<String> added = OptionsMerger.mergeRequiredResourcePacks(dir, List.of(
                "file/SPBR_Legacy-261207.zip",
                "file/MTVehicles_Pack_v0.2.3_1.21.4.zip",
                "file/joshs-more-foods_5.3.4_resource_pack.zip"
        ));
        assertEquals(List.of("file/MTVehicles_Pack_v0.2.3_1.21.4.zip", "file/joshs-more-foods_5.3.4_resource_pack.zip"), added);
        assertTrue(Files.isRegularFile(dir.resolve("options.txt.omachine.bak")));

        String updated = Files.readString(opts, StandardCharsets.UTF_8);
        assertTrue(updated.contains("fov:0.15\n"));
        assertTrue(updated.contains("lang:zh_cn\n"));
        assertTrue(updated.contains("soundCategory_master:0.9\n"));
        assertTrue(updated.contains("key_key.mc_voice_input.talk:key.keyboard.v\n"));
        assertTrue(updated.contains("resourcePacks:[\"vanilla\",\"fabric\",\"file/SPBR_Legacy-261207.zip\",\"file/MTVehicles_Pack_v0.2.3_1.21.4.zip\",\"file/joshs-more-foods_5.3.4_resource_pack.zip\"]"));

        // Second merge must be an exact no-op.
        assertTrue(OptionsMerger.mergeRequiredResourcePacks(dir, List.of(
                "file/MTVehicles_Pack_v0.2.3_1.21.4.zip",
                "file/joshs-more-foods_5.3.4_resource_pack.zip"
        )).isEmpty());
    }

    @Test
    void multiVersionUpgradeDeduplicatesLegacyModIdPreservesUserDataAndIsIdempotent(@TempDir Path temp) throws Exception {
        Path serverRoot = temp.resolve("cdn");
        Files.createDirectories(serverRoot);

        // Prepare realistic mock remote artifacts:
        Path newVoiceJar = serverRoot.resolve("voicechat-fabric-1.21.4-2.6.22.jar");
        writeFakeFabricModJar(newVoiceJar, "voicechat", "NEW_VOICE_PAYLOAD_2622");
        String newVoiceSha512 = HashUtil.digestHex(newVoiceJar, "sha512");

        Path reactiveJar = serverRoot.resolve("reactivemusic-1.0.3+1.21.4.jar");
        writeFakeFabricModJar(reactiveJar, "reactivemusic", "REACTIVE_MUSIC_AUDIO_BYTES");
        String reactiveSha512 = HashUtil.digestHex(reactiveJar, "sha512");

        Path mpucCfgSrc = serverRoot.resolve("mpuc-config.json");
        Files.writeString(mpucCfgSrc, "{\"schemaVersion\":9,\"currentVersion\":\"2.6.0\"}\n", StandardCharsets.UTF_8);
        String mpucCfgSha256 = HashUtil.digestHex(mpucCfgSrc, "sha256");

        Path rmCfgSrc = serverRoot.resolve("ReactiveMusic.json5");
        Files.writeString(rmCfgSrc, "{musicDelayLength2:\"SHORT\",hasForcedInitialVolume:true}\n", StandardCharsets.UTF_8);
        String rmCfgSha256 = HashUtil.digestHex(rmCfgSrc, "sha256");

        Path dhCfgSrc = serverRoot.resolve("DistantHorizons.toml");
        Files.writeString(dhCfgSrc, "renderDistance = 128\n", StandardCharsets.UTF_8);
        String dhCfgSha256 = HashUtil.digestHex(dhCfgSrc, "sha256");

        // Start local HTTP server supporting Range requests.
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        int port = server.getAddress().getPort();
        Map<String, Path> routes = Map.of(
                "/voicechat-2.6.22.jar", newVoiceJar,
                "/reactivemusic.jar", reactiveJar,
                "/cfg/mpuc.json", mpucCfgSrc,
                "/cfg/ReactiveMusic.json5", rmCfgSrc,
                "/cfg/DistantHorizons.toml", dhCfgSrc
        );
        server.createContext("/", ex -> {
            Path src = routes.get(ex.getRequestURI().getPath());
            if (src == null) {
                ex.sendResponseHeaders(404, -1);
                ex.close();
                return;
            }
            byte[] all = Files.readAllBytes(src);
            String range = ex.getRequestHeaders().getFirst("Range");
            if (range != null && range.startsWith("bytes=")) {
                int start = Integer.parseInt(range.substring("bytes=".length(), range.indexOf('-')));
                byte[] slice = Arrays.copyOfRange(all, start, all.length);
                ex.getResponseHeaders().add("Content-Range", "bytes " + start + "-" + (all.length - 1) + "/" + all.length);
                ex.sendResponseHeaders(206, slice.length);
                try (OutputStream os = ex.getResponseBody()) {
                    os.write(slice);
                }
            } else {
                ex.sendResponseHeaders(200, all.length);
                try (OutputStream os = ex.getResponseBody()) {
                    os.write(all);
                }
            }
            ex.close();
        });
        server.start();

        try {
            // Build a realistic legacy v2.2.0 client instance (no .omachine-pack-state.json!)
            Path inst = temp.resolve("legacy-instance");
            Files.createDirectories(inst.resolve("mods"));
            Files.createDirectories(inst.resolve("config/modpack-update-checker"));
            Files.createDirectories(inst.resolve("xaero/minimap"));

            // 1. Old voicechat JAR with DIFFERENT filename but SAME Fabric mod id ("voicechat")
            Path oldVoiceJar = inst.resolve("mods/voicechat-fabric-1.21.4-2.6.10.jar");
            writeFakeFabricModJar(oldVoiceJar, "voicechat", "OLD_VOICE_PAYLOAD_2610");

            // 2. Retired mod whose id is in retired_mod_ids
            Path retiredJar = inst.resolve("mods/obsolete-mod-1.0.jar");
            writeFakeFabricModJar(retiredJar, "obsolete_demo_mod", "RETIRED");

            // 3. Player's own personal mod (MUST NOT be touched!)
            Path personalJar = inst.resolve("mods/my-personal-hud-1.0.jar");
            writeFakeFabricModJar(personalJar, "my_personal_hud", "USER_CUSTOM_MOD");

            // 4. Protected user data (MUST NOT be touched!)
            Files.writeString(inst.resolve("servers.dat"), "MY_SERVERS_DATA", StandardCharsets.UTF_8);
            Files.writeString(inst.resolve("xaero/minimap/waypoints.txt"), "HOME_WAYPOINT", StandardCharsets.UTF_8);
            Files.writeString(inst.resolve("config/mc-voice-input.json"), "{\"apiKey\":\"user-secret-key\"}", StandardCharsets.UTF_8);
            // User already customized DistantHorizons.toml (CREATE_IF_MISSING must preserve it!)
            Files.writeString(inst.resolve("config/DistantHorizons.toml"), "renderDistance = 256\n", StandardCharsets.UTF_8);
            // Outdated MPUC config (ALWAYS_SYNC must update it!)
            Files.writeString(inst.resolve("config/modpack-update-checker/config.json"), "{\"schemaVersion\":9,\"currentVersion\":\"2.2.0\"}\n", StandardCharsets.UTF_8);
            Files.writeString(inst.resolve("options.txt"), "lang:zh_cn\nresourcePacks:[\"vanilla\",\"fabric\"]\n", StandardCharsets.UTF_8);

            // Seed a partial .part file for reactivemusic to verify Range resume!
            byte[] rmFull = Files.readAllBytes(reactiveJar);
            Files.write(inst.resolve("mods/reactivemusic-1.0.3+1.21.4.jar.part"), Arrays.copyOf(rmFull, 16));

            String baseUrl = "http://127.0.0.1:" + port;
            ReleaseIndex index = new ReleaseIndex(
                    1,
                    "2.6.0",
                    "1.21.4",
                    "0.20.1",
                    "O-Machine Companion SMP",
                    "",
                    "中文更新日志",
                    "English Changelog",
                    null,
                    List.of(),
                    List.of(
                            new ReleaseIndex.ManagedFile("mods/voicechat-fabric-1.21.4-2.6.22.jar", baseUrl + "/voicechat-2.6.22.jar", "sha512", newVoiceSha512, Files.size(newVoiceJar), "MOD", "voicechat"),
                            new ReleaseIndex.ManagedFile("mods/reactivemusic-1.0.3+1.21.4.jar", baseUrl + "/reactivemusic.jar", "sha512", reactiveSha512, Files.size(reactiveJar), "BGM", "reactivemusic")
                    ),
                    List.of(
                            new ReleaseIndex.ManagedConfig("config/modpack-update-checker/config.json", baseUrl + "/cfg/mpuc.json", mpucCfgSha256, Files.size(mpucCfgSrc), ReleaseIndex.ConfigPolicy.ALWAYS_SYNC),
                            new ReleaseIndex.ManagedConfig("config/ReactiveMusic.json5", baseUrl + "/cfg/ReactiveMusic.json5", rmCfgSha256, Files.size(rmCfgSrc), ReleaseIndex.ConfigPolicy.CREATE_IF_MISSING),
                            new ReleaseIndex.ManagedConfig("config/DistantHorizons.toml", baseUrl + "/cfg/DistantHorizons.toml", dhCfgSha256, Files.size(dhCfgSrc), ReleaseIndex.ConfigPolicy.CREATE_IF_MISSING)
                    ),
                    List.of("file/joshs-more-foods_5.3.4_resource_pack.zip"),
                    List.of("obsolete_demo_mod")
            );

            ReconcilePlanner.Plan plan = ReconcilePlanner.plan(inst, index, PackStateStore.load(inst));
            assertFalse(plan.isUpToDate());
            assertEquals(3, plan.countByAction(ReconcilePlanner.ActionType.ADD)); // voicechat + reactivemusic + ReactiveMusic.json5
            assertEquals(1, plan.countByAction(ReconcilePlanner.ActionType.UPDATE)); // mpuc config
            assertEquals(2, plan.countByAction(ReconcilePlanner.ActionType.REMOVE)); // old voicechat + retired mod
            assertEquals(1, plan.countByAction(ReconcilePlanner.ActionType.MERGE_OPTIONS));

            ParallelDownloader downloader = new ParallelDownloader("");
            UpdateExecutor.ExecutionResult result = UpdateExecutor.execute(plan, downloader, null);
            assertEquals(4, result.downloadedCount());
            assertEquals(2, result.removedCount());
            assertEquals("2.6.0", result.installedVersion());

            // Verify new mods installed & legacy duplicates/retired mods removed
            assertTrue(Files.isRegularFile(inst.resolve("mods/voicechat-fabric-1.21.4-2.6.22.jar")));
            assertTrue(Files.isRegularFile(inst.resolve("mods/reactivemusic-1.0.3+1.21.4.jar")));
            assertFalse(Files.exists(oldVoiceJar));
            assertFalse(Files.exists(retiredJar));
            assertFalse(Files.exists(inst.resolve("mods/reactivemusic-1.0.3+1.21.4.jar.part")));

            // Verify user data & personal mod 100% preserved
            assertTrue(Files.isRegularFile(personalJar));
            assertEquals("MY_SERVERS_DATA", Files.readString(inst.resolve("servers.dat")));
            assertEquals("HOME_WAYPOINT", Files.readString(inst.resolve("xaero/minimap/waypoints.txt")));
            assertEquals("{\"apiKey\":\"user-secret-key\"}", Files.readString(inst.resolve("config/mc-voice-input.json")));
            assertEquals("renderDistance = 256\n", Files.readString(inst.resolve("config/DistantHorizons.toml")));

            // Verify ALWAYS_SYNC and CREATE_IF_MISSING applied properly
            assertTrue(Files.readString(inst.resolve("config/modpack-update-checker/config.json")).contains("2.6.0"));
            assertTrue(Files.readString(inst.resolve("config/ReactiveMusic.json5")).contains("hasForcedInitialVolume:true"));
            assertTrue(Files.readString(inst.resolve("options.txt")).contains("file/joshs-more-foods_5.3.4_resource_pack.zip"));

            // Second run must be a strict 0-diff no-op!
            ReconcilePlanner.Plan second = ReconcilePlanner.plan(inst, index, PackStateStore.load(inst));
            assertTrue(second.isUpToDate());
            assertEquals("2.6.0", second.fromVersion());
        } finally {
            server.stop(0);
        }
    }

    @Test
    void downloaderRejectsCorruptedChecksumAndRewritesOnlyGithubMirrors(@TempDir Path temp) throws Exception {
        ParallelDownloader mirrorDl = new ParallelDownloader("https://ghfast.top");
        assertEquals("https://ghfast.top/https://raw.githubusercontent.com/org/repo/main/a.json",
                mirrorDl.rewriteUrl("https://raw.githubusercontent.com/org/repo/main/a.json"));
        assertEquals("https://cdn.modrinth.com/data/abc/versions/123/mod.jar",
                mirrorDl.rewriteUrl("https://cdn.modrinth.com/data/abc/versions/123/mod.jar"));

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        int port = server.getAddress().getPort();
        server.createContext("/bad.jar", ex -> {
            byte[] body = "CORRUPTED_BYTES".getBytes(StandardCharsets.UTF_8);
            ex.sendResponseHeaders(200, body.length);
            try (OutputStream os = ex.getResponseBody()) {
                os.write(body);
            }
            ex.close();
        });
        server.start();
        try {
            ParallelDownloader dl = new ParallelDownloader("");
            Path out = temp.resolve("bad.jar");
            assertThrows(IOException.class, () -> dl.downloadVerified(
                    "http://127.0.0.1:" + port + "/bad.jar",
                    out,
                    "sha256",
                    "0".repeat(64),
                    null
            ));
            assertFalse(Files.exists(out));
            assertFalse(Files.exists(temp.resolve("bad.jar.part")));
        } finally {
            server.stop(0);
        }
    }

    @Test
    void instanceLocatorDiscoversAndRanksPrismAndModrinthInstances(@TempDir Path temp) throws IOException {
        Path prismRoot = temp.resolve("PrismLauncher/instances");
        Path compInst = prismRoot.resolve("O-Machine-Companion-SMP/minecraft");
        Files.createDirectories(compInst.resolve("mods"));
        Files.createDirectories(compInst.resolve("resourcepacks"));
        Files.writeString(compInst.resolve("resourcepacks/joshs-more-foods_5.3.4_resource_pack.zip"), "x");

        Path otherInst = temp.resolve("ModrinthApp/profiles/Vanilla-Test");
        Files.createDirectories(otherInst.resolve("mods"));

        List<InstanceLocator.Candidate> found = InstanceLocator.discover(
                temp.resolve("Downloads"),
                temp.resolve("Downloads"),
                List.of(prismRoot, temp.resolve("ModrinthApp/profiles"))
        );
        assertEquals(2, found.size());
        assertEquals(compInst.toAbsolutePath().normalize(), found.get(0).path());
        assertEquals("Prism Launcher", found.get(0).launcherLabel());
        assertEquals("2.5.0", found.get(0).detectedVersion());
    }

    @Test
    void protectedPathShieldBlocksPathTraversalAndUserSecrets(@TempDir Path temp) {
        assertTrue(ReconcilePlanner.isProtectedUserPath("options.txt"));
        assertTrue(ReconcilePlanner.isProtectedUserPath("servers.dat"));
        assertTrue(ReconcilePlanner.isProtectedUserPath("config/mc-voice-input.json"));
        assertTrue(ReconcilePlanner.isProtectedUserPath("xaero/world-map/data.bin"));
        assertTrue(ReconcilePlanner.isProtectedUserPath("../escape.jar"));
        assertFalse(ReconcilePlanner.isProtectedUserPath("mods/reactivemusic-1.0.3+1.21.4.jar"));
        assertThrows(IllegalArgumentException.class, () -> ReconcilePlanner.safeResolve(temp, "../../etc/passwd"));
    }

    @Test
    void chunkedHttp11ParallelDownloadAndCrashResumeVerifySha512(@TempDir Path temp) throws Exception {
        // 8.5 MiB deterministic payload so chunked HTTP/1.1 triggers with 4 parallel sockets!
        byte[] payload = new byte[8 * 1024 * 1024 + 512 * 1024];
        for (int i = 0; i < payload.length; i++) {
            payload[i] = (byte) ((i * 31 + 17) & 0xFF);
        }
        Path ref = temp.resolve("ref.bin");
        Files.write(ref, payload);
        String expectedSha512 = HashUtil.digestHex(ref, "sha512");

        List<String> observedRanges = new CopyOnWriteArrayList<>();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        int port = server.getAddress().getPort();
        server.createContext("/big.jar", ex -> {
            ex.getResponseHeaders().add("Accept-Ranges", "bytes");
            if ("HEAD".equalsIgnoreCase(ex.getRequestMethod())) {
                ex.getResponseHeaders().add("Content-Length", String.valueOf(payload.length));
                ex.sendResponseHeaders(200, -1);
                ex.close();
                return;
            }
            String range = ex.getRequestHeaders().getFirst("Range");
            if (range != null && range.startsWith("bytes=")) {
                observedRanges.add(range);
                String[] parts = range.substring("bytes=".length()).split("-");
                int start = Integer.parseInt(parts[0]);
                int end = parts.length > 1 && !parts[1].isEmpty() ? Integer.parseInt(parts[1]) : payload.length - 1;
                int len = end - start + 1;
                ex.getResponseHeaders().add("Content-Range", "bytes " + start + "-" + end + "/" + payload.length);
                ex.sendResponseHeaders(206, len);
                try (OutputStream os = ex.getResponseBody()) {
                    os.write(payload, start, len);
                }
            } else {
                ex.sendResponseHeaders(200, payload.length);
                try (OutputStream os = ex.getResponseBody()) {
                    os.write(payload);
                }
            }
            ex.close();
        });
        server.start();
        try {
            String url = "http://127.0.0.1:" + port + "/big.jar";
            ParallelDownloader dl = new ParallelDownloader("", "", 4, 8L * 1024L * 1024L);

            // 1. Fresh 4-chunk parallel download
            Path out1 = temp.resolve("out1.jar");
            dl.downloadVerifiedWithFallback(List.of(url), out1, "sha512", expectedSha512, payload.length, null);
            assertEquals(4, observedRanges.size(), "Expected 4 parallel HTTP/1.1 range chunks");
            assertArrayEquals(payload, Files.readAllBytes(out1));
            assertFalse(Files.exists(temp.resolve("out1.jar.part.chunks")));

            // 2. Crash-safe resume: pre-populate chunks 0 and 1 in .part + .part.chunks
            observedRanges.clear();
            Path out2 = temp.resolve("out2.jar");
            Path part2 = temp.resolve("out2.jar.part");
            Path state2 = temp.resolve("out2.jar.part.chunks");
            long slice = payload.length / 4;
            byte[] partial = new byte[payload.length];
            System.arraycopy(payload, 0, partial, 0, (int) (slice * 2));
            Files.write(part2, partial);
            Files.writeString(state2, payload.length + "\n" + expectedSha512 + "\n" + slice + "," + slice + ",0,0\n");

            dl.downloadVerifiedWithFallback(List.of(url), out2, "sha512", expectedSha512, payload.length, null);
            assertEquals(2, observedRanges.size(), "Only unfinished chunks 2 and 3 should be requested on resume");
            assertArrayEquals(payload, Files.readAllBytes(out2));
            assertFalse(Files.exists(state2));
        } finally {
            server.stop(0);
        }
    }

    @Test
    void zeroTrustAssetMirrorFallsBackOn404AndCorruptPayload(@TempDir Path temp) throws Exception {
        byte[] good = "OFFICIAL_VERIFIED_MOD_BYTES".getBytes(StandardCharsets.UTF_8);
        Path ref = temp.resolve("good.jar");
        Files.write(ref, good);
        String sha512 = HashUtil.digestHex(ref, "sha512");

        AtomicInteger badHits = new AtomicInteger();
        AtomicInteger officialHits = new AtomicInteger();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        int port = server.getAddress().getPort();
        server.createContext("/oss-404/", ex -> {
            ex.sendResponseHeaders(404, -1);
            ex.close();
        });
        server.createContext("/oss-corrupt/", ex -> {
            badHits.incrementAndGet();
            byte[] junk = "TAMPERED_BYTES".getBytes(StandardCharsets.UTF_8);
            ex.sendResponseHeaders(200, junk.length);
            try (OutputStream os = ex.getResponseBody()) {
                os.write(junk);
            }
            ex.close();
        });
        server.createContext("/official/mod.jar", ex -> {
            officialHits.incrementAndGet();
            ex.sendResponseHeaders(200, good.length);
            try (OutputStream os = ex.getResponseBody()) {
                os.write(good);
            }
            ex.close();
        });
        server.start();
        try {
            ParallelDownloader dl = new ParallelDownloader("auto", "http://127.0.0.1:" + port + "/oss-404", 4);
            List<ReleaseIndex.AssetMirror> indexMirrors = List.of(
                    new ReleaseIndex.AssetMirror("CorruptMirror", "http://127.0.0.1:" + port + "/oss-corrupt", "sha512")
            );
            List<String> candidates = dl.buildAssetCandidates(
                    "http://127.0.0.1:" + port + "/official/mod.jar",
                    "sha512",
                    sha512,
                    indexMirrors
            );
            assertEquals(3, candidates.size());
            assertTrue(candidates.get(0).endsWith("/oss-404/sha512/" + sha512));
            assertTrue(candidates.get(1).endsWith("/oss-corrupt/sha512/" + sha512));

            Path out = temp.resolve("installed.jar");
            String winner = dl.downloadVerifiedWithFallback(candidates, out, "sha512", sha512, good.length, null);
            assertTrue(winner.endsWith("/official/mod.jar"));
            assertTrue(badHits.get() >= 1);
            assertEquals(1, officialHits.get());
            assertArrayEquals(good, Files.readAllBytes(out));
        } finally {
            server.stop(0);
        }
    }

    @Test
    void autoFailoverFetchesMetadataFromHealthyFallback() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        int port = server.getAddress().getPort();
        server.createContext("/down", ex -> {
            ex.sendResponseHeaders(502, -1);
            ex.close();
        });
        server.createContext("/healthy", ex -> {
            byte[] ok = "{\"pack_version\":\"2.7.0\"}".getBytes(StandardCharsets.UTF_8);
            ex.sendResponseHeaders(200, ok.length);
            try (OutputStream os = ex.getResponseBody()) {
                os.write(ok);
            }
            ex.close();
        });
        server.start();
        try {
            ParallelDownloader dl = new ParallelDownloader("auto");
            String body = dl.fetchTextWithFailover(List.of(
                    "http://127.0.0.1:" + port + "/down",
                    "http://127.0.0.1:" + port + "/healthy"
            ));
            assertTrue(body.contains("2.7.0"));
            assertEquals(
                    "https://cdn.jsdelivr.net/gh/EricSanchezok/o-machine-embodied@main/bodies/minecraft/client-pack/update-feed/latest-index.json",
                    ParallelDownloader.toJsDelivrUrl("https://raw.githubusercontent.com/EricSanchezok/o-machine-embodied/main/bodies/minecraft/client-pack/update-feed/latest-index.json")
            );
        } finally {
            server.stop(0);
        }
    }

    @Test
    void waitForPidExitReturnsOnceChildProcessTerminates() throws Exception {
        String javaBin = Path.of(System.getProperty("java.home"), "bin", "java").toString();
        Process proc = new ProcessBuilder(javaBin, "-version")
                .redirectOutput(ProcessBuilder.Redirect.DISCARD)
                .redirectError(ProcessBuilder.Redirect.DISCARD)
                .start();
        boolean exited = LauncherHelper.waitForPidExit(proc.pid(), Duration.ofSeconds(10));
        assertTrue(exited);
        assertFalse(proc.isAlive());
    }

    private static void writeFakeFabricModJar(Path jarPath, String modId, String payload) throws IOException {
        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("schemaVersion", 1);
        meta.put("id", modId);
        meta.put("version", "1.0.0");
        try (ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(jarPath))) {
            zos.putNextEntry(new ZipEntry("fabric.mod.json"));
            zos.write(MinimalJson.stringify(meta).getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();
            zos.putNextEntry(new ZipEntry("payload.bin"));
            zos.write(payload.getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();
        }
    }
}
