import { parentPort, workerData } from "node:worker_threads";
import xz from "xz-decompress";

// Wire layout and units from DHSupport 0.14.0. See ADR 0041 for provenance.
// DHSupport flushes a single XZ block without closing the stream. Walk each
// LZMA2 chunk first so a missing footer never excuses truncated payload data.
function outputLength(input: Buffer, limit: number) {
  if (
    input.subarray(0, 6).toString("hex") !== "fd377a585a00" ||
    input[12] !== 2 ||
    input[13] !== 0 ||
    input[14] !== 33 ||
    input[15] !== 1 ||
    input[16]! > 16
  )
    throw Error("Unsupported terrain compression");
  let size = 0,
    p = 24;
  while (p < input.length) {
    const mode = input[p++]!;
    if (mode === 0) break;
    if (mode > 2 && mode < 128) throw Error("Unknown terrain chunk");
    const count = input.readUInt16BE(p) + 1;
    p += 2;
    if (mode < 128) {
      size += count;
      p += count;
    } else {
      size += ((mode & 31) << 16) + count;
      p += 3 + input.readUInt16BE(p) + (mode >= 192 ? 1 : 0);
    }
    if (p > input.length || size > limit) throw Error("Terrain chunk exceeds bounds");
  }
  if (!size) throw Error("Missing terrain chunk");
  return { size, flushed: p === input.length };
}

async function expand(data: Buffer, limit: number) {
  const { size, flushed } = outputLength(data, limit);
  const out = Buffer.alloc(size);
  const stream = new xz.XzReadableStream(new Blob([Uint8Array.from(data)]).stream());
  const reader = stream.getReader();
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      out.set(value, offset);
      offset += value.byteLength;
    }
  } catch (error) {
    if (!flushed || !(error instanceof Error) || !error.message.endsWith("error code 8")) throw error;
  } finally {
    reader.releaseLock();
  }
  if (offset !== size) throw Error("Incomplete terrain");
  return out;
}

// Surface families approximate the base material. No inferred blocks are
// published to the observation store, collision map or pathfinder.
const palette: [RegExp, number][] = [
  [
    /^(?:air|cave_air|void_air|barrier|light|structure_void|glass|.*_pane|.*_torch|torch|vine|short_grass|tall_grass)$/,
    0,
  ],
  [/snow|quartz|white|calcite/, 0xe6ebef],
  [/ice/, 0x9fc8ef],
  [/water|kelp|seagrass/, 0x3975b9],
  [/lava|magma|orange/, 0xe88030],
  [/spruce_leaves|dark_oak_leaves/, 0x355938],
  [/leaves|moss|azalea|bamboo|cactus/, 0x487034],
  [/grass|fern|green/, 0x7ba54b],
  [/sand|birch|end_stone/, 0xdace98],
  [/deepslate|basalt|black|obsidian|coal/, 0x41404a],
  [/nether|crimson|red|^brick|granite|mangrove/, 0x995047],
  [/cherry|pink/, 0xe3acb6],
  [/mud|dirt|farmland|soul|brown|dark_oak|spruce|log|roots|podzol/, 0x79583b],
  [/wood|planks|oak|jungle|chest|acacia|terracotta/, 0xb58c5c],
  [/gold|hay|yellow|wheat|glowstone/, 0xe4c464],
  [/prismarine|cyan|warped/, 0x458887],
  [/blue|lapis/, 0x4865a4],
  [/purple|amethyst/, 0x795991],
];
function colors(raw: Buffer) {
  const length = raw.readUInt32BE();
  if (length > 8192) throw Error("Too many materials");
  const result = new Uint32Array(length);
  let p = 4;
  for (let i = 0; i < length; i++) {
    const n = raw.readUInt16BE(p);
    p += 2;
    const key = raw
      .toString("utf8", p, p + n)
      .split("_DH-BSW_")[1]
      ?.split("_STATE_")[0]
      ?.split(":")
      .at(-1);
    if (!key || n > 4096) throw Error("Invalid material");
    result[i] = palette.find(([pattern]) => pattern.test(key))?.[1] ?? 0x898883;
    p += n;
  }
  if (p !== raw.length) throw Error("Invalid mapping length");
  return result;
}

export async function decodeTerrain(input: Buffer) {
  if (input.length < 64 || input[7] !== 6) throw Error("Unexpected section format");
  let p = 12;
  const field = () => {
    const size = input.readUInt32BE(p);
    p += 4;
    if (size > 1048576 || p + size > input.length) throw Error("Invalid terrain field");
    p += size;
    return input.subarray(p - size, p);
  };
  const columns = field();
  for (let n = 0; n < 6; n++) field();
  const mapping = field();
  if (input.length !== p + 20 || input[p] !== 1 || input[p + 1] !== 3) throw Error("Unknown terrain format");
  const rgb = colors(await expand(mapping, 1024 * 1024));
  const data = await expand(columns, 4096 * 1026);
  // One 2x2 surface cell per five bytes. Heights are relative to the dimension floor.
  const output = Buffer.alloc(32 * 32 * 5);
  p = 0;
  for (let i = 0; i < 4096; i++) {
    const count = data.readUInt16BE(p);
    p += 2;
    if (p + 8 * count > data.length) throw Error("Truncated column");
    const at = ((i >> 7) * 32 + ((i & 63) >> 1)) * 5;
    for (let j = 0; j < count; j++) {
      const packed = data.readUInt32BE(p + j * 8);
      const color = rgb[data.readUInt32BE(p + j * 8 + 4)];
      if (color === undefined) throw Error("Unknown material index");
      if (!color) continue;
      const top = ((packed >>> 12) & 4095) + (packed & 4095);
      if (top > 4096) throw Error("Invalid height");
      if (top > output.readUInt16BE(at)) {
        output.writeUInt16BE(top, at);
        output.writeUIntBE(color, at + 2, 3);
      }
      break;
    }
    p += 8 * count;
  }
  if (p !== data.length) throw Error("Invalid column count");
  return output;
}

if (parentPort && workerData === "terrain") {
  parentPort.on("message", async (bytes: Uint8Array) => {
    try {
      parentPort!.postMessage(await decodeTerrain(Buffer.from(bytes)));
    } catch {
      parentPort!.postMessage(null);
    }
  });
}
