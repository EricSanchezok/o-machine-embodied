/**
 * Decode the 1.21.4 chunk_biomes payload. Each 16-block section contains 4×4×4
 * samples in Y, Z, X order. Words never share a sample. The wire layout follows
 * prismarine-chunk 1.41.0 pc/common/PaletteBiome and BitArrayNoSpan.
 */
export function decodeBiomeColumn(data: Buffer, height: number): Uint32Array {
  if (!Number.isInteger(height) || height <= 0 || height > 4096 || height % 16)
    throw new Error("Invalid dimension height");
  let offset = 0;
  function readVarInt() {
    let result = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = data.readUInt8(offset++);
      result += (byte & 127) * 2 ** shift;
      if ((byte & 128) === 0 && result <= 0x7fffffff) return result;
    }
    throw new Error("Invalid biome palette integer");
  }
  const ids = new Uint32Array(height * 4);
  for (let start = 0; start < ids.length; start += 64) {
    const bits = data.readUInt8(offset++);
    if (bits === 0) {
      const id = readVarInt();
      if (readVarInt() !== 0) throw new Error("Unexpected words in constant biome section");
      ids.fill(id, start, start + 64);
      continue;
    }
    if (bits > 32) throw new Error("Invalid biome entry width");
    let palette: number[] | undefined;
    if (bits <= 3) {
      const count = readVarInt();
      if (count < 1 || count > 2 ** bits) throw new Error("Invalid local biome palette");
      palette = Array.from({ length: count }, readVarInt);
    }
    const perWord = Math.floor(64 / bits);
    if (readVarInt() !== Math.ceil(64 / perWord)) throw new Error("Incomplete biome column");
    const mask = (1n << BigInt(bits)) - 1n;
    let word = 0n;
    for (let i = 0; i < 64; i++) {
      if (i % perWord === 0) {
        word = data.readBigUInt64BE(offset);
        offset += 8;
      }
      const entry = Number(word & mask);
      const id = palette ? palette[entry] : entry;
      if (id === undefined) throw new Error("Invalid biome palette reference");
      ids[start + i] = id;
      word >>= BigInt(bits);
    }
  }
  if (offset !== data.length) throw new Error("Unexpected data after biome column");
  return ids;
}
