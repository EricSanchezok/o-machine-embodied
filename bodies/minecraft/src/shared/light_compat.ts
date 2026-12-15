/**
 * Shared Protocol Compat (`shared/light_compat.ts`) — Java 1.18–1.21.4 chunk light nibble decoder
 * fixing upstream `prismarine-chunk` `ChunkColumn.loadParsedLight` horizontal X-axis mirroring.
 *
 * Root cause: Minecraft's `DataLayer` (chunk light section) is a flat 2048-byte little-endian
 * nibble array (`index = (y << 8) | (z << 4) | x`; even `x` = low nibble, odd `x` = high nibble).
 * Upstream `prismarine-chunk/src/pc/1.18/ChunkColumn.js` passed this raw byte buffer into
 * `BitArrayNoSpan.readBuffer()`, which reads pairs of big-endian 32-bit words into
 * `[data[i + 1], data[i]]` (designed for 64-bit `long[]` block-state arrays), reversing every
 * 8-byte (16-block) X row across `x <-> (14 - (x & ~1)) + (x & 1)`.
 *
 * Boundary: `shared/` only (zero imports from `observation/`, `action/`, `projection/`, `policy/`).
 */

import type { Bot } from "mineflayer";

const LIGHT_COMPAT_PROTO_PATCHED = Symbol("omachine.java1214LightCompatPatched");
const lightCompatInstalled = new WeakSet<Bot>();
const lightCompatDeferred = new WeakSet<Bot>();

interface MutableBitArray {
  data: Uint32Array;
  set(index: number, value: number): void;
}

interface BitArrayConstructor {
  new (options: { bitsPerValue: number; capacity: number }): MutableBitArray;
}

export interface ParsedLightChunkColumn {
  skyLightSections: Array<MutableBitArray | null>;
  blockLightSections: Array<MutableBitArray | null>;
  skyLightMask: MutableBitArray;
  blockLightMask: MutableBitArray;
  emptySkyLightMask: MutableBitArray;
  emptyBlockLightMask: MutableBitArray;
  loadParsedLight?: (
    skyLight: unknown,
    blockLight: unknown,
    skyLightMask: unknown,
    blockLightMask: unknown,
    emptySkyLightMask: unknown,
    emptyBlockLightMask: unknown,
  ) => void;
}

/**
 * Decodes a Java BitSet (`long[]`) light mask transmitted either as legacy `[hi, lo]` 32-bit
 * tuples or `BigInt[]` / `number[]` into a single unsigned `bigint` bitmask.
 * Bit 0 corresponds to the section immediately below `minY`.
 */
export function parseLightMaskBigInt(raw: unknown): bigint {
  if (!Array.isArray(raw)) return 0n;
  let bits = 0n;
  for (let index = 0; index < raw.length; index++) {
    const value = raw[index];
    let word: bigint;
    if (Array.isArray(value)) {
      word = (BigInt((Number(value[0]) || 0) >>> 0) << 32n) | BigInt((Number(value[1]) || 0) >>> 0);
    } else if (typeof value === "bigint") {
      word = BigInt.asUintN(64, value);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      word = BigInt.asUintN(64, BigInt(Math.trunc(value)));
    } else {
      continue;
    }
    bits |= word << BigInt(index * 64);
  }
  return bits;
}

/** Reads bit `bitIndex` (`0` or `1`) from a decoded Java light mask. */
export function readLightMaskBit(mask: unknown, bitIndex: number): 0 | 1 {
  if (bitIndex < 0) return 0;
  const bits = typeof mask === "bigint" ? mask : parseLightMaskBigInt(mask);
  return ((bits >> BigInt(bitIndex)) & 1n) === 1n ? 1 : 0;
}

/**
 * Copies Minecraft's linear 2048-byte `DataLayer` nibble array into a `BitArrayNoSpan`
 * `Uint32Array(512)` using little-endian 32-bit reads so `BitArrayNoSpan.get(index)` yields the
 * exact nibble for every `(x, y, z)` in `0..15` on both little-endian and big-endian hosts.
 */
export function writeLinearLightNibblesToBitArray(
  rawSection: ArrayLike<number> | Uint8Array | Buffer,
  targetData: Uint32Array,
): void {
  const buf = Buffer.isBuffer(rawSection)
    ? rawSection
    : Buffer.from(rawSection as Uint8Array | number[]);
  const wordCount = Math.min(targetData.length, Math.floor(buf.length / 4));
  for (let w = 0; w < wordCount; w++) {
    targetData[w] = buf.readUInt32LE(w * 4);
  }
  if (wordCount < targetData.length) {
    targetData.fill(0, wordCount);
  }
}

/**
 * Drop-in linear little-endian implementation of `ChunkColumn.prototype.loadParsedLight`.
 */
export function applyParsedLightLinearLE(
  column: ParsedLightChunkColumn,
  skyLight: unknown,
  blockLight: unknown,
  skyLightMask: unknown,
  blockLightMask: unknown,
  emptySkyLightMask: unknown,
  emptyBlockLightMask: unknown,
): void {
  const BitArrayCtor = column.skyLightMask?.constructor as BitArrayConstructor | undefined;
  if (typeof BitArrayCtor !== "function") return;

  const readChannel = (
    sections: Array<MutableBitArray | null>,
    data: unknown,
    targetLightMask: MutableBitArray,
    rawLightMask: unknown,
    targetEmptyMask: MutableBitArray,
    rawEmptyMask: unknown,
  ): void => {
    const dataArray = Array.isArray(data) ? data : [];
    const incomingLightBits = parseLightMaskBigInt(rawLightMask);
    const incomingEmptyBits = parseLightMaskBigInt(rawEmptyMask);
    let currentSectionIndex = 0;

    for (let y = 0; y < sections.length; y++) {
      const bit = 1n << BigInt(y);
      const isEmpty = (incomingEmptyBits & bit) !== 0n ? 1 : 0;
      const hasData = (incomingLightBits & bit) !== 0n;
      if (!hasData && !isEmpty) continue;

      targetEmptyMask.set(y, isEmpty);
      targetLightMask.set(y, 1 - isEmpty);

      const bitArray = new BitArrayCtor({
        bitsPerValue: 4,
        capacity: 4096,
      });
      sections[y] = bitArray;

      if (!isEmpty) {
        const rawSection = dataArray[currentSectionIndex++];
        if (rawSection && typeof rawSection === "object" && "length" in rawSection) {
          writeLinearLightNibblesToBitArray(rawSection as Uint8Array, bitArray.data);
        }
      }
    }
  };

  readChannel(
    column.skyLightSections,
    skyLight,
    column.skyLightMask,
    skyLightMask,
    column.emptySkyLightMask,
    emptySkyLightMask,
  );
  readChannel(
    column.blockLightSections,
    blockLight,
    column.blockLightMask,
    blockLightMask,
    column.emptyBlockLightMask,
    emptyBlockLightMask,
  );
}

function patchChunkColumnPrototype(column: ParsedLightChunkColumn): boolean {
  const proto = Object.getPrototypeOf(column) as
    | (Record<PropertyKey, unknown> & {
        loadParsedLight?: ParsedLightChunkColumn["loadParsedLight"];
      })
    | null;
  if (!proto || typeof proto.loadParsedLight !== "function") return false;
  if (proto[LIGHT_COMPAT_PROTO_PATCHED]) return false;
  proto.loadParsedLight = function patchedLoadParsedLight(
    this: ParsedLightChunkColumn,
    skyLight: unknown,
    blockLight: unknown,
    skyLightMask: unknown,
    blockLightMask: unknown,
    emptySkyLightMask: unknown,
    emptyBlockLightMask: unknown,
  ) {
    applyParsedLightLinearLE(
      this,
      skyLight,
      blockLight,
      skyLightMask,
      blockLightMask,
      emptySkyLightMask,
      emptyBlockLightMask,
    );
  };
  proto[LIGHT_COMPAT_PROTO_PATCHED] = true;
  return true;
}

/**
 * Installs a zero-overhead Java 1.18–1.21.4 chunk light compatibility patch on `bot`.
 *
 * Because `prismarine-chunk(bot.registry)` returns a fresh `ChunkColumn` class per Mineflayer
 * `blocks` plugin instance, we inspect the first loaded column from `bot.world.getColumn`, patch
 * its `ChunkColumn.prototype.loadParsedLight` once, and replay that initial packet's light data so
 * chunk #1 and every subsequent `map_chunk` / `update_light` decode exact ground-truth light.
 */
export function installJava1214LightProtocolCompat(bot: Bot): void {
  if (lightCompatInstalled.has(bot)) return;
  const client = (
    bot as Bot & {
      _client?: {
        on?: (event: string, listener: (packet: Record<string, unknown>) => void) => void;
      };
    }
  )._client;
  if (!client || typeof client.on !== "function") {
    if (lightCompatDeferred.has(bot)) return;
    lightCompatDeferred.add(bot);
    if (typeof bot.loadPlugin === "function") {
      bot.loadPlugin(installJava1214LightProtocolCompat);
    } else if (typeof bot.once === "function") {
      bot.once("inject_allowed", () => installJava1214LightProtocolCompat(bot));
    }
    return;
  }
  lightCompatInstalled.add(bot);

  const ensurePatchedAndReplay = (
    chunkX: unknown,
    chunkZ: unknown,
    packet: Record<string, unknown>,
  ): void => {
    if (typeof chunkX !== "number" || typeof chunkZ !== "number") return;
    const world = bot.world as unknown as
      | { getColumn?: (x: number, z: number) => ParsedLightChunkColumn | null | undefined }
      | undefined;
    const column = world?.getColumn?.(chunkX, chunkZ);
    if (!column) return;
    const justPatched = patchChunkColumnPrototype(column);
    if (justPatched && (packet.skyLight !== undefined || packet.blockLight !== undefined)) {
      applyParsedLightLinearLE(
        column,
        packet.skyLight,
        packet.blockLight,
        packet.skyLightMask,
        packet.blockLightMask,
        packet.emptySkyLightMask,
        packet.emptyBlockLightMask,
      );
    }
  };

  client.on("map_chunk", (packet) => {
    if (!packet || packet.skyLight === undefined) return;
    ensurePatchedAndReplay(packet.x, packet.z, packet);
  });
  client.on("update_light", (packet) => {
    if (!packet) return;
    ensurePatchedAndReplay(packet.chunkX, packet.chunkZ, packet);
  });
}
