/**
 * Zero-Base64 `OMBF` v1 binary media frame codec.
 *
 * Byte-for-byte compatible with `o-machine/extensions/embodied/src/body/transport/frame.rs`:
 *
 *   [0..4]   magic       = ASCII "OMBF" (0x4F 0x4D 0x42 0x46)
 *   [4]      version     = 1 (uint8)
 *   [5]      media_kind  = MediaKindByte (uint8)
 *   [6..8]   header_len  = big-endian uint16
 *   [8..8+H] header_json = UTF-8 JSON MediaFrameHeader
 *   [8+H..]  payload     = raw binary bytes (<= 16 MiB)
 */

import { z } from "zod";
import { MAX_MEDIA_FRAME_BYTES } from "./contract.js";

export const OMBF_MAGIC = Buffer.from("OMBF", "ascii");
export const OMBF_VERSION = 1;
const FIXED_HEADER_BYTES = 8;

export enum MediaKindByte {
  Image = 1,
  Audio = 2,
  PointCloud = 3,
  Depth = 4,
  Custom = 255,
}

const VALID_MEDIA_KINDS = new Set<number>([
  MediaKindByte.Image,
  MediaKindByte.Audio,
  MediaKindByte.PointCloud,
  MediaKindByte.Depth,
  MediaKindByte.Custom,
]);

export const MediaFrameHeaderSchema = z.object({
  frame_id: z.string().min(1),
  stream_id: z.string().min(1),
  sequence: z.number().int().nonnegative(),
  timestamp_ms: z.number().int(),
  mime: z.string().min(1),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});
export type MediaFrameHeader = z.infer<typeof MediaFrameHeaderSchema>;

export interface DecodedMediaFrame {
  mediaKind: MediaKindByte;
  header: MediaFrameHeader;
  payload: Buffer;
}

export function encodeOmbfFrame(
  mediaKind: MediaKindByte,
  header: MediaFrameHeader,
  payload: Uint8Array,
): Buffer {
  if (!VALID_MEDIA_KINDS.has(mediaKind)) {
    throw new Error(`unsupported OMBF media_kind byte: ${mediaKind}`);
  }
  if (payload.byteLength > MAX_MEDIA_FRAME_BYTES) {
    throw new Error(
      `OMBF payload length ${payload.byteLength} exceeds MAX_MEDIA_FRAME_BYTES (${MAX_MEDIA_FRAME_BYTES})`,
    );
  }
  const validated = MediaFrameHeaderSchema.parse(header);
  const cleanHeader: Record<string, unknown> = {
    frame_id: validated.frame_id,
    stream_id: validated.stream_id,
    sequence: validated.sequence,
    timestamp_ms: validated.timestamp_ms,
    mime: validated.mime,
  };
  if (validated.width !== undefined) cleanHeader["width"] = validated.width;
  if (validated.height !== undefined) cleanHeader["height"] = validated.height;

  const headerBytes = Buffer.from(JSON.stringify(cleanHeader), "utf8");
  if (headerBytes.byteLength > 0xffff) {
    throw new Error(`OMBF header JSON exceeds uint16 max length: ${headerBytes.byteLength}`);
  }

  const prefix = Buffer.allocUnsafe(FIXED_HEADER_BYTES);
  OMBF_MAGIC.copy(prefix, 0);
  prefix.writeUInt8(OMBF_VERSION, 4);
  prefix.writeUInt8(mediaKind, 5);
  prefix.writeUInt16BE(headerBytes.byteLength, 6);

  return Buffer.concat([prefix, headerBytes, Buffer.from(payload)]);
}

export function decodeOmbfFrame(rawInput: Uint8Array): DecodedMediaFrame {
  const raw = Buffer.isBuffer(rawInput) ? rawInput : Buffer.from(rawInput);
  if (raw.byteLength < FIXED_HEADER_BYTES) {
    throw new Error(`OMBF frame too short: ${raw.byteLength} bytes`);
  }
  if (!raw.subarray(0, 4).equals(OMBF_MAGIC)) {
    throw new Error(`invalid OMBF magic: ${raw.subarray(0, 4).toString("latin1")}`);
  }
  const version = raw.readUInt8(4);
  if (version !== OMBF_VERSION) {
    throw new Error(`unsupported OMBF version: ${version}`);
  }
  const kindRaw = raw.readUInt8(5);
  if (!VALID_MEDIA_KINDS.has(kindRaw)) {
    throw new Error(`unsupported OMBF media_kind byte: ${kindRaw}`);
  }
  const headerLen = raw.readUInt16BE(6);
  const headerEnd = FIXED_HEADER_BYTES + headerLen;
  if (headerEnd > raw.byteLength) {
    throw new Error(
      `OMBF header_len ${headerLen} exceeds remaining frame length ${raw.byteLength - FIXED_HEADER_BYTES}`,
    );
  }
  const headerJson = raw.subarray(FIXED_HEADER_BYTES, headerEnd).toString("utf8");
  const header = MediaFrameHeaderSchema.parse(JSON.parse(headerJson));
  const payload = raw.subarray(headerEnd);
  if (payload.byteLength > MAX_MEDIA_FRAME_BYTES) {
    throw new Error(
      `OMBF payload length ${payload.byteLength} exceeds MAX_MEDIA_FRAME_BYTES (${MAX_MEDIA_FRAME_BYTES})`,
    );
  }
  return {
    mediaKind: kindRaw as MediaKindByte,
    header,
    payload: Buffer.from(payload),
  };
}

export function verifyOmbfSelfTest(): string[] {
  const sampleHeader: MediaFrameHeader = {
    frame_id: "self_test_1",
    stream_id: "primary_rgb",
    sequence: 1,
    timestamp_ms: 1_796_746_000_000,
    mime: "image/jpeg",
    width: 256,
    height: 256,
  };
  const payload = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x74, 0x65, 0x73, 0x74, 0xff, 0xd9]);
  const encoded = encodeOmbfFrame(MediaKindByte.Image, sampleHeader, payload);
  const decoded = decodeOmbfFrame(encoded);
  if (
    decoded.mediaKind !== MediaKindByte.Image ||
    decoded.header.frame_id !== sampleHeader.frame_id ||
    !decoded.payload.equals(payload)
  ) {
    return ["OMBF self-test round-trip mismatch"];
  }
  return [];
}
