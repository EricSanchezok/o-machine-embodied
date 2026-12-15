import { randomUUID } from "node:crypto";

const MAX_PAGE_BYTES = 28 * 1024; // Comfortably below the 32 KiB inline tool ceiling while avoiding excessive tiny pages.
const MAX_CACHED_BYTES = 32 * 1024 * 1024;
const IDLE_MS = 60_000;
type Fields = Record<string, unknown>;
interface Pages {
  kind: string;
  key: string;
  headers: Fields;
  rows: unknown[];
  index: number;
  fragment?: { encoded: string; offset: number; part: number };
  bytes: number;
  expires: number;
}

/** Store only ongoing searches. Their detached rows keep a stable order as the world changes. */
export class QueryPages {
  private active = new Map<string, Pages>();
  private used = 0;

  clear() {
    this.active.clear();
    this.used = 0;
  }

  private take(cursor: string) {
    const pages = this.active.get(cursor);
    if (pages) {
      this.active.delete(cursor);
      this.used -= pages.bytes;
    }
    return pages;
  }

  next(kind: string, cursor: string, limit: number) {
    const pages = this.active.get(cursor);
    if (!pages || pages.kind !== kind || pages.expires <= Date.now()) {
      throw new Error("This page is unavailable. Repeat the original search without a cursor.");
    }
    if (!Number.isInteger(limit) || limit <= 0) throw new Error("Use a positive page size.");
    this.take(cursor);
    return this.read(pages, limit);
  }

  start(kind: string, key: string, rows: unknown[], headers: Fields, limit: number) {
    if (!Number.isInteger(limit) || limit <= 0) throw new Error("Use a positive page size.");
    const bytes =
      Buffer.byteLength(JSON.stringify(rows)) + Buffer.byteLength(JSON.stringify(headers));
    if (bytes > MAX_CACHED_BYTES)
      throw new Error("Narrow the area or text filter to fit the available memory.");
    return this.read(
      {
        kind,
        key,
        headers: structuredClone(headers),
        rows: structuredClone(rows),
        index: 0,
        bytes,
        expires: 0,
      },
      limit,
    );
  }

  private read(pages: Pages, limit: number): Fields {
    const { kind, key, headers, rows } = pages;
    const items: unknown[] = [];
    const base = Buffer.byteLength(JSON.stringify(headers)) + 270;
    if (base > MAX_PAGE_BYTES - 1000)
      throw new Error("The overview is too large. Select one field or a smaller region.");
    let remaining = MAX_PAGE_BYTES - base;
    while (pages.index < rows.length && items.length < limit) {
      const row = rows[pages.index];
      const encoded = pages.fragment?.encoded ?? JSON.stringify(row);
      const size = pages.fragment ? Infinity : Buffer.byteLength(encoded) + 1;
      if (size > remaining) {
        if (items.length) break;
        // Split only this page, so the memory budget never expands into a list of fragments.
        const { offset = 0, part = 1 } = pages.fragment ?? {};
        let end = Math.min(encoded.length, offset + Math.floor((remaining - 160) / 6));
        if (end < encoded.length && /[\uD800-\uDBFF]/.test(encoded[end - 1]!)) end--;
        const final = end === encoded.length;
        items.push({ part, fragment: encoded.slice(offset, end), final });
        if (final) {
          delete pages.fragment;
          pages.index++;
        } else {
          pages.fragment = { encoded, offset: end, part: part + 1 };
          rows[pages.index] = null;
        }
        break;
      }
      items.push(row);
      remaining -= size;
      pages.index++;
    }
    const more = pages.index < rows.length;
    const result: Fields = {
      kind,
      ...structuredClone(headers),
      [key]: items,
      returned: items.length,
      truncated: more,
    };
    if (more) {
      if (pages.bytes > MAX_CACHED_BYTES)
        throw new Error(
          "Search results exceed the available page memory. Narrow the area or text filter.",
        );
      const now = Date.now();
      for (const [token, entry] of this.active) {
        if (
          entry.expires > now &&
          this.used + pages.bytes <= MAX_CACHED_BYTES &&
          this.active.size < 256
        )
          break;
        this.take(token);
      }
      const token = randomUUID();
      pages.expires = now + IDLE_MS;
      this.active.set(token, pages);
      this.used += pages.bytes;
      result.next_cursor = token;
    }
    return result;
  }
}
