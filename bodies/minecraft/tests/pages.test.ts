import { it, expect, vi } from "vitest";
import { QueryPages } from "../src/observation/record/pages.js";
it("fits multilingual rows into complete JSON parts, retaining stable counts and order", () => {
  const rows = Array.from({ length: 441 }, (_, i) => ({
    id: i,
    description: "测试中文商品".repeat(8),
  }));
  for (const limit of [5, 40, 150]) {
    const pages = new QueryPages();
    let p = pages.start("blocks", "blocks", rows, { revision: 42, total_matched: 441 }, limit);
    const all = [];
    for (;;) {
      expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(28 * 1024);
      expect(p).toMatchObject({ revision: 42, total_matched: 441 });
      all.push(...(p.blocks as unknown[]));
      if (!p.next_cursor) break;
      p = pages.next("blocks", p.next_cursor as string, limit);
    }
    expect(all).toEqual(rows);
  }
});
it("can recover a single oversized field with quotes and astral characters", () => {
  const value = { title: '测试"🍎'.repeat(4500) };
  const pages = new QueryPages();
  let p = pages.start("window", "slots", [value], { total_matched: 1 }, 150);
  let text = "";
  for (;;) {
    expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(28 * 1024);
    for (const part of p.slots as { fragment: string }[]) text += part.fragment;
    if (!p.next_cursor) break;
    p = pages.next("window", p.next_cursor as string, 150);
  }
  expect(JSON.parse(text)).toEqual(value);
});
it("rejects stale cursors and cross-domain continuation", () => {
  const pages = new QueryPages();
  const cursor = pages.start("world", "items", [1, 2], {}, 1).next_cursor as string;
  expect(() => pages.next("players", cursor, 1)).toThrow(/Repeat/);
  vi.useFakeTimers();
  try {
    vi.advanceTimersByTime(61_000);
    expect(() => pages.next("world", cursor, 1)).toThrow(/Repeat/);
  } finally {
    vi.useRealTimers();
  }
});

it("isolates continuations from their source arrays and rejects invalid page sizes", () => {
  const rows = [{ count: 3 }, { count: 9 }];
  const pages = new QueryPages();
  const first = pages.start("items", "items", rows, {}, 1);
  rows[1]!.count = 0;
  const second = pages.next("items", first.next_cursor as string, 1);
  expect(second.items).toEqual([{ count: 9 }]);
  expect(() => pages.start("items", "items", rows, {}, 0)).toThrow();
});
