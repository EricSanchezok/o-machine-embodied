import { afterEach, describe, expect, it, vi } from "vitest";
import { CaptureQueue } from "../src/observation/view/capture_queue.js";

describe("bounded camera serialization", () => {
  afterEach(() => vi.useRealTimers());

  it("joins the same exposure only before it starts and keeps other views separate", async () => {
    const queue = new CaptureQueue<string>();
    let finish!: (value: string[]) => void;
    const pending = new Promise<string[]>((resolve) => {
      finish = resolve;
    });
    const render = vi.fn(async (_deadline: number, started: () => void) => {
      started();
      return pending;
    });
    const timeout = vi.fn();
    const first = queue.schedule("view1", 500, render, timeout);
    expect(queue.schedule("view1", 500, render, timeout)).toBe(first);
    await Promise.resolve();
    await Promise.resolve();
    const second = queue.schedule("view1", 500, async () => ["later"], timeout);
    const third = queue.schedule("view2", 500, async () => ["other"], timeout);
    expect(await queue.schedule("overflow", 500, render, timeout)).toEqual([]);
    finish(["first"]);
    expect(await Promise.all([first, second, third])).toEqual([["first"], ["later"], ["other"]]);
    expect(render).toHaveBeenCalledOnce();
    expect(timeout).not.toHaveBeenCalled();
  });

  it("expires a waiter independently and retires a hung renderer before the next exposure", async () => {
    vi.useFakeTimers();
    const queue = new CaptureQueue<number>();
    const expire = vi.fn();
    let late!: (value: number[]) => void;
    const hanging = queue.schedule(
      "hung",
      100,
      async () =>
        new Promise<number[]>((resolve) => {
          late = resolve;
        }),
      expire,
    );
    const skipped = vi.fn(async () => [1]);
    const waiting = queue.schedule("waiting", 20, skipped, expire);
    await vi.advanceTimersByTimeAsync(21);
    expect(await waiting).toEqual([]);
    expect(expire.mock.calls).toEqual([[false]]);
    await vi.advanceTimersByTimeAsync(80);
    expect(await hanging).toEqual([]);
    expect(expire.mock.calls).toEqual([[false], [true]]);
    expect(await queue.schedule("hung", 100, async () => [2], expire)).toEqual([2]);
    late([3]);
    expect(await hanging).toEqual([]);
    expect(skipped).not.toHaveBeenCalled();
  });

  it("releases a closed session even if the underlying driver never returns", async () => {
    const queue = new CaptureQueue<number>();
    const hung = queue.schedule("old", 100, async () => new Promise(() => {}), vi.fn());
    await Promise.resolve();
    await Promise.resolve();
    queue.close();
    expect(await hung).toEqual([]);
    expect(await queue.schedule("new", 50, async () => [1], vi.fn())).toEqual([1]);
  });
});
