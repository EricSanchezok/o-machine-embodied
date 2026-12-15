package dev.omachine.voice;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.sun.net.httpserver.HttpServer;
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
    void speechTextSanitizerStripsUrlsColorsCoordinatesAndTruncatesNaturally() {
        assertEquals("", SpeechTextSanitizer.sanitize("   §a§§  ...  !!! ", 110));
        assertEquals(
            "都交给你啦～我把装备放箱子里了。",
            SpeechTextSanitizer.sanitize(
                "§d都交给你啦~~~ (-2446, 77, -1936) 我把装备放箱子里了。https://example.com/map",
                110
            )
        );
        assertEquals(
            "你在哪？我马上过去找你。",
            SpeechTextSanitizer.sanitize("你在哪？？？（x=120, y=64, z=-88）我马上过去找你。", 110)
        );

        String longReport = "都交给你啦！四件铁甲全修满耐久了，铁剑四把也都在你背包里。要是觉得乱的话，我可以把两把旧剑和旧盾牌收回仓库工具格，只留满耐久的在你身上，你看怎么安排更顺手？";
        String spoken = SpeechTextSanitizer.sanitize(longReport, 48);
        assertTrue(spoken.length() <= 48, "Expected <= 48 chars, got: " + spoken);
        assertTrue(spoken.endsWith("。") || spoken.endsWith("！"), "Expected natural sentence cut, got: " + spoken);
    }

    @Test
    void resamplerUpsamples24kTo48kLinearlyAcrossOddByteChunks() {
        // 4 samples @ 24 kHz: [0, 1000, 2000, 0] -> expected 8 samples @ 48 kHz: [0, 500, 1000, 1500, 2000, 1000, 0, 0]
        short[] input = new short[] {0, 1000, 2000, 0};
        byte[] leBytes = new byte[input.length * 2];
        for (int i = 0; i < input.length; i++) {
            leBytes[i * 2] = (byte) (input[i] & 0xFF);
            leBytes[i * 2 + 1] = (byte) ((input[i] >> 8) & 0xFF);
        }

        Pcm24kTo48kResampler resampler = new Pcm24kTo48kResampler();
        List<short[]> frames = new ArrayList<>();
        // Deliberately split on an odd byte boundary (3 bytes + 5 bytes).
        resampler.feed24kPcmLe(leBytes, 0, 3, frames::add);
        resampler.feed24kPcmLe(leBytes, 3, 5, frames::add);
        resampler.finish(frames::add);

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
                "你好四月",
                new AtomicBoolean(false),
                received::add
            );

            assertEquals("Bearer " + fakeSecret, seenAuth.get());
            assertEquals("enable", seenSse.get());
            assertTrue(seenBody.get().contains("\"voice\":\"Maia\""));
            assertTrue(seenBody.get().contains("\"model\":\"qwen3-tts-flash\""));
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
}
