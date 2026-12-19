package dev.omachine.voice;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.sun.net.httpserver.HttpServer;
import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;

class VoiceBridgeTests {
    @Test
    void speechTextSanitizerStripsUrlsColorsCoordinatesAndSegmentsNaturally() {
        assertEquals("", SpeechTextSanitizer.sanitize("   §a§§  ...  !!! "));
        assertEquals(
            "都交给你啦～我把装备放箱子里了。",
            SpeechTextSanitizer.sanitize(
                "§d都交给你啦~~~ (-2446, 77, -1936) 我把装备放箱子里了。https://example.com/map"
            )
        );
        assertEquals(
            "你在哪？我马上过去找你。",
            SpeechTextSanitizer.sanitize("你在哪？？？（x=120, y=64, z=-88）我马上过去找你。")
        );

        String longReport = "都交给你啦！四件铁甲全修满耐久了，铁剑四把也都在你背包里。要是觉得乱的话，我可以把两把旧剑和旧盾牌收回仓库工具格，只留满耐久的在你身上，你看怎么安排更顺手？";
        String mixed = longReport + "🪶".repeat(128) + " Now the last words must be audible.";
        var parts = SpeechTextSanitizer.segments(SpeechTextSanitizer.sanitize(mixed), 48);
        assertTrue(parts.size() > 3);
        assertEquals(mixed, String.join("", parts));
        assertTrue(parts.getFirst().endsWith("。"));
        for (String part : parts) {
            assertTrue(part.codePointCount(0, part.length()) <= 48);
            assertFalse(Character.isLowSurrogate(part.charAt(0)));
        }
    }

    @Test
    void saturatedQueuePreservesFinalAudioBeforeEnd() throws Exception {
        var frames = new java.util.concurrent.ArrayBlockingQueue<short[]>(1);
        var cancelled = new AtomicBoolean();
        frames.add(new short[] {42});
        Thread producer = Thread.ofPlatform().start(() ->
            VoiceBridgeService.offerFrame(frames, new short[0], cancelled));
        try {
            assertEquals(42, VoiceBridgeService.awaitFrame(frames, cancelled, 500)[0]);
            assertEquals(0, VoiceBridgeService.awaitFrame(frames, cancelled, 500).length);
            cancelled.set(true);
            assertEquals(null, VoiceBridgeService.awaitFrame(frames, cancelled, 25000));
        } finally {
            cancelled.set(true);
            producer.join(1000);
        }
    }

    @Test
    void resamplerUpsamples24kTo48kLinearlyAcrossOddByteChunks() {
        // 4 samples @ 24 kHz: [0, 1000, 2000, 0] -> expected 8 samples @ 48 kHz: [0, 500, 1000, 1500, 2000, 1000, 0, 0]
        short[] input = new short[] {0, 1000, 2000, 0};
        byte[] leBytes = toLeBytes(input);

        Pcm24kTo48kResampler resampler = new Pcm24kTo48kResampler(0);
        List<short[]> frames = new ArrayList<>();
        // Deliberately split on an odd byte boundary (3 bytes + 5 bytes).
        resampler.feed24kPcmLe(leBytes, 0, 3, frames::add);
        resampler.feed24kPcmLe(leBytes, 3, 5, frames::add);
        resampler.finish(frames::add);

        assertFalse(resampler.wasWavHeaderStripped());
        assertEquals(8L, resampler.getOutputSampleCount());
        assertEquals(1, frames.size());
        assertEquals(Pcm24kTo48kResampler.SVC_FRAME_SAMPLES, frames.get(0).length);

        short[] out = frames.get(0);
        short[] expected = new short[] {0, 500, 1000, 1500, 2000, 1000, 0, 0};
        for (int i = 0; i < expected.length; i++) {
            assertEquals(expected[i], out[i], "Sample mismatch at index " + i);
        }
        assertEquals(0, out[expected.length]);

        short[] scaled = Pcm24kTo48kResampler.scaleGain(new short[] {1000, -1000, Short.MAX_VALUE}, 0.80f);
        assertEquals(800, scaled[0]);
        assertEquals(-800, scaled[1]);
        assertTrue(scaled[2] < Short.MAX_VALUE);
    }

    @Test
    void resamplerStripsWavHeaderAcrossArbitrarySplitsAndExtraSubchunks() {
        // Reproduce DashScope streaming RIFF header (with 0x7FFF max-scale bytes) plus an extra LIST metadata subchunk.
        ByteArrayOutputStream wav = new ByteArrayOutputStream();
        wav.writeBytes(new byte[] {'R', 'I', 'F', 'F', (byte) 0xBF, (byte) 0xFF, (byte) 0xFF, 0x7F});
        wav.writeBytes(new byte[] {'W', 'A', 'V', 'E'});
        // fmt  subchunk (16 bytes)
        wav.writeBytes(new byte[] {'f', 'm', 't', ' ', 16, 0, 0, 0});
        wav.writeBytes(new byte[] {1, 0, 1, 0, (byte) 0xC0, 0x5D, 0, 0, (byte) 0x80, (byte) 0xBB, 0, 0, 2, 0, 16, 0});
        // Odd-sized JUNK metadata subchunk (3 bytes + 1 byte RIFF word-alignment pad)
        wav.writeBytes(new byte[] {'J', 'U', 'N', 'K', 3, 0, 0, 0, 0x7F, 0x7F, 0x7F, 0});
        // data subchunk header with DashScope streaming sentinel size 0x7FFFFF9B
        wav.writeBytes(new byte[] {'d', 'a', 't', 'a', (byte) 0x9B, (byte) 0xFF, (byte) 0xFF, 0x7F});

        short[] pcm24k = new short[] {-2, -3, -3, -2, 100, 200, 300, 400};
        wav.writeBytes(toLeBytes(pcm24k));
        byte[] all = wav.toByteArray();

        // Disable fade to assert exact PCM values after stripping the WAV header across awkward split boundaries.
        Pcm24kTo48kResampler resampler = new Pcm24kTo48kResampler(0);
        List<short[]> frames = new ArrayList<>();
        int[] splits = new int[] {2, 11, 19, 17, all.length};
        int pos = 0;
        for (int len : splits) {
            if (pos >= all.length) {
                break;
            }
            int take = Math.min(len, all.length - pos);
            resampler.feed24kPcmLe(all, pos, take, frames::add);
            pos += take;
        }
        resampler.finish(frames::add);

        assertTrue(resampler.wasWavHeaderStripped());
        assertEquals(pcm24k.length * 2L, resampler.getOutputSampleCount());
        assertEquals(1, frames.size());

        short[] out = frames.get(0);
        int peak = 0;
        for (int i = 0; i < pcm24k.length * 2; i++) {
            peak = Math.max(peak, Math.abs(out[i]));
        }
        assertTrue(peak <= 400, "WAV header spike leaked into PCM output, peak=" + peak);
        assertEquals(-2, out[0]);
        assertEquals(400, out[pcm24k.length * 2 - 1]);
    }

    @Test
    void resamplerAppliesRaisedCosineFadeInAndFadeOutWithoutClicks() {
        // Feed 1500 samples @ 24 kHz (= 3000 samples @ 48 kHz = 62.5 ms) of constant +10000 amplitude
        // to simulate worst-case non-zero start and abrupt high-speed tail truncation.
        short[] dc = new short[1500];
        java.util.Arrays.fill(dc, (short) 10_000);

        Pcm24kTo48kResampler resampler = new Pcm24kTo48kResampler();
        List<short[]> frames = new ArrayList<>();
        resampler.feed24kPcmLe(toLeBytes(dc), frames::add);
        resampler.finish(frames::add);

        assertEquals(3000L, resampler.getOutputSampleCount());
        assertEquals(4, frames.size()); // 3000 samples -> 3 full frames + 120 trailing samples

        short[] flat = new short[3000];
        for (int i = 0; i < 3000; i++) {
            flat[i] = frames.get(i / 960)[i % 960];
        }

        // Head fade-in: starts strictly at 0, rises monotonically to full amplitude by sample 720.
        assertEquals(0, flat[0]);
        assertTrue(flat[360] > 4800 && flat[360] < 5200, "Midpoint fade-in expected ~5000, got " + flat[360]);
        assertEquals(10_000, flat[720]);
        assertEquals(10_000, flat[1500]);

        // Tail fade-out: stays full amplitude before 3000 - 720 = 2280, then decays smoothly to exact 0.
        assertEquals(10_000, flat[2279]);
        assertTrue(flat[2640] > 4800 && flat[2640] < 5200, "Midpoint fade-out expected ~5000, got " + flat[2640]);
        assertTrue(flat[2950] > 50 && flat[2950] < 200, "Near-end sample (~1ms left) expected ~119, got " + flat[2950]);
        assertTrue(flat[2998] >= 0 && flat[2998] < 20, "Penultimate sample should approach 0, got " + flat[2998]);
        assertEquals(0, flat[2999]);
        // Zero-padded tail after sample 3000 remains silent.
        assertEquals(0, frames.get(3)[120]);
    }

    @Test
    void voiceCatalogResolvesMaiaAndChineseAliasAndDefaultEmilyConfig() {
        assertEquals("Maia", VoiceCatalog.resolveVoiceId("Maia").orElseThrow());
        assertEquals("Maia", VoiceCatalog.resolveVoiceId("maia").orElseThrow());
        assertEquals("Maia", VoiceCatalog.resolveVoiceId("四月").orElseThrow());
        assertEquals("Cherry", VoiceCatalog.resolveVoiceId("芊悦").orElseThrow());
        assertEquals("custom_emily_v2", VoiceCatalog.resolveVoiceId("custom_emily_v2").orElseThrow());
        assertTrue(VoiceCatalog.resolveVoiceId("bad voice!").isEmpty());
        assertEquals("Maia（四月）", VoiceCatalog.describe("Maia"));

        VoiceConfig.SpeakerSpec emily = VoiceConfig.defaultSpeakersMap().get("emily");
        assertTrue(emily.enabled());
        assertEquals("Maia", emily.voice());
        assertEquals(1.15, emily.speechRate(), 0.0001);
    }

    @Test
    void speechRateParsingClampingAndFormattingRespectDashScopeBounds() {
        assertEquals(1.15, VoiceConfig.parseSpeechRate("1.15").orElseThrow(), 0.0001);
        assertEquals(1.2, VoiceConfig.parseSpeechRate("1.2x").orElseThrow(), 0.0001);
        assertEquals(0.5, VoiceConfig.parseSpeechRate("0.5").orElseThrow(), 0.0001);
        assertEquals(2.0, VoiceConfig.parseSpeechRate("2.0").orElseThrow(), 0.0001);
        assertTrue(VoiceConfig.parseSpeechRate("0.49").isEmpty());
        assertTrue(VoiceConfig.parseSpeechRate("2.01").isEmpty());
        assertTrue(VoiceConfig.parseSpeechRate("fast").isEmpty());

        assertEquals(0.5, VoiceConfig.clampSpeechRate(0.1), 0.0001);
        assertEquals(2.0, VoiceConfig.clampSpeechRate(9.9), 0.0001);
        assertEquals(1.0, VoiceConfig.clampSpeechRate(Double.NaN), 0.0001);
        assertEquals("1.0", VoiceConfig.formatSpeechRate(1.0));
        assertEquals("1.15", VoiceConfig.formatSpeechRate(1.1500001));
        assertEquals("1.2", VoiceConfig.formatSpeechRate(1.20));

        String defaultJson = DashScopeTtsClient.buildRequestJson("qwen3-tts-flash", "你好", "Maia", "Auto", 1.0);
        assertFalse(defaultJson.contains("speech_rate"), "Default 1.0 should omit redundant parameters: " + defaultJson);

        String fastJson = DashScopeTtsClient.buildRequestJson("qwen3-tts-flash", "你好", "Maia", "Auto", 1.15);
        assertTrue(fastJson.contains("\"parameters\":{\"speech_rate\":1.15}"), "Expected speech_rate in: " + fastJson);
    }

    @Test
    void spatialAttenuationAutoMatchesRadioGainWithZeroBoundaryCliff() {
        // Default: 48m handoff + 0.72 radio_gain -> exact 75.0m OpenAL attenuation distance.
        float defaultAtten = VoiceConfig.resolveEntityAttenuationDistance(
            VoiceConfig.DEFAULT_ENTITY_DISTANCE,
            true,
            VoiceConfig.DEFAULT_RADIO_GAIN,
            0.0
        );
        assertEquals(75.0f, defaultAtten, 0.01f);

        // Full volume across 0..37.5m (AL_REFERENCE_DISTANCE = D / 2), smooth fade to exact 0.72 at 48m.
        assertEquals(1.0, VoiceConfig.computeOpenAlLinearGain(0.0, defaultAtten), 0.0001);
        assertEquals(1.0, VoiceConfig.computeOpenAlLinearGain(37.5, defaultAtten), 0.0001);
        double gainAtBoundary = VoiceConfig.computeOpenAlLinearGain(48.0, defaultAtten);
        assertEquals(VoiceConfig.DEFAULT_RADIO_GAIN, gainAtBoundary, 0.001);
        // Continues decaying smoothly past 48m for mid-sentence walkers instead of hard-cutting to silence.
        assertTrue(VoiceConfig.computeOpenAlLinearGain(55.0, defaultAtten) > 0.50);
        assertEquals(0.0, VoiceConfig.computeOpenAlLinearGain(75.0, defaultAtten), 0.0001);

        // Custom radio_gain (e.g., 0.80) also auto-matches with 0.00 dB seam (D = 80.0m).
        float atten80 = VoiceConfig.resolveEntityAttenuationDistance(48.0f, true, 0.80f, 0.0);
        assertEquals(80.0f, atten80, 0.01f);
        assertEquals(0.80, VoiceConfig.computeOpenAlLinearGain(48.0, atten80), 0.001);

        // When 2D radio fallback is disabled, 3D voice fades naturally to 0% right at entityDistance.
        assertEquals(48.0f, VoiceConfig.resolveEntityAttenuationDistance(48.0f, false, 0.72f, 0.0), 0.01f);

        // Explicit positive override is respected and clamped to [entityDistance, 256.0].
        assertEquals(90.0f, VoiceConfig.resolveEntityAttenuationDistance(48.0f, true, 0.72f, 90.0), 0.01f);
        assertEquals(48.0f, VoiceConfig.resolveEntityAttenuationDistance(48.0f, true, 0.72f, 20.0), 0.01f);
        assertEquals(256.0f, VoiceConfig.resolveEntityAttenuationDistance(48.0f, true, 0.72f, 500.0), 0.01f);
    }

    @Test
    void dashScopeClientStreamsSsePcmChunksAndRedactsSecretsOnErrors() throws Exception {
        byte[] chunk1 = new byte[] {1, 0, 2, 0, 3, 0, 4, 0};
        byte[] chunk2 = new byte[] {5, 0, 6, 0};
        String b64_1 = Base64.getEncoder().encodeToString(chunk1);
        String b64_2 = Base64.getEncoder().encodeToString(chunk2);
        String fakeSecret = "sk-test-super-secret-999999999";

        AtomicReference<String> seenAuth = new AtomicReference<>();
        AtomicReference<String> seenSse = new AtomicReference<>();
        AtomicReference<String> seenBody = new AtomicReference<>();

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/ok", ex -> {
            seenAuth.set(ex.getRequestHeaders().getFirst("Authorization"));
            seenSse.set(ex.getRequestHeaders().getFirst("X-DashScope-SSE"));
            seenBody.set(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            String sse = ""
                + "id:1\n"
                + "event:result\n"
                + "data:{\"output\":{\"audio\":{\"data\":\"" + b64_1 + "\",\"id\":\"a1\"},\"finish_reason\":\"null\"}}\n\n"
                + "id:2\n"
                + "event:result\n"
                + "data:{\"output\":{\"audio\":{\"data\":\"" + b64_2 + "\",\"id\":\"a1\"},\"finish_reason\":\"stop\"}}\n\n";
            byte[] payload = sse.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "text/event-stream;charset=UTF-8");
            ex.sendResponseHeaders(200, payload.length);
            try (OutputStream os = ex.getResponseBody()) {
                os.write(payload);
            }
        });
        server.createContext("/err", ex -> {
            byte[] payload = ("{\"code\":\"InvalidApiKey\",\"message\":\"Bad key " + fakeSecret + "\"}")
                .getBytes(StandardCharsets.UTF_8);
            ex.sendResponseHeaders(401, payload.length);
            try (OutputStream os = ex.getResponseBody()) {
                os.write(payload);
            }
        });
        server.start();
        try {
            String base = "http://127.0.0.1:" + server.getAddress().getPort();
            DashScopeTtsClient client = new DashScopeTtsClient(2_000, 5_000);
            List<byte[]> received = new ArrayList<>();
            DashScopeTtsClient.SynthesisStats stats = client.streamPcm24k(
                base + "/ok",
                fakeSecret,
                "qwen3-tts-flash",
                "Maia",
                "Auto",
                1.15,
                "你好四月",
                new AtomicBoolean(false),
                received::add
            );

            assertEquals("Bearer " + fakeSecret, seenAuth.get());
            assertEquals("enable", seenSse.get());
            assertTrue(seenBody.get().contains("\"voice\":\"Maia\""));
            assertTrue(seenBody.get().contains("\"model\":\"qwen3-tts-flash\""));
            assertTrue(seenBody.get().contains("\"speech_rate\":1.15"));
            assertEquals(2, stats.chunks());
            assertEquals(chunk1.length + chunk2.length, stats.pcmBytes());
            assertEquals(2, received.size());

            DashScopeTtsClient.TtsException ex = assertThrows(
                DashScopeTtsClient.TtsException.class,
                () -> client.streamPcm24k(
                    base + "/err",
                    fakeSecret,
                    "qwen3-tts-flash",
                    "Maia",
                    "Auto",
                    1.0,
                    "test",
                    new AtomicBoolean(false),
                    c -> {}
                )
            );
            assertEquals(401, ex.statusCode());
            assertFalse(ex.getMessage().contains(fakeSecret), "Secret leaked in exception: " + ex.getMessage());
            assertTrue(ex.getMessage().contains("[REDACTED]"));
        } finally {
            server.stop(0);
        }
    }

    private static byte[] toLeBytes(short[] samples) {
        byte[] out = new byte[samples.length * 2];
        for (int i = 0; i < samples.length; i++) {
            out[i * 2] = (byte) (samples[i] & 0xFF);
            out[i * 2 + 1] = (byte) ((samples[i] >> 8) & 0xFF);
        }
        return out;
    }
}
