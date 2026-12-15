package dev.omachine.voice;

import java.util.Arrays;
import java.util.function.Consumer;

/**
 * Stateful streaming 24 kHz -> 48 kHz 16-bit signed little-endian mono PCM upsampler and 20 ms
 * Simple Voice Chat frame packer ({@code short[960]}).
 *
 * <p>Handles three real-world TTS streaming artifacts automatically:
 * <ul>
 *   <li>Strips any leading RIFF/WAVE header (e.g. DashScope {@code qwen3-tts-flash} chunk #1
 *       44-byte WAV header containing full-scale {@code +32767} impulses) safely across arbitrary
 *       chunk splits and optional metadata subchunks, while passing raw headerless PCM straight
 *       through.</li>
 *   <li>Preserves 1-byte carry-over and linear interpolation across arbitrary HTTP SSE chunk
 *       splits.</li>
 *   <li>Applies a click-free raised-cosine fade-in and a 1-frame (20 ms) lookahead raised-cosine
 *       fade-out on {@link #finish(Consumer)} so fast speech rates never clip or pop at sentence
 *       boundaries.</li>
 * </ul>
 */
public final class Pcm24kTo48kResampler {
    public static final int INPUT_SAMPLE_RATE = 24_000;
    public static final int OUTPUT_SAMPLE_RATE = 48_000;
    public static final int SVC_FRAME_SAMPLES = 960; // 20 ms @ 48 kHz mono
    public static final int DEFAULT_FADE_SAMPLES = 720; // 15 ms @ 48 kHz
    private static final int MAX_WAV_HEADER_BYTES = 4096;

    private enum HeaderState {
        SNIFF_RIFF,
        SCAN_SUBCHUNK_HEADER,
        SKIP_SUBCHUNK_BODY,
        PASSTHROUGH
    }

    private final int fadeSamples;
    private final short[] frameBuffer = new short[SVC_FRAME_SAMPLES];
    private short[] pendingFrame = null;
    private int framePos = 0;

    private final byte[] sniffBuf = new byte[12];
    private int sniffPos = 0;
    private final byte[] subchunkHeaderBuf = new byte[8];
    private int subchunkHeaderPos = 0;
    private long subchunkBytesToSkip = 0;
    private int headerBytesConsumed = 0;
    private HeaderState headerState = HeaderState.SNIFF_RIFF;
    private boolean wavHeaderStripped = false;

    private boolean hasPendingByte = false;
    private byte pendingByte = 0;
    private boolean hasPrevSample = false;
    private short prevSample = 0;
    private long outputSampleCount = 0;

    /** Creates a production resampler with WAV header stripping and 15 ms raised-cosine fade-in/out. */
    public Pcm24kTo48kResampler() {
        this(DEFAULT_FADE_SAMPLES);
    }

    /** Creates a resampler with a custom fade length in 48 kHz samples ({@code 0} disables fading). */
    public Pcm24kTo48kResampler(int fadeSamples) {
        this.fadeSamples = Math.max(0, fadeSamples);
    }

    /** Feeds an incoming chunk of 24 kHz 16-bit signed LE mono PCM (raw or WAV-wrapped). */
    public void feed24kPcmLe(byte[] chunk, int offset, int length, Consumer<short[]> frameSink) {
        if (chunk == null || length <= 0) {
            return;
        }
        int end = Math.min(chunk.length, offset + length);
        int i = Math.max(0, offset);
        if (i >= end) {
            return;
        }

        while (i < end && headerState != HeaderState.PASSTHROUGH) {
            switch (headerState) {
                case SNIFF_RIFF -> {
                    byte b = chunk[i++];
                    sniffBuf[sniffPos++] = b;
                    if (!matchesRiffWavePrefix(sniffBuf, sniffPos)) {
                        headerState = HeaderState.PASSTHROUGH;
                        int buffered = sniffPos;
                        sniffPos = 0;
                        feedRawPcmBytes(sniffBuf, 0, buffered, frameSink);
                    } else if (sniffPos == 12) {
                        headerBytesConsumed = 12;
                        sniffPos = 0;
                        subchunkHeaderPos = 0;
                        headerState = HeaderState.SCAN_SUBCHUNK_HEADER;
                    }
                }
                case SCAN_SUBCHUNK_HEADER -> {
                    subchunkHeaderBuf[subchunkHeaderPos++] = chunk[i++];
                    headerBytesConsumed++;
                    if (subchunkHeaderPos == 8) {
                        subchunkHeaderPos = 0;
                        if (isDataChunkId(subchunkHeaderBuf)) {
                            wavHeaderStripped = true;
                            headerState = HeaderState.PASSTHROUGH;
                        } else {
                            long chunkSize = readUint32Le(subchunkHeaderBuf, 4);
                            long skip = (chunkSize & 1L) == 1L ? chunkSize + 1L : chunkSize;
                            if (headerBytesConsumed + skip > MAX_WAV_HEADER_BYTES) {
                                // Guard against corrupt subchunk sizes stalling the stream indefinitely.
                                headerState = HeaderState.PASSTHROUGH;
                            } else if (skip > 0) {
                                subchunkBytesToSkip = skip;
                                headerState = HeaderState.SKIP_SUBCHUNK_BODY;
                            }
                        }
                    }
                }
                case SKIP_SUBCHUNK_BODY -> {
                    int step = (int) Math.min(subchunkBytesToSkip, end - i);
                    i += step;
                    subchunkBytesToSkip -= step;
                    headerBytesConsumed += step;
                    if (subchunkBytesToSkip == 0) {
                        headerState = HeaderState.SCAN_SUBCHUNK_HEADER;
                    }
                }
                case PASSTHROUGH -> {
                    // Handled below via fast bulk loop.
                }
            }
        }

        if (i < end) {
            feedRawPcmBytes(chunk, i, end, frameSink);
        }
    }

    /** Convenience overload for feeding a full byte array. */
    public void feed24kPcmLe(byte[] chunk, Consumer<short[]> frameSink) {
        if (chunk != null && chunk.length > 0) {
            feed24kPcmLe(chunk, 0, chunk.length, frameSink);
        }
    }

    /**
     * Flushes any buffered bytes and final interpolated sample, applies the trailing raised-cosine
     * fade-out across the tail lookahead window, and emits the remaining 960-sample frame(s).
     */
    public void finish(Consumer<short[]> frameSink) {
        if (headerState == HeaderState.SNIFF_RIFF && sniffPos > 0) {
            headerState = HeaderState.PASSTHROUGH;
            int buffered = sniffPos;
            sniffPos = 0;
            feedRawPcmBytes(sniffBuf, 0, buffered, frameSink);
        }

        if (hasPrevSample) {
            emit48kSample(prevSample, frameSink);
            hasPrevSample = false;
        }

        int pendingLen = pendingFrame != null ? SVC_FRAME_SAMPLES : 0;
        int tailLen = pendingLen + framePos;
        if (tailLen > 0) {
            int fadeLen = Math.min(fadeSamples, tailLen);
            if (fadeLen > 0) {
                int startIdx = tailLen - fadeLen;
                for (int k = 0; k < fadeLen; k++) {
                    int pos = startIdx + k;
                    double gain = 0.5 * (1.0 + Math.cos(Math.PI * (k + 1) / fadeLen));
                    if (pos < pendingLen) {
                        pendingFrame[pos] = (short) Math.round(pendingFrame[pos] * gain);
                    } else {
                        int bIdx = pos - pendingLen;
                        frameBuffer[bIdx] = (short) Math.round(frameBuffer[bIdx] * gain);
                    }
                }
            }
            if (pendingFrame != null) {
                frameSink.accept(pendingFrame);
                pendingFrame = null;
            }
            if (framePos > 0) {
                Arrays.fill(frameBuffer, framePos, SVC_FRAME_SAMPLES, (short) 0);
                frameSink.accept(Arrays.copyOf(frameBuffer, SVC_FRAME_SAMPLES));
                framePos = 0;
            }
        }
        hasPendingByte = false;
    }

    /** Returns the total number of 48 kHz audio samples emitted prior to final zero-padding. */
    public long getOutputSampleCount() {
        return outputSampleCount;
    }

    /** Returns true if a leading RIFF/WAVE header was detected and stripped from this stream. */
    public boolean wasWavHeaderStripped() {
        return wavHeaderStripped;
    }

    private void feedRawPcmBytes(byte[] data, int start, int end, Consumer<short[]> frameSink) {
        int i = start;
        if (hasPendingByte && i < end) {
            int lo = pendingByte & 0xFF;
            int hi = data[i++];
            hasPendingByte = false;
            push24kSample((short) ((hi << 8) | lo), frameSink);
        }

        while (i + 1 < end) {
            int lo = data[i++] & 0xFF;
            int hi = data[i++];
            push24kSample((short) ((hi << 8) | lo), frameSink);
        }

        if (i < end) {
            pendingByte = data[i];
            hasPendingByte = true;
        }
    }

    private void push24kSample(short current, Consumer<short[]> frameSink) {
        if (!hasPrevSample) {
            emit48kSample(current, frameSink);
            prevSample = current;
            hasPrevSample = true;
            return;
        }
        short midpoint = (short) (((int) prevSample + (int) current) / 2);
        emit48kSample(midpoint, frameSink);
        emit48kSample(current, frameSink);
        prevSample = current;
    }

    private void emit48kSample(short sample, Consumer<short[]> frameSink) {
        long sampleIndex = outputSampleCount++;
        short shaped = sample;
        if (fadeSamples > 0 && sampleIndex < fadeSamples) {
            double gain = 0.5 * (1.0 - Math.cos(Math.PI * sampleIndex / fadeSamples));
            shaped = (short) Math.round(sample * gain);
        }
        frameBuffer[framePos++] = shaped;
        if (framePos == SVC_FRAME_SAMPLES) {
            if (pendingFrame != null) {
                frameSink.accept(pendingFrame);
            }
            pendingFrame = Arrays.copyOf(frameBuffer, SVC_FRAME_SAMPLES);
            framePos = 0;
        }
    }

    private static boolean matchesRiffWavePrefix(byte[] buf, int len) {
        return switch (len) {
            case 1 -> buf[0] == 'R';
            case 2 -> buf[1] == 'I';
            case 3 -> buf[2] == 'F';
            case 4 -> buf[3] == 'F';
            case 5, 6, 7, 8 -> true;
            case 9 -> buf[8] == 'W';
            case 10 -> buf[9] == 'A';
            case 11 -> buf[10] == 'V';
            case 12 -> buf[11] == 'E';
            default -> false;
        };
    }

    private static boolean isDataChunkId(byte[] hdr) {
        return hdr[0] == 'd' && hdr[1] == 'a' && hdr[2] == 't' && hdr[3] == 'a';
    }

    private static long readUint32Le(byte[] buf, int offset) {
        return (buf[offset] & 0xFFL)
            | ((buf[offset + 1] & 0xFFL) << 8)
            | ((buf[offset + 2] & 0xFFL) << 16)
            | ((buf[offset + 3] & 0xFFL) << 24);
    }

    /** Returns a gain-scaled copy of a PCM frame clamped safely to 16-bit signed limits. */
    public static short[] scaleGain(short[] frame, float gain) {
        if (Math.abs(gain - 1.0f) < 0.001f) {
            return frame;
        }
        short[] out = new short[frame.length];
        for (int i = 0; i < frame.length; i++) {
            int scaled = Math.round(frame[i] * gain);
            if (scaled > Short.MAX_VALUE) {
                scaled = Short.MAX_VALUE;
            } else if (scaled < Short.MIN_VALUE) {
                scaled = Short.MIN_VALUE;
            }
            out[i] = (short) scaled;
        }
        return out;
    }
}
