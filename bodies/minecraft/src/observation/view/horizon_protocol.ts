// Independent client for the DHSupport v15 plugin channel. See ADR 0041.
export const channel = "distant_horizons:msg";
export type Tile = { x: number; z: number };
export type Focus = Tile & { yaw: number };
export const key = ({ x, z }: Tile) => x + "," + z;
export const radius = 128;
export const inFlight = 4;
const maxKiBPerSecond = 1024;

function string(value: string) {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length > 512 || bytes.length !== value.length) throw Error("Invalid level key");
  const size = Buffer.alloc(2);
  size.writeUInt16BE(bytes.length);
  return Buffer.concat([size, bytes]);
}

export function init(level: string) {
  const config = Buffer.alloc(43);
  config.writeUInt32BE(0x000f0004);
  config[4] = 1;
  config.writeInt32BE(radius, 5);
  config.writeInt32BE(30000000, 17);
  config.writeInt32BE(inFlight, 21);
  config[25] = 1;
  config.writeInt32BE(radius, 26);
  config[30] = 1;
  config.writeInt32BE(radius, 31);
  config.writeInt32BE(inFlight, 35);
  config.writeInt32BE(maxKiBPerSecond, 39);
  return [Buffer.concat([Buffer.from([0, 15, 0, 3]), string(level)]), config];
}
export function request(id: number, level: string, tile: Tile, stamp?: number) {
  const frame = Buffer.alloc(8);
  frame.writeUInt32BE(0x000f0007);
  frame.writeInt32BE(id, 4);
  const pos = Buffer.alloc(stamp ? 17 : 9);
  const coordinate = (n: number) => BigInt.asUintN(28, BigInt(n));
  pos.writeBigUInt64BE((coordinate(tile.z) << 36n) | (coordinate(tile.x) << 8n) | 6n);
  if (stamp) {
    pos[8] = 1;
    pos.writeBigInt64BE(BigInt(stamp), 9);
  }
  return Buffer.concat([frame, string(level), pos]);
}

export function parse(d: Buffer) {
  if (d.readUInt16BE() !== 15) return { type: "unsupported" } as const;
  let cursor = 4;
  function readString() {
    const n = d.readUInt16BE(cursor);
    cursor += 2;
    if (n > 512 || cursor + n > d.length) throw Error("Invalid level string");
    const value = d.toString("utf8", cursor, cursor + n);
    cursor += n;
    return value;
  }
  switch (d.readUInt16BE(2)) {
    case 1:
      return { type: "unsupported" } as const;
    case 2: {
      const dimension = readString(),
        server = readString(),
        level = readString();
      if (d.length !== cursor + 8 || !level) throw Error("Invalid level");
      return { type: "level", dimension, server, level } as const;
    }
    case 4:
      if (d.length !== 43 || !d[4]) return { type: "unsupported" } as const;
      return {
        type: "config",
        radius: Math.min(radius, d.readInt32BE(5)),
        limit: Math.min(inFlight, d.readInt32BE(21)),
        x: d.readInt32BE(9),
        z: d.readInt32BE(13),
        border: d.readInt32BE(17),
        sync: d[30] && d.readInt32BE(35) > 0 ? d.readInt32BE(31) : 0,
        syncLimit: d.readInt32BE(35),
        bandwidth: d.readInt32BE(39) > 0 ? Math.min(maxKiBPerSecond, d.readInt32BE(39)) : maxKiBPerSecond,
        updates: !!d[25],
      } as const;
    case 6:
      return { type: "error", id: d.readInt32BE(4) } as const;
    case 8:
      return {
        type: "reply",
        id: d.readInt32BE(4),
        buffer: d.readUInt8(8) ? d.readInt32BE(9) : undefined,
      } as const;
    case 9:
      return { type: "update", level: readString(), buffer: d.readInt32BE(cursor) } as const;
    case 10: {
      if (d.length < 13 || d.readInt32BE(8) !== d.length - 13) throw Error("Invalid terrain part");
      return {
        type: "part",
        buffer: d.readInt32BE(4),
        bytes: d.subarray(12, -1),
        first: !!d.at(-1),
      } as const;
    }
  }
}
export type Limit = Extract<ReturnType<typeof parse>, { type: "config" }>;

// Rank all local tiles first, then favor the visible cone. Recompute on a
// change of cell or heading, never per tick. Distances are in blocks.
export function plan(p: Focus, c: Limit) {
  const n = Math.ceil(c.radius / 4);
  const out: (Tile & { distance: number; rank: number })[] = [];
  for (let x = Math.floor(p.x / 64) - n; x <= Math.floor(p.x / 64) + n; x++)
    for (let z = Math.floor(p.z / 64) - n; z <= Math.floor(p.z / 64) + n; z++) {
      const dx = x * 64 + 32 - p.x,
        dz = z * 64 + 32 - p.z;
      const distance = Math.hypot(dx, dz);
      if (
        distance > c.radius * 16 ||
        (c.border > 0 &&
          (Math.abs(x * 64 + 32 - c.x) > c.border + 32 || Math.abs(z * 64 + 32 - c.z) > c.border + 32))
      )
        continue;
      const cos = (-dx * Math.sin(p.yaw) - dz * Math.cos(p.yaw)) / Math.max(1, distance);
      // Keep a short ring for turning. Do not fetch distant terrain behind the eyes.
      if (distance > 224 && cos < 0.32) continue;
      const rank = distance * (distance < 160 ? 1 : cos > 0.52 ? 1.15 : cos > 0 ? 3 : 6);
      out.push({ x, z, distance, rank });
    }
  return out.sort((a, b) => a.rank - b.rank);
}

export function position(data: Buffer) {
  const word = data.readBigUInt64BE();
  if ((word & 255n) !== 6n) throw Error("Unsupported section size");
  return { x: Number(BigInt.asIntN(28, word >> 8n)), z: Number(BigInt.asIntN(28, word >> 36n)) };
}
