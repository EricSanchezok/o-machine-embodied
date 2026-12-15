package dev.omachine.voice;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Base64;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;

/**
 * Zero-dependency streaming client for Alibaba Cloud DashScope {@code qwen3-tts-flash} using
 * {@code X-DashScope-SSE: enable}. Streams Base64-encoded 24 kHz 16-bit mono PCM chunks directly
 * to the caller as soon as each SSE event arrives (~250-400 ms TTFB).
 */
public final class DashScopeTtsClient {
    public record SynthesisStats(int chunks, long pcmBytes, long ttfbMs, long totalMs) {
        public double durationSeconds() {
            return pcmBytes / (double) (Pcm24kTo48kResampler.INPUT_SAMPLE_RATE * 2);
        }
    }

    public static final class TtsException extends Exception {
        private final int statusCode;

        public TtsException(String message, int statusCode) {
            super(message);
            this.statusCode = statusCode;
        }

        public TtsException(String message, Throwable cause) {
            super(message, cause);
            this.statusCode = 0;
        }

        public int statusCode() {
            return statusCode;
        }
    }

    private final HttpClient httpClient;
    private final Duration requestTimeout;

    public DashScopeTtsClient(int connectTimeoutMs, int requestTimeoutMs) {
        this.httpClient = HttpClient.newBuilder()
            .connectTimeout(Duration.ofMillis(Math.max(1_000, connectTimeoutMs)))
            .version(HttpClient.Version.HTTP_1_1)
            .build();
        this.requestTimeout = Duration.ofMillis(Math.max(3_000, requestTimeoutMs));
    }

    /**
     * Streams synthesized 24 kHz 16-bit LE mono PCM chunks for {@code text} into {@code pcmChunkSink}.
     * Never exposes {@code apiKey} in logs or thrown exception messages.
     */
    public SynthesisStats streamPcm24k(
        String endpoint,
        String apiKey,
        String model,
        String voice,
        String languageType,
        double speechRate,
        String text,
        AtomicBoolean cancelled,
        Consumer<byte[]> pcmChunkSink
    ) throws TtsException {
        if (apiKey == null || apiKey.isBlank()) {
            throw new TtsException("TTS API key environment variable is empty.", 0);
        }
        long startedNs = System.nanoTime();
        String body = buildRequestJson(model, text, voice, languageType, speechRate);
        HttpRequest request = HttpRequest.newBuilder()
            .uri(URI.create(endpoint))
            .timeout(requestTimeout)
            .header("Authorization", "Bearer " + apiKey.trim())
            .header("Content-Type", "application/json")
            .header("X-DashScope-SSE", "enable")
            .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8))
            .build();

        HttpResponse<InputStream> response;
        try {
            response = httpClient.send(request, HttpResponse.BodyHandlers.ofInputStream());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new TtsException("TTS request interrupted.", e);
        } catch (IOException e) {
            throw new TtsException("TTS network error: " + redactSecret(e.getMessage(), apiKey), e);
        }

        int status = response.statusCode();
        try (InputStream stream = response.body()) {
            if (status != 200) {
                String snippet = readErrorSnippet(stream, apiKey);
                throw new TtsException("DashScope HTTP " + status + (snippet.isEmpty() ? "" : ": " + snippet), status);
            }
            int chunks = 0;
            long pcmBytes = 0;
            long ttfbMs = -1;
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    if (cancelled != null && cancelled.get()) {
                        break;
                    }
                    String trimmed = line.trim();
                    if (!trimmed.startsWith("data:")) {
                        continue;
                    }
                    String payload = trimmed.substring(5).trim();
                    if (payload.isEmpty() || "[DONE]".equals(payload)) {
                        continue;
                    }
                    String audioDataB64 = extractAudioDataBase64(payload);
                    if (audioDataB64 == null || audioDataB64.isEmpty()) {
                        String errCode = extractTopLevelString(payload, "code");
                        if (errCode != null && !errCode.isEmpty()) {
                            String errMsg = extractTopLevelString(payload, "message");
                            throw new TtsException(
                                "DashScope stream error (" + errCode + ")"
                                    + (errMsg != null ? ": " + redactSecret(errMsg, apiKey) : ""),
                                500
                            );
                        }
                        continue;
                    }
                    byte[] pcm;
                    try {
                        pcm = Base64.getDecoder().decode(audioDataB64);
                    } catch (IllegalArgumentException badBase64) {
                        continue;
                    }
                    if (pcm.length == 0) {
                        continue;
                    }
                    if (ttfbMs < 0) {
                        ttfbMs = (System.nanoTime() - startedNs) / 1_000_000L;
                    }
                    chunks++;
                    pcmBytes += pcm.length;
                    pcmChunkSink.accept(pcm);
                }
            }
            long totalMs = (System.nanoTime() - startedNs) / 1_000_000L;
            return new SynthesisStats(chunks, pcmBytes, Math.max(0, ttfbMs), Math.max(0, totalMs));
        } catch (IOException e) {
            if (cancelled != null && cancelled.get()) {
                long totalMs = (System.nanoTime() - startedNs) / 1_000_000L;
                return new SynthesisStats(0, 0, 0, totalMs);
            }
            throw new TtsException("TTS stream read error: " + redactSecret(e.getMessage(), apiKey), e);
        }
    }

    static String buildRequestJson(
        String model,
        String text,
        String voice,
        String languageType,
        double speechRate
    ) {
        String resolvedLang = (languageType == null || languageType.isBlank()) ? "Auto" : languageType;
        double clampedRate = VoiceConfig.clampSpeechRate(speechRate);
        StringBuilder sb = new StringBuilder(160);
        sb.append("{\"model\":\"").append(escapeJson(model))
            .append("\",\"input\":{\"text\":\"").append(escapeJson(text))
            .append("\",\"voice\":\"").append(escapeJson(voice))
            .append("\",\"language_type\":\"").append(escapeJson(resolvedLang))
            .append("\"}");
        if (Math.abs(clampedRate - VoiceConfig.DEFAULT_SPEECH_RATE) >= 0.005) {
            sb.append(",\"parameters\":{\"speech_rate\":")
                .append(VoiceConfig.formatSpeechRate(clampedRate))
                .append('}');
        }
        sb.append('}');
        return sb.toString();
    }

    /** Extracts {@code output.audio.data} string from a DashScope SSE JSON frame without external libs. */
    static String extractAudioDataBase64(String json) {
        int audioIdx = json.indexOf("\"audio\"");
        if (audioIdx < 0) {
            return null;
        }
        int braceStart = json.indexOf('{', audioIdx + 7);
        if (braceStart < 0) {
            return null;
        }
        int dataKeyIdx = json.indexOf("\"data\"", braceStart);
        if (dataKeyIdx < 0) {
            return null;
        }
        return readJsonStringAfterKey(json, dataKeyIdx + 6);
    }

    private static String extractTopLevelString(String json, String key) {
        String token = "\"" + key + "\"";
        int idx = json.indexOf(token);
        if (idx < 0) {
            return null;
        }
        return readJsonStringAfterKey(json, idx + token.length());
    }

    private static String readJsonStringAfterKey(String json, int pos) {
        int len = json.length();
        int i = pos;
        while (i < len && Character.isWhitespace(json.charAt(i))) {
            i++;
        }
        if (i >= len || json.charAt(i) != ':') {
            return null;
        }
        i++;
        while (i < len && Character.isWhitespace(json.charAt(i))) {
            i++;
        }
        if (i >= len || json.charAt(i) != '"') {
            return null;
        }
        i++;
        StringBuilder out = new StringBuilder();
        while (i < len) {
            char c = json.charAt(i++);
            if (c == '"') {
                return out.toString();
            }
            if (c == '\\' && i < len) {
                char esc = json.charAt(i++);
                switch (esc) {
                    case '"', '\\', '/' -> out.append(esc);
                    case 'b' -> out.append('\b');
                    case 'f' -> out.append('\f');
                    case 'n' -> out.append('\n');
                    case 'r' -> out.append('\r');
                    case 't' -> out.append('\t');
                    case 'u' -> {
                        if (i + 4 <= len) {
                            try {
                                out.append((char) Integer.parseInt(json.substring(i, i + 4), 16));
                                i += 4;
                            } catch (NumberFormatException ignored) {
                                // ignore malformed escape
                            }
                        }
                    }
                    default -> out.append(esc);
                }
            } else {
                out.append(c);
            }
        }
        return null;
    }

    private static String escapeJson(String s) {
        if (s == null) {
            return "";
        }
        StringBuilder sb = new StringBuilder(s.length() + 16);
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\b' -> sb.append("\\b");
                case '\f' -> sb.append("\\f");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
                }
            }
        }
        return sb.toString();
    }

    private static String readErrorSnippet(InputStream stream, String secret) {
        if (stream == null) {
            return "";
        }
        try {
            byte[] buf = stream.readNBytes(512);
            String raw = new String(buf, StandardCharsets.UTF_8).replaceAll("\\s+", " ").trim();
            return redactSecret(raw, secret);
        } catch (IOException ignored) {
            return "";
        }
    }

    private static String redactSecret(String text, String secret) {
        if (text == null) {
            return "";
        }
        String cleaned = text;
        if (secret != null && secret.length() >= 6) {
            cleaned = cleaned.replace(secret.trim(), "[REDACTED]");
        }
        return cleaned.replaceAll("sk-[A-Za-z0-9_-]{8,}", "[REDACTED]");
    }
}
