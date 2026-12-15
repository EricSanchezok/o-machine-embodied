package dev.omachine.voice;

import java.util.Arrays;
import java.util.function.Consumer;

/**
 * Stateful streaming 24 kHz -> 48 kHz 16-bit signed little-endian mono PCM upsampler and 20 ms
 * Simple Voice Chat frame packer ({@code short[960]}).
 *
 * <p>Preserves 1-byte carry-over across arbitrary HTTP SSE chunk splits and linearly interpolates
 * seamlessly across chunk boundaries so streamed TTS has zero clicks or glitches.
 */
public final class Pcm24kTo48kResampler {
    public static final int INPUT_SAMPLE_RATE = 24_000;
    public static final int OUTPUT_SAMPLE_RATE = 48_000;
    public static final int SVC_FRAME_SAMPLES = 960; // 20 ms @ 48 kHz mono

    private final short[] frameBuffer = new short[SVC_FRAME_SAMPLES];
    private int framePos = 0;
    private boolean hasPendingByte = false;
    private byte pendingByte = 0;
    private boolean hasPrevSample = false;
    private short prevSample = 0;
    private long outputSampleCount = 0;

    /** Feeds an incoming chunk of raw 24 kHz 16-bit signed LE mono PCM bytes. */
    public void feed24kPcmLe(byte[] chunk, int offset, int length, Consumer<short[]> frameSink) {
        if (chunk == null || length <= 0) {
            return;
        }
        int end = Math.min(chunk.length, offset + length);
        int i = Math.max(0, offset);

        if (hasPendingByte && i < end) {
            int lo = pendingByte & 0xFF;
            int hi = chunk[i++];
            hasPendingByte = false;
            push24kSample((short) ((hi << 8) | lo), frameSink);
        }

        while (i + 1 < end) {
            int lo = chunk[i++] & 0xFF;
            int hi = chunk[i++];
            push24kSample((short) ((hi << 8) | lo), frameSink);
        }

        if (i < end) {
            pendingByte = chunk[i];
            hasPendingByte = true;
        }
    }

    /** Convenience overload for feeding a full byte array. */
    public void feed24kPcmLe(byte[] chunk, Consumer<short[]> frameSink) {
        if (chunk != null && chunk.length > 0) {
            feed24kPcmLe(chunk, 0, chunk.length, frameSink);
        }
    }

    /** Flushes the final interpolated sample and emits any trailing partial frame zero-padded to 960 samples. */
    public void finish(Consumer<short[]> frameSink) {
        if (hasPrevSample) {
            emit48kSample(prevSample, frameSink);
            hasPrevSample = false;
        }
        if (framePos > 0) {
            Arrays.fill(frameBuffer, framePos, SVC_FRAME_SAMPLES, (short) 0);
            frameSink.accept(Arrays.copyOf(frameBuffer, SVC_FRAME_SAMPLES));
            framePos = 0;
        }
        hasPendingByte = false;
    }

    /** Returns the total number of 48 kHz samples emitted prior to final zero-padding. */
    public long getOutputSampleCount() {
        return outputSampleCount;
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
        frameBuffer[framePos++] = sample;
        outputSampleCount++;
        if (framePos == SVC_FRAME_SAMPLES) {
            frameSink.accept(Arrays.copyOf(frameBuffer, SVC_FRAME_SAMPLES));
            framePos = 0;
        }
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
