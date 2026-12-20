import type { BodyEvent, Utterance } from "@omachine/body-sdk";
import { describe, expect, it, vi } from "vitest";
import { BodyReporter } from "../src/interface/reporting.js";

function line(sequence: number, peer?: string): Utterance {
  return {
    sequence,
    received_at_ms: 0,
    speaker: peer ?? "companion",
    text: "repeat",
    relevant: true,
    scene: {},
    ...(peer ? { peer, channel: "whisper" } : { channel: "public" }),
  };
}

function reporter(emitEvent: (event: BodyEvent) => Promise<void>) {
  return new BodyReporter({
    getBot: () => null,
    getActiveOptionId: () => null,
    getActiveSession: () => ({ emitEvent }),
    log: vi.fn(),
  });
}

describe("Dialogue delivery order", () => {
  it("keeps one immutable retry, ignores repeats and separates private peers", async () => {
    const emit = vi.fn(async (_event: BodyEvent) => {}).mockRejectedValueOnce(new Error("offline"));
    const wire = reporter(emit);
    wire.queuePlayerChat(line(1, "one"));
    wire.queuePlayerChat(line(1, "one"));
    await wire.flushPlayerChatNow();
    wire.queuePlayerChat(line(2, "one"));
    wire.queuePlayerChat(line(3, "two"));
    wire.queuePlayerChat(line(4));
    await Promise.all([wire.flushPlayerChatNow(), wire.flushPlayerChatNow()]);
    const batches = emit.mock.calls.map(([event]) => event);
    expect(batches[0]).toEqual(batches[1]);
    expect(batches.slice(1)).toMatchObject([
      { lines: [line(1, "one")], pending: false },
      { lines: [line(2, "one")], pending: true },
      { lines: [line(3, "two")], pending: true },
      { lines: [line(4)], pending: false },
    ]);
    wire.clearPendingTimers();
  });

  it("prioritizes relevant dialogue and drains the tail in order without a debounce delay", async () => {
    vi.useFakeTimers();
    try {
      const emit = vi.fn(async (_event: BodyEvent) => {});
      const wire = reporter(emit);
      wire.queuePlayerChat({ ...line(1), relevant: false });
      for (let i = 2; i <= 14; ++i) wire.queuePlayerChat(line(i));
      await vi.advanceTimersByTimeAsync(0);
      expect(emit).toHaveBeenCalledTimes(2);
      expect(emit.mock.calls[0]![0]).toMatchObject({ pending: true, lines: expect.any(Array) });
      expect(emit.mock.calls[1]![0]).toMatchObject({ pending: false, lines: [line(13), line(14)] });
      wire.clearPendingTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards old connection callbacks without removing new deliveries", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const emit = vi.fn(async (_event: BodyEvent) => {}).mockReturnValueOnce(hold);
    const wire = reporter(emit);
    wire.queuePlayerChat(line(1, "old"));
    const stale = wire.flushPlayerChatNow();
    await Promise.resolve();
    wire.clearPendingTimers();
    wire.queuePlayerChat(line(1, "new"));
    await wire.flushPlayerChatNow();
    wire.queuePlayerChat(line(2, "new"));
    release();
    await stale;
    await wire.flushPlayerChatNow();
    expect(emit.mock.calls.map(([event]) => event)).toMatchObject([
      { lines: [line(1, "old")] },
      { lines: [line(1, "new")] },
      { lines: [line(2, "new")] },
    ]);
    wire.clearPendingTimers();
  });
});
