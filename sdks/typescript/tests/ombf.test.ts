import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  decodeOmbfFrame,
  encodeOmbfFrame,
  MediaKindByte,
  OMBF_MAGIC,
  verifyOmbfSelfTest,
} from "../src/ombf.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VECTORS_DIR = path.resolve(__dirname, "../../../protocol/vectors");

describe("OMBF v1 binary codec", () => {
  it("matches canonical protocol/vectors/ombf_sample.json byte-for-byte", () => {
    const vec = JSON.parse(
      readFileSync(path.join(VECTORS_DIR, "ombf_sample.json"), "utf8"),
    ) as {
      magic: string;
      version: number;
      media_kind: number;
      header: {
        frame_id: string;
        stream_id: string;
        sequence: number;
        timestamp_ms: number;
        mime: string;
        width: number;
        height: number;
      };
      payload_hex: string;
    };

    const payload = Buffer.from(vec.payload_hex, "hex");
    const encoded = encodeOmbfFrame(vec.media_kind as MediaKindByte, vec.header, payload);

    expect(encoded.subarray(0, 4).equals(OMBF_MAGIC)).toBe(true);
    expect(encoded.readUInt8(4)).toBe(vec.version);
    expect(encoded.readUInt8(5)).toBe(vec.media_kind);

    const decoded = decodeOmbfFrame(encoded);
    expect(decoded.mediaKind).toBe(MediaKindByte.Image);
    expect(decoded.header).toEqual(vec.header);
    expect(decoded.payload.equals(payload)).toBe(true);
  });

  it("rejects corrupted magic, unsupported version, and truncated headers", () => {
    expect(() => decodeOmbfFrame(Buffer.from("NOPE\x01\x01\x00\x02{}"))).toThrow(
      /invalid OMBF magic/,
    );
    expect(() => decodeOmbfFrame(Buffer.from("OMBF\x02\x01\x00\x02{}"))).toThrow(
      /unsupported OMBF version/,
    );
    expect(() => decodeOmbfFrame(Buffer.from("OMBF\x01\x01\x00\xff{}"))).toThrow(
      /exceeds remaining frame length/,
    );
    expect(verifyOmbfSelfTest()).toEqual([]);
  });
});
